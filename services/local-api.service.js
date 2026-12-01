// Yerel HTTP API (node:http, ek bağımlılık yok) — yalnızca bilgi ve WebRTC signaling.
//
// Varsayılan: http://192.168.50.1:8080 — yalnızca AP adresinde (tek IP) dinler.
// Adres her bağlanma denemesinde yeniden belirlenir (ap-network.js: merkezi
// ap-network.conf -> LOCAL_API_HOST -> 192.168.50.1) ve ap0 üzerinde mevcut
// olduğu doğrulanır; değilse ya da bağlanılamazsa bindRetryMs aralıkla yeniden denenir.
//   GET  /api/device/info       cihaz kimliği, protokol (herkese açık)
//   GET  /api/device/health     durum (herkese açık; sır içermez)
//   POST /api/session/challenge tek kullanımlık nonce
//   POST /api/session/start     HMAC kanıtı -> WebRTC offer (cihaz kanıtıyla)
//   POST /api/session/answer    HMAC'li WebRTC answer
// Servo, kamera ayarları ve oturum kapatma WebRTC DataChannel üzerinden yapılır
// (DTLS ile şifreli). Hiçbir sır HTTP üzerinden gönderilmez.
// Ayrıntılar: docs/LOCAL-PROTOCOL.md

const http = require("node:http");
const { normalizeIp } = require("./webrtc-session");

// SDP'ler JSON içinde taşınır (tipik 1-6 KB).
const MAX_BODY_BYTES = 32 * 1024;

class ApiError extends Error {
  constructor(code, status, message, details) {
    super(message);
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

function createRateLimiter({ ratePerSec, burst, maxKeys = 256, now }) {
  const buckets = new Map();
  return function take(key) {
    const t = now();
    let bucket = buckets.get(key);
    if (!bucket) {
      if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
      bucket = { tokens: burst, at: t };
      buckets.set(key, bucket);
    }
    bucket.tokens = Math.min(burst, bucket.tokens + ((t - bucket.at) / 1000) * ratePerSec);
    bucket.at = t;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };
}

function createLocalApi({
  resolveHost, // () => { host, source, warning? }
  isHostReady = () => true, // (host) => adres AP arayüzünde mevcut mu
  port,
  session,
  getDeviceInfo,
  getHealth,
  bindRetryMs = 5000,
  logger = console,
  now = () => performance.now(),
  createServer = (handler) => http.createServer(handler),
}) {
  let server = null;
  let listening = false;
  let stopped = true;
  let retryTimer = null;
  let lastError = null;
  let lastReported = null;
  let boundPort = null;
  let host = null;
  let hostSource = null;

  // Aynı hata (aynı adres için) bir kez loglanır; log seli olmaz.
  function report(code, message) {
    lastError = code;
    const key = `${code}@${host}`;
    if (lastReported === key) return;
    lastReported = key;
    logger.error(`[Yerel API] ${message} ${bindRetryMs / 1000} sn aralıklarla yeniden denenecek.`);
  }

  const generalLimit = createRateLimiter({ ratePerSec: 20, burst: 40, now });
  // challenge / start / answer: kaba kuvvet ve gereksiz yükü sınırla.
  const authLimit = createRateLimiter({ ratePerSec: 10 / 60, burst: 10, now });

  const routes = {
    "GET /api/device/info": { handler: () => getDeviceInfo() },
    "GET /api/device/health": { handler: () => getHealth() },
    // Eş kimliği: istemci IP'si (LOCAL imza bağlamı).
    "POST /api/session/challenge": { limit: "auth", handler: ({ ip }) => session.createChallenge({ kind: "local", ip }) },
    "POST /api/session/start": { limit: "auth", handler: ({ ip, body }) => session.startSession(body, { kind: "local", ip }) },
    "POST /api/session/answer": { limit: "auth", handler: ({ ip, body }) => session.acceptAnswer(body, { kind: "local", ip }) },
  };

  // ------------------------------------------------------------------ yardımcılar

  function send(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
  }

  function sendError(res, error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    const code = error?.code && typeof error.code === "string" ? error.code : "INTERNAL";
    const message = status === 500 && code === "INTERNAL" ? "Sunucu hatası." : error.message;
    if (status >= 500 && code === "INTERNAL") {
      logger.error("[Yerel API] Hata:", error?.message ?? error);
    }
    send(res, status, {
      error: { code, message, ...(error?.details ? { details: error.details } : {}) },
    });
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let failed = false;
      req.on("data", (chunk) => {
        if (failed) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          failed = true;
          reject(new ApiError("PAYLOAD_TOO_LARGE", 413, `İstek gövdesi en fazla ${MAX_BODY_BYTES} bayt olabilir.`));
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (!failed) resolve(Buffer.concat(chunks));
      });
      req.on("error", (error) => {
        if (!failed) reject(error);
      });
    });
  }

  function parseJson(raw) {
    if (raw.length === 0) return {};
    try {
      return JSON.parse(raw.toString("utf8"));
    } catch {
      throw new ApiError("BAD_JSON", 400, "İstek gövdesi geçerli JSON değil.");
    }
  }

  async function handle(req, res) {
    const ip = normalizeIp(req.socket.remoteAddress);
    let path;
    try {
      path = new URL(req.url, "http://local").pathname;
    } catch {
      throw new ApiError("NOT_FOUND", 404, "Bulunamadı.");
    }

    const route = routes[`${req.method} ${path}`];
    if (!route) {
      const known = Object.keys(routes).some((key) => key.endsWith(` ${path}`));
      throw known
        ? new ApiError("METHOD_NOT_ALLOWED", 405, "Bu metot desteklenmiyor.")
        : new ApiError("NOT_FOUND", 404, "Bulunamadı.");
    }

    if (!generalLimit(ip) || (route.limit === "auth" && !authLimit(ip))) {
      throw new ApiError("RATE_LIMITED", 429, "Çok fazla istek. Biraz sonra tekrar deneyin.");
    }

    const body = parseJson(await readBody(req));
    send(res, 200, (await route.handler({ ip, body })) ?? { ok: true });
  }

  // ------------------------------------------------------------------ dinleme

  function scheduleRetry() {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(listen, bindRetryMs);
    retryTimer.unref?.();
  }

  function listen() {
    retryTimer = null;
    if (stopped) return;

    // Merkezi yapılandırma her denemede yeniden okunur.
    const resolved = resolveHost();
    host = resolved.host;
    hostSource = resolved.source;
    if (resolved.warning && lastReported !== `warn:${resolved.warning}`) {
      lastReported = `warn:${resolved.warning}`;
      logger.error(`[Yerel API] ${resolved.warning} Kullanılan: ${host} (${hostSource}).`);
    }
    if (!isHostReady(host)) {
      report("AP_ADDRESS_NOT_READY", `${host} AP arayüzünde henüz yok (kaynak: ${hostSource}).`);
      scheduleRetry();
      return;
    }

    const s = createServer((req, res) => {
      handle(req, res).catch((error) => {
        if (!res.headersSent) sendError(res, error);
        else res.destroy();
      });
    });
    s.requestTimeout = 10_000;
    s.headersTimeout = 5000;
    s.keepAliveTimeout = 5000;
    s.maxHeadersCount = 50;
    s.maxConnections = 64;
    server = s;

    s.on("error", (error) => {
      listening = false;
      try {
        s.close();
      } catch {
        // önemli değil
      }
      if (server === s) server = null;
      if (stopped) return;
      report(error.code ?? error.message, `${host}:${port} dinlenemiyor (${error.code ?? error.message}).`);
      scheduleRetry();
    });

    s.listen(port, host, () => {
      listening = true;
      lastError = null;
      lastReported = null;
      boundPort = s.address().port;
      logger.log(`[Yerel API] Hazır: http://${host}:${boundPort} (adres kaynağı: ${hostSource})`);
    });
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    listen();
  }

  function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    retryTimer = null;
    const s = server;
    server = null;
    listening = false;
    if (!s) return Promise.resolve();
    return new Promise((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections?.();
    });
  }

  function status() {
    return { listening, host, hostSource, port: boundPort ?? port, error: listening ? null : lastError };
  }

  return { start, stop, status, ApiError };
}

module.exports = { createLocalApi, ApiError, createRateLimiter, MAX_BODY_BYTES };

// Yerel HTTP API (node:http, ek bağımlılık yok).
//
// Varsayılan: http://192.168.1.1:8080 — yalnızca AP adresinde dinler.
// Endpoint'ler ve imza biçimi: docs/LOCAL-PROTOCOL.md
//
// Kimlik doğrulama:
// - Herkese açık: cihaz bilgisi, sağlık, mod/kamera/servo durumu, challenge.
// - /api/session/start: eşleştirme anahtarıyla üretilmiş HMAC kanıtı.
// - Diğer tüm yazma işlemleri ve SDP: oturum anahtarıyla imzalı istek
//   (X-Rascal-Session, X-Rascal-Seq, X-Rascal-Signature). Hiçbir sır HTTP
//   üzerinden gönderilmez.

const http = require("node:http");
const protocol = require("./protocol");
const { normalizeIp } = require("./session.service");

const MAX_BODY_BYTES = 4096;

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
  host,
  port,
  sessions,
  connection,
  servo,
  localCamera,
  getDeviceInfo,
  getHealth,
  videoRtpPort,
  udpPort,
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
  let boundPort = null;

  const generalLimit = createRateLimiter({ ratePerSec: 20, burst: 40, now });
  // challenge + session/start: kaba kuvvet ve gereksiz yükü sınırla.
  const authLimit = createRateLimiter({ ratePerSec: 10 / 60, burst: 10, now });

  // ------------------------------------------------------------------ rotalar

  const routes = {
    "GET /api/device/info": { auth: "none", handler: () => getDeviceInfo() },
    "GET /api/device/health": { auth: "none", handler: () => getHealth() },

    "POST /api/session/challenge": {
      auth: "none",
      limit: "auth",
      handler: ({ ip }) => sessions.createChallenge(ip),
    },
    "POST /api/session/start": {
      auth: "none",
      limit: "auth",
      handler: ({ ip, body }) => ({
        ...sessions.startSession(body, ip),
        udp: { port: udpPort },
        video: { defaultPort: videoRtpPort },
        mode: connection.getMode(),
      }),
    },
    "POST /api/session/heartbeat": {
      auth: "session",
      handler: ({ session }) => ({ ...sessions.heartbeat(session), mode: connection.getMode() }),
    },
    "POST /api/session/stop": {
      auth: "session",
      handler: ({ session }) => {
        sessions.stopSession(session, "istemci kapattı");
        return { ok: true };
      },
    },

    "GET /api/connection/mode": { auth: "none", handler: () => connection.status() },
    "PUT /api/connection/mode": {
      auth: "session",
      handler: async ({ body }) => {
        const mode = typeof body?.mode === "string" ? body.mode.toUpperCase() : null;
        if (mode !== "LOCAL" && mode !== "REMOTE") {
          throw new ApiError("BAD_REQUEST", 400, "mode REMOTE veya LOCAL olmalı.");
        }
        const result = await connection.setMode(mode, { reason: "yerel istemci" });
        return { ...connection.status(), changed: result.changed, camera: result.camera };
      },
    },

    "POST /api/camera/start": {
      auth: "session",
      handler: async ({ session, body, localAddress }) => {
        const rtpPort = body?.port ?? videoRtpPort;
        if (!Number.isInteger(rtpPort) || rtpPort < 1024 || rtpPort > 65535) {
          throw new ApiError("BAD_REQUEST", 400, "port 1024-65535 arasında tam sayı olmalı.");
        }
        // Hedef IP her zaman doğrulanmış oturumun IP'sidir; istemci başka bir
        // adres belirtemez.
        const camera = await connection.startLocalCamera({ host: session.ip, port: rtpPort });
        session.videoPort = rtpPort;
        return {
          camera,
          sdp: localCamera.getSdp({ deviceIp: deviceIp(localAddress), clientIp: session.ip, port: rtpPort }),
        };
      },
    },
    "POST /api/camera/stop": {
      auth: "session",
      handler: async () => ({ camera: await connection.stopLocalCamera() }),
    },
    "GET /api/camera/status": { auth: "none", handler: () => connection.cameraSummary() },
    "PUT /api/camera/settings": {
      auth: "session",
      handler: async ({ body }) => ({ camera: await connection.updateCameraSettings(body ?? {}) }),
    },
    "GET /api/camera/sdp": {
      auth: "session",
      handler: ({ session, localAddress }) => ({
        contentType: "application/sdp",
        raw: localCamera.getSdp({
          deviceIp: deviceIp(localAddress),
          clientIp: session.ip,
          port: session.videoPort ?? videoRtpPort,
        }),
      }),
    },

    "GET /api/servo/status": {
      auth: "none",
      handler: () => ({ ...servo.getStatus(), mode: connection.getMode() }),
    },
  };

  function deviceIp(localAddress) {
    if (host && host !== "0.0.0.0" && host !== "::") return host;
    return normalizeIp(localAddress) || "0.0.0.0";
  }

  // ------------------------------------------------------------------ yardımcılar

  function send(res, status, payload, contentType = "application/json; charset=utf-8") {
    const body = contentType.startsWith("application/json") ? JSON.stringify(payload) : String(payload);
    res.writeHead(status, {
      "Content-Type": contentType,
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

    const raw = await readBody(req);
    const ctx = { req, ip, path, localAddress: req.socket.localAddress, session: null, body: null };

    if (route.auth === "session") {
      ctx.session = sessions.verifyHttp({
        sessionId: req.headers["x-rascal-session"],
        seq: req.headers["x-rascal-seq"],
        signature: req.headers["x-rascal-signature"],
        method: req.method,
        path,
        bodySha256: protocol.sha256Hex(raw),
        ip,
      });
    }

    ctx.body = parseJson(raw);
    const result = await route.handler(ctx);

    if (result && result.raw !== undefined) {
      send(res, 200, result.raw, result.contentType);
    } else {
      send(res, 200, result ?? { ok: true });
    }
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
      const first = lastError !== error.code;
      lastError = error.code ?? error.message;
      listening = false;
      try {
        s.close();
      } catch {
        // önemli değil
      }
      if (server === s) server = null;
      if (stopped) return;
      if (first) {
        logger.error(
          `[Yerel API] ${host}:${port} dinlenemiyor (${error.code ?? error.message}). ` +
            `${bindRetryMs / 1000} sn aralıklarla yeniden denenecek.`,
        );
      }
      scheduleRetry();
    });

    s.listen(port, host, () => {
      listening = true;
      lastError = null;
      boundPort = s.address().port;
      logger.log(`[Yerel API] Hazır: http://${host}:${boundPort}`);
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
    return { listening, host, port: boundPort ?? port, error: listening ? null : lastError };
  }

  return { start, stop, status, ApiError };
}

module.exports = { createLocalApi, ApiError, createRateLimiter, MAX_BODY_BYTES };

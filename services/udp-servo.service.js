// LOCAL mod UDP servo dinleyicisi (node:dgram).
//
// Paket biçimi (docs/LOCAL-PROTOCOL.md):
//   {"v":1,"t":"move","sid":"<32 hex>","seq":42,"x":90,"y":110,"mac":"<64 hex>"}
//   {"v":1,"t":"hb","sid":"<32 hex>","seq":43,"mac":"<64 hex>"}
//
// - Her geçerli paket hedef açıyı hemen günceller (latest-value-wins); kuyruk yok.
// - Tekrarlanan / sırası geçmiş (seq <= son seq) paketler uygulanmaz.
// - Yanıt / ACK / yeniden gönderim yok: kayıp paketin yerini bir sonraki alır.
// - Hareketler tek tek loglanmaz; reddedilen paketler periyodik özetlenir.
// - AP adresi henüz yoksa (EADDRNOTAVAIL) çökmez, aralıklarla yeniden dener.

const dgram = require("node:dgram");

const MAX_PACKET_BYTES = 512;
const ALLOWED_KEYS = new Set(["v", "t", "sid", "seq", "x", "y", "mac"]);

function isAngle(value) {
  return Number.isInteger(value) && value >= 0 && value <= 180;
}

// Saf doğrulama: JSON + alan kontrolleri. Kimlik doğrulama burada yapılmaz.
function parsePacket(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, reason: "EMPTY" };
  }
  if (buffer.length > MAX_PACKET_BYTES) {
    return { ok: false, reason: "TOO_LARGE" };
  }

  let data;
  try {
    data = JSON.parse(buffer.toString("utf8"));
  } catch {
    return { ok: false, reason: "BAD_JSON" };
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, reason: "BAD_FORMAT" };
  }
  for (const key of Object.keys(data)) {
    if (!ALLOWED_KEYS.has(key)) return { ok: false, reason: "BAD_FORMAT" };
  }
  if (data.v !== 1) return { ok: false, reason: "BAD_VERSION" };

  const t = data.t ?? "move";
  if (t !== "move" && t !== "hb") return { ok: false, reason: "BAD_FORMAT" };
  if (typeof data.sid !== "string" || !/^[0-9a-f]{32}$/.test(data.sid)) {
    return { ok: false, reason: "BAD_FORMAT" };
  }
  if (!Number.isSafeInteger(data.seq) || data.seq < 1) {
    return { ok: false, reason: "BAD_SEQ" };
  }
  if (typeof data.mac !== "string" || !/^[0-9a-f]{64}$/.test(data.mac)) {
    return { ok: false, reason: "BAD_FORMAT" };
  }

  if (t === "move") {
    if (data.x === undefined || data.y === undefined) {
      return { ok: false, reason: "MISSING_ANGLE" };
    }
    if (!isAngle(data.x) || !isAngle(data.y)) {
      return { ok: false, reason: "BAD_ANGLE" };
    }
  } else if (data.x !== undefined || data.y !== undefined) {
    return { ok: false, reason: "BAD_FORMAT" };
  }

  return {
    ok: true,
    packet: { t, sid: data.sid, seq: data.seq, x: data.x, y: data.y, mac: data.mac },
  };
}

function createUdpServoServer({
  host,
  port,
  sessions,
  servo,
  getMode,
  maxPacketsPerSec = 100,
  bindRetryMs = 5000,
  logger = console,
  createSocket = (options) => dgram.createSocket(options),
  now = () => performance.now(),
  summaryIntervalMs = 10_000,
}) {
  let socket = null;
  let listening = false;
  let stopped = true;
  let retryTimer = null;
  let lastBindError = null;
  let summaryTimer = null;
  let boundPort = null;

  // Token bucket: tek oturumun paket hızı (sel saldırısı / hatalı istemci).
  let tokens = maxPacketsPerSec;
  let refillAt = now();

  const stats = { received: 0, applied: 0, heartbeats: 0, rejected: {} };
  let pendingRejects = {};

  function reject(reason) {
    stats.rejected[reason] = (stats.rejected[reason] ?? 0) + 1;
    pendingRejects[reason] = (pendingRejects[reason] ?? 0) + 1;
    return { ok: false, reason };
  }

  function takeToken() {
    const t = now();
    tokens = Math.min(maxPacketsPerSec, tokens + ((t - refillAt) / 1000) * maxPacketsPerSec);
    refillAt = t;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  }

  // Testlerden de doğrudan çağrılır.
  function handleMessage(buffer, rinfo) {
    stats.received++;

    if (buffer.length > MAX_PACKET_BYTES) return reject("TOO_LARGE");
    if (getMode() !== "LOCAL") return reject("MODE_NOT_LOCAL");

    // Oturum ve kaynak IP kontrolü JSON ayrıştırmadan önce (ucuz).
    const session = sessions.getActive();
    if (!session) return reject("NO_SESSION");
    if (rinfo.address !== session.ip && rinfo.address !== `::ffff:${session.ip}`) {
      return reject("WRONG_SOURCE");
    }
    if (!takeToken()) return reject("RATE_LIMITED");

    const parsed = parsePacket(buffer);
    if (!parsed.ok) return reject(parsed.reason);

    const verified = sessions.verifyUdp(parsed.packet, rinfo.address, rinfo.port);
    if (!verified.ok) return reject(verified.reason);

    if (parsed.packet.t === "hb") {
      stats.heartbeats++;
      return { ok: true, type: "hb" };
    }

    const result = servo.applyAngles(
      { x: parsed.packet.x, y: parsed.packet.y },
      "udp",
      { log: false },
    );
    if (!result.ok) return reject(result.reason);

    stats.applied++;
    return { ok: true, type: "move", changed: result.changed };
  }

  function logSummary() {
    const entries = Object.entries(pendingRejects);
    if (entries.length === 0) return;
    pendingRejects = {};
    logger.error(
      `[Yerel] UDP: reddedilen paketler (son ${summaryIntervalMs / 1000} sn): ` +
        entries.map(([reason, count]) => `${reason}=${count}`).join(", "),
    );
  }

  function scheduleRetry() {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(bind, bindRetryMs);
    retryTimer.unref?.();
  }

  function bind() {
    retryTimer = null;
    if (stopped) return;

    const s = createSocket({ type: "udp4", reuseAddr: false });
    socket = s;

    s.on("message", (buffer, rinfo) => {
      try {
        handleMessage(buffer, rinfo);
      } catch (error) {
        reject("INTERNAL");
        logger.error("[Yerel] UDP paket işleme hatası:", error.message);
      }
    });

    s.on("error", (error) => {
      const firstFailure = lastBindError !== error.code;
      lastBindError = error.code ?? error.message;
      listening = false;
      try {
        s.close();
      } catch {
        // zaten kapalı olabilir
      }
      if (socket === s) socket = null;
      if (stopped) return;

      if (firstFailure) {
        logger.error(
          `[Yerel] UDP ${host}:${port} dinlenemiyor (${error.code ?? error.message}). ` +
            `${bindRetryMs / 1000} sn aralıklarla yeniden denenecek.`,
        );
      }
      scheduleRetry();
    });

    s.on("listening", () => {
      listening = true;
      lastBindError = null;
      boundPort = s.address().port;
      logger.log(`[Yerel] UDP servo dinleyicisi hazır: ${host}:${boundPort}`);
    });

    try {
      s.bind(port, host);
    } catch (error) {
      s.emit("error", error);
    }
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    bind();
    summaryTimer = setInterval(logSummary, summaryIntervalMs);
    summaryTimer.unref?.();
  }

  function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    retryTimer = null;
    clearInterval(summaryTimer);
    summaryTimer = null;
    const s = socket;
    socket = null;
    listening = false;
    if (!s) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        s.close(resolve);
      } catch {
        resolve();
      }
    });
  }

  function status() {
    return {
      listening,
      host,
      port: boundPort ?? port,
      error: listening ? null : lastBindError,
      maxPacketsPerSec,
      stats: { ...stats, rejected: { ...stats.rejected } },
    };
  }

  return { start, stop, status, handleMessage };
}

module.exports = { createUdpServoServer, parsePacket, MAX_PACKET_BYTES };

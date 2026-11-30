// Çalışma modu ve kamera kaynağı yönetimi.
//
// REMOTE        : servo <- SignalR,             kamera -> VDO.Ninja (camera.js alt süreci)
// LOCAL         : servo <- WebRTC DataChannel,  kamera -> cihazın WebRTC'si (HTTP signaling)
// REMOTE_WEBRTC : servo <- WebRTC DataChannel,  kamera -> cihazın WebRTC'si (WebRtcHub signaling)
//
// LOCAL ve REMOTE_WEBRTC yalnızca bir oturum açıkken kullanılır; aynı kamera
// servisini (local-camera.js) paylaşır. VDO.Ninja ile asla aynı anda açık olmaz.
//
// Servo kaynağı mod değiştiği anda değişir; iki kaynak aynı anda servoyu
// süremez. Kamera geçişi sıralıdır: önce mevcut yayın durdurulur, kameranın
// serbest kaldığı doğrulanır, sonra diğer yöntem başlatılır. Tüm mod ve
// kamera işlemleri tek bir kuyruktan geçer (eşzamanlı geçiş olmaz).

const { waitForDeviceRelease } = require("./device-resource");

const SERVO_SOURCE = { REMOTE: "signalr", LOCAL: "webrtc", REMOTE_WEBRTC: "webrtc" };

class ConnectionError extends Error {
  constructor(code, status, message, details) {
    super(message);
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

function createConnectionManager({
  initialMode = "REMOTE",
  defaultMode = "REMOTE",
  servo,
  localCamera,
  remoteCamera,
  cameraDevice,
  logger = console,
  waitRelease = (device) => waitForDeviceRelease(device, { timeoutMs: 3000 }),
}) {
  let mode = initialMode;
  let lastRelease = null;
  let changedAt = new Date().toISOString();
  let queue = Promise.resolve();
  let closed = false;

  function serialize(fn) {
    const result = queue.then(fn, fn);
    queue = result.catch(() => {});
    return result;
  }

  async function verifyRelease() {
    if (!cameraDevice || cameraDevice === "testsrc") {
      lastRelease = { released: true, verified: false, holders: [] };
      return lastRelease;
    }
    lastRelease = await waitRelease(cameraDevice);
    if (lastRelease.released === false) {
      logger.error(
        `[Mod] ${cameraDevice} hâlâ kullanımda: ` +
          lastRelease.holders.map((h) => `${h.name ?? "?"} (pid ${h.pid})`).join(", ") +
          ". Bu süreçler sonlandırılmadı.",
      );
    }
    return lastRelease;
  }

  function init() {
    servo.setActiveSource(SERVO_SOURCE[mode]);
    if (mode === "REMOTE") remoteCamera.start();
    logger.log(`[Mod] Başlangıç modu: ${mode}`);
  }

  function setMode(next, { reason = "istemci isteği" } = {}) {
    if (!SERVO_SOURCE[next]) {
      return Promise.reject(new ConnectionError("BAD_REQUEST", 400, "mode REMOTE, LOCAL veya REMOTE_WEBRTC olmalı."));
    }

    return serialize(async () => {
      if (closed) throw new ConnectionError("SHUTTING_DOWN", 503, "Uygulama kapanıyor.");
      if (next === mode) {
        return { mode, changed: false, camera: cameraSummary() };
      }

      const previous = mode;
      // Servo kaynağı hemen değişir: eski kaynağın komutları artık uygulanmaz.
      mode = next;
      changedAt = new Date().toISOString();
      servo.setActiveSource(SERVO_SOURCE[next]);
      logger.log(`[Mod] ${previous} -> ${next} (${reason})`);

      if (next !== "REMOTE") {
        // Cihazın kendi WebRTC yayını: önce VDO.Ninja kamerayı bırakmalı.
        if (previous === "REMOTE") {
          await remoteCamera.stop();
          await verifyRelease();
        }
      } else {
        await localCamera.stop();
        await verifyRelease();
        if (!closed) remoteCamera.start();
      }

      return { mode, changed: true, camera: cameraSummary() };
    });
  }

  function cameraSummary() {
    const local = localCamera.status();
    const remote = remoteCamera.status();
    let activeTransport = "NONE";
    if (mode === "LOCAL" && local.streaming) activeTransport = "WEBRTC_LOCAL";
    else if (mode === "REMOTE_WEBRTC" && local.streaming) activeTransport = "WEBRTC_REMOTE";
    else if (mode === "REMOTE" && remote.enabled) activeTransport = remote.transport;

    return {
      activeTransport,
      local,
      remote,
      lastRelease,
    };
  }

  function status() {
    return {
      mode,
      defaultMode,
      servoSource: SERVO_SOURCE[mode],
      changedAt,
    };
  }

  async function shutdown() {
    closed = true;
    await Promise.allSettled([localCamera.shutdown(), remoteCamera.stop()]);
  }

  return {
    init,
    getMode: () => mode,
    setMode,
    cameraSummary,
    status,
    shutdown,
  };
}

module.exports = { createConnectionManager, ConnectionError, SERVO_SOURCE };

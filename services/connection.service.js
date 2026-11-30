// Çalışma modu (REMOTE / LOCAL) ve kamera kaynağı yönetimi.
//
// REMOTE: servo <- SignalR, kamera -> VDO.Ninja (camera.js alt süreci)
// LOCAL : servo <- UDP,     kamera -> RTP/UDP (FFmpeg, camera.service.js)
//
// Servo kaynağı mod değiştiği anda değişir; iki kaynak aynı anda servoyu
// süremez. Kamera geçişi sıralıdır: önce mevcut yayın durdurulur, kameranın
// serbest kaldığı doğrulanır, sonra diğer yöntem başlatılır. Tüm mod ve
// kamera işlemleri tek bir kuyruktan geçer (eşzamanlı geçiş olmaz).

const { waitForDeviceRelease } = require("./device-resource");

const SERVO_SOURCE = { REMOTE: "signalr", LOCAL: "udp" };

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
      return Promise.reject(new ConnectionError("BAD_REQUEST", 400, "mode REMOTE veya LOCAL olmalı."));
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

      if (next === "LOCAL") {
        await remoteCamera.stop();
        await verifyRelease();
      } else {
        await localCamera.stop();
        await verifyRelease();
        if (!closed) remoteCamera.start();
      }

      return { mode, changed: true, camera: cameraSummary() };
    });
  }

  function startLocalCamera(target) {
    return serialize(async () => {
      if (mode !== "LOCAL") {
        throw new ConnectionError("MODE_NOT_LOCAL", 409, "Yerel kamera yalnızca LOCAL modda başlatılabilir.");
      }
      if (remoteCamera.isActive()) {
        // Normalde olmaz (LOCAL'e geçerken durduruldu); yine de güvence.
        await remoteCamera.stop();
        await verifyRelease();
      }
      return localCamera.start(target);
    });
  }

  function stopLocalCamera() {
    return serialize(() => localCamera.stop());
  }

  function updateCameraSettings(settings) {
    return serialize(() => localCamera.updateSettings(settings));
  }

  function cameraSummary() {
    const local = localCamera.status();
    const remote = remoteCamera.status();
    let activeTransport = "NONE";
    if (mode === "LOCAL" && local.streaming) activeTransport = local.transport;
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
    startLocalCamera,
    stopLocalCamera,
    updateCameraSettings,
    cameraSummary,
    status,
    shutdown,
  };
}

module.exports = { createConnectionManager, ConnectionError, SERVO_SOURCE };

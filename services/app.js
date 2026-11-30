// Uygulamanın bileşenlerini bir araya getirir. server.js giriş noktasıdır ve
// yalnızca createApp().start() çağırır. Testler donanım bağımlılıklarını
// (PWM, SignalR, FFmpeg, VDO.Ninja alt süreci) buradan sahteleriyle değiştirir.

const { createServoController, createSysfsPwm } = require("./servo.service");
const { createSignalRClient } = require("./signalr.service");
const { createSessionManager } = require("./session.service");
const { createUdpServoServer } = require("./udp-servo.service");
const { createLocalCamera } = require("./camera.service");
const { createRemoteCamera } = require("./remote-camera.service");
const { createConnectionManager } = require("./connection.service");
const { createLocalApi } = require("./local-api.service");
const protocol = require("./protocol");

const pkg = require("../package.json");

function createApp(config, overrides = {}) {
  const logger = overrides.logger ?? console;

  const servo =
    overrides.servo ??
    createServoController({
      pwm: overrides.pwm ?? createSysfsPwm({ chip: config.servo.chip }),
      config: config.servo,
      logger,
      initialSource: config.connection.defaultMode === "LOCAL" ? "udp" : "signalr",
    });

  // SignalR LOCAL modda bağlı kalır (durum raporu için) ama hareketleri
  // uygulanmaz. Bunu servo.applyAngles kaynak kontrolü sağlar.
  let ignoredSignalRLogged = false;
  const signalr =
    overrides.signalr ??
    createSignalRClient({
      ...config.signalr,
      logger,
      signalR: overrides.signalRModule,
      onAngles: (data) => {
        const result = servo.applyAngles(data, "signalr");
        if (result.reason === "INACTIVE_SOURCE") {
          if (!ignoredSignalRLogged) {
            ignoredSignalRLogged = true;
            logger.log("[Mod] LOCAL modda SignalR hareketleri uygulanmıyor.");
          }
        } else {
          ignoredSignalRLogged = false;
        }
      },
    });

  const localCamera =
    overrides.localCamera ??
    createLocalCamera({
      settings: config.camera.local,
      device: config.camera.device,
      ffmpegPath: config.camera.ffmpegPath,
      logger,
      ...(overrides.localCameraOptions ?? {}),
    });

  const remoteCamera = overrides.remoteCamera ?? createRemoteCamera({ logger });

  const connection = createConnectionManager({
    initialMode: config.connection.defaultMode,
    defaultMode: config.connection.defaultMode,
    servo,
    localCamera,
    remoteCamera,
    cameraDevice: config.camera.device,
    logger,
    ...(overrides.waitRelease ? { waitRelease: overrides.waitRelease } : {}),
  });

  const sessions = createSessionManager({
    pairingKey: config.local.pairingKey,
    deviceId: config.device.id,
    heartbeatTimeoutMs: config.local.heartbeatTimeoutMs,
    logger,
    ...(overrides.sessionOptions ?? {}),
  });

  const udp = createUdpServoServer({
    host: config.local.udpHost,
    port: config.local.udpPort,
    sessions,
    servo,
    getMode: () => connection.getMode(),
    maxPacketsPerSec: config.local.udpMaxPacketsPerSec,
    bindRetryMs: config.local.bindRetryMs,
    logger,
  });

  // Oturum bittiğinde: servo son pozisyonda kalır, yerel kamera durur ve
  // (ayarlıysa) varsayılan moda dönülür.
  let stopping = false;
  sessions.onSessionEnded(() => {
    if (stopping) return;
    connection
      .stopLocalCamera()
      .catch((error) => logger.error("[Yerel] Kamera durdurulamadı:", error.message))
      .then(() => {
        if (
          config.connection.revertOnSessionEnd &&
          connection.getMode() !== config.connection.defaultMode &&
          !sessions.getActive()
        ) {
          return connection.setMode(config.connection.defaultMode, { reason: "yerel oturum sona erdi" });
        }
        return null;
      })
      .catch((error) => logger.error("[Mod] Varsayılan moda dönülemedi:", error.message));
  });

  function getDeviceInfo() {
    return {
      deviceId: config.device.id,
      deviceName: config.device.name,
      firmwareVersion: pkg.version,
      protocol: { id: protocol.PROTOCOL_ID, version: protocol.PROTOCOL_VERSION },
      connectionMode: connection.getMode(),
      defaultConnectionMode: config.connection.defaultMode,
      signalr: signalr.status(),
      localUdp: udp.status(),
      localApi: api.status(),
      camera: connection.cameraSummary(),
      session: sessions.publicStatus(),
      ports: {
        http: config.local.apiPort,
        servoUdp: config.local.udpPort,
        videoRtp: config.local.videoRtpPort,
      },
      supportedModes: ["REMOTE", "LOCAL"],
      supportedTransports: {
        REMOTE: { servo: "SIGNALR", video: "WEBRTC_VDO_NINJA" },
        LOCAL: { servo: "UDP_JSON_HMAC", video: "RTP_H264_UDP" },
      },
    };
  }

  async function getHealth() {
    const caps = await localCamera.detectCapabilities();
    const servoStatus = servo.getStatus();
    return {
      status: servoStatus.ready ? "ok" : "degraded",
      uptimeSec: Math.round(process.uptime()),
      connectionMode: connection.getMode(),
      servo: { ready: servoStatus.ready, activeSource: servoStatus.activeSource },
      signalr: signalr.status(),
      localApi: api.status(),
      localUdp: { listening: udp.status().listening, error: udp.status().error },
      ffmpeg: {
        available: caps.ffmpegAvailable,
        version: caps.version,
        h264Encoders: caps.encoders,
        error: caps.error,
      },
      pairingConfigured: Boolean(config.local.pairingKey),
    };
  }

  const api = createLocalApi({
    host: config.local.apiHost,
    port: config.local.apiPort,
    sessions,
    connection,
    servo,
    localCamera,
    getDeviceInfo,
    getHealth,
    videoRtpPort: config.local.videoRtpPort,
    udpPort: config.local.udpPort,
    bindRetryMs: config.local.bindRetryMs,
    logger,
  });

  async function start() {
    // Servo (donanım PWM) önceki gibi ilk iş hazırlanır; hata varsa çağıran
    // (server.js) uygulamayı kapatır — davranış değişmedi.
    await servo.init();

    if (config.local.enabled) {
      if (config.local.pairingKeyError) {
        logger.error(`[Yerel] ${config.local.pairingKeyError} Yerel kontrol oturumu açılamaz.`);
      }
      await localCamera.cleanupStale?.();
    }

    connection.init();
    signalr.start();

    if (config.local.enabled) {
      api.start();
      udp.start();
    } else {
      logger.log("[Yerel] LOCAL_ENABLED=false: yerel API ve UDP kapalı.");
    }
  }

  async function stop() {
    stopping = true;
    sessions.shutdown();
    await Promise.allSettled([api.stop(), udp.stop(), connection.shutdown(), signalr.stop()]);
    servo.shutdown();
  }

  return {
    start,
    stop,
    servo,
    signalr,
    sessions,
    udp,
    api,
    connection,
    localCamera,
    remoteCamera,
    getDeviceInfo,
    getHealth,
  };
}

module.exports = { createApp };

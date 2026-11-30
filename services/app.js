// Uygulamanın bileşenlerini bir araya getirir. server.js giriş noktasıdır ve
// yalnızca createApp().start() çağırır. Testler donanım bağımlılıklarını
// (PWM, SignalR, FFmpeg, VDO.Ninja alt süreci) buradan sahteleriyle değiştirir.
//
// REMOTE        : servo <- SignalR, kamera -> VDO.Ninja (camera.js, değişmedi)
// LOCAL         : servo + kamera -> cihazın WebRTC bağlantısı (werift), signaling yerel HTTP API
// REMOTE_WEBRTC : aynı WebRTC bağlantısı, signaling SignalR WebRtcHub, STUN/TURN
//                 (REMOTE_WEBRTC_ENABLED=true ile; oturum yokken REMOTE sürer)

const { createServoController, createSysfsPwm } = require("./servo.service");
const { createSignalRClient } = require("./signalr.service");
const { createLocalCamera } = require("./local-camera");
const { createWebrtcSession } = require("./webrtc-session");
const { createWebrtcHub } = require("./webrtc-hub.service");
const { createRemoteCamera } = require("./remote-camera.service");
const { createConnectionManager } = require("./connection.service");
const { createLocalApi } = require("./local-api.service");
const protocol = require("./protocol");

const pkg = require("../package.json");

function createApp(config, overrides = {}) {
  const logger = overrides.logger ?? console;
  const defaultMode = config.connection.defaultMode;

  const servo =
    overrides.servo ??
    createServoController({
      pwm: overrides.pwm ?? createSysfsPwm({ chip: config.servo.chip }),
      config: config.servo,
      logger,
      initialSource: defaultMode === "LOCAL" ? "webrtc" : "signalr",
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
            logger.log("[Mod] WebRTC oturumu (LOCAL / REMOTE_WEBRTC) açıkken SignalR hareketleri uygulanmıyor.");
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
    initialMode: defaultMode,
    defaultMode,
    servo,
    localCamera,
    remoteCamera,
    cameraDevice: config.camera.device,
    logger,
    ...(overrides.waitRelease ? { waitRelease: overrides.waitRelease } : {}),
  });

  let stopping = false;
  const apiHost = config.local.apiHost;
  const remoteWebrtc = config.remoteWebrtc ?? { enabled: false };
  const SESSION_MODE = { local: "LOCAL", remote: "REMOTE_WEBRTC" };
  const session = createWebrtcSession({
    pairingKey: config.local.pairingKey,
    deviceId: config.device.id,
    camera: localCamera,
    heartbeatTimeoutMs: config.local.heartbeatTimeoutMs,
    logger,
    // Oturum açıkken servo yalnızca DataChannel'dan; bitince servo son konumunda
    // kalır, varsayılan moda (REMOTE: SignalR + VDO.Ninja) dönülür.
    onBegin: (s) => connection.setMode(SESSION_MODE[s.kind], { reason: `${s.kind === "local" ? "yerel" : "uzak"} WebRTC oturumu` }),
    onEnd: (reason, s, code) => {
      hub?.notifySessionEnded(s, reason, code);
      return stopping ? null : connection.setMode(defaultMode, { reason: "WebRTC oturumu sona erdi" });
    },
    onMove: (angles) => servo.applyAngles(angles, "webrtc", { log: false }),
    local: {
      iceOptions: {
        // WebRTC yalnızca AP arayüzünden (yerel API ile aynı adres) aday üretir.
        ...(apiHost && apiHost !== "0.0.0.0" ? { iceInterfaceAddresses: { udp4: apiHost } } : {}),
        ...(config.local.webrtcPortRange ? { icePortRange: config.local.webrtcPortRange } : {}),
      },
    },
    remote: remoteWebrtc.enabled ? { iceServers: remoteWebrtc.iceServers } : null,
    ...(overrides.sessionOptions ?? {}),
  });

  const hub = remoteWebrtc.enabled
    ? createWebrtcHub({
        url: remoteWebrtc.hubUrl,
        username: config.signalr.username,
        password: config.signalr.password,
        deviceId: config.device.id,
        session,
        logger,
        signalR: overrides.signalRModule,
        ...(overrides.hubOptions ?? {}),
      })
    : null;

  function getDeviceInfo() {
    return {
      deviceId: config.device.id,
      deviceName: config.device.name,
      firmwareVersion: pkg.version,
      protocol: { id: protocol.PROTOCOL_ID, version: protocol.PROTOCOL_VERSION },
      transports: {
        REMOTE: { servo: "SIGNALR", video: "WEBRTC_VDO_NINJA" },
        LOCAL: { servo: "WEBRTC_DATACHANNEL", video: "WEBRTC_H264", signaling: "HTTP" },
        ...(hub
          ? { REMOTE_WEBRTC: { servo: "WEBRTC_DATACHANNEL", video: "WEBRTC_H264", signaling: "SIGNALR_WEBRTC_HUB", protocol: protocol.REMOTE_PROTOCOL_ID } }
          : {}),
      },
      connectionMode: connection.getMode(),
      pairingConfigured: Boolean(config.local.pairingKey),
    };
  }

  async function getHealth() {
    const ffmpeg = await localCamera.detectFfmpeg();
    const servoStatus = servo.getStatus();
    return {
      status: servoStatus.ready ? "ok" : "degraded",
      uptimeSec: Math.round(process.uptime()),
      connection: connection.status(),
      servo: { ready: servoStatus.ready, activeSource: servoStatus.activeSource, target: servoStatus.target },
      signalr: signalr.status(),
      remoteWebrtc: hub
        ? { enabled: true, hub: hub.status(), stunServers: remoteWebrtc.iceServers.filter((s) => s.urls.startsWith("stun")).length, turnConfigured: remoteWebrtc.turnConfigured }
        : { enabled: false },
      localApi: api.status(),
      session: session.publicStatus(),
      camera: connection.cameraSummary(),
      ffmpeg,
      pairingConfigured: Boolean(config.local.pairingKey),
    };
  }

  const api = createLocalApi({
    host: apiHost,
    port: config.local.apiPort,
    session,
    getDeviceInfo,
    getHealth,
    bindRetryMs: config.local.bindRetryMs,
    logger,
  });

  async function start() {
    // Servo (donanım PWM) önceki gibi ilk iş hazırlanır; hata varsa çağıran
    // (server.js) uygulamayı kapatır — davranış değişmedi.
    await servo.init();

    if (config.local.enabled) {
      if (config.local.pairingKeyError) {
        logger.error(`[Yerel] ${config.local.pairingKeyError} Yerel bağlantı açılamaz.`);
      }
      await localCamera.cleanupStale?.();
    }

    connection.init();
    signalr.start();
    // Hub bağlantısı arka planda; internet yoksa yeniden dener, LOCAL'i etkilemez.
    hub?.start();

    if (config.local.enabled) api.start();
    else logger.log("[Yerel] LOCAL_ENABLED=false: yerel API kapalı.");
  }

  async function stop() {
    stopping = true;
    await api.stop();
    await hub?.stop();
    await session.shutdown();
    await Promise.allSettled([connection.shutdown(), signalr.stop()]);
    servo.shutdown();
  }

  return {
    start,
    stop,
    servo,
    signalr,
    session,
    hub,
    api,
    connection,
    localCamera,
    remoteCamera,
    getDeviceInfo,
    getHealth,
  };
}

module.exports = { createApp };

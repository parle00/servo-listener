// Uygulamanın bileşenlerini bir araya getirir. server.js giriş noktasıdır ve
// yalnızca createApp().start() çağırır. Testler donanım bağımlılıklarını
// (PWM, SignalR, FFmpeg) buradan sahteleriyle değiştirir.
//
// Tek bağlantı altyapısı: cihazın WebRTC oturumu (werift) — H.264 görüntü +
// "servo" ve "control" DataChannel'ları. Signaling iki yoldan:
//   LOCAL : yerel HTTP API (internetsiz, aynı Wi-Fi)
//   REMOTE: SignalR WebRtcHub (internet; STUN, isteğe bağlı TURN)
// Durum: IDLE (oturum yok, kamera kapalı) | LOCAL | REMOTE. Aynı anda tek oturum.

const { createServoController, createSysfsPwm } = require("./servo.service");
const { createLocalCamera } = require("./local-camera");
const { createWebrtcSession } = require("./webrtc-session");
const { createWebrtcHub } = require("./webrtc-hub.service");
const { createLocalApi } = require("./local-api.service");
const { resolveApiHost, addressOnInterface } = require("./ap-network");
const { findCameraInterface, interfaceAddresses } = require("./camera-source");
const protocol = require("./protocol");

const pkg = require("../package.json");

// Mobil uygulamanın gördüğü connectionMode değerleri değişmedi.
const MOBILE_CONNECTION_MODE = { IDLE: "REMOTE", LOCAL: "LOCAL", REMOTE: "REMOTE_WEBRTC" };

function createApp(config, overrides = {}) {
  const logger = overrides.logger ?? console;

  const servo =
    overrides.servo ??
    createServoController({
      pwm: overrides.pwm ?? createSysfsPwm({ chip: config.servo.chip }),
      config: config.servo,
      logger,
    });

  // Ortak kamera servisi: yalnızca bir oturum açıkken FFmpeg çalışır.
  const localCamera =
    overrides.localCamera ??
    createLocalCamera({
      settings: config.camera.local,
      cameraConfig: config.camera,
      ffmpegPath: config.camera.ffmpegPath,
      logger,
      ...(overrides.localCameraOptions ?? {}),
    });

  // Kamera Wi-Fi adaptörünün o anki adresleri (tanımlıysa; CAMERA_TYPE=usb iken de
  // adaptör bağlı olabilir). REMOTE ICE adaylarından dışlanır.
  const wifi = config.camera.wifi ?? {};
  const cameraNetworkAddresses = () =>
    wifi.mac || wifi.interfaceName
      ? interfaceAddresses(findCameraInterface(wifi, overrides.listInterfaces), overrides.networkInterfaces)
      : [];

  let state = "IDLE";
  let stateChangedAt = new Date().toISOString();
  const setState = (next, reason) => {
    if (next === state) return;
    logger.log(`[Durum] ${state} -> ${next} (${reason})`);
    state = next;
    stateChangedAt = new Date().toISOString();
  };

  const remoteWebrtc = config.remoteWebrtc;
  // Testler: oturum ayarları (ör. REMOTE'ta STUN'suz loopback); kamera dışlama filtresi korunur.
  const { remote: remoteOverrides = {}, ...sessionOverrides } = overrides.sessionOptions ?? {};
  const session = createWebrtcSession({
    pairingKey: config.local.pairingKey,
    deviceId: config.device.id,
    camera: localCamera,
    heartbeatTimeoutMs: config.local.heartbeatTimeoutMs,
    logger,
    onBegin: (s) => setState(s.kind === "local" ? "LOCAL" : "REMOTE", "oturum açılıyor"),
    // Oturum bitti: servo son konumunda kalır, kamera durdu; yeni bağlantı beklenir.
    onEnd: (reason, s, code) => {
      hub.notifySessionEnded(s, reason, code);
      setState("IDLE", reason);
    },
    onMove: (angles) => servo.applyAngles(angles, { log: false }),
    local: {
      // WebRTC yalnızca yerel API'nin bağlandığı AP adresinden aday üretir.
      iceOptions: () => {
        const { host, listening } = api.status();
        return {
          ...(listening && host ? { iceInterfaceAddresses: { udp4: host } } : {}),
          ...(config.local.webrtcPortRange ? { icePortRange: config.local.webrtcPortRange } : {}),
        };
      },
    },
    ...sessionOverrides,
    remote: {
      iceServers: remoteWebrtc.iceServers,
      ...remoteOverrides,
      // Kamera Wi-Fi adaptörü (yalnızca kamera ağı) ICE yolu olarak kullanılmaz;
      // internet ve P2P bağlantı mevcut arayüzlerden kurulur: adresleri teklifte
      // aday olarak bildirilmez ve cihaz bu adreslerden bağlantı denemesi yapmaz.
      excludeLocalAddresses: cameraNetworkAddresses,
      iceOptions: () => {
        const excluded = cameraNetworkAddresses();
        const base = typeof remoteOverrides.iceOptions === "function" ? remoteOverrides.iceOptions() : (remoteOverrides.iceOptions ?? {});
        return excluded.length
          ? { ...base, iceFilterCandidatePair: (pair) => !excluded.includes(pair.localCandidate?.host) }
          : base;
      },
    },
  });

  const hub = createWebrtcHub({
    url: remoteWebrtc.hubUrl,
    username: remoteWebrtc.username,
    password: remoteWebrtc.password,
    deviceId: config.device.id,
    session,
    logger,
    signalR: overrides.signalRModule,
    ...(overrides.hubOptions ?? {}),
  });

  function getDeviceInfo() {
    return {
      deviceId: config.device.id,
      deviceName: config.device.name,
      firmwareVersion: pkg.version,
      protocol: { id: protocol.PROTOCOL_ID, version: protocol.PROTOCOL_VERSION },
      transports: {
        LOCAL: { servo: "WEBRTC_DATACHANNEL", video: "WEBRTC_H264", signaling: "HTTP" },
        REMOTE_WEBRTC: {
          servo: "WEBRTC_DATACHANNEL",
          video: "WEBRTC_H264",
          signaling: "SIGNALR_WEBRTC_HUB",
          protocol: protocol.REMOTE_PROTOCOL_ID,
        },
      },
      connectionMode: MOBILE_CONNECTION_MODE[state],
      state,
      pairingConfigured: Boolean(config.local.pairingKey),
    };
  }

  async function getHealth() {
    const ffmpeg = await localCamera.detectFfmpeg();
    const servoStatus = servo.getStatus();
    return {
      status: servoStatus.ready ? "ok" : "degraded",
      uptimeSec: Math.round(process.uptime()),
      state,
      connectionMode: MOBILE_CONNECTION_MODE[state],
      stateChangedAt,
      servo: { ready: servoStatus.ready, target: servoStatus.target },
      remoteWebrtc: {
        hub: hub.status(),
        stunServers: remoteWebrtc.iceServers.filter((s) => s.urls.startsWith("stun")).length,
        turnConfigured: remoteWebrtc.turnConfigured,
      },
      localApi: api.status(),
      session: session.publicStatus(),
      camera: localCamera.status(),
      ffmpeg,
      pairingConfigured: Boolean(config.local.pairingKey),
    };
  }

  const api = createLocalApi({
    // Her bağlanma denemesinde merkezi dosya yeniden okunur; adres ap0'da yoksa beklenir.
    resolveHost: () =>
      resolveApiHost({ file: config.local.apNetworkFile, envHost: config.local.apiHost, readFile: overrides.readFile }),
    isHostReady: (host) => addressOnInterface(host, config.local.apInterface, overrides.networkInterfaces),
    port: config.local.apiPort,
    session,
    getDeviceInfo,
    getHealth,
    bindRetryMs: config.local.bindRetryMs,
    logger,
  });

  async function start() {
    // Donanım PWM ilk iş hazırlanır; hata varsa çağıran (server.js) uygulamayı kapatır.
    await servo.init();

    if (config.local.pairingKeyError) {
      logger.error(`[WebRTC] ${config.local.pairingKeyError} Bağlantı açılamaz.`);
    }
    await localCamera.cleanupStale?.();

    if (config.local.enabled) api.start();
    else logger.log("[Yerel] LOCAL_ENABLED=false: yerel API kapalı.");

    // Hub bağlantısı arka planda; internet yoksa yeniden dener, LOCAL'i etkilemez.
    hub.start();
    logger.log("[Durum] IDLE: bağlantı bekleniyor (kamera kapalı).");
  }

  async function stop() {
    await api.stop();
    await hub.stop();
    await session.shutdown();
    await localCamera.shutdown();
    servo.shutdown();
  }

  return {
    start,
    stop,
    servo,
    session,
    hub,
    api,
    localCamera,
    getState: () => state,
    getDeviceInfo,
    getHealth,
  };
}

module.exports = { createApp };

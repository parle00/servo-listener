// Ortam değişkenlerinden (.env) uygulama yapılandırmasını okur.
//
// Gruplar: SERVO_* / PWM_CHIP (donanım PWM), LOCAL_* (yerel HTTP signaling ve
// WebRTC), WEBRTC_HUB_URL + SIGNALR_USERNAME/PASSWORD + REMOTE_* (internet
// üzerinden WebRTC signaling ve STUN/TURN), CAMERA_DEVICE + LOCAL_CAMERA_*
// (iki bağlantının ortak kamera yayını; varsayılanlar cihazda test edilen
// değerlerdir: 640x480 YUYV @ 30 fps, 1500 kbps).

const crypto = require("node:crypto");
const { AP_NETWORK_FILE, AP_INTERFACE } = require("./services/ap-network");
const fs = require("node:fs");
const os = require("node:os");

function int(value, fallback, min, max) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

function bool(value, fallback) {
  if (value === undefined || String(value).trim() === "") return fallback;
  return !["0", "false", "no", "off"].includes(String(value).trim().toLowerCase());
}

// "stun:a:3478, stun:b:19302" -> ["stun:a:3478", "stun:b:19302"]; geçersizler atlanır.
function iceUrls(value, schemes) {
  return String(value ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter((url) => url && schemes.some((scheme) => url.startsWith(`${scheme}:`)));
}

// REMOTE WebRTC ICE sunucuları (werift biçimi). TURN yalnızca URL, kullanıcı
// adı ve parola birlikte verilirse eklenir; bilgiler ASLA loglanmaz.
// Varsayılan: Google'ın ücretsiz STUN sunucusu. TURN varsayılan olarak yok.
const DEFAULT_STUN = "stun:stun.l.google.com:19302";
function remoteIceServers(env) {
  const stun = iceUrls(env.REMOTE_STUN_URLS ?? DEFAULT_STUN, ["stun"]).map((urls) => ({ urls }));
  const turnUrls = iceUrls(env.REMOTE_TURN_URLS, ["turn", "turns"]);
  const username = (env.REMOTE_TURN_USERNAME || "").trim();
  const credential = env.REMOTE_TURN_PASSWORD || "";
  const turn = turnUrls.length && username && credential ? turnUrls.map((urls) => ({ urls, username, credential })) : [];
  return [...stun, ...turn];
}

// Eşleştirme anahtarı: en az 32 bayt, hex. Değer ASLA loglanmaz.
function loadPairingKey(env, readFile) {
  let raw = env.LOCAL_PAIRING_KEY;
  let source = "LOCAL_PAIRING_KEY";

  if ((!raw || !raw.trim()) && env.LOCAL_PAIRING_KEY_FILE) {
    source = "LOCAL_PAIRING_KEY_FILE";
    try {
      raw = readFile(env.LOCAL_PAIRING_KEY_FILE, "utf8");
    } catch (error) {
      return { key: null, error: `${source} okunamadı (${error.code ?? error.message}).` };
    }
  }

  if (!raw || !raw.trim()) {
    return { key: null, error: "LOCAL_PAIRING_KEY veya LOCAL_PAIRING_KEY_FILE tanımlı değil." };
  }

  const hex = raw.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0 || hex.length < 64) {
    return {
      key: null,
      error: `${source} en az 64 karakterlik (32 bayt) hex olmalı. Örnek: openssl rand -hex 32`,
    };
  }

  return { key: Buffer.from(hex, "hex"), error: null };
}

function defaultDeviceId(readFile) {
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = readFile(file, "utf8").trim();
      if (id) {
        // machine-id doğrudan paylaşılmaz; özeti kullanılır.
        return `rascal-${crypto.createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
      }
    } catch {
      // sonraki dosyayı dene
    }
  }
  return `rascal-${crypto.createHash("sha256").update(os.hostname()).digest("hex").slice(0, 12)}`;
}

function loadConfig(env = process.env, { readFile = fs.readFileSync } = {}) {
  const pairing = loadPairingKey(env, readFile);
  // "50000-50100": WebRTC UDP portlarını sabit aralıkta tut (isteğe bağlı).
  const portRange = /^(\d{4,5})-(\d{4,5})$/.exec(String(env.LOCAL_WEBRTC_PORT_RANGE ?? "").trim());

  return {
    servo: {
      channelX: 0, // GPIO12 (değiştirilmedi)
      channelY: 1, // GPIO13 (değiştirilmedi)
      chip: env.PWM_CHIP,
      minUs: Number(env.SERVO_MIN_US ?? 500),
      maxUs: Number(env.SERVO_MAX_US ?? 2500),
      minY: Number(env.SERVO_MIN_Y ?? 40),
      smoothMs: Number(env.SERVO_SMOOTH_MS ?? 25),
      kickXDeg: Number(env.SERVO_KICK_X_DEG ?? 0.5),
    },

    device: {
      id: (env.DEVICE_ID || "").trim() || defaultDeviceId(readFile),
      name: (env.DEVICE_NAME || "").trim() || "Rascal-Device",
    },

    local: {
      enabled: bool(env.LOCAL_ENABLED, true),
      // Dinleme adresi her bağlanma denemesinde belirlenir (services/ap-network.js):
      // merkezi ap-network.conf (AP_ADDRESS) -> LOCAL_API_HOST -> 192.168.50.1.
      apNetworkFile: AP_NETWORK_FILE,
      apInterface: AP_INTERFACE,
      apiHost: (env.LOCAL_API_HOST || "").trim() || undefined,
      apiPort: int(env.LOCAL_API_PORT, 8080, 1, 65535),
      heartbeatTimeoutMs: int(env.CONTROL_HEARTBEAT_TIMEOUT_MS, 3000, 500, 60_000),
      bindRetryMs: int(env.LOCAL_BIND_RETRY_MS, 5000, 500, 600_000),
      webrtcPortRange:
        portRange && Number(portRange[1]) < Number(portRange[2]) && Number(portRange[2]) <= 65535
          ? [Number(portRange[1]), Number(portRange[2])]
          : undefined,
      pairingKey: pairing.key,
      pairingKeyError: pairing.error,
    },

    // REMOTE WebRTC: SignalR WebRtcHub (yalnızca signaling, Basic kimlik
    // doğrulaması) + STUN / isteğe bağlı TURN. Bilgiler ASLA loglanmaz.
    remoteWebrtc: {
      hubUrl: (env.WEBRTC_HUB_URL || "").trim() || undefined,
      username: env.SIGNALR_USERNAME,
      password: env.SIGNALR_PASSWORD,
      iceServers: remoteIceServers(env),
      turnConfigured: remoteIceServers(env).some((server) => server.urls.startsWith("turn")),
    },

    camera: {
      // LOCAL ve REMOTE oturumları aynı kamera servisini kullanır (aynı anda tek oturum).
      // Kamera tipi: usb (varsayılan, USB/V4L2) | wifi (ayrı USB Wi-Fi adaptörü üzerinden
      // Wi-Fi kamera). Boşsa eski LOCAL_CAMERA_SOURCE (usb | rtsp) geçerlidir. Geçersiz değer
      // olduğu gibi aktarılır; kamera servisi anlaşılır bir hatayla başlamaz (otomatik geçiş yok).
      type: String(env.CAMERA_TYPE ?? "").trim().toLowerCase(),
      source: String(env.LOCAL_CAMERA_SOURCE ?? "").trim().toLowerCase() || "usb",
      rtspUrl: String(env.LOCAL_CAMERA_RTSP_URL ?? "").trim(),
      device: (env.USB_CAMERA_DEVICE || env.CAMERA_DEVICE || "/dev/video0").trim(),
      // Wi-Fi kamera: adaptör, kamera adresi ve protokol yalnızca .env'den gelir (kodda sabit yok).
      wifi: {
        interfaceName: (env.WIFI_CAMERA_INTERFACE || "").trim() || undefined,
        mac: (env.WIFI_CAMERA_MAC || "").trim().toLowerCase() || undefined,
        host: (env.WIFI_CAMERA_HOST || "").trim() || undefined,
        protocol: (env.WIFI_CAMERA_PROTOCOL || "corby").trim().toLowerCase(),
        reconnectIntervalMs: int(env.WIFI_CAMERA_RECONNECT_INTERVAL_MS, 3000, 500, 60_000),
        connectionTimeoutMs: int(env.WIFI_CAMERA_CONNECTION_TIMEOUT_MS, 5000, 500, 60_000),
        // Düşük gecikme (yalnızca WIFI_CAMERA_PROTOCOL=corby): bkz. docs/WIFI-CAMERA.md §6.
        lowLatency: bool(env.WIFI_CAMERA_LOW_LATENCY, true), // giriş: -max_delay
        resetPts: (env.WIFI_CAMERA_RESET_PTS ?? "").trim().toLowerCase() || "true", // true | false | wallclock
        ptsFps: int(env.WIFI_CAMERA_PTS_FPS, 30, 1, 120), // setpts=N/(fps*TB)
        maxDelayUs: int(env.WIFI_CAMERA_MAX_DELAY_US, 0, 0, 10_000_000),
      },
      ffmpegPath: env.FFMPEG_PATH || "ffmpeg",
      local: {
        width: int(env.LOCAL_CAMERA_WIDTH, 640, 160, 1920),
        height: int(env.LOCAL_CAMERA_HEIGHT, 480, 120, 1080),
        fps: int(env.LOCAL_CAMERA_FPS, 30, 1, 60),
        bitrateKbps: int(env.LOCAL_CAMERA_BITRATE, 1500, 100, 20_000),
        inputFormat: env.LOCAL_CAMERA_INPUT_FORMAT || "yuyv422",
        // Zaman bazlı anahtar kare (IDR) aralığı.
        keyframeIntervalMs: int(env.LOCAL_CAMERA_KEYFRAME_MS, 1000, 100, 10_000),
      },
    },
  };
}

module.exports = { loadConfig, loadPairingKey, remoteIceServers };

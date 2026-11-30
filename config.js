// Ortam değişkenlerinden (.env) uygulama yapılandırmasını okur.
//
// Mevcut değişkenler (SIGNALR_*, SERVO_*, PWM_CHIP, CAMERA_* ...) aynı adla ve
// aynı varsayılanlarla okunmaya devam eder. Yerel mod değişkenleri:
// CONNECTION_MODE, LOCAL_*, CONTROL_HEARTBEAT_TIMEOUT_MS.
//
// Not: CAMERA_WIDTH/HEIGHT/FPS/BITRATE değerlerini VDO.Ninja yayını (camera.js)
// kullanıyor. Yerel yayın LOCAL_CAMERA_* değişkenlerini okur; varsayılanlar
// cihazda test edilen değerlerdir (640x480 YUYV @ 30 fps, 1500 kbps).

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");

const MODES = ["REMOTE", "LOCAL"];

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

function mode(value, fallback) {
  const upper = String(value ?? "").trim().toUpperCase();
  return MODES.includes(upper) ? upper : fallback;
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
  const apiHost = (env.LOCAL_API_HOST || "192.168.1.1").trim();
  const defaultMode = mode(env.CONNECTION_MODE, "REMOTE");
  const pairing = loadPairingKey(env, readFile);
  // "50000-50100": WebRTC UDP portlarını sabit aralıkta tut (isteğe bağlı).
  const portRange = /^(\d{4,5})-(\d{4,5})$/.exec(String(env.LOCAL_WEBRTC_PORT_RANGE ?? "").trim());

  return {
    signalr: {
      url: env.SIGNALR_URL,
      username: env.SIGNALR_USERNAME,
      password: env.SIGNALR_PASSWORD,
    },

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

    connection: { defaultMode },

    local: {
      enabled: bool(env.LOCAL_ENABLED, true),
      apiHost,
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

    camera: {
      // Aynı fiziksel kamera; VDO.Ninja ve yerel yayın ortak kullanır (aynı anda değil).
      device: env.CAMERA_DEVICE || "/dev/video0",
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

module.exports = { loadConfig, loadPairingKey, MODES };

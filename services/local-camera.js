// Ortak kamera kaynağı (LOCAL ve REMOTE oturumları): kamera -> FFmpeg
// (libx264, RTP) -> werift video izi. Yalnızca bir oturum açıkken çalışır.
//
// Kaynak .env'den seçilir (servis yeniden başlatılınca geçerli olur; otomatik geçiş yok):
//   LOCAL_CAMERA_SOURCE=usb  (varsayılan) USB/V4L2 kamera: CAMERA_DEVICE ve LOCAL_CAMERA_* ayarları
//   LOCAL_CAMERA_SOURCE=rtsp Wi-Fi kamera: LOCAL_CAMERA_RTSP_URL, RTSP/UDP (-rtsp_transport udp).
//                            Çözünürlük ve kare hızı kameradan gelir; V4L2 seçenekleri uygulanmaz.
//
// FFmpeg yalnızca H.264 kodlar ve RTP paketlerini 127.0.0.1'deki bir sokete
// gönderir; paketler değiştirilmeden werift MediaStreamTrack'e yazılır.
// Şifreleme (SRTP), RTCP, NACK ve tıkanıklık davranışı WebRTC yığınına (werift)
// aittir — burada özel bir medya protokolü yoktur.
//
// Düşük gecikme seçimleri (ffmpegArgs):
// - Kare kopyalama / yeniden zamanlama yok (-fps_mode passthrough): kamera 30
//   yerine 26 fps verirse FFmpeg kopya kare üretmez, gerçek zaman damgaları geçer.
// - Küçük giriş kuyruğu (-thread_queue_size 4): eski kareler birikmez.
// - B-kare, lookahead, sahne değişiminde ek IDR yok; IDR zaman bazlı (varsayılan 1 sn)
//   ve her IDR'de SPS/PPS tekrarlanır (sonradan bağlanan çözücü hemen açılır).

const { spawn, execFile } = require("node:child_process");
const dgram = require("node:dgram");
const fs = require("node:fs");
const os = require("node:os");
const { MediaStreamTrack, RtpPacket } = require("werift");
const { findDeviceHolders } = require("./device-resource");

const LOG = "[Kamera]";

// Komut satırında bu işaret bulunan FFmpeg süreçleri bu servise aittir;
// açılışta önceki çalışmadan kalanlar temizlenir (cleanupStale).
const FFMPEG_MARKER = "rascal-local-camera";

const CAMERA_SOURCES = ["usb", "rtsp"];

const RESOLUTIONS = {
  "480p": { width: 640, height: 480 },
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
};

class CameraError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    if (details) this.details = details;
  }
}

// Kaynak yapılandırması geçerli mi? Geçersizse anlaşılır bir hata metni döner.
// (URL hata metnine yazılmaz: içinde kullanıcı adı/parola olabilir.)
function checkSource({ source, rtspUrl }) {
  if (!CAMERA_SOURCES.includes(source)) {
    return `LOCAL_CAMERA_SOURCE geçersiz: "${source}". Geçerli değerler: ${CAMERA_SOURCES.join(", ")}.`;
  }
  if (source === "rtsp") {
    if (!rtspUrl) {
      return "LOCAL_CAMERA_SOURCE=rtsp için LOCAL_CAMERA_RTSP_URL gerekli (ör. rtsp://192.168.1.1:7070/webcam).";
    }
    let url = null;
    try {
      url = new URL(rtspUrl);
    } catch {
      // aşağıda raporlanır
    }
    if (!url || !["rtsp:", "rtsps:"].includes(url.protocol) || !url.hostname) {
      return "LOCAL_CAMERA_RTSP_URL geçersiz: rtsp://adres:port/yol biçiminde olmalı.";
    }
  }
  return null;
}

// Log ve hata metinlerinde URL içindeki kullanıcı adı/parolayı gizle.
function redactCredentials(text) {
  return String(text).replace(/(rtsps?:\/\/)[^/@\s]+@/gi, "$1***@");
}

function ffmpegArgs(settings, rtpPort) {
  const { device, width, height, fps, bitrateKbps, inputFormat, keyframeIntervalMs, source = "usb", rtspUrl } = settings;
  const keyframeSec = Math.max(0.1, keyframeIntervalMs / 1000);
  const input =
    source === "rtsp"
      ? [
          // Wi-Fi kamera: RTSP/UDP. Yalnızca genel düşük gecikme seçenekleri; V4L2 seçeneği yok.
          "-rtsp_transport", "udp",
          "-fflags", "nobuffer",
          "-flags", "low_delay",
          "-i", rtspUrl,
        ]
      : device === "testsrc"
      ? ["-re", "-f", "lavfi", "-i", `testsrc=size=${width}x${height}:rate=${fps}`]
      : [
          "-f", "v4l2",
          "-thread_queue_size", "4",
          ...(inputFormat && inputFormat !== "auto" ? ["-input_format", inputFormat] : []),
          "-framerate", String(fps),
          "-video_size", `${width}x${height}`,
          "-fflags", "nobuffer",
          "-flags", "low_delay",
          "-i", device,
        ];

  return [
    "-hide_banner", "-loglevel", "error", "-nostats", "-nostdin",
    ...input,
    "-an",
    "-fps_mode", "passthrough",
    "-pix_fmt", "yuv420p",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-profile:v", "baseline",
    "-bf", "0",
    "-sc_threshold", "0",
    "-forced-idr", "1",
    "-x264-params", "repeat-headers=1",
    "-b:v", `${bitrateKbps}k`,
    "-maxrate", `${bitrateKbps}k`,
    // Tek bir IDR'nin Wi-Fi'de ani yük oluşturmaması için ~250 ms'lik VBV.
    "-bufsize", `${Math.max(50, Math.round(bitrateKbps / 4))}k`,
    "-g", String(Math.max(1, Math.round(fps * keyframeSec))),
    "-force_key_frames", `expr:gte(t,n_forced*${Number(keyframeSec.toFixed(3))})`,
    "-metadata", `title=${FFMPEG_MARKER}`,
    "-f", "rtp",
    "-payload_type", "96",
    `rtp://127.0.0.1:${rtpPort}?pkt_size=1200&rtcpport=${rtpPort}`,
  ];
}

// Kontrol kanalından gelen ayarları doğrular. Bilinmeyen alan hata verir.
function validateSettings(input, current) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CameraError("BAD_REQUEST", "Ayarlar bir nesne olmalı.");
  }
  const next = { ...current };
  for (const [key, value] of Object.entries(input)) {
    if (key === "resolution") {
      if (!RESOLUTIONS[value]) {
        throw new CameraError("BAD_REQUEST", `resolution: ${Object.keys(RESOLUTIONS).join(", ")}`);
      }
      Object.assign(next, RESOLUTIONS[value]);
    } else if (key === "fps" || key === "bitrateKbps" || key === "keyframeIntervalMs") {
      const [min, max] = { fps: [1, 60], bitrateKbps: [100, 20_000], keyframeIntervalMs: [100, 10_000] }[key];
      if (!Number.isInteger(value) || value < min || value > max) {
        throw new CameraError("BAD_REQUEST", `${key} ${min}-${max} arasında tam sayı olmalı.`);
      }
      next[key] = value;
    } else {
      throw new CameraError("BAD_REQUEST", `Bilinmeyen ayar: ${key}`);
    }
  }
  return next;
}

function createLocalCamera({
  settings: initialSettings,
  device,
  source = "usb", // usb | rtsp
  rtspUrl = "",
  ffmpegPath = "ffmpeg",
  logger = console,
  createTrack = () => new MediaStreamTrack({ kind: "video" }),
  spawnImpl = spawn,
  execFileImpl = execFile,
  findHolders = findDeviceHolders,
  deviceExists = (path) => fs.existsSync(path),
  setPriority = (pid, priority) => os.setPriority(pid, priority),
  now = () => performance.now(),
  startTimeoutMs = 10_000,
  stallTimeoutMs = 5000,
  stopGraceMs = 1500,
}) {
  let settings = { keyframeIntervalMs: 1000, ...initialSettings, device, source, rtspUrl };
  const track = createTrack();
  // Kaynak ayarı hatalıysa kamera başlatılmaz (otomatik USB/RTSP geçişi yok).
  const configError = checkSource({ source, rtspUrl });
  if (configError) logger.error(LOG, `${configError} Kamera görüntüsü kullanılamaz.`);
  const describeSource = () =>
    source === "rtsp" ? `RTSP/UDP ${redactCredentials(rtspUrl)}` : `USB ${device}`;

  let socket = null;
  let socketPort = null;
  let run = null; // { child, startedAt, firstPacket, exited, exitPromise }
  let desired = false;
  let state = "idle"; // idle | starting | running | restarting | error
  let lastError = null;
  let retryTimer = null;
  let retryDelay = 2000;
  let closed = false;
  let queue = Promise.resolve();
  let sourceChanged = true;
  const stats = { packets: 0, bytes: 0, frames: 0, restarts: 0, lastPacketAt: null };
  let frameTimes = [];

  function serialize(fn) {
    const result = queue.then(fn, fn);
    queue = result.catch(() => {});
    return result;
  }

  // ------------------------------------------------------------ RTP girişi

  function onRtp(packet) {
    if (packet.length < 12 || packet[0] >> 6 !== 2) return;
    // RTCP (200-204): werift kendi RTCP'sini üretir.
    if (packet[1] >= 200 && packet[1] <= 204) return;
    const t = now();
    stats.packets++;
    stats.bytes += packet.length;
    stats.lastPacketAt = t;
    if (packet[1] & 0x80) {
      stats.frames++;
      frameTimes.push(t);
      if (frameTimes.length > 120) frameTimes = frameTimes.slice(-60);
    }
    try {
      if (sourceChanged) {
        // FFmpeg (yeniden) başladı: alıcıda sıra no / zaman damgası kesintisiz kalsın.
        sourceChanged = false;
        track.notifySourceChanged(RtpPacket.deSerialize(packet).header);
      }
      track.writeRtp(packet);
    } catch (error) {
      logger.error(LOG, "RTP yazılamadı:", error.message);
    }
    if (run?.onFirstPacket) {
      const resolve = run.onFirstPacket;
      run.onFirstPacket = null;
      resolve();
    }
  }

  function ensureSocket() {
    if (socket) return Promise.resolve(socketPort);
    return new Promise((resolve, reject) => {
      const s = dgram.createSocket({ type: "udp4", recvBufferSize: 1 << 20 });
      s.on("message", onRtp);
      s.once("error", reject);
      s.bind(0, "127.0.0.1", () => {
        s.off("error", reject);
        s.on("error", (error) => logger.error(LOG, "RTP soketi:", error.message));
        socket = s;
        socketPort = s.address().port;
        resolve(socketPort);
      });
    });
  }

  // ------------------------------------------------------------ FFmpeg

  function launch(port) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(ffmpegPath, ffmpegArgs(settings, port), { stdio: ["ignore", "ignore", "pipe"] });
      } catch (error) {
        reject(spawnError(error));
        return;
      }

      let resolveExit;
      const current = {
        child,
        startedAt: now(),
        exited: false,
        expectedExit: false,
        confirmed: false,
        stderrTail: [],
        exitPromise: new Promise((r) => (resolveExit = r)),
        onFirstPacket: null,
      };
      run = current;
      sourceChanged = true;

      let settled = false;
      const settle = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      current.onFirstPacket = () => {
        current.confirmed = true;
        settle();
      };

      if (child.pid) {
        try {
          setPriority(child.pid, 10); // kodlama servo kontrolünü aç bırakmasın
        } catch {
          // önemli değil
        }
      }

      child.stderr?.setEncoding?.("utf8");
      child.stderr?.on("data", (chunk) => {
        current.stderrTail.push(...redactCredentials(chunk).split("\n").map((s) => s.trim()).filter(Boolean));
        current.stderrTail.splice(0, Math.max(0, current.stderrTail.length - 5));
      });
      child.on("error", (error) => {
        if (!child.pid) {
          current.exited = true;
          resolveExit();
        }
        settle(spawnError(error));
      });
      child.on("close", (code, signal) => {
        current.exited = true;
        resolveExit();
        const reason = `${signal ?? `kod ${code}`}${current.stderrTail.length ? `: ${current.stderrTail.join(" | ")}` : ""}`;
        if (!current.confirmed) {
          settle(
            current.expectedExit
              ? new CameraError("START_ABORTED", "Kamera başlatma iptal edildi.")
              : new CameraError("START_FAILED", `FFmpeg başlatılamadı (${reason})`),
          );
        } else if (!current.expectedExit && run === current && desired && !closed) {
          if (now() - current.startedAt > 30_000) retryDelay = 2000;
          lastError = { code: "STREAM_STOPPED", message: `FFmpeg durdu (${reason})` };
          state = "restarting";
          logger.error(LOG, `Yayın durdu (${reason}) — ${retryDelay / 1000} sn sonra yeniden denenecek.`);
          scheduleRetry();
        }
      });

      const timer = setTimeout(() => {
        settle(new CameraError("START_TIMEOUT", "Kameradan görüntü alınamadı (zaman aşımı).", { stderr: current.stderrTail.slice() }));
        killRun(current).catch(() => {});
      }, startTimeoutMs);
    });
  }

  function spawnError(error) {
    if (error?.code === "ENOENT") {
      return new CameraError("FFMPEG_NOT_FOUND", "FFmpeg bulunamadı (sudo apt install -y ffmpeg).");
    }
    return error instanceof CameraError ? error : new CameraError("START_FAILED", `FFmpeg başlatılamadı: ${error?.message ?? error}`);
  }

  async function killRun(target, graceMs = stopGraceMs) {
    if (!target || target.exited) return;
    target.expectedExit = true;
    const wait = (ms) =>
      Promise.race([target.exitPromise.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);
    try {
      target.child.kill("SIGTERM");
    } catch {
      // zaten kapanmış
    }
    if (await wait(graceMs)) return;
    try {
      target.child.kill("SIGKILL");
    } catch {
      // zaten kapanmış
    }
    await wait(1000);
  }

  function scheduleRetry() {
    if (retryTimer || !desired || closed) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (desired) serialize(() => doStart(true)).catch(() => {});
    }, retryDelay);
    retryTimer.unref?.();
    retryDelay = Math.min(retryDelay * 2, 15_000);
  }

  // Kamera takılırsa (süreç açık ama paket yok) FFmpeg'i yeniden başlat.
  const watchdog = setInterval(() => {
    const current = run;
    if (!current || current.exited || !current.confirmed || stats.lastPacketAt === null) return;
    if (now() - stats.lastPacketAt > stallTimeoutMs) {
      logger.error(LOG, "Kameradan görüntü gelmiyor, FFmpeg yeniden başlatılıyor...");
      try {
        current.child.kill("SIGKILL");
      } catch {
        // zaten kapanmış
      }
    }
  }, 1000);
  watchdog.unref?.();

  async function doStart(isRetry = false) {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (closed) throw new CameraError("SHUTTING_DOWN", "Uygulama kapanıyor.");
    await killRun(run);
    state = isRetry ? "restarting" : "starting";
    if (isRetry) stats.restarts++;
    try {
      if (configError) throw new CameraError("CAMERA_CONFIG_INVALID", configError);
      if (source === "usb" && settings.device !== "testsrc") {
        if (!deviceExists(settings.device)) {
          throw new CameraError("CAMERA_NOT_FOUND", `${settings.device} bulunamadı.`);
        }
        const { holders } = await findHolders(settings.device);
        if (holders.length) {
          throw new CameraError("CAMERA_BUSY", `${settings.device} başka bir süreç tarafından kullanılıyor.`, { holders });
        }
      }
      await launch(await ensureSocket());
      state = "running";
      lastError = null;
      logger.log(
        LOG,
        source === "rtsp"
          ? `Yayın başladı (${describeSource()} -> libx264, ${settings.bitrateKbps} kbps; çözünürlük kameradan).`
          : `Yayın başladı (${describeSource()} -> libx264, ${settings.width}x${settings.height} @ ${settings.fps} fps, ${settings.bitrateKbps} kbps).`,
      );
    } catch (error) {
      lastError = { code: error.code ?? "START_FAILED", message: error.message, ...(error.details ? { details: error.details } : {}) };
      const permanent = ["FFMPEG_NOT_FOUND", "SHUTTING_DOWN", "START_ABORTED", "CAMERA_CONFIG_INVALID"].includes(error.code);
      if (desired && !permanent) {
        state = "restarting";
        scheduleRetry();
      } else {
        state = error.code === "START_ABORTED" ? "idle" : "error";
      }
      throw error;
    }
  }

  // ------------------------------------------------------------ dış arayüz

  function start() {
    return serialize(() => {
      if (desired && state === "running" && run && !run.exited) return status();
      desired = true;
      retryDelay = 2000;
      return doStart().then(status);
    });
  }

  function stop() {
    return serialize(async () => {
      const wasActive = desired || Boolean(run && !run.exited);
      desired = false;
      clearTimeout(retryTimer);
      retryTimer = null;
      await killRun(run);
      state = "idle";
      if (wasActive) logger.log(LOG, "Yayın durduruldu.");
      return status();
    });
  }

  function updateSettings(input) {
    return serialize(async () => {
      const next = validateSettings(input, settings);
      const changed = JSON.stringify(next) !== JSON.stringify(settings);
      settings = next;
      if (changed && desired) await doStart();
      return status();
    });
  }

  function status() {
    const t = now();
    const recent = frameTimes.filter((ft) => t - ft <= 2000);
    const fps = recent.length >= 2 ? (recent.length - 1) / ((recent.at(-1) - recent[0]) / 1000) : 0;
    // Aygıt yolu ve RTSP URL'si (kimlik bilgisi içerebilir) durum yanıtına konmaz.
    const { device: _device, rtspUrl: _rtspUrl, source: _source, ...publicSettings } = settings;
    return {
      state,
      source,
      streaming: state === "running" && Boolean(run && !run.exited),
      encoder: "libx264",
      pid: run && !run.exited ? (run.child.pid ?? null) : null,
      settings: publicSettings,
      stats: {
        frames: stats.frames,
        packets: stats.packets,
        bytes: stats.bytes,
        fps: Math.round(fps * 10) / 10,
        restarts: stats.restarts,
        lastPacketAgoMs: stats.lastPacketAt === null ? null : Math.round(t - stats.lastPacketAt),
      },
      lastError,
    };
  }

  // Sağlık raporu için: FFmpeg var mı, libx264 içeriyor mu.
  let capsPromise = null;
  function detectFfmpeg() {
    if (!capsPromise) {
      capsPromise = new Promise((resolve) => {
        execFileImpl(ffmpegPath, ["-hide_banner", "-encoders"], { timeout: 5000, maxBuffer: 1 << 20 }, (error, stdout) => {
          if (error && !stdout) {
            capsPromise = null; // sonradan kurulabilir
            resolve({ available: false, libx264: false, error: error.code === "ENOENT" ? "FFMPEG_NOT_FOUND" : "FFMPEG_ERROR" });
            return;
          }
          resolve({ available: true, libx264: /\slibx264\s/.test(String(stdout)), error: null });
        });
      });
    }
    return capsPromise;
  }

  // Önceki bir çalışmadan kalmış (bize ait işaretli) FFmpeg süreçlerini temizle.
  function cleanupStale() {
    if (process.platform !== "linux") return Promise.resolve();
    return new Promise((resolve) => execFileImpl("pkill", ["-f", FFMPEG_MARKER], { timeout: 3000 }, () => resolve()));
  }

  async function shutdown() {
    closed = true;
    desired = false;
    clearTimeout(retryTimer);
    clearInterval(watchdog);
    await killRun(run, 800);
    state = "idle";
    try {
      socket?.close();
    } catch {
      // zaten kapalı
    }
    socket = null;
  }

  return {
    track,
    start,
    stop,
    updateSettings,
    status,
    isActive: () => desired || Boolean(run && !run.exited),
    detectFfmpeg,
    cleanupStale,
    shutdown,
  };
}

module.exports = {
  createLocalCamera,
  ffmpegArgs,
  validateSettings,
  checkSource,
  redactCredentials,
  CameraError,
  FFMPEG_MARKER,
  RESOLUTIONS,
  CAMERA_SOURCES,
};

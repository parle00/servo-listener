// LOCAL mod kamera yayını: USB kamera -> FFmpeg (H.264) -> RTP/UDP (unicast)
//
// Görüntü Node.js belleğine hiç girmez: FFmpeg paketleri doğrudan istemcinin
// IP:port adresine gönderir. Node yalnızca FFmpeg'in "-progress" çıktısındaki
// kısa metin satırlarını (kare sayacı) okur; bununla yayının gerçekten
// başladığını doğrular ve kamera takılırsa FFmpeg'i yeniden başlatır.
//
// - Aynı anda en fazla bir FFmpeg süreci vardır (başlat/durdur sıralı çalışır).
// - Encoder çalışma zamanında seçilir: CAMERA_ENCODER=auto ise önce donanım
//   (h264_v4l2m2m) kısa bir deneme kodlamasıyla test edilir; kullanılamazsa
//   yazılım encoder'ına (libx264, yoksa libopenh264) düşülür.
// - FFmpeg kurulu değilse uygulama çökmez; yerel kamera "kullanılamaz"
//   olarak raporlanır (FFMPEG_NOT_FOUND).

const { spawn, execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const { findDeviceHolders } = require("./device-resource");

const LOG = "[Yerel Kamera]";

// Komut satırında bu işaret bulunan FFmpeg süreçleri yerel yayına aittir.
// (VDO.Ninja tarafının işareti "servo-listener-camera"dır; bu metin onu
// içermez, iki taraf birbirinin süreçlerine dokunmaz.)
const FFMPEG_MARKER = "rascal-local-rtp-stream";

const HW_ENCODERS = ["h264_v4l2m2m"];
const SW_ENCODERS = ["libx264", "libopenh264"];
const ENCODERS = ["auto", ...HW_ENCODERS, ...SW_ENCODERS];

const RESOLUTION_PRESETS = {
  "480p": { width: 640, height: 480 },
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
};

const RTP_PAYLOAD_TYPE = 96;
const RTP_PACKET_SIZE = 1200; // Wi-Fi'de parçalanmayı önlemek için MTU altında

class CameraError extends Error {
  constructor(code, status, message, details) {
    super(message);
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Saf yardımcılar (testlerde doğrudan kullanılır)
// ---------------------------------------------------------------------------

// H.264 seviyesi: makroblok/sn ve kare boyutu sınırlarına göre (ITU-T H.264 Tablo A-1).
const H264_LEVELS = [
  { idc: 30, name: "3.0", maxFs: 1620, maxMbps: 40_500 },
  { idc: 31, name: "3.1", maxFs: 3600, maxMbps: 108_000 },
  { idc: 32, name: "3.2", maxFs: 5120, maxMbps: 216_000 },
  { idc: 40, name: "4.0", maxFs: 8192, maxMbps: 245_760 },
  { idc: 42, name: "4.2", maxFs: 8704, maxMbps: 522_240 },
  { idc: 50, name: "5.0", maxFs: 22_080, maxMbps: 589_824 },
  { idc: 51, name: "5.1", maxFs: 36_864, maxMbps: 983_040 },
];

function h264Level(width, height, fps) {
  const frameMbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const mbps = frameMbs * fps;
  return (
    H264_LEVELS.find((level) => frameMbs <= level.maxFs && mbps <= level.maxMbps) ??
    H264_LEVELS[H264_LEVELS.length - 1]
  );
}

// Constrained Baseline (42e0) + seviye.
function profileLevelId(level) {
  return `42e0${level.idc.toString(16).padStart(2, "0")}`;
}

function parseEncoders(output) {
  const names = new Set();
  for (const line of String(output).split("\n")) {
    const match = /^\s*V[A-Z.]{5}\s+([A-Za-z0-9_]+)\s/.exec(line);
    if (match) names.add(match[1]);
  }
  return names;
}

function buildFfmpegArgs(settings, encoder, target) {
  const { device, width, height, fps, bitrateKbps, inputFormat } = settings;
  const gop = settings.gop || fps;
  const level = h264Level(width, height, fps);

  const input =
    device === "testsrc"
      ? // Kamera olmadan test: renkli test deseni
        ["-re", "-f", "lavfi", "-i", `testsrc=size=${width}x${height}:rate=${fps}`]
      : [
          "-f", "v4l2",
          "-thread_queue_size", "64",
          ...(inputFormat && inputFormat !== "auto" ? ["-input_format", inputFormat] : []),
          "-framerate", String(fps),
          "-video_size", `${width}x${height}`,
          "-i", device,
        ];

  let codec;
  if (encoder === "libx264") {
    codec = [
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-tune", "zerolatency",
      "-profile:v", "baseline",
      "-level:v", level.name,
      "-bf", "0",
      "-keyint_min", String(gop),
      // SPS/PPS her anahtar karede tekrar (istemci her an bağlanabilsin).
      "-x264-params", "repeat-headers=1",
    ];
  } else if (encoder === "h264_v4l2m2m") {
    codec = [
      "-c:v", "h264_v4l2m2m",
      // SPS/PPS'i her anahtar kareye ekle.
      "-bsf:v", "dump_extra",
    ];
  } else if (encoder === "libopenh264") {
    codec = ["-c:v", "libopenh264", "-allow_skip_frames", "1"];
  } else {
    throw new CameraError("ENCODER_NOT_AVAILABLE", 422, `Desteklenmeyen encoder: ${encoder}`);
  }

  return [
    "-hide_banner",
    "-loglevel", "error",
    "-nostats",
    "-nostdin",
    "-fflags", "nobuffer",
    "-flags", "low_delay",
    ...input,
    "-an",
    "-pix_fmt", "yuv420p",
    ...codec,
    "-g", String(gop),
    "-b:v", `${bitrateKbps}k`,
    "-maxrate", `${bitrateKbps}k`,
    "-bufsize", `${Math.max(100, Math.round(bitrateKbps / 2))}k`,
    "-metadata", `title=${FFMPEG_MARKER}`,
    // Kare sayacı (yalnızca kısa metin satırları) -> stdout
    "-progress", "pipe:1",
    "-f", "rtp",
    "-payload_type", String(RTP_PAYLOAD_TYPE),
    `rtp://${target.host}:${target.port}?pkt_size=${RTP_PACKET_SIZE}`,
  ];
}

function buildSdp({ deviceIp, clientIp, port, settings, encoder, sessionId = Date.now() }) {
  const level = h264Level(settings.width, settings.height, settings.fps);
  // Donanım encoder'ının profilini önceden bilemiyoruz; o durumda
  // profile-level-id verilmez, çözücü bant içi SPS'i kullanır.
  const fmtp =
    encoder && HW_ENCODERS.includes(encoder)
      ? "packetization-mode=1"
      : `packetization-mode=1;profile-level-id=${profileLevelId(level)}`;

  return [
    "v=0",
    `o=- ${sessionId} 1 IN IP4 ${deviceIp}`,
    "s=Rascal Local Camera",
    `c=IN IP4 ${clientIp}`,
    "t=0 0",
    `m=video ${port} RTP/AVP ${RTP_PAYLOAD_TYPE}`,
    `a=rtpmap:${RTP_PAYLOAD_TYPE} H264/90000`,
    `a=fmtp:${RTP_PAYLOAD_TYPE} ${fmtp}`,
    `a=framerate:${settings.fps}`,
    "",
  ].join("\r\n");
}

function validateSettings(input, current) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CameraError("BAD_REQUEST", 400, "Ayarlar JSON nesnesi olmalı.");
  }

  const allowed = ["resolution", "width", "height", "fps", "bitrateKbps", "encoder", "gop", "inputFormat"];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw new CameraError("BAD_REQUEST", 400, `Bilinmeyen ayar: ${key}`);
    }
  }

  const next = { ...current };
  const intIn = (key, min, max) => {
    if (input[key] === undefined) return;
    const value = input[key];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new CameraError("BAD_REQUEST", 400, `${key} ${min}-${max} arasında tam sayı olmalı.`);
    }
    next[key] = value;
  };

  if (input.resolution !== undefined) {
    const preset = RESOLUTION_PRESETS[input.resolution];
    if (!preset) {
      throw new CameraError(
        "BAD_REQUEST",
        400,
        `resolution şunlardan biri olmalı: ${Object.keys(RESOLUTION_PRESETS).join(", ")}`,
      );
    }
    Object.assign(next, preset);
  }

  intIn("width", 160, 1920);
  intIn("height", 120, 1080);
  intIn("fps", 1, 60);
  intIn("bitrateKbps", 100, 20_000);
  intIn("gop", 0, 600);

  if (next.width % 2 !== 0 || next.height % 2 !== 0) {
    throw new CameraError("BAD_REQUEST", 400, "width ve height çift sayı olmalı.");
  }

  if (input.encoder !== undefined) {
    if (!ENCODERS.includes(input.encoder)) {
      throw new CameraError("BAD_REQUEST", 400, `encoder şunlardan biri olmalı: ${ENCODERS.join(", ")}`);
    }
    next.encoder = input.encoder;
  }

  if (input.inputFormat !== undefined) {
    if (typeof input.inputFormat !== "string" || !/^[a-z0-9_]{1,20}$/.test(input.inputFormat)) {
      throw new CameraError("BAD_REQUEST", 400, "inputFormat geçersiz (ör. mjpeg, yuyv422, auto).");
    }
    next.inputFormat = input.inputFormat;
  }

  return next;
}

// ---------------------------------------------------------------------------
// Servis
// ---------------------------------------------------------------------------

function runCommand(execFileImpl, file, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFileImpl(
        file,
        args,
        { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          resolve({ error, code: error ? (error.code ?? null) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    } catch (error) {
      resolve({ error, code: error.code ?? null, stdout: "", stderr: "" });
    }
  });
}

function createLocalCamera({
  settings: initialSettings,
  device,
  ffmpegPath = "ffmpeg",
  logger = console,
  spawnImpl = spawn,
  execFileImpl = execFile,
  findHolders = findDeviceHolders,
  deviceExists = (path) => fs.existsSync(path),
  setPriority = (pid, priority) => os.setPriority(pid, priority),
  now = () => performance.now(),
  startTimeoutMs = 10_000,
  stallTimeoutMs = 5000,
  watchdogIntervalMs = 2000,
  stopGraceMs = 1500,
}) {
  let settings = { ...initialSettings, device };

  let capsPromise = null;
  const hwProbe = new Map(); // encoder -> Promise<boolean>
  const hwFailed = new Set(); // çalışma sırasında başarısız olan donanım encoder'ları

  let current = null; // { child, encoder, target, settingsKey, frames, ... }
  let desired = null; // { host, port } — yayın isteniyorsa
  let state = "idle"; // idle | starting | running | restarting | error
  let lastError = null;
  let retryTimer = null;
  let retryDelay = 2000;
  let queue = Promise.resolve();
  let shuttingDown = false;

  const watchdog = setInterval(() => {
    const run = current;
    if (!run || run.exited || !run.confirmed) return;
    if (now() - run.lastFrameAt > stallTimeoutMs) {
      logger.error(LOG, "Kameradan görüntü gelmiyor, FFmpeg yeniden başlatılıyor...");
      try {
        run.child.kill("SIGKILL");
      } catch {
        // zaten kapanmış olabilir
      }
    }
  }, watchdogIntervalMs);
  watchdog.unref?.();

  function serialize(fn) {
    const result = queue.then(fn, fn);
    queue = result.catch(() => {});
    return result;
  }

  const settingsKey = () => JSON.stringify(settings);

  // ------------------------------------------------------------ yetenekler

  async function detectCapabilities({ force = false } = {}) {
    if (capsPromise && !force) return capsPromise;

    const promise = (async () => {
      const result = await runCommand(execFileImpl, ffmpegPath, ["-hide_banner", "-encoders"], 5000);
      if (result.error && result.error.code === "ENOENT") {
        return { ffmpegAvailable: false, error: "FFMPEG_NOT_FOUND", version: null, encoders: [] };
      }
      if (result.error && !result.stdout) {
        return {
          ffmpegAvailable: false,
          error: "FFMPEG_ERROR",
          version: null,
          encoders: [],
        };
      }

      const names = parseEncoders(result.stdout);
      const version = await runCommand(execFileImpl, ffmpegPath, ["-hide_banner", "-version"], 5000);
      return {
        ffmpegAvailable: true,
        error: null,
        version: (version.stdout.split("\n")[0] || "").trim() || null,
        encoders: [...HW_ENCODERS, ...SW_ENCODERS].filter((name) => names.has(name)),
      };
    })();

    capsPromise = promise;
    const caps = await promise;
    // FFmpeg sonradan kurulabilir: olumsuz sonucu önbellekte tutma.
    if (!caps.ffmpegAvailable && capsPromise === promise) capsPromise = null;
    return caps;
  }

  function probeHardware(encoder) {
    if (!hwProbe.has(encoder)) {
      const promise = runCommand(
        execFileImpl,
        ffmpegPath,
        [
          "-hide_banner", "-loglevel", "error", "-nostdin",
          "-f", "lavfi", "-i", "testsrc2=size=640x480:rate=30",
          "-frames:v", "15",
          "-pix_fmt", "yuv420p",
          "-c:v", encoder,
          "-b:v", "1M",
          "-f", "null", "-",
        ],
        15_000,
      ).then((result) => {
        const ok = !result.error;
        logger.log(LOG, `Donanım encoder testi (${encoder}): ${ok ? "kullanılabilir" : "kullanılamıyor"}.`);
        return ok;
      });
      hwProbe.set(encoder, promise);
    }
    return hwProbe.get(encoder);
  }

  async function resolveEncoder(requested) {
    const caps = await detectCapabilities();
    if (!caps.ffmpegAvailable) {
      throw new CameraError(
        "FFMPEG_NOT_FOUND",
        503,
        "FFmpeg bulunamadı; yerel kamera yayını kullanılamıyor. (sudo apt install -y ffmpeg)",
      );
    }

    if (requested && requested !== "auto") {
      if (!caps.encoders.includes(requested)) {
        throw new CameraError(
          "ENCODER_NOT_AVAILABLE",
          422,
          `${requested} bu FFmpeg kurulumunda yok. Mevcut: ${caps.encoders.join(", ") || "yok"}`,
        );
      }
      return requested;
    }

    for (const encoder of HW_ENCODERS) {
      if (caps.encoders.includes(encoder) && !hwFailed.has(encoder) && (await probeHardware(encoder))) {
        return encoder;
      }
    }
    for (const encoder of SW_ENCODERS) {
      if (caps.encoders.includes(encoder)) return encoder;
    }
    throw new CameraError("NO_H264_ENCODER", 503, "FFmpeg'te kullanılabilir H.264 encoder bulunamadı.");
  }

  // ------------------------------------------------------------ süreç yönetimi

  function launch(encoder, target) {
    return new Promise((resolve, reject) => {
      const args = buildFfmpegArgs(settings, encoder, target);
      let child;
      try {
        child = spawnImpl(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        reject(spawnError(error));
        return;
      }

      let resolveExit;
      const run = {
        child,
        encoder,
        target: { ...target },
        settingsKey: settingsKey(),
        startedAt: now(),
        lastFrameAt: now(),
        frames: 0,
        confirmed: false,
        exited: false,
        expectedExit: false,
        stderrTail: [],
        exitPromise: new Promise((r) => {
          resolveExit = r;
        }),
      };
      current = run;

      let settled = false;
      const settle = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(startTimer);
        if (error) reject(error);
        else resolve(run);
      };

      const markExited = () => {
        if (run.exited) return;
        run.exited = true;
        resolveExit();
      };

      if (child.pid) {
        try {
          // Kodlama servo kontrolünü (bu süreç) aç bırakmasın: düşük öncelik.
          setPriority(child.pid, 10);
        } catch {
          // önemli değil
        }
      }

      let pending = "";
      child.stdout?.setEncoding?.("utf8");
      child.stdout?.on("data", (chunk) => {
        pending += chunk;
        let index;
        while ((index = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, index).trim();
          pending = pending.slice(index + 1);
          const match = /^frame=\s*(\d+)/.exec(line);
          if (!match) continue;
          const frames = Number(match[1]);
          if (frames > run.frames) {
            run.frames = frames;
            run.lastFrameAt = now();
          }
          if (frames > 0 && !run.confirmed) {
            run.confirmed = true;
            settle();
          }
        }
        if (pending.length > 4096) pending = "";
      });

      child.stderr?.setEncoding?.("utf8");
      child.stderr?.on("data", (chunk) => {
        run.stderrTail.push(...String(chunk).split("\n").map((s) => s.trim()).filter(Boolean));
        run.stderrTail.splice(0, Math.max(0, run.stderrTail.length - 5));
      });

      child.on("error", (error) => {
        if (!child.pid) markExited();
        settle(spawnError(error));
      });

      child.on("close", (code, signal) => {
        run.exitCode = code;
        run.exitSignal = signal;
        markExited();

        if (!run.confirmed) {
          settle(
            run.expectedExit
              ? new CameraError("START_ABORTED", 409, "Kamera başlatma iptal edildi.")
              : new CameraError(
                  "START_FAILED",
                  500,
                  `FFmpeg başlatılamadı (${signal ?? `kod ${code}`})` +
                    (run.stderrTail.length ? `: ${run.stderrTail.join(" | ")}` : ""),
                  { stderr: run.stderrTail.slice(), encoder },
                ),
          );
          return;
        }

        onUnexpectedExit(run);
      });

      const startTimer = setTimeout(() => {
        if (run.confirmed) return;
        settle(
          new CameraError("START_TIMEOUT", 504, "Kameradan görüntü alınamadı (zaman aşımı).", {
            stderr: run.stderrTail.slice(),
          }),
        );
        killRun(run).catch(() => {});
      }, startTimeoutMs);
    });
  }

  function spawnError(error) {
    if (error?.code === "ENOENT") {
      capsPromise = null;
      return new CameraError("FFMPEG_NOT_FOUND", 503, "FFmpeg bulunamadı; yerel kamera yayını kullanılamıyor.");
    }
    if (error instanceof CameraError) return error;
    return new CameraError("START_FAILED", 500, `FFmpeg başlatılamadı: ${error?.message ?? error}`);
  }

  async function killRun(run, graceMs = stopGraceMs) {
    if (!run || run.exited) return;
    run.expectedExit = true;
    try {
      run.child.kill("SIGTERM");
    } catch {
      // zaten kapanmış olabilir
    }

    const waitExit = (ms) =>
      Promise.race([
        run.exitPromise.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), ms)),
      ]);

    if (await waitExit(graceMs)) return;
    try {
      run.child.kill("SIGKILL");
    } catch {
      // zaten kapanmış olabilir
    }
    if (!(await waitExit(1000))) {
      logger.error(LOG, `FFmpeg (pid ${run.child.pid}) kapanmadı.`);
    }
  }

  function onUnexpectedExit(run) {
    if (run.expectedExit || run !== current || shuttingDown) return;
    if (!desired) {
      state = "idle";
      return;
    }

    // Uzun süre düzgün çalıştıysa bekleme süresini sıfırla.
    if (now() - run.startedAt > 30_000) retryDelay = 2000;

    lastError = {
      code: "STREAM_STOPPED",
      message: `FFmpeg durdu (${run.exitSignal ?? `kod ${run.exitCode}`})`,
      stderr: run.stderrTail.slice(),
    };
    state = "restarting";
    logger.error(
      LOG,
      `Yayın durdu (${run.exitSignal ?? `kod ${run.exitCode}`})` +
        (run.stderrTail.length ? `: ${run.stderrTail.join(" | ")}` : "") +
        ` — ${retryDelay / 1000} sn sonra yeniden denenecek.`,
    );
    scheduleRetry();
  }

  function scheduleRetry() {
    if (retryTimer || !desired || shuttingDown) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!desired) return;
      serialize(() => doStart(desired, { isRetry: true })).catch(() => {});
    }, retryDelay);
    retryTimer.unref?.();
    retryDelay = Math.min(retryDelay * 2, 15_000);
  }

  async function doStart(target, { isRetry = false, forceRestart = false } = {}) {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (shuttingDown) throw new CameraError("SHUTTING_DOWN", 503, "Uygulama kapanıyor.");

    if (current && !current.exited) {
      const same =
        current.target.host === target.host &&
        current.target.port === target.port &&
        current.settingsKey === settingsKey();
      if (same && !isRetry && !forceRestart && state === "running") return status();
      await killRun(current);
    }

    desired = { ...target };
    state = isRetry ? "restarting" : "starting";

    try {
      let encoder = await resolveEncoder(settings.encoder);

      if (settings.device !== "testsrc") {
        if (!deviceExists(settings.device)) {
          throw new CameraError("CAMERA_NOT_FOUND", 503, `${settings.device} bulunamadı.`);
        }
        const { holders } = await findHolders(settings.device);
        if (holders.length > 0) {
          throw new CameraError(
            "CAMERA_BUSY",
            409,
            `${settings.device} başka bir süreç tarafından kullanılıyor.`,
            { holders },
          );
        }
      }

      try {
        await launch(encoder, target);
      } catch (error) {
        const fallback =
          settings.encoder === "auto" &&
          HW_ENCODERS.includes(encoder) &&
          !["FFMPEG_NOT_FOUND", "START_ABORTED"].includes(error.code);
        if (!fallback) throw error;

        hwFailed.add(encoder);
        logger.error(LOG, `${encoder} ile yayın başlatılamadı, yazılım encoder'ına geçiliyor.`);
        encoder = await resolveEncoder("auto");
        await launch(encoder, target);
      }

      state = "running";
      lastError = null;
      logger.log(
        LOG,
        `Yayın başladı -> ${target.host}:${target.port} ` +
          `(${encoder}, ${settings.width}x${settings.height} @ ${settings.fps} fps, ${settings.bitrateKbps} kbps).`,
      );
      return status();
    } catch (error) {
      const cameraError = error instanceof CameraError ? error : spawnError(error);
      lastError = {
        code: cameraError.code,
        message: cameraError.message,
        ...(cameraError.details ? { details: cameraError.details } : {}),
      };

      const permanent = ["FFMPEG_NOT_FOUND", "NO_H264_ENCODER", "ENCODER_NOT_AVAILABLE", "SHUTTING_DOWN"];
      if (isRetry && desired && !permanent.includes(cameraError.code)) {
        state = "restarting";
        scheduleRetry();
      } else {
        state = "error";
        desired = null;
      }
      throw cameraError;
    }
  }

  // ------------------------------------------------------------ dış arayüz

  function start(target) {
    return serialize(() => {
      retryDelay = 2000;
      return doStart(target);
    });
  }

  function stop() {
    return serialize(async () => {
      const wasActive = Boolean(desired) || Boolean(current && !current.exited);
      desired = null;
      clearTimeout(retryTimer);
      retryTimer = null;
      await killRun(current);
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
      if (changed && desired) {
        // Çalışan yayın yeni ayarlarla yeniden başlatılır.
        return doStart(desired, { forceRestart: true });
      }
      return status();
    });
  }

  function isActive() {
    return Boolean(desired) || Boolean(current && !current.exited);
  }

  function status() {
    const run = current && !current.exited ? current : null;
    return {
      transport: "RTP_H264_UDP",
      state,
      streaming: state === "running" && Boolean(run),
      target: desired ? { ...desired } : null,
      encoder: run?.encoder ?? null,
      pid: run?.child.pid ?? null,
      frames: run?.frames ?? 0,
      uptimeMs: run ? Math.round(now() - run.startedAt) : 0,
      settings: { ...settings },
      lastError,
    };
  }

  function getSdp({ deviceIp, clientIp, port }) {
    const encoder = current && !current.exited ? current.encoder : null;
    return buildSdp({ deviceIp, clientIp, port, settings, encoder });
  }

  async function shutdown() {
    shuttingDown = true;
    desired = null;
    clearTimeout(retryTimer);
    clearInterval(watchdog);
    await killRun(current, 800);
    state = "idle";
  }

  // Önceki bir çalışmadan kalmış (bize ait işaretli) FFmpeg süreçlerini temizle.
  // Yalnızca FFMPEG_MARKER içeren komut satırları etkilenir.
  async function cleanupStale() {
    if (process.platform !== "linux") return;
    await runCommand(execFileImpl, "pkill", ["-f", FFMPEG_MARKER], 3000);
  }

  return {
    start,
    stop,
    updateSettings,
    status,
    isActive,
    getSdp,
    detectCapabilities,
    cleanupStale,
    shutdown,
    getSettings: () => ({ ...settings }),
  };
}

module.exports = {
  createLocalCamera,
  CameraError,
  buildFfmpegArgs,
  buildSdp,
  parseEncoders,
  h264Level,
  profileLevelId,
  validateSettings,
  FFMPEG_MARKER,
  ENCODERS,
  RESOLUTION_PRESETS,
};

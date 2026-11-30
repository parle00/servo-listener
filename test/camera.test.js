const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  createLocalCamera,
  buildFfmpegArgs,
  buildSdp,
  parseEncoders,
  h264Level,
  profileLevelId,
  validateSettings,
  FFMPEG_MARKER,
} = require("../services/camera.service");
const { findDeviceHolders, waitForDeviceRelease } = require("../services/device-resource");
const { createFakeSpawn, createFakeExecFile, silentLogger, waitFor } = require("./helpers");

const SETTINGS = {
  width: 1280,
  height: 720,
  fps: 30,
  bitrateKbps: 2500,
  inputFormat: "mjpeg",
  gop: 0,
  encoder: "auto",
};
const TARGET = { host: "192.168.1.50", port: 5000 };

function makeCamera({ spawn, execFile, holders = [], deviceExists = true, settings = {}, ...rest } = {}) {
  const spawnImpl = spawn ?? createFakeSpawn();
  const execFileImpl = execFile ?? createFakeExecFile();
  const logger = silentLogger();
  const camera = createLocalCamera({
    settings: { ...SETTINGS, ...settings },
    device: "/dev/video0",
    logger,
    spawnImpl,
    execFileImpl,
    findHolders: async () => ({ supported: true, holders }),
    deviceExists: () => deviceExists,
    setPriority: () => {},
    startTimeoutMs: 500,
    stopGraceMs: 100,
    ...rest,
  });
  return { camera, spawn: spawnImpl, execFile: execFileImpl, logger };
}

// ------------------------------------------------------------------ saf fonksiyonlar

test("FFmpeg argümanları: libx264, düşük gecikme, RTP unicast, işaretli", () => {
  const args = buildFfmpegArgs({ ...SETTINGS, device: "/dev/video0" }, "libx264", TARGET);
  const joined = args.join(" ");
  assert.match(joined, /-f v4l2 .*-input_format mjpeg -framerate 30 -video_size 1280x720 -i \/dev\/video0/);
  assert.match(joined, /-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -level:v 3\.1/);
  assert.match(joined, /-x264-params repeat-headers=1/);
  assert.match(joined, /-g 30 -b:v 2500k/);
  assert.ok(joined.includes(`title=${FFMPEG_MARKER}`));
  assert.ok(args.at(-1) === "rtp://192.168.1.50:5000?pkt_size=1200");
  assert.ok(joined.includes("-f rtp -payload_type 96"));
  assert.ok(!FFMPEG_MARKER.includes("servo-listener-camera"), "VDO.Ninja işaretiyle çakışmamalı");
});

test("FFmpeg argümanları: donanım encoder'ı ve 1080p", () => {
  const args = buildFfmpegArgs(
    { ...SETTINGS, width: 1920, height: 1080, device: "/dev/video0" },
    "h264_v4l2m2m",
    TARGET,
  );
  const joined = args.join(" ");
  assert.match(joined, /-c:v h264_v4l2m2m -bsf:v dump_extra/);
  assert.match(joined, /-video_size 1920x1080/);
  assert.throws(() => buildFfmpegArgs(SETTINGS, "nope", TARGET), { code: "ENCODER_NOT_AVAILABLE" });
});

test("H.264 seviyesi ve profile-level-id", () => {
  assert.equal(h264Level(1280, 720, 30).name, "3.1");
  assert.equal(h264Level(1920, 1080, 30).name, "4.0");
  assert.equal(h264Level(640, 480, 30).name, "3.0");
  assert.equal(profileLevelId(h264Level(1280, 720, 30)), "42e01f");
  assert.equal(profileLevelId(h264Level(1920, 1080, 30)), "42e028");
});

test("SDP: H.264/90000, packetization-mode=1, istemci adresi ve port", () => {
  const sdp = buildSdp({
    deviceIp: "192.168.1.1",
    clientIp: "192.168.1.50",
    port: 5000,
    settings: SETTINGS,
    encoder: "libx264",
    sessionId: 1,
  });
  assert.equal(
    sdp,
    [
      "v=0",
      "o=- 1 1 IN IP4 192.168.1.1",
      "s=Rascal Local Camera",
      "c=IN IP4 192.168.1.50",
      "t=0 0",
      "m=video 5000 RTP/AVP 96",
      "a=rtpmap:96 H264/90000",
      "a=fmtp:96 packetization-mode=1;profile-level-id=42e01f",
      "a=framerate:30",
      "",
    ].join("\r\n"),
  );
  const hw = buildSdp({ deviceIp: "a", clientIp: "b", port: 5000, settings: SETTINGS, encoder: "h264_v4l2m2m" });
  assert.match(hw, /a=fmtp:96 packetization-mode=1\r\n/);
});

test("encoder listesi ayrıştırma", () => {
  const out = [
    "Encoders:",
    " V..... = Video",
    " V....D libx264              libx264 H.264",
    " V....D h264_v4l2m2m         V4L2 mem2mem H.264 encoder wrapper",
    " A....D aac                  AAC",
  ].join("\n");
  const names = parseEncoders(out);
  assert.ok(names.has("libx264"));
  assert.ok(names.has("h264_v4l2m2m"));
  assert.ok(!names.has("aac"));
  assert.ok(!names.has("="));
});

test("ayar doğrulama: 1080p seçilebilir, geçersiz değerler reddedilir", () => {
  const base = { ...SETTINGS, device: "/dev/video0" };
  assert.deepEqual(
    { w: validateSettings({ resolution: "1080p" }, base).width, h: validateSettings({ resolution: "1080p" }, base).height },
    { w: 1920, h: 1080 },
  );
  assert.equal(validateSettings({ fps: 15, bitrateKbps: 1500, encoder: "libx264" }, base).fps, 15);
  for (const bad of [
    { fps: 0 },
    { fps: 61 },
    { width: 1921 },
    { width: 1279 },
    { bitrateKbps: 50 },
    { encoder: "h265" },
    { resolution: "4k" },
    { device: "/etc/passwd" },
    { inputFormat: "mjpeg; rm -rf /" },
    [],
  ]) {
    assert.throws(() => validateSettings(bad, base), { code: "BAD_REQUEST" }, JSON.stringify(bad));
  }
});

// ------------------------------------------------------------------ servis

test("kamera başlatma ve durdurma: tek FFmpeg, hedef istemci", async () => {
  const { camera, spawn } = makeCamera();
  const status = await camera.start(TARGET);
  assert.equal(status.state, "running");
  assert.equal(status.streaming, true);
  assert.equal(status.encoder, "libx264");
  assert.deepEqual(status.target, TARGET);
  assert.equal(spawn.children.length, 1);
  assert.equal(spawn.children[0].args.at(-1), "rtp://192.168.1.50:5000?pkt_size=1200");

  // Aynı hedefle tekrar başlatma yeni süreç açmaz.
  await camera.start(TARGET);
  assert.equal(spawn.children.length, 1);

  const stopped = await camera.stop();
  assert.equal(stopped.state, "idle");
  assert.equal(stopped.streaming, false);
  assert.equal(spawn.alive().length, 0);
  assert.deepEqual(spawn.children[0].signals, ["SIGTERM"]);
  await camera.shutdown();
});

test("eşzamanlı başlatma istekleri kontrolsüz FFmpeg oluşturmaz", async () => {
  const { camera, spawn } = makeCamera();
  await Promise.allSettled([
    camera.start(TARGET),
    camera.start({ ...TARGET, port: 5002 }),
    camera.start({ ...TARGET, port: 5004 }),
  ]);
  assert.equal(spawn.alive().length, 1);
  assert.equal(camera.status().target.port, 5004);
  await camera.shutdown();
  assert.equal(spawn.alive().length, 0);
});

test("FFmpeg kurulu değilse: hata raporlanır, uygulama çökmez", async () => {
  const { camera, spawn } = makeCamera({ execFile: createFakeExecFile({ missing: true }) });
  const caps = await camera.detectCapabilities();
  assert.equal(caps.ffmpegAvailable, false);
  assert.equal(caps.error, "FFMPEG_NOT_FOUND");
  await assert.rejects(camera.start(TARGET), { code: "FFMPEG_NOT_FOUND", status: 503 });
  assert.equal(spawn.children.length, 0);
  assert.equal(camera.status().state, "error");
  assert.equal(camera.status().lastError.code, "FFMPEG_NOT_FOUND");
  await camera.shutdown();
});

test("FFmpeg spawn ENOENT (çalışma sırasında silinmiş) çökertmez", async () => {
  const { camera } = makeCamera({ spawn: createFakeSpawn({ failWith: "ENOENT" }) });
  await assert.rejects(camera.start(TARGET), { code: "FFMPEG_NOT_FOUND" });
  await camera.shutdown();
});

test("auto: donanım encoder testi başarısızsa yazılım encoder'ı seçilir", async () => {
  const execFile = createFakeExecFile({ encoders: ["h264_v4l2m2m", "libx264"], hwWorks: false });
  const { camera, spawn } = makeCamera({ execFile });
  const status = await camera.start(TARGET);
  assert.equal(status.encoder, "libx264");
  assert.ok(spawn.children[0].args.includes("libx264"));
  await camera.shutdown();
});

test("auto: donanım encoder testi başarılıysa h264_v4l2m2m kullanılır", async () => {
  const execFile = createFakeExecFile({ encoders: ["h264_v4l2m2m", "libx264"], hwWorks: true });
  const { camera } = makeCamera({ execFile });
  assert.equal((await camera.start(TARGET)).encoder, "h264_v4l2m2m");
  await camera.shutdown();
});

test("auto: donanım encoder'ı çalışırken başarısız olursa yazılıma düşer", async () => {
  const execFile = createFakeExecFile({ encoders: ["h264_v4l2m2m", "libx264"], hwWorks: true });
  let call = 0;
  const good = createFakeSpawn();
  const bad = createFakeSpawn({ exitImmediately: { code: 1, stderr: "Could not open encoder" } });
  const spawn = (...args) => (call++ === 0 ? bad(...args) : good(...args));
  const { camera } = makeCamera({ execFile, spawn });
  const status = await camera.start(TARGET);
  assert.equal(status.encoder, "libx264");
  await camera.shutdown();
});

test("açıkça istenen encoder yoksa 422", async () => {
  const { camera } = makeCamera({ settings: { encoder: "h264_v4l2m2m" } });
  await assert.rejects(camera.start(TARGET), { code: "ENCODER_NOT_AVAILABLE", status: 422 });
  await camera.shutdown();
});

test("başlatma başarısızsa FFmpeg hata metniyle döner", async () => {
  const { camera } = makeCamera({
    spawn: createFakeSpawn({ exitImmediately: { code: 1, stderr: "/dev/video0: Device or resource busy" } }),
  });
  await assert.rejects(camera.start(TARGET), (error) => {
    assert.equal(error.code, "START_FAILED");
    assert.match(error.message, /Device or resource busy/);
    return true;
  });
  await camera.shutdown();
});

test("kameradan kare gelmezse zaman aşımı ve süreç temizlenir", async () => {
  const spawn = createFakeSpawn({ autoFrames: false });
  const { camera } = makeCamera({ spawn });
  await assert.rejects(camera.start(TARGET), { code: "START_TIMEOUT" });
  await waitFor(() => spawn.alive().length === 0);
  await camera.shutdown();
});

test("kamera başka süreçte açıksa CAMERA_BUSY; süreç sonlandırılmaz", async () => {
  const { camera, spawn } = makeCamera({ holders: [{ pid: 4242, name: "cheese" }] });
  await assert.rejects(camera.start(TARGET), (error) => {
    assert.equal(error.code, "CAMERA_BUSY");
    assert.deepEqual(error.details.holders, [{ pid: 4242, name: "cheese" }]);
    return true;
  });
  assert.equal(spawn.children.length, 0);
  await camera.shutdown();
});

test("kamera aygıtı yoksa CAMERA_NOT_FOUND", async () => {
  const { camera } = makeCamera({ deviceExists: false });
  await assert.rejects(camera.start(TARGET), { code: "CAMERA_NOT_FOUND" });
  await camera.shutdown();
});

test("SIGTERM'e yanıt vermeyen FFmpeg SIGKILL ile temizlenir", async () => {
  const spawn = createFakeSpawn({ ignoreSigterm: true });
  const { camera } = makeCamera({ spawn });
  await camera.start(TARGET);
  await camera.stop();
  assert.deepEqual(spawn.children[0].signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(spawn.alive().length, 0);
  await camera.shutdown();
});

test("kapanışta (shutdown) çalışan FFmpeg sonlandırılır", async () => {
  const { camera, spawn } = makeCamera();
  await camera.start(TARGET);
  await camera.shutdown();
  assert.equal(spawn.alive().length, 0);
  await assert.rejects(camera.start(TARGET), { code: "SHUTTING_DOWN" });
  assert.equal(spawn.children.length, 1);
});

test("yayın beklenmedik şekilde durursa yeniden başlatılır (tek süreç)", async () => {
  const { camera, spawn } = makeCamera();
  await camera.start(TARGET);
  // retryDelay'i beklememek için: süreç çökmesini simüle et
  spawn.children[0].exit(1, null);
  await waitFor(() => camera.status().state === "restarting");
  await waitFor(() => spawn.children.length === 2, { timeoutMs: 3000 });
  await waitFor(() => camera.status().state === "running");
  assert.equal(spawn.alive().length, 1);
  await camera.shutdown();
  assert.equal(spawn.alive().length, 0);
});

test("ayar değişikliği çalışan yayını yeni ayarlarla yeniden başlatır", async () => {
  const { camera, spawn } = makeCamera();
  await camera.start(TARGET);
  const status = await camera.updateSettings({ resolution: "1080p", bitrateKbps: 4000 });
  assert.equal(status.settings.width, 1920);
  assert.equal(spawn.children.length, 2);
  assert.equal(spawn.alive().length, 1);
  assert.ok(spawn.children[1].args.includes("1920x1080"));
  assert.ok(spawn.children[1].args.includes("4000k"));
  await camera.shutdown();
});

// ------------------------------------------------------------------ aygıt kullanımı

test("findDeviceHolders: /proc taraması (sahte /proc)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proc-"));
  const device = path.join(root, "video0");
  fs.writeFileSync(device, "");
  const realDevice = fs.realpathSync(device);

  fs.mkdirSync(path.join(root, "proc", "100", "fd"), { recursive: true });
  fs.writeFileSync(path.join(root, "proc", "100", "comm"), "ffmpeg\n");
  fs.symlinkSync(realDevice, path.join(root, "proc", "100", "fd", "3"));
  fs.mkdirSync(path.join(root, "proc", "200", "fd"), { recursive: true });
  fs.symlinkSync("/dev/null", path.join(root, "proc", "200", "fd", "0"));
  fs.mkdirSync(path.join(root, "proc", "self"), { recursive: true });

  const opts = { procRoot: path.join(root, "proc"), platform: "linux" };
  const result = await findDeviceHolders(device, opts);
  assert.deepEqual(result, { supported: true, holders: [{ pid: 100, name: "ffmpeg" }] });

  assert.deepEqual(await findDeviceHolders(device, { ...opts, platform: "darwin" }), {
    supported: false,
    holders: [],
  });

  const released = await waitForDeviceRelease(device, {
    timeoutMs: 100,
    intervalMs: 20,
    find: (d) => findDeviceHolders(d, opts),
  });
  assert.equal(released.released, false);

  fs.unlinkSync(path.join(root, "proc", "100", "fd", "3"));
  const again = await waitForDeviceRelease(device, { timeoutMs: 100, find: (d) => findDeviceHolders(d, opts) });
  assert.equal(again.released, true);
  fs.rmSync(root, { recursive: true, force: true });
});

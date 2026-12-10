const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createLocalCamera, ffmpegArgs, validateSettings, FFMPEG_MARKER } = require("../services/local-camera");
const { findDeviceHolders } = require("../services/device-resource");
const { createFakeSpawn, createFakeExecFile, silentLogger, waitFor } = require("./helpers");

const SETTINGS = { width: 640, height: 480, fps: 30, bitrateKbps: 1500, inputFormat: "yuyv422", keyframeIntervalMs: 1000 };

function fakeTrack() {
  return {
    written: [],
    sourceChanges: 0,
    writeRtp(packet) {
      this.written.push(packet);
    },
    notifySourceChanged() {
      this.sourceChanges++;
    },
  };
}

function makeCamera({ spawn, execFile, holders = [], deviceExists = true, ...rest } = {}) {
  const spawnImpl = spawn ?? createFakeSpawn();
  const logger = silentLogger();
  const track = fakeTrack();
  const camera = createLocalCamera({
    settings: SETTINGS,
    device: "/dev/video0",
    logger,
    createTrack: () => track,
    spawnImpl,
    execFileImpl: execFile ?? createFakeExecFile(),
    findHolders: async () => ({ supported: true, holders }),
    deviceExists: () => deviceExists,
    setPriority: () => {},
    startTimeoutMs: 500,
    stopGraceMs: 100,
    ...rest,
  });
  return { camera, spawn: spawnImpl, logger, track };
}

test("FFmpeg argümanları: libx264 düşük gecikme, kare kopyalama yok, yerel RTP", () => {
  const args = ffmpegArgs({ ...SETTINGS, device: "/dev/video0" }, 40000);
  const joined = args.join(" ");
  assert.match(
    joined,
    /-f v4l2 -thread_queue_size 4 -input_format yuyv422 -framerate 30 -video_size 640x480 -fflags nobuffer -flags low_delay -i \/dev\/video0/,
  );
  assert.match(joined, /-an -fps_mode passthrough -pix_fmt yuv420p -c:v libx264 -preset ultrafast -tune zerolatency/);
  assert.match(joined, /-bf 0 -sc_threshold 0 -forced-idr 1 -x264-params repeat-headers=1/);
  assert.match(joined, /-b:v 1500k -maxrate 1500k -bufsize 375k -g 30 -force_key_frames expr:gte\(t,n_forced\*1\)/);
  assert.ok(joined.includes(`title=${FFMPEG_MARKER}`));
  assert.equal(args.at(-1), "rtp://127.0.0.1:40000?pkt_size=1200&rtcpport=40000");
});

test("ayar doğrulama", () => {
  const next = validateSettings({ resolution: "720p", bitrateKbps: 2500, keyframeIntervalMs: 500 }, SETTINGS);
  assert.deepEqual([next.width, next.height, next.bitrateKbps, next.keyframeIntervalMs], [1280, 720, 2500, 500]);
  for (const bad of [{ fps: 0 }, { bitrateKbps: 50 }, { resolution: "4k" }, { device: "/etc/passwd" }, { inputFormat: "x" }, []]) {
    assert.throws(() => validateSettings(bad, SETTINGS), { code: "BAD_REQUEST" }, JSON.stringify(bad));
  }
});

test("başlatma ilk RTP paketiyle doğrulanır; paketler werift izine yazılır", async () => {
  const { camera, spawn, track } = makeCamera();
  const status = await camera.start();
  assert.equal(status.state, "running");
  assert.equal(spawn.children.length, 1);
  await waitFor(() => track.written.length >= 1);
  assert.equal(track.sourceChanges, 1, "yeni FFmpeg = kaynak değişti (sıra no süreklisi)");

  spawn.children[0].emitFrames(5);
  await waitFor(() => camera.status().stats.frames >= 6);
  // Aynı çağrı yeni süreç açmaz.
  await camera.start();
  assert.equal(spawn.children.length, 1);

  const stopped = await camera.stop();
  assert.equal(stopped.state, "idle");
  assert.equal(spawn.alive().length, 0);
  await camera.shutdown();
});

test("RTCP ve geçersiz paketler ize yazılmaz", async () => {
  const { camera, spawn, track } = makeCamera();
  await camera.start();
  await waitFor(() => track.written.length === 1);
  const port = Number(/^rtp:\/\/127\.0\.0\.1:(\d+)/.exec(spawn.children[0].args.at(-1))[1]);
  const dgram = require("node:dgram");
  const socket = dgram.createSocket("udp4");
  const rtcp = Buffer.alloc(28);
  rtcp[0] = 0x80;
  rtcp[1] = 200; // gönderici raporu
  for (const packet of [rtcp, Buffer.from([1, 2, 3])]) {
    await new Promise((resolve) => socket.send(packet, port, "127.0.0.1", resolve));
  }
  spawn.children[0].emitFrames(1);
  await waitFor(() => track.written.length === 2);
  socket.close();
  assert.equal(camera.status().stats.packets, 2);
  await camera.shutdown();
});

test("FFmpeg kurulu değilse: FFMPEG_NOT_FOUND, uygulama çökmez", async () => {
  const { camera } = makeCamera({ spawn: createFakeSpawn({ failWith: "ENOENT" }) });
  await assert.rejects(camera.start(), { code: "FFMPEG_NOT_FOUND" });
  assert.equal(camera.status().state, "error");
  const caps = await makeCamera({ execFile: createFakeExecFile({ missing: true }) }).camera.detectFfmpeg();
  assert.deepEqual(caps, { available: false, libx264: false, error: "FFMPEG_NOT_FOUND" });
  await camera.shutdown();
});

test("kamera başka süreçte açıksa CAMERA_BUSY; süreç sonlandırılmaz", async () => {
  const { camera, spawn } = makeCamera({ holders: [{ pid: 4242, name: "cheese" }] });
  await assert.rejects(camera.start(), (error) => {
    assert.equal(error.code, "CAMERA_BUSY");
    assert.deepEqual(error.details.holders, [{ pid: 4242, name: "cheese" }]);
    return true;
  });
  assert.equal(spawn.children.length, 0);
  await camera.shutdown();
});

test("kamera aygıtı yoksa CAMERA_NOT_FOUND", async () => {
  const { camera } = makeCamera({ deviceExists: false });
  await assert.rejects(camera.start(), { code: "CAMERA_NOT_FOUND" });
  await camera.shutdown();
});

test("kameradan paket gelmezse zaman aşımı ve süreç temizlenir", async () => {
  const spawn = createFakeSpawn({ autoFrames: false });
  const { camera } = makeCamera({ spawn });
  await assert.rejects(camera.start(), { code: "START_TIMEOUT" });
  await waitFor(() => spawn.alive().length === 0);
  await camera.shutdown();
});

test("başlatma hatası FFmpeg hata metniyle döner", async () => {
  const { camera } = makeCamera({ spawn: createFakeSpawn({ exitImmediately: { code: 1, stderr: "/dev/video0: Device or resource busy" } }) });
  await assert.rejects(camera.start(), (error) => {
    assert.equal(error.code, "START_FAILED");
    assert.match(error.message, /Device or resource busy/);
    return true;
  });
  await camera.shutdown();
});

test("SIGTERM'e yanıt vermeyen FFmpeg SIGKILL ile temizlenir", async () => {
  const spawn = createFakeSpawn({ ignoreSigterm: true });
  const { camera } = makeCamera({ spawn });
  await camera.start();
  await camera.stop();
  assert.deepEqual(spawn.children[0].signals, ["SIGTERM", "SIGKILL"]);
  await camera.shutdown();
});

test("yayın beklenmedik şekilde durursa yeniden başlatılır (tek süreç)", async () => {
  const { camera, spawn, track } = makeCamera();
  await camera.start();
  spawn.children[0].exit(1, null);
  await waitFor(() => camera.status().state === "restarting");
  await waitFor(() => camera.status().state === "running", { timeoutMs: 4000 });
  assert.equal(spawn.children.length, 2);
  assert.equal(spawn.alive().length, 1);
  await waitFor(() => track.sourceChanges === 2);
  assert.equal(camera.status().stats.restarts, 1);
  await camera.shutdown();
  assert.equal(spawn.alive().length, 0);
});

test("ayar değişikliği çalışan yayını yeni ayarlarla yeniden başlatır", async () => {
  const { camera, spawn } = makeCamera();
  await camera.start();
  const status = await camera.updateSettings({ resolution: "720p" });
  assert.equal(status.settings.width, 1280);
  assert.equal(spawn.children.length, 2);
  assert.equal(spawn.alive().length, 1);
  assert.ok(spawn.children[1].args.includes("1280x720"));
  // Yayın yokken ayar değişikliği süreç açmaz.
  await camera.stop();
  await camera.updateSettings({ fps: 15 });
  assert.equal(spawn.children.length, 2);
  await camera.shutdown();
});

test("kapanışta FFmpeg sonlandırılır, yeni başlatma reddedilir", async () => {
  const { camera, spawn } = makeCamera();
  await camera.start();
  await camera.shutdown();
  assert.equal(spawn.alive().length, 0);
  await assert.rejects(camera.start(), { code: "SHUTTING_DOWN" });
});

// ------------------------------------------------------------------ kamera kaynağı (usb | rtsp)

const RTSP_URL = "rtsp://192.168.1.1:7070/webcam";

test("RTSP kaynağı: -rtsp_transport udp, -i öncesinde; V4L2 seçenekleri yok; çıkış USB ile aynı", () => {
  const rtsp = ffmpegArgs({ ...SETTINGS, device: "/dev/video0", source: "rtsp", rtspUrl: RTSP_URL }, 40000);
  const usb = ffmpegArgs({ ...SETTINGS, device: "/dev/video0", source: "usb" }, 40000);
  const joined = rtsp.join(" ");
  assert.match(joined, /-rtsp_transport udp -fflags nobuffer -flags low_delay -i rtsp:\/\/192\.168\.1\.1:7070\/webcam -an/);
  assert.ok(rtsp.indexOf("-rtsp_transport") < rtsp.indexOf("-i"));
  for (const v4l2Only of ["-f v4l2", "-input_format", "-framerate", "-video_size", "/dev/video0"]) {
    assert.ok(!joined.includes(v4l2Only), `${v4l2Only} RTSP'ye uygulanmamalı`);
  }
  // FFmpeg -> H.264 -> RTP çıkışı iki kaynakta da aynı.
  assert.deepEqual(rtsp.slice(rtsp.indexOf("-an")), usb.slice(usb.indexOf("-an")));
  // Kaynak verilmezse USB (eski davranış).
  assert.deepEqual(ffmpegArgs({ ...SETTINGS, device: "/dev/video0" }, 40000), usb);
});

test("RTSP kaynağı: USB aygıt denetimi atlanır, FFmpeg URL ile başlar; URL durum yanıtında yok", async () => {
  const { camera, spawn } = makeCamera({
    source: "rtsp",
    rtspUrl: "rtsp://admin:secret@192.168.1.1:7070/webcam",
    deviceExists: false, // USB kamera takılı değil
    holders: [{ pid: 1, name: "başka" }],
  });
  const status = await camera.start();
  assert.equal(status.state, "running");
  assert.equal(status.source, "rtsp");
  assert.ok(spawn.children[0].args.includes("rtsp://admin:secret@192.168.1.1:7070/webcam"));
  assert.ok(!JSON.stringify(camera.status()).includes("secret"), "kimlik bilgisi durum yanıtında olmamalı");
  assert.ok(!JSON.stringify(camera.status()).includes("rtsp://"), "URL durum yanıtında olmamalı");
  await camera.shutdown();
});

test("RTSP: FFmpeg hata metnindeki URL kimlik bilgileri gizlenir", async () => {
  const { camera, logger } = makeCamera({
    source: "rtsp",
    rtspUrl: "rtsp://admin:secret@192.168.1.1:7070/webcam",
    spawn: createFakeSpawn({ exitImmediately: { code: 1, stderr: "rtsp://admin:secret@192.168.1.1:7070/webcam: Connection refused" } }),
  });
  await assert.rejects(camera.start(), (error) => {
    assert.equal(error.code, "START_FAILED");
    assert.match(error.message, /rtsp:\/\/\*\*\*@192\.168\.1\.1:7070\/webcam: Connection refused/);
    assert.ok(!error.message.includes("secret"));
    return true;
  });
  assert.ok(!logger.errors.join(" ").includes("secret"));
  await camera.shutdown();
});

test("geçersiz kaynak ya da boş RTSP URL: anlaşılır hata, FFmpeg açılmaz, yeniden denenmez", async () => {
  for (const [options, expected] of [
    [{ source: "wifi" }, /LOCAL_CAMERA_SOURCE geçersiz: "wifi". Geçerli değerler: usb, rtsp\./],
    [{ source: "rtsp", rtspUrl: "" }, /LOCAL_CAMERA_SOURCE=rtsp için LOCAL_CAMERA_RTSP_URL gerekli/],
    [{ source: "rtsp", rtspUrl: "http://192.168.1.1:7070/webcam" }, /LOCAL_CAMERA_RTSP_URL geçersiz/],
  ]) {
    const { camera, spawn, logger } = makeCamera(options);
    assert.ok(logger.errors.some((line) => expected.test(line)), "açılışta loglanmalı");
    await assert.rejects(camera.start(), (error) => {
      assert.equal(error.code, "CAMERA_CONFIG_INVALID");
      assert.match(error.message, expected);
      return true;
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(spawn.children.length, 0);
    assert.equal(camera.status().state, "error");
    assert.equal(camera.status().lastError.code, "CAMERA_CONFIG_INVALID");
    await camera.shutdown();
  }
});

test("kaynak .env'den okunur (varsayılan usb) ve LOCAL ile REMOTE'un ortak kamera servisine geçer", () => {
  const { loadConfig } = require("../config");
  const { createApp } = require("../services/app");
  const { fakePwm, fakeSignalRModule } = require("./helpers");
  const load = (env) => loadConfig(env, { readFile: () => { throw new Error("yok"); } });
  assert.equal(load({}).camera.source, "usb");
  assert.equal(load({}).camera.rtspUrl, "");
  const config = load({ LOCAL_CAMERA_SOURCE: " RTSP ", LOCAL_CAMERA_RTSP_URL: ` ${RTSP_URL} ` });
  assert.equal(config.camera.source, "rtsp");
  assert.equal(config.camera.rtspUrl, RTSP_URL);
  const app = createApp(config, { logger: silentLogger(), pwm: fakePwm(), signalRModule: fakeSignalRModule() });
  assert.equal(app.localCamera.status().source, "rtsp");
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

  fs.rmSync(root, { recursive: true, force: true });
});

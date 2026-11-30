// Gerçek FFmpeg (test deseni) -> yerel kamera -> werift WebRTC -> istemci.
// FFmpeg (libx264) yoksa atlanır.

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

const { loadConfig } = require("../config");
const { createApp } = require("../services/app");
const { connect, isKeyframeStart } = require("../tools/local-client");
const { fakePwm, fakeSignalRModule, fakeRemoteCamera, silentLogger, waitFor } = require("./helpers");

const ffmpegOk = (() => {
  try {
    const result = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 });
    return result.status === 0 && /\slibx264\s/.test(result.stdout);
  } catch {
    return false;
  }
})();

test("gerçek FFmpeg: görüntü WebRTC ile gelir, IDR ~1 sn'de bir, ayar değişikliği yayını sürdürür", { skip: ffmpegOk ? false : "ffmpeg (libx264) yok", timeout: 30_000 }, async () => {
  const KEY_HEX = "33".repeat(32);
  const config = loadConfig(
    { LOCAL_PAIRING_KEY: KEY_HEX, CAMERA_DEVICE: "testsrc", LOCAL_API_HOST: "127.0.0.1", LOCAL_API_PORT: "0" },
    { readFile: () => { throw new Error("yok"); } },
  );
  const app = createApp(config, {
    logger: silentLogger(),
    pwm: fakePwm(),
    signalRModule: fakeSignalRModule({ failStart: true }),
    remoteCamera: fakeRemoteCamera(),
    waitRelease: async () => ({ released: true, verified: false, holders: [] }),
    localCameraOptions: { setPriority: () => {} },
  });
  await app.start();
  await waitFor(() => app.api.status().listening);

  const video = { frames: 0, keyframes: 0, frameKey: false };
  const link = await connect({ host: "127.0.0.1", apiPort: app.api.status().port, clientId: "ffmpeg-test" }, Buffer.from(KEY_HEX, "hex"), {
    onRtp: (rtp) => {
      if (rtp.payload.length && isKeyframeStart(rtp.payload)) video.frameKey = true;
      if (!rtp.header.marker) return;
      video.frames++;
      if (video.frameKey) video.keyframes++;
      video.frameKey = false;
    },
  });
  try {
    await waitFor(() => video.frames >= 60, { timeoutMs: 10_000 });
    assert.ok(video.keyframes >= 1 && video.keyframes <= 4, `IDR sayısı ${video.keyframes} / ${video.frames} kare`);

    const before = video.frames;
    const cam = await link.control("camera", { settings: { resolution: "720p" } });
    assert.equal(cam.camera.settings.width, 1280);
    await waitFor(() => video.frames >= before + 30, { timeoutMs: 10_000 });
    assert.equal(app.localCamera.status().stats.restarts, 0);
  } finally {
    await link.close();
    await app.stop();
  }
  assert.equal(app.localCamera.status().streaming, false);
});

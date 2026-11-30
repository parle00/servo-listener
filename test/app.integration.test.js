// Uçtan uca: gerçek HTTP ve UDP soketleri (127.0.0.1), sahte PWM / SignalR /
// FFmpeg / VDO.Ninja. İstemci olarak tools/local-client.js kullanılır.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig } = require("../config");
const { createApp } = require("../services/app");
const { LocalClient } = require("../tools/local-client");
const {
  fakePwm,
  fakeSignalRModule,
  fakeRemoteCamera,
  createFakeSpawn,
  createFakeExecFile,
  silentLogger,
  waitFor,
  sleep,
} = require("./helpers");

const KEY_HEX = "11".repeat(32);
const dutyFor = (angle) => Math.round((500 + (angle / 180) * 2000) * 1000);

function testConfig(mutate = () => {}) {
  const config = loadConfig(
    {
      LOCAL_PAIRING_KEY: KEY_HEX,
      SIGNALR_URL: "https://socket.example/hub",
      SIGNALR_USERNAME: "u",
      SIGNALR_PASSWORD: "p",
      DEVICE_ID: "rascal-test",
    },
    { readFile: () => { throw new Error("yok"); } },
  );
  config.local.apiHost = "127.0.0.1";
  config.local.apiPort = 0;
  config.local.udpHost = "127.0.0.1";
  config.local.udpPort = 0;
  config.local.bindRetryMs = 50;
  config.servo.smoothMs = 0;
  mutate(config);
  return config;
}

async function startApp({ config = testConfig(), signalROptions = { failStart: true }, ffmpegMissing = false } = {}) {
  const pwm = fakePwm();
  const signalRModule = fakeSignalRModule(signalROptions);
  const events = [];
  const spawn = createFakeSpawn();
  const logger = silentLogger();
  const app = createApp(config, {
    logger,
    pwm,
    signalRModule,
    remoteCamera: fakeRemoteCamera(events),
    waitRelease: async () => ({ released: true, verified: true, holders: [] }),
    localCameraOptions: {
      spawnImpl: spawn,
      execFileImpl: createFakeExecFile({ missing: ffmpegMissing }),
      findHolders: async () => ({ supported: true, holders: [] }),
      deviceExists: () => true,
      setPriority: () => {},
      stopGraceMs: 100,
    },
  });
  await app.start();
  await waitFor(() => app.api.status().listening && app.udp.status().listening);

  const client = new LocalClient({
    host: "127.0.0.1",
    apiPort: app.api.status().port,
    udpPort: app.udp.status().port,
    clientId: "it-client",
  });
  const base = `http://127.0.0.1:${app.api.status().port}`;
  return { app, pwm, signalRModule, events, spawn, client, base, logger };
}

test("internet/SignalR yokken yerel servisler çalışır: LOCAL akışın tamamı", async () => {
  const { app, pwm, signalRModule, events, spawn, client } = await startApp();
  try {
    const info = await client.request("GET", "/api/device/info");
    assert.equal(info.deviceId, "rascal-test");
    assert.equal(info.connectionMode, "REMOTE");
    assert.equal(info.signalr.connected, false, "SignalR'a bağlanılamadı (internet yok)");
    assert.equal(info.localUdp.listening, true);
    assert.deepEqual(info.supportedModes, ["REMOTE", "LOCAL"]);
    assert.equal(info.ports.videoRtp, 5000);
    assert.equal(JSON.stringify(info).includes(KEY_HEX), false, "anahtar sızmamalı");

    await client.startSession(Buffer.from(KEY_HEX, "hex"));
    const modeResult = await client.setMode("LOCAL");
    assert.equal(modeResult.mode, "LOCAL");
    assert.ok(events.includes("remote:stop"), "VDO.Ninja durdurulmalı");

    // UDP hareket komutları servoya ulaşır.
    client.sendMove(30, 120);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(150) && pwm.lastDuty(1) === dutyFor(120));

    // LOCAL modda SignalR hareketi uygulanmaz.
    signalRModule.built[0].emit("ReceiveAngles", { x: 0, y: 180 });
    await sleep(20);
    assert.equal(pwm.lastDuty(0), dutyFor(150));

    // Kamera: hedef IP oturumdan gelir; istemci başka IP veremez.
    const cam = await client.request("POST", "/api/camera/start", { port: 5004, host: "8.8.8.8" }, { signed: true });
    assert.equal(cam.camera.streaming, true);
    assert.deepEqual(cam.camera.target, { host: "127.0.0.1", port: 5004 });
    assert.equal(spawn.children.at(-1).args.at(-1), "rtp://127.0.0.1:5004?pkt_size=1200");
    assert.match(cam.sdp, /m=video 5004 RTP\/AVP 96/);
    assert.match(cam.sdp, /c=IN IP4 127\.0\.0\.1/);

    const sdp = await client.request("GET", "/api/camera/sdp", undefined, { signed: true });
    assert.match(sdp, /a=rtpmap:96 H264\/90000/);

    const settings = await client.request("PUT", "/api/camera/settings", { resolution: "1080p" }, { signed: true });
    assert.equal(settings.camera.settings.width, 1920);
    assert.equal(spawn.alive().length, 1);

    const status = await client.request("GET", "/api/camera/status");
    assert.equal(status.activeTransport, "RTP_H264_UDP");

    await client.request("POST", "/api/camera/stop", undefined, { signed: true });
    assert.equal(spawn.alive().length, 0);

    const servoStatus = await client.request("GET", "/api/servo/status");
    assert.equal(servoStatus.activeSource, "udp");
    assert.deepEqual(servoStatus.target, { x: 150, y: 120 });

    // Oturum kapanınca varsayılan moda (REMOTE) dönülür, servo yerinde kalır.
    await client.close();
    await waitFor(() => app.connection.getMode() === "REMOTE");
    assert.equal(events.at(-1), "remote:start");
    assert.equal(pwm.lastDuty(0), dutyFor(150));
    assert.equal(pwm.disabled.length, 0, "PWM kapatılmamalı, son pozisyon korunmalı");
  } finally {
    await client.close();
    await app.stop();
  }
});

test("REMOTE modda SignalR servoyu sürer, UDP uygulanmaz", async () => {
  const { app, pwm, signalRModule, client } = await startApp({ signalROptions: {} });
  try {
    assert.equal(app.signalr.status().connected, true);
    signalRModule.built[0].emit("ReceiveAngles", { x: 90, y: 110 });
    assert.equal(pwm.lastDuty(0), dutyFor(90));
    assert.equal(pwm.lastDuty(1), dutyFor(110));

    await client.startSession(Buffer.from(KEY_HEX, "hex"));
    client.sendMove(10, 100); // mod REMOTE
    await sleep(50);
    assert.equal(pwm.lastDuty(0), dutyFor(90));
    assert.ok(app.udp.status().stats.rejected.MODE_NOT_LOCAL >= 1);
  } finally {
    await client.close();
    await app.stop();
  }
});

test("yetkisiz istekler reddedilir", async () => {
  const { app, client, base } = await startApp();
  try {
    const put = await fetch(`${base}/api/connection/mode`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "LOCAL" }),
    });
    assert.equal(put.status, 401);
    assert.equal((await put.json()).error.code, "UNAUTHORIZED");

    const cam = await fetch(`${base}/api/camera/start`, { method: "POST" });
    assert.equal(cam.status, 401);

    // Yanlış anahtarla oturum açılamaz.
    const bad = new LocalClient({ host: "127.0.0.1", apiPort: app.api.status().port, clientId: "bad" });
    await assert.rejects(bad.startSession(Buffer.alloc(32, 0x22)), /401 AUTH_FAILED/);

    // Geçerli oturum varken ikinci oturum açılamaz.
    await client.startSession(Buffer.from(KEY_HEX, "hex"));
    const second = new LocalClient({ host: "127.0.0.1", apiPort: app.api.status().port, clientId: "second" });
    await assert.rejects(second.startSession(Buffer.from(KEY_HEX, "hex")), /409 SESSION_BUSY/);

    // Yanlış imza / tekrar oynatma.
    const badSig = await fetch(`${base}/api/session/heartbeat`, {
      method: "POST",
      headers: {
        "X-Rascal-Session": client.session.sessionId,
        "X-Rascal-Seq": "999",
        "X-Rascal-Signature": "00".repeat(32),
      },
    });
    assert.equal(badSig.status, 401);

    assert.equal(app.connection.getMode(), "REMOTE");
  } finally {
    await client.close();
    await app.stop();
  }
});

test("HTTP hata cevapları: 404, 405, 400, 413", async () => {
  const { app, base } = await startApp();
  try {
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/device/info`, { method: "DELETE" })).status, 405);

    const badJson = await fetch(`${base}/api/session/start`, { method: "POST", body: "{oops" });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error.code, "BAD_JSON");

    const big = await fetch(`${base}/api/session/start`, { method: "POST", body: "x".repeat(10_000) });
    assert.equal(big.status, 413);
  } finally {
    await app.stop();
  }
});

test("heartbeat zaman aşımı: oturum kapanır, kamera durur, REMOTE'a dönülür", async () => {
  const config = testConfig((c) => {
    c.local.heartbeatTimeoutMs = 300;
  });
  const { app, client, spawn } = await startApp({ config });
  try {
    await client.startSession(Buffer.from(KEY_HEX, "hex"));
    await client.setMode("LOCAL");
    await client.request("POST", "/api/camera/start", {}, { signed: true });
    assert.equal(spawn.alive().length, 1);

    clearInterval(client.heartbeatTimer); // istemci "koptu"
    await waitFor(() => app.sessions.getActive() === null, { timeoutMs: 2000 });
    await waitFor(() => app.connection.getMode() === "REMOTE");
    assert.equal(spawn.alive().length, 0, "FFmpeg temizlenmeli");

    // Eski oturumun imzalı istekleri artık geçmez.
    await assert.rejects(client.request("POST", "/api/session/heartbeat", undefined, { signed: true }), /401 SESSION_INVALID/);
  } finally {
    await client.close({ stopSession: false });
    await app.stop();
  }
});

test("FFmpeg kurulu değilse uygulama çalışır, yalnızca yerel kamera kullanılamaz", async () => {
  const { app, client, pwm } = await startApp({ ffmpegMissing: true });
  try {
    const health = await client.request("GET", "/api/device/health");
    assert.equal(health.ffmpeg.available, false);
    assert.equal(health.ffmpeg.error, "FFMPEG_NOT_FOUND");

    await client.startSession(Buffer.from(KEY_HEX, "hex"));
    await client.setMode("LOCAL");
    await assert.rejects(
      client.request("POST", "/api/camera/start", {}, { signed: true }),
      /503 FFMPEG_NOT_FOUND/,
    );

    // Servo kontrolü etkilenmez.
    client.sendMove(45, 100);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(135));
  } finally {
    await client.close();
    await app.stop();
  }
});

test("AP adresi yoksa çökmez, yeniden dinlemeyi dener", async () => {
  const config = testConfig((c) => {
    // TEST-NET-1 (RFC 5737): bu makinede atanmış olmayan bir adres.
    c.local.apiHost = "192.0.2.123";
    c.local.udpHost = "192.0.2.123";
  });
  const logger = silentLogger();
  const app = createApp(config, {
    logger,
    pwm: fakePwm(),
    signalRModule: fakeSignalRModule({ failStart: true }),
    remoteCamera: fakeRemoteCamera(),
    localCameraOptions: { execFileImpl: createFakeExecFile(), spawnImpl: createFakeSpawn() },
  });
  try {
    await app.start();
    await waitFor(() => app.api.status().error && app.udp.status().error);
    assert.equal(app.api.status().listening, false);
    assert.equal(app.udp.status().listening, false);
    assert.equal(app.api.status().error, "EADDRNOTAVAIL");
    assert.equal(app.udp.status().error, "EADDRNOTAVAIL");

    await sleep(200); // birkaç yeniden deneme
    // Her bileşen için hata yalnızca bir kez loglanır (log seli yok).
    assert.equal(logger.errors.filter((e) => e.includes("[Yerel API]") && e.includes("dinlenemiyor")).length, 1);
    assert.equal(logger.errors.filter((e) => e.includes("[Yerel] UDP") && e.includes("dinlenemiyor")).length, 1);

    // Servo tarafı çalışmaya devam eder.
    assert.equal(app.servo.getStatus().ready, true);
  } finally {
    await app.stop();
  }
});

test("AP adresi sonradan gelirse dinlemeye başlar", async () => {
  // Önce kullanımda olan bir port ile başarısız ol, sonra port boşalınca bağlan.
  const net = require("node:net");
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const busyPort = blocker.address().port;

  const config = testConfig((c) => {
    c.local.apiPort = busyPort;
  });
  const app = createApp(config, {
    logger: silentLogger(),
    pwm: fakePwm(),
    signalRModule: fakeSignalRModule({ failStart: true }),
    remoteCamera: fakeRemoteCamera(),
    localCameraOptions: { execFileImpl: createFakeExecFile(), spawnImpl: createFakeSpawn() },
  });
  try {
    await app.start();
    await waitFor(() => app.api.status().error === "EADDRINUSE");
    await new Promise((resolve) => blocker.close(resolve));
    await waitFor(() => app.api.status().listening, { timeoutMs: 2000 });
    const res = await fetch(`http://127.0.0.1:${busyPort}/api/device/health`);
    assert.equal(res.status, 200);
  } finally {
    await app.stop();
  }
});

test("kapanışta soketler ve FFmpeg temizlenir", async () => {
  const { app, client, spawn } = await startApp();
  await client.startSession(Buffer.from(KEY_HEX, "hex"));
  await client.setMode("LOCAL");
  await client.request("POST", "/api/camera/start", {}, { signed: true });
  assert.equal(spawn.alive().length, 1);
  clearInterval(client.heartbeatTimer);
  client.udp.close();

  await app.stop();
  assert.equal(spawn.alive().length, 0);
  assert.equal(app.api.status().listening, false);
  assert.equal(app.udp.status().listening, false);
});

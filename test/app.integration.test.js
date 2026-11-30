// Uçtan uca: gerçek HTTP API + gerçek werift WebRTC (127.0.0.1), sahte PWM /
// SignalR / kamera / VDO.Ninja. İstemci olarak tools/local-client.js kullanılır.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig } = require("../config");
const { createApp } = require("../services/app");
const { connect, HubSignaling } = require("../tools/local-client");
const {
  fakePwm,
  fakeSignalRModule,
  fakeWebrtcHubNetwork,
  fakeRemoteCamera,
  fakeLocalCamera,
  silentLogger,
  waitFor,
  sleep,
} = require("./helpers");

const KEY_HEX = "11".repeat(32);
const KEY = Buffer.from(KEY_HEX, "hex");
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
  config.local.bindRetryMs = 50;
  config.servo.smoothMs = 0;
  mutate(config);
  return config;
}

async function startApp({ config = testConfig(), signalROptions = { failStart: true }, signalRModule: module = null, sessionOptions } = {}) {
  const pwm = fakePwm();
  const signalRModule = module ?? fakeSignalRModule(signalROptions);
  const events = [];
  const localCamera = fakeLocalCamera(events);
  const app = createApp(config, {
    logger: silentLogger(),
    pwm,
    signalRModule,
    localCamera,
    remoteCamera: fakeRemoteCamera(events),
    waitRelease: async () => ({ released: true, verified: true, holders: [] }),
    ...(sessionOptions ? { sessionOptions } : {}),
  });
  await app.start();
  await waitFor(() => app.api.status().listening);
  const opts = { host: "127.0.0.1", apiPort: app.api.status().port, clientId: "it-client" };
  const base = `http://127.0.0.1:${opts.apiPort}`;
  return { app, pwm, signalRModule, events, localCamera, opts, base };
}

test("internet/SignalR yokken LOCAL akışın tamamı: WebRTC servo + görüntü + kontrol", async () => {
  const { app, pwm, signalRModule, events, localCamera, opts, base } = await startApp();
  let link;
  try {
    const info = await (await fetch(`${base}/api/device/info`)).json();
    assert.equal(info.deviceId, "rascal-test");
    assert.equal(info.protocol.id, "rascal-local-v2");
    assert.deepEqual(info.transports.LOCAL, { servo: "WEBRTC_DATACHANNEL", video: "WEBRTC_H264", signaling: "HTTP" });
    assert.equal(info.connectionMode, "REMOTE");
    const health = await (await fetch(`${base}/api/device/health`)).json();
    assert.equal(health.signalr.connected, false, "SignalR'a bağlanılamadı (internet yok)");
    assert.equal(JSON.stringify(info).includes(KEY_HEX) || JSON.stringify(health).includes(KEY_HEX), false, "anahtar sızmamalı");

    let rtp = 0;
    link = await connect(opts, KEY, { onRtp: () => rtp++ });
    assert.equal(app.connection.getMode(), "LOCAL");
    assert.ok(events.includes("remote:stop"), "VDO.Ninja durdurulmalı");
    assert.ok(events.includes("local:start"));

    // Servo komutları DataChannel üzerinden PWM'e ulaşır.
    link.sendMove(30, 120);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(150) && pwm.lastDuty(1) === dutyFor(120));

    // LOCAL modda SignalR hareketi uygulanmaz.
    signalRModule.built[0].emit("ReceiveAngles", { x: 0, y: 180 });
    await sleep(20);
    assert.equal(pwm.lastDuty(0), dutyFor(150));

    // Görüntü WebRTC izinden gelir.
    localCamera.writeFrames(10);
    await waitFor(() => rtp >= 10);

    // Kamera ayarı ve durum kontrol kanalından.
    const cam = await link.control("camera", { settings: { resolution: "720p" } });
    assert.ok(events.some((e) => e.startsWith("local:settings:")));
    assert.equal(cam.camera.state, "running");
    const status = await link.control("status");
    assert.equal(status.session.state, "connected");
    assert.equal(status.session.moves, 1);

    // Tek oturum: ikinci istemci reddedilir.
    await assert.rejects(connect({ ...opts, clientId: "second" }, KEY), /409 SESSION_BUSY/);

    // Oturum kapanınca varsayılan moda (REMOTE) dönülür, servo yerinde kalır.
    await link.close();
    link = null;
    await waitFor(() => app.connection.getMode() === "REMOTE");
    assert.equal(events.at(-1), "remote:start");
    assert.ok(events.includes("local:stop"));
    assert.equal(pwm.lastDuty(0), dutyFor(150));
    assert.equal(pwm.disabled.length, 0, "PWM kapatılmamalı, son pozisyon korunmalı");
  } finally {
    await link?.close();
    await app.stop();
  }
});

test("REMOTE modda SignalR servoyu sürer (önceki davranış)", async () => {
  const { app, pwm, signalRModule } = await startApp({ signalROptions: {} });
  try {
    assert.equal(app.signalr.status().connected, true);
    signalRModule.built[0].emit("ReceiveAngles", { x: 90, y: 110 });
    assert.equal(pwm.lastDuty(0), dutyFor(90));
    assert.equal(pwm.lastDuty(1), dutyFor(110));
  } finally {
    await app.stop();
  }
});

test("yanlış anahtar: oturum açılmaz, mod değişmez", async () => {
  const { app, events, opts } = await startApp();
  try {
    await assert.rejects(connect(opts, Buffer.alloc(32, 9)), /401 AUTH_FAILED/);
    assert.equal(app.connection.getMode(), "REMOTE");
    assert.ok(!events.includes("remote:stop"));
  } finally {
    await app.stop();
  }
});

test("HTTP hata cevapları: 404, 405, 400, 413, 429", async () => {
  const { app, base } = await startApp();
  try {
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/device/info`, { method: "DELETE" })).status, 405);
    // Eski UDP/RTP endpoint'leri artık yok.
    assert.equal((await fetch(`${base}/api/camera/start`, { method: "POST" })).status, 404);
    assert.equal((await fetch(`${base}/api/connection/mode`, { method: "PUT" })).status, 404);

    const badJson = await fetch(`${base}/api/session/start`, { method: "POST", body: "{oops" });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error.code, "BAD_JSON");

    const big = await fetch(`${base}/api/session/answer`, { method: "POST", body: "x".repeat(40_000) });
    assert.equal(big.status, 413);

    let limited = false;
    for (let i = 0; i < 15 && !limited; i++) {
      limited = (await fetch(`${base}/api/session/challenge`, { method: "POST" })).status === 429;
    }
    assert.ok(limited, "challenge hız sınırı");
  } finally {
    await app.stop();
  }
});

test("heartbeat kesilirse oturum kapanır, kamera durur, REMOTE'a dönülür", async () => {
  const config = testConfig((c) => {
    c.local.heartbeatTimeoutMs = 300;
  });
  const { app, events, opts } = await startApp({ config });
  const link = await connect(opts, KEY, { heartbeat: false });
  try {
    assert.equal(app.connection.getMode(), "LOCAL");
    await waitFor(() => app.connection.getMode() === "REMOTE", { timeoutMs: 3000 });
    assert.ok(events.includes("local:stop"));
    assert.equal(app.session.publicStatus().active, false);
  } finally {
    await link.close();
    await app.stop();
  }
});

test("AP adresi yoksa çökmez, yeniden dinlemeyi dener", async () => {
  const config = testConfig((c) => {
    c.local.apiHost = "192.0.2.123"; // TEST-NET-1: bu makinede yok
  });
  const logger = silentLogger();
  const app = createApp(config, {
    logger,
    pwm: fakePwm(),
    signalRModule: fakeSignalRModule({ failStart: true }),
    localCamera: fakeLocalCamera(),
    remoteCamera: fakeRemoteCamera(),
  });
  try {
    await app.start();
    await waitFor(() => app.api.status().error);
    assert.equal(app.api.status().error, "EADDRNOTAVAIL");
    await sleep(200);
    assert.equal(logger.errors.filter((e) => e.includes("[Yerel API]") && e.includes("dinlenemiyor")).length, 1);
    assert.equal(app.servo.getStatus().ready, true);
  } finally {
    await app.stop();
  }
});

test("AP adresi sonradan gelirse dinlemeye başlar", async () => {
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
    localCamera: fakeLocalCamera(),
    remoteCamera: fakeRemoteCamera(),
  });
  try {
    await app.start();
    await waitFor(() => app.api.status().error === "EADDRINUSE");
    await new Promise((resolve) => blocker.close(resolve));
    await waitFor(() => app.api.status().listening, { timeoutMs: 2000 });
    assert.equal((await fetch(`http://127.0.0.1:${busyPort}/api/device/health`)).status, 200);
  } finally {
    await app.stop();
  }
});

test("kapanışta oturum ve kamera kapanır, API durur", async () => {
  const { app, events, opts } = await startApp();
  const link = await connect(opts, KEY);
  await app.stop();
  assert.ok(events.includes("local:stop"));
  assert.ok(events.includes("local:shutdown"));
  assert.equal(app.session.publicStatus().active, false);
  assert.equal(app.api.status().listening, false);
  await link.close();
});

// ------------------------------------------------------------------ REMOTE WebRTC (WebRtcHub)

const LOOPBACK = { iceInterfaceAddresses: { udp4: "127.0.0.1" } };
const HUB_URL = "https://socket.example/hubs/webrtc";
// Testlerde internet yok: STUN kullanılmaz, adaylar 127.0.0.1.
const REMOTE_SESSION = { remote: { iceServers: [], iceOptions: LOOPBACK, connectTimeoutMs: 5000 } };
const CLIENT_ENV = { SIGNALR_USERNAME: "u", SIGNALR_PASSWORD: "p", REMOTE_STUN_URLS: "" };

function remoteConfig() {
  return testConfig((c) => {
    c.remoteWebrtc = { enabled: true, hubUrl: HUB_URL, iceServers: [], turnConfigured: false };
  });
}

const remoteOpts = (clientId = "mac") => ({ remote: true, device: "rascal-test", hubUrl: HUB_URL, clientId });

test("REMOTE_WEBRTC varsayılan kapalı: hub bağlantısı yok, mevcut REMOTE aynen", async () => {
  const { app, signalRModule, base } = await startApp({ signalROptions: {} });
  try {
    const info = await (await fetch(`${base}/api/device/info`)).json();
    assert.equal(info.transports.REMOTE_WEBRTC, undefined);
    const health = await (await fetch(`${base}/api/device/health`)).json();
    assert.deepEqual(health.remoteWebrtc, { enabled: false });
    assert.equal(signalRModule.built.length, 1, "yalnızca servo SignalR bağlantısı");
    assert.equal(app.hub, null);
  } finally {
    await app.stop();
  }
});

test("REMOTE WebRTC: hub kaydı, P2P bağlantı, servo DataChannel'dan, SignalR yok sayılır, bitince REMOTE", async () => {
  const network = fakeWebrtcHubNetwork();
  const { app, pwm, events, localCamera, base } = await startApp({ config: remoteConfig(), signalRModule: network, sessionOptions: REMOTE_SESSION });
  let link;
  try {
    await waitFor(() => app.hub.status().registered);
    const health = await (await fetch(`${base}/api/device/health`)).json();
    assert.equal(health.remoteWebrtc.hub.registered, true);
    assert.equal(JSON.stringify(health).includes("credential"), false);

    const probe = new HubSignaling(remoteOpts(), null, { signalR: network, env: CLIENT_ENV });
    assert.equal(await probe.online(), true);
    await probe.close();

    let rtp = 0;
    link = await connect(remoteOpts(), KEY, { signalR: network, env: CLIENT_ENV, iceOptions: LOOPBACK, onRtp: () => rtp++ });
    assert.equal(app.connection.getMode(), "REMOTE_WEBRTC");
    assert.ok(events.includes("remote:stop"), "VDO.Ninja durdurulmalı (aynı anda iki kamera yayını yok)");
    assert.ok(events.includes("local:start"));

    link.sendMove(20, 130);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(160) && pwm.lastDuty(1) === dutyFor(130));
    network.built[0].emit("ReceiveAngles", { x: 0, y: 180 }); // eski SignalR servo kanalı
    await sleep(20);
    assert.equal(pwm.lastDuty(0), dutyFor(160), "REMOTE_WEBRTC'de SignalR hareketi uygulanmaz");

    localCamera.writeFrames(5);
    await waitFor(() => rtp >= 5);
    await waitFor(async () => (await link.control("status")).session.path !== null);
    const status = await link.control("status");
    assert.equal(status.session.transport, "REMOTE");
    assert.equal(status.session.path.relay, false, "doğrudan (P2P)");

    await link.close();
    link = null;
    await waitFor(() => app.connection.getMode() === "REMOTE");
    assert.equal(events.at(-1), "remote:start", "VDO.Ninja geri döner");
    assert.ok(events.includes("local:stop"));
  } finally {
    await link?.close();
    await app.stop();
  }
});

test("REMOTE: yanlış anahtar reddedilir; LOCAL açıkken REMOTE oturumu kesemez", async () => {
  const network = fakeWebrtcHubNetwork();
  const { app, pwm, opts } = await startApp({ config: remoteConfig(), signalRModule: network, sessionOptions: REMOTE_SESSION });
  let local;
  try {
    await waitFor(() => app.hub.status().registered);
    await assert.rejects(connect(remoteOpts(), Buffer.alloc(32, 5), { signalR: network, env: CLIENT_ENV, iceOptions: LOOPBACK }), /AUTH_FAILED/);
    assert.equal(app.connection.getMode(), "REMOTE");

    local = await connect(opts, KEY);
    assert.equal(app.connection.getMode(), "LOCAL");
    await assert.rejects(connect(remoteOpts("intruder"), KEY, { signalR: network, env: CLIENT_ENV, iceOptions: LOOPBACK }), /SESSION_BUSY/);
    local.sendMove(100, 100);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(80));
    assert.equal(app.session.publicStatus().transport, "LOCAL");
  } finally {
    await local?.close();
    await app.stop();
  }
});

test("internet yokken: WebRtcHub ve SignalR bağlanamaz, LOCAL çalışır", async () => {
  const network = fakeWebrtcHubNetwork({ failStart: true });
  const { app, opts, pwm } = await startApp({ config: remoteConfig(), signalRModule: network, sessionOptions: REMOTE_SESSION });
  let local;
  try {
    assert.equal(app.hub.status().connected, false);
    local = await connect(opts, KEY);
    local.sendMove(90, 90);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(90));
  } finally {
    await local?.close();
    await app.stop();
  }
});

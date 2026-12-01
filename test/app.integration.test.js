// Uçtan uca: gerçek HTTP API + gerçek werift WebRTC (127.0.0.1) + bellek içi
// WebRtcHub; sahte PWM ve kamera. İstemci olarak tools/local-client.js kullanılır.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig } = require("../config");
const { createApp } = require("../services/app");
const { connect, HubSignaling } = require("../tools/local-client");
const {
  fakePwm,
  fakeWebrtcHubNetwork,
  fakeLocalCamera,
  createFakeSpawn,
  createFakeExecFile,
  silentLogger,
  waitFor,
  sleep,
} = require("./helpers");

const KEY_HEX = "11".repeat(32);
const KEY = Buffer.from(KEY_HEX, "hex");
const HUB_URL = "https://socket.example/hubs/webrtc";
const LOOPBACK = { iceInterfaceAddresses: { udp4: "127.0.0.1" } };
// Testlerde internet yok: STUN kullanılmaz, adaylar 127.0.0.1.
const REMOTE_SESSION = { remote: { iceServers: [], iceOptions: LOOPBACK, connectTimeoutMs: 5000 } };
const CLIENT_ENV = { SIGNALR_USERNAME: "u", SIGNALR_PASSWORD: "p", REMOTE_STUN_URLS: "" };
const dutyFor = (angle) => Math.round((500 + (angle / 180) * 2000) * 1000);

function testConfig(mutate = () => {}) {
  const config = loadConfig(
    {
      LOCAL_PAIRING_KEY: KEY_HEX,
      WEBRTC_HUB_URL: HUB_URL,
      SIGNALR_USERNAME: "u",
      SIGNALR_PASSWORD: "p",
      REMOTE_STUN_URLS: "",
      DEVICE_ID: "rascal-test",
    },
    { readFile: () => { throw new Error("yok"); } },
  );
  // Test: merkezi dosya yok, ap0 denetimi yok; yedek LOCAL_API_HOST = 127.0.0.1.
  config.local.apNetworkFile = null;
  config.local.apInterface = null;
  config.local.apiHost = "127.0.0.1";
  config.local.apiPort = 0;
  config.local.bindRetryMs = 50;
  config.servo.smoothMs = 0;
  mutate(config);
  return config;
}

async function startApp({ config = testConfig(), network = fakeWebrtcHubNetwork(), localCamera, localCameraOptions, hubOptions } = {}) {
  const pwm = fakePwm();
  const events = [];
  const camera = localCamera === undefined ? fakeLocalCamera(events) : localCamera;
  const app = createApp(config, {
    logger: silentLogger(),
    pwm,
    signalRModule: network,
    ...(camera ? { localCamera: camera } : {}),
    ...(localCameraOptions ? { localCameraOptions } : {}),
    sessionOptions: REMOTE_SESSION,
    hubOptions: { retryMs: 30, ...(hubOptions ?? {}) },
  });
  await app.start();
  await waitFor(() => app.api.status().listening);
  const opts = { host: "127.0.0.1", apiPort: app.api.status().port, clientId: "it-client" };
  const base = `http://127.0.0.1:${opts.apiPort}`;
  return { app, pwm, events, localCamera: camera, network, opts, base };
}

const remoteOpts = (clientId = "mac") => ({ remote: true, device: "rascal-test", hubUrl: HUB_URL, clientId });
const connectRemote = (network, opts = remoteOpts(), key = KEY, extra = {}) =>
  connect(opts, key, { signalR: network, env: CLIENT_ENV, iceOptions: LOOPBACK, ...extra });

// ------------------------------------------------------------------ açılış ve LOCAL

test("açılış: PWM hazır, yerel API ve hub kaydı, durum IDLE ve kamera kapalı", async () => {
  const spawn = createFakeSpawn();
  const { app, base, network } = await startApp({
    localCamera: null, // gerçek kamera servisi, sahte FFmpeg
    localCameraOptions: {
      spawnImpl: spawn,
      execFileImpl: createFakeExecFile(),
      findHolders: async () => ({ supported: true, holders: [] }),
      deviceExists: () => true,
      setPriority: () => {},
      stopGraceMs: 100,
    },
  });
  try {
    assert.equal(app.servo.getStatus().ready, true);
    await waitFor(() => app.hub.status().registered);
    assert.deepEqual(network.built[0].invocations[0], { method: "RegisterDevice", args: ["rascal-test"] });
    assert.equal(network.built.length, 1, "tek SignalR bağlantısı: WebRtcHub (eski servo hub'ı yok)");

    const info = await (await fetch(`${base}/api/device/info`)).json();
    assert.equal(info.state, "IDLE");
    assert.equal(info.connectionMode, "REMOTE", "mobilin gördüğü değer değişmedi");
    assert.deepEqual(Object.keys(info.transports), ["LOCAL", "REMOTE_WEBRTC"]);
    assert.equal(info.protocol.id, "rascal-local-v2");

    // Boştayken kamera süreci yok.
    await sleep(100);
    assert.equal(spawn.children.length, 0, "oturum yokken FFmpeg başlatılmamalı");
    assert.equal(app.localCamera.status().state, "idle");

    // Oturum açılınca kamera başlar, kapanınca durur ve IDLE'a dönülür.
    const link = await connect({ host: "127.0.0.1", apiPort: app.api.status().port, clientId: "c" }, KEY);
    await waitFor(() => spawn.alive().length === 1);
    assert.equal(app.getState(), "LOCAL");
    await link.close();
    await waitFor(() => app.getState() === "IDLE");
    await waitFor(() => spawn.alive().length === 0);
    assert.equal(app.session.publicStatus().active, false);
    assert.equal(app.localCamera.status().state, "idle");
  } finally {
    await app.stop();
  }
  assert.equal(spawn.alive().length, 0);
});

test("LOCAL akışın tamamı: WebRTC servo + görüntü + kontrol; bitince IDLE, servo yerinde", async () => {
  const { app, pwm, events, localCamera, opts, base } = await startApp();
  let link;
  try {
    const health = await (await fetch(`${base}/api/device/health`)).json();
    assert.equal(health.state, "IDLE");
    assert.equal(JSON.stringify(health).includes(KEY_HEX), false, "anahtar sızmamalı");
    assert.equal(JSON.stringify(health).includes('"p"'), false, "hub parolası sızmamalı");

    let rtp = 0;
    link = await connect(opts, KEY, { onRtp: () => rtp++ });
    assert.equal(app.getState(), "LOCAL");
    assert.equal(app.getDeviceInfo().connectionMode, "LOCAL");
    assert.deepEqual(events, ["local:start"]);

    link.sendMove(30, 120);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(150) && pwm.lastDuty(1) === dutyFor(120));

    localCamera.writeFrames(10);
    await waitFor(() => rtp >= 10);

    const cam = await link.control("camera", { settings: { resolution: "720p" } });
    assert.equal(cam.camera.state, "running");
    assert.equal((await link.control("status")).session.moves, 1);

    await assert.rejects(connect({ ...opts, clientId: "second" }, KEY), /409 SESSION_BUSY/);

    await link.close();
    link = null;
    await waitFor(() => app.getState() === "IDLE");
    assert.deepEqual(events.slice(-1), ["local:stop"]);
    assert.equal(pwm.lastDuty(0), dutyFor(150));
    assert.equal(pwm.disabled.length, 0, "PWM kapatılmamalı, son pozisyon korunmalı");
  } finally {
    await link?.close();
    await app.stop();
  }
});

test("yanlış anahtar: oturum açılmaz, durum değişmez", async () => {
  const { app, events, opts } = await startApp();
  try {
    await assert.rejects(connect(opts, Buffer.alloc(32, 9)), /401 AUTH_FAILED/);
    assert.equal(app.getState(), "IDLE");
    assert.deepEqual(events, []);
  } finally {
    await app.stop();
  }
});

test("HTTP hata cevapları: 404, 405, 400, 413, 429", async () => {
  const { app, base } = await startApp();
  try {
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/device/info`, { method: "DELETE" })).status, 405);
    const badJson = await fetch(`${base}/api/session/start`, { method: "POST", body: "{oops" });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error.code, "BAD_JSON");
    assert.equal((await fetch(`${base}/api/session/answer`, { method: "POST", body: "x".repeat(40_000) })).status, 413);
    let limited = false;
    for (let i = 0; i < 15 && !limited; i++) {
      limited = (await fetch(`${base}/api/session/challenge`, { method: "POST" })).status === 429;
    }
    assert.ok(limited, "challenge hız sınırı");
  } finally {
    await app.stop();
  }
});

test("heartbeat kesilirse oturum kapanır, kamera durur, IDLE", async () => {
  const config = testConfig((c) => {
    c.local.heartbeatTimeoutMs = 300;
  });
  const { app, events, opts } = await startApp({ config });
  const link = await connect(opts, KEY, { heartbeat: false });
  try {
    assert.equal(app.getState(), "LOCAL");
    await waitFor(() => app.getState() === "IDLE", { timeoutMs: 3000 });
    assert.ok(events.includes("local:stop"));
    assert.equal(app.session.publicStatus().active, false);
  } finally {
    await link.close();
    await app.stop();
  }
});

// ------------------------------------------------------------------ REMOTE (WebRtcHub)

test("REMOTE: hub kaydı ve çevrimiçi sorgusu, P2P bağlantı, servo DataChannel'dan; bitince IDLE", async () => {
  const { app, pwm, events, localCamera, network } = await startApp();
  let link;
  try {
    await waitFor(() => app.hub.status().registered);
    const probe = new HubSignaling(remoteOpts(), null, { signalR: network, env: CLIENT_ENV });
    assert.equal(await probe.online(), true);
    await probe.close();

    let rtp = 0;
    link = await connectRemote(network, remoteOpts(), KEY, { onRtp: () => rtp++ });
    assert.equal(app.getState(), "REMOTE");
    assert.equal(app.getDeviceInfo().connectionMode, "REMOTE_WEBRTC", "mobilin gördüğü değer değişmedi");
    assert.deepEqual(events, ["local:start"]);

    link.sendMove(20, 130);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(160) && pwm.lastDuty(1) === dutyFor(130));
    localCamera.writeFrames(5);
    await waitFor(() => rtp >= 5);
    await waitFor(async () => (await link.control("status")).session.path !== null);
    const status = await link.control("status");
    assert.equal(status.session.transport, "REMOTE");
    assert.equal(status.session.path.relay, false, "doğrudan (P2P)");

    await link.close();
    link = null;
    await waitFor(() => app.getState() === "IDLE");
    assert.deepEqual(events, ["local:start", "local:stop"]);
    assert.equal(pwm.lastDuty(0), dutyFor(160), "servo son konumda");
  } finally {
    await link?.close();
    await app.stop();
  }
});

test("REMOTE: yanlış anahtar reddedilir; LOCAL açıkken REMOTE oturumu kesemez", async () => {
  const { app, pwm, opts, network } = await startApp();
  let local;
  try {
    await waitFor(() => app.hub.status().registered);
    await assert.rejects(connectRemote(network, remoteOpts(), Buffer.alloc(32, 5)), /AUTH_FAILED/);
    assert.equal(app.getState(), "IDLE");

    local = await connect(opts, KEY);
    await assert.rejects(connectRemote(network, remoteOpts("intruder")), /SESSION_BUSY/);
    local.sendMove(100, 100);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(80));
    assert.equal(app.getState(), "LOCAL");
  } finally {
    await local?.close();
    await app.stop();
  }
});

test("internet yokken LOCAL çalışır; internet gelince hub kendiliğinden bağlanıp kaydolur", async () => {
  let offline = true;
  const network = fakeWebrtcHubNetwork({ failStart: () => offline });
  const { app, opts, pwm } = await startApp({ network });
  let local;
  try {
    assert.equal(app.hub.status().connected, false);
    local = await connect(opts, KEY);
    local.sendMove(90, 90);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(90));
    await local.close();
    local = null;
    await waitFor(() => app.getState() === "IDLE");

    offline = false; // internet geri geldi
    await waitFor(() => app.hub.status().registered, { timeoutMs: 2000 });
    assert.equal(network.built[0].invocations.at(-1).method, "RegisterDevice");
  } finally {
    await local?.close();
    await app.stop();
  }
});

// ------------------------------------------------------------------ dayanıklılık

test("AP adresi yoksa çökmez, yeniden dinlemeyi dener", async () => {
  const config = testConfig((c) => {
    c.local.apiHost = "192.0.2.123"; // TEST-NET-1: bu makinede yok
  });
  const logger = silentLogger();
  const app = createApp(config, {
    logger,
    pwm: fakePwm(),
    signalRModule: fakeWebrtcHubNetwork(),
    localCamera: fakeLocalCamera(),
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
    signalRModule: fakeWebrtcHubNetwork(),
    localCamera: fakeLocalCamera(),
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

test("kapanışta oturum, kamera, hub ve API kapanır", async () => {
  const { app, events, opts } = await startApp();
  const link = await connect(opts, KEY);
  await app.stop();
  assert.ok(events.includes("local:stop"));
  assert.ok(events.includes("local:shutdown"));
  assert.equal(app.session.publicStatus().active, false);
  assert.equal(app.api.status().listening, false);
  assert.equal(app.hub.status().connected, false);
  await link.close();
});

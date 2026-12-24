// Wi-Fi kamera (mock) — uygulama düzeyi: gerçek HTTP API + gerçek werift WebRTC
// (127.0.0.1) + bellek içi WebRtcHub; sahte FFmpeg ve sahte ağ ortamı.
// Gerçek USB Wi-Fi adaptörü ve CORBY kamera ile doğrulama: deploy/wifi-camera/check.sh

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig } = require("../config");
const { createApp } = require("../services/app");
const { connect } = require("../tools/local-client");
const { fakePwm, fakeWebrtcHubNetwork, createFakeSpawn, createFakeExecFile, silentLogger, waitFor, sleep } = require("./helpers");

const KEY_HEX = "66".repeat(32);
const KEY = Buffer.from(KEY_HEX, "hex");
const MAC = "00:61:11:00:95:e9";
const HUB_URL = "https://socket.example/hubs/webrtc";
const LOOPBACK = { iceInterfaceAddresses: { udp4: "127.0.0.1" } };
const CLIENT_ENV = { SIGNALR_USERNAME: "u", SIGNALR_PASSWORD: "p", REMOTE_STUN_URLS: "" };
const dutyFor = (angle) => Math.round((500 + (angle / 180) * 2000) * 1000);

// Sahte ağ: USB Wi-Fi adaptörü, kamera ağı IP'si, yol ve kameranın açık olup olmadığı.
function fakeNetwork({ cameraIp = "192.168.1.100", cameraOn = true } = {}) {
  const env = { adapter: "wlx0061110095e9", cameraIp, cameraOn, probes: 0 };
  const listInterfaces = () => [{ name: "wlan0", mac: "dc:a6:32:00:00:01" }, ...(env.adapter ? [{ name: env.adapter, mac: MAC }] : [])];
  const networkInterfaces = () => ({
    wlan0: [{ address: "192.168.1.50", family: "IPv4" }],
    ...(env.adapter ? { [env.adapter]: [{ address: env.cameraIp, family: "IPv4" }] } : {}),
  });
  return {
    env,
    listInterfaces,
    networkInterfaces,
    sourceDeps: {
      listInterfaces,
      networkInterfaces,
      getRouteDevice: async () => env.adapter,
      probe: async () => {
        env.probes++;
        return env.cameraOn;
      },
    },
  };
}

async function startApp(network, { remoteConnectTimeoutMs = 5000 } = {}) {
  const config = loadConfig(
    {
      LOCAL_PAIRING_KEY: KEY_HEX,
      WEBRTC_HUB_URL: HUB_URL,
      SIGNALR_USERNAME: "u",
      SIGNALR_PASSWORD: "p",
      REMOTE_STUN_URLS: "",
      DEVICE_ID: "rascal-test",
      CAMERA_TYPE: "wifi",
      WIFI_CAMERA_INTERFACE: "wlx0061110095e9",
      WIFI_CAMERA_MAC: MAC,
      WIFI_CAMERA_HOST: "192.168.1.1",
      WIFI_CAMERA_PROTOCOL: "corby",
      WIFI_CAMERA_RECONNECT_INTERVAL_MS: "500",
    },
    { readFile: () => { throw new Error("yok"); } },
  );
  config.local.apNetworkFile = null;
  config.local.apInterface = null;
  config.local.apiHost = "127.0.0.1";
  config.local.apiPort = 0;
  config.servo.smoothMs = 0;
  const pwm = fakePwm();
  const spawn = createFakeSpawn();
  const hub = fakeWebrtcHubNetwork();
  const app = createApp(config, {
    logger: silentLogger(),
    pwm,
    signalRModule: hub,
    listInterfaces: network.listInterfaces,
    networkInterfaces: network.networkInterfaces,
    localCameraOptions: {
      spawnImpl: spawn,
      execFileImpl: createFakeExecFile(),
      setPriority: () => {},
      stopGraceMs: 100,
      sourceDeps: network.sourceDeps,
    },
    sessionOptions: { remote: { iceServers: [], iceOptions: LOOPBACK, connectTimeoutMs: remoteConnectTimeoutMs } },
    hubOptions: { retryMs: 30 },
  });
  await app.start();
  await waitFor(() => app.api.status().listening);
  const opts = { host: "127.0.0.1", apiPort: app.api.status().port, clientId: "wifi-test" };
  return { app, pwm, spawn, hub, opts };
}

const remoteOpts = { remote: true, device: "rascal-test", hubUrl: HUB_URL, clientId: "mac" };

test("aktif oturum yokken Wi-Fi kamera denetlenmez ve FFmpeg çalışmaz", async () => {
  const network = fakeNetwork();
  const { app, spawn } = await startApp(network);
  try {
    await sleep(300);
    assert.equal(spawn.children.length, 0);
    assert.equal(network.env.probes, 0, "boştayken kameraya bağlantı denenmez");
    assert.equal(app.getState(), "IDLE");
    assert.equal(app.localCamera.status().source, "wifi");
  } finally {
    await app.stop();
  }
});

test("LOCAL bağlantı: Wi-Fi kamera (CORBY) ile görüntü süreci başlar, servo çalışır, bitince kapanır", async () => {
  const network = fakeNetwork();
  const { app, pwm, spawn, opts } = await startApp(network);
  let link;
  try {
    link = await connect(opts, KEY);
    await waitFor(() => spawn.alive().length === 1);
    assert.ok(spawn.children[0].args.includes("rtsp://192.168.1.1:7070/webcam"));
    assert.ok(spawn.children[0].args.includes("-rtsp_transport"));
    link.sendMove(30, 120);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(150));
    await link.close();
    link = null;
    await waitFor(() => app.getState() === "IDLE");
    await waitFor(() => spawn.alive().length === 0);
  } finally {
    await link?.close();
    await app.stop();
  }
  assert.equal(spawn.alive().length, 0);
});

test("kamera kapalı/koptuğunda servo kontrolü sürer; kamera gelince görüntü oturum içinde başlar", async () => {
  const network = fakeNetwork({ cameraOn: false });
  const { app, pwm, spawn, opts } = await startApp(network);
  let link;
  try {
    link = await connect(opts, KEY);
    await waitFor(() => app.localCamera.status().lastError?.code === "CAMERA_UNREACHABLE");
    assert.equal(spawn.children.length, 0);
    link.sendMove(60, 100);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(120), { timeoutMs: 2000 });
    assert.equal(app.getState(), "LOCAL", "oturum açık kalır");

    network.env.cameraOn = true; // kamera açıldı / yeniden bağlandı
    await waitFor(() => app.localCamera.status().state === "running", { timeoutMs: 5000 });
    assert.equal(spawn.alive().length, 1);

    // Yayın sırasında kamera koptu: servo yine çalışır.
    network.env.cameraOn = false;
    spawn.children[0].exit(1, null);
    link.sendMove(90, 110);
    await waitFor(() => pwm.lastDuty(0) === dutyFor(90));
    await waitFor(() => app.localCamera.status().lastError?.code === "CAMERA_UNREACHABLE", { timeoutMs: 5000 });
    assert.equal(spawn.alive().length, 0);
  } finally {
    await link?.close();
    await app.stop();
  }
  assert.equal(spawn.alive().length, 0);
});

test("REMOTE bağlantı: Wi-Fi kamera yapılandırılmışken P2P kurulur ve CORBY görüntüsü başlar", async () => {
  const network = fakeNetwork({ cameraIp: "10.99.0.5" });
  const { app, spawn, hub } = await startApp(network);
  let link;
  try {
    await waitFor(() => app.hub.status().registered);
    link = await connect(remoteOpts, KEY, { signalR: hub, env: CLIENT_ENV, iceOptions: LOOPBACK });
    assert.equal(app.getState(), "REMOTE");
    await waitFor(() => spawn.alive().length === 1);
    assert.ok(spawn.children[0].args.includes("rtsp://192.168.1.1:7070/webcam"));
    await waitFor(async () => (await link.control("status")).session.path !== null);
    assert.equal((await link.control("status")).session.path.relay, false);
  } finally {
    await link?.close();
    await app.stop();
  }
});

test("kamera Wi-Fi arayüzü REMOTE ICE yolu olarak kullanılmaz", async () => {
  // Kamera adaptörünün adresi, bu testte kullanılabilen tek yol (127.0.0.1) olsun:
  // cihaz bu adresi içeren ICE çiftlerini reddettiği için bağlantı kurulamamalı.
  const network = fakeNetwork({ cameraIp: "127.0.0.1" });
  const { app, hub } = await startApp(network, { remoteConnectTimeoutMs: 1500 });
  try {
    await waitFor(() => app.hub.status().registered);
    await assert.rejects(
      connect(remoteOpts, KEY, { signalR: hub, env: CLIENT_ENV, iceOptions: LOOPBACK }),
      /ICE_(FAILED|TIMEOUT)/,
    );
    await waitFor(() => app.getState() === "IDLE", { timeoutMs: 3000 });
  } finally {
    await app.stop();
  }
});

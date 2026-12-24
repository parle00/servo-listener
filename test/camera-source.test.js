// Kamera kaynakları (mock): USB geriye dönük uyumluluk, Wi-Fi kamera hazırlık
// denetimleri, yeniden bağlanma, FFmpeg süreç temizliği. Gerçek donanım kullanılmaz.

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const {
  createCameraSource,
  createWifiCameraSource,
  findCameraInterface,
  routeDevice,
  tcpProbe,
} = require("../services/camera-source");
const { createLocalCamera, ffmpegArgs } = require("../services/local-camera");
const { loadConfig } = require("../config");
const { createFakeSpawn, createFakeExecFile, silentLogger, waitFor } = require("./helpers");

const SETTINGS = { width: 640, height: 480, fps: 30, bitrateKbps: 1500, inputFormat: "yuyv422", keyframeIntervalMs: 1000 };
const MAC = "00:61:11:00:95:e9";
const WIFI = { interfaceName: "wlx0061110095e9", mac: MAC, host: "192.168.1.1", protocol: "corby", reconnectIntervalMs: 50, connectionTimeoutMs: 100 };
const load = (env) => loadConfig(env, { readFile: () => { throw new Error("yok"); } });

// Değiştirilebilir sahte ağ ortamı: adaptör, IP, yol, kameranın açık olup olmadığı.
function fakeNetwork({ adapter = "wlx0061110095e9", ip = "192.168.1.100", route = adapter, cameraOn = true } = {}) {
  const env = { adapter, ip, route, cameraOn, probes: 0 };
  return {
    env,
    deps: {
      listInterfaces: () => [
        { name: "wlan0", mac: "dc:a6:32:00:00:01" },
        ...(env.adapter ? [{ name: env.adapter, mac: MAC }] : []),
      ],
      networkInterfaces: () => ({
        wlan0: [{ address: "192.168.1.50", family: "IPv4" }], // internet ağı da 192.168.1.0/24 olabilir
        ...(env.adapter && env.ip ? { [env.adapter]: [{ address: env.ip, family: "IPv4" }] } : {}),
      }),
      getRouteDevice: async () => env.route,
      probe: async () => {
        env.probes++;
        return env.cameraOn;
      },
    },
  };
}

function fakeTrack() {
  return { written: [], writeRtp(p) { this.written.push(p); }, notifySourceChanged() {} };
}

function makeWifiCamera(network, { spawn = createFakeSpawn(), wifi = WIFI } = {}) {
  const logger = silentLogger();
  const camera = createLocalCamera({
    settings: SETTINGS,
    cameraConfig: { type: "wifi", wifi, device: "/dev/video0" },
    sourceDeps: network.deps,
    logger,
    createTrack: fakeTrack,
    spawnImpl: spawn,
    execFileImpl: createFakeExecFile(),
    setPriority: () => {},
    startTimeoutMs: 500,
    stopGraceMs: 100,
  });
  return { camera, spawn, logger };
}

// ------------------------------------------------------------------ yapılandırma

test("USB geriye dönük uyumluluk: CAMERA_TYPE yoksa usb; CAMERA_DEVICE ve eski LOCAL_CAMERA_SOURCE geçerli", () => {
  assert.equal(load({}).camera.type, "");
  assert.equal(load({}).camera.device, "/dev/video0");
  assert.equal(load({ CAMERA_DEVICE: "/dev/video2" }).camera.device, "/dev/video2");
  assert.equal(load({ CAMERA_DEVICE: "/dev/video2", USB_CAMERA_DEVICE: "/dev/video4" }).camera.device, "/dev/video4");
  assert.equal(createCameraSource(load({}).camera).type, "usb");
  assert.equal(createCameraSource(load({ CAMERA_TYPE: "USB" }).camera).type, "usb");
  assert.equal(createCameraSource(load({ LOCAL_CAMERA_SOURCE: "rtsp", LOCAL_CAMERA_RTSP_URL: "rtsp://10.0.0.9:554/x" }).camera).type, "rtsp");
  // USB girişi değişmedi.
  const usb = createCameraSource({ type: "usb", device: "/dev/video0" });
  assert.deepEqual(ffmpegArgs(SETTINGS, 40000, usb.inputArgs(SETTINGS)), ffmpegArgs({ ...SETTINGS, device: "/dev/video0" }, 40000));
});

test("Wi-Fi yapılandırması .env'den; SSID/arayüz/MAC/IP için kodda varsayılan yok", () => {
  const config = load({
    CAMERA_TYPE: "wifi",
    WIFI_CAMERA_INTERFACE: "wlx0061110095e9",
    WIFI_CAMERA_MAC: "00:61:11:00:95:E9",
    WIFI_CAMERA_HOST: "192.168.1.1",
    WIFI_CAMERA_PROTOCOL: "corby",
    WIFI_CAMERA_RECONNECT_INTERVAL_MS: "3000",
    WIFI_CAMERA_CONNECTION_TIMEOUT_MS: "5000",
  });
  assert.deepEqual(config.camera.wifi, {
    interfaceName: "wlx0061110095e9",
    mac: MAC,
    host: "192.168.1.1",
    protocol: "corby",
    reconnectIntervalMs: 3000,
    connectionTimeoutMs: 5000,
  });
  const empty = load({ CAMERA_TYPE: "wifi" }).camera.wifi;
  assert.equal(empty.interfaceName, undefined);
  assert.equal(empty.mac, undefined);
  assert.equal(empty.host, undefined);
});

test("hatalı yapılandırma anlaşılır hata verir (otomatik geçiş yok)", () => {
  const cases = [
    [{ type: "csi" }, /CAMERA_TYPE geçersiz: "csi". Geçerli değerler: usb, wifi/],
    [{ type: "wifi", wifi: { host: "192.168.1.1" } }, /WIFI_CAMERA_MAC ya da WIFI_CAMERA_INTERFACE gerekli/],
    [{ type: "wifi", wifi: { mac: MAC } }, /WIFI_CAMERA_HOST .* gerekli/],
    [{ type: "wifi", wifi: { mac: MAC, host: "192.168.1.1", protocol: "onvif" } }, /WIFI_CAMERA_PROTOCOL geçersiz: "onvif"/],
    [{ type: "wifi", wifi: { mac: MAC, protocol: "rtsp" }, rtspUrl: "" }, /LOCAL_CAMERA_RTSP_URL gerekli/],
  ];
  for (const [camera, expected] of cases) {
    assert.match(createCameraSource(camera).configError, expected, JSON.stringify(camera));
  }
  assert.equal(createCameraSource({ type: "wifi", wifi: WIFI }).configError, null);
});

// ------------------------------------------------------------------ Wi-Fi kaynağı

test("CORBY girişi: RTSP/UDP rtsp://<host>:7070/webcam, V4L2 seçeneği yok, MJPEG -> mevcut libx264 zinciri", () => {
  const source = createWifiCameraSource(WIFI);
  const args = ffmpegArgs(SETTINGS, 40000, source.inputArgs(SETTINGS));
  const joined = args.join(" ");
  assert.match(joined, /-rtsp_transport udp -fflags nobuffer -flags low_delay -i rtsp:\/\/192\.168\.1\.1:7070\/webcam -an/);
  for (const v4l2Only of ["-f v4l2", "-input_format", "-framerate", "-video_size", "/dev/video"]) {
    assert.ok(!joined.includes(v4l2Only), v4l2Only);
  }
  const usb = ffmpegArgs({ ...SETTINGS, device: "/dev/video0" }, 40000);
  assert.deepEqual(args.slice(args.indexOf("-an")), usb.slice(usb.indexOf("-an")), "FFmpeg -> H.264 -> RTP çıkışı aynı");
  assert.match(source.describe(), /^Wi-Fi corby rtsp:\/\/192\.168\.1\.1:7070\/webcam$/);
});

test("adaptör MAC ile bulunur: arayüz adı değişse de", () => {
  const list = () => [{ name: "wlan0", mac: "aa:bb:cc:dd:ee:ff" }, { name: "wlx-yeni-ad", mac: MAC }];
  assert.equal(findCameraInterface({ interfaceName: "wlx0061110095e9", mac: MAC }, list), "wlx-yeni-ad");
  assert.equal(findCameraInterface({ interfaceName: "wlx0061110095e9" }, list), null);
  assert.equal(findCameraInterface({ interfaceName: "wlan0" }, list), "wlan0");
});

test("hazırlık denetimleri: adaptör yok, ağa bağlı değil, yanlış yol, kamera kapalı, hazır", async () => {
  const network = fakeNetwork();
  const source = createWifiCameraSource({ ...WIFI, ...network.deps });

  network.env.adapter = null;
  await assert.rejects(source.prepare(), { code: "WIFI_ADAPTER_NOT_FOUND" });

  network.env.adapter = "wlx0061110095e9";
  network.env.ip = null;
  await assert.rejects(source.prepare(), { code: "WIFI_NOT_CONNECTED" });

  network.env.ip = "192.168.1.100";
  network.env.route = "wlan0"; // aynı alt ağdaki ev ağına gidiyor: kamera trafiği gönderilmez
  await assert.rejects(source.prepare(), { code: "WIFI_ROUTE_MISMATCH" });
  assert.equal(network.env.probes, 0, "yanlış yolda kameraya bağlantı denenmez");

  network.env.route = "wlx0061110095e9";
  network.env.cameraOn = false;
  await assert.rejects(source.prepare(), { code: "CAMERA_UNREACHABLE" });

  network.env.cameraOn = true;
  await source.prepare();
  assert.deepEqual(
    { adapter: source.status().adapter, link: source.status().link, route: source.status().route, reachable: source.status().reachable },
    { adapter: "wlx0061110095e9", link: "connected", route: "wlx0061110095e9", reachable: true },
  );
});

test("TCP erişim denetimi (gerçek soket) ve yol çıktısı ayrıştırma", async () => {
  const server = net.createServer((s) => s.destroy());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  assert.equal(await tcpProbe("127.0.0.1", port, 1000), true);
  await new Promise((r) => server.close(r));
  assert.equal(await tcpProbe("127.0.0.1", port, 1000), false);

  if (process.platform === "linux") {
    const fakeIp = (file, args, opts, cb) => cb(null, "192.168.1.1 dev wlx0061110095e9 table 105 src 192.168.1.100 uid 1001 \\    cache\n");
    assert.equal(await routeDevice("192.168.1.1", { execFileImpl: fakeIp, uid: 1001 }), "wlx0061110095e9");
  } else {
    assert.equal(await routeDevice("192.168.1.1"), null, "Linux dışında yol denetimi atlanır");
  }
});

// ------------------------------------------------------------------ kamera servisi + Wi-Fi kaynağı

test("Wi-Fi kamera başlatma: hazırlık geçince FFmpeg CORBY adresiyle başlar", async () => {
  const network = fakeNetwork();
  const { camera, spawn } = makeWifiCamera(network);
  const status = await camera.start();
  assert.equal(status.state, "running");
  assert.equal(status.source, "wifi");
  assert.equal(status.camera.protocol, "corby");
  assert.equal(spawn.children.length, 1);
  assert.ok(spawn.children[0].args.includes("rtsp://192.168.1.1:7070/webcam"));
  await camera.shutdown();
  assert.equal(spawn.alive().length, 0);
});

test("kamera kapalıyken açılış: hata, FFmpeg yok; kamera açılınca otomatik toparlanır (kontrollü aralık)", async () => {
  const network = fakeNetwork({ cameraOn: false });
  const { camera, spawn, logger } = makeWifiCamera(network);
  await assert.rejects(camera.start(), { code: "CAMERA_UNREACHABLE" });
  assert.equal(spawn.children.length, 0);
  assert.equal(camera.status().state, "restarting");

  await new Promise((r) => setTimeout(r, 400));
  // 50 ms tabanlı geri çekilme: 400 ms'de en fazla birkaç deneme (sonsuz hızlı döngü yok).
  assert.ok(network.env.probes >= 2 && network.env.probes <= 5, `deneme sayısı ${network.env.probes}`);
  // İlk hatayı çağıran (oturum) loglar; aynı hatayla yapılan yeniden denemeler loglanmaz.
  assert.ok(logger.errors.filter((e) => e.includes("Kameraya ulaşılamadı")).length <= 1, "log seli yok");

  network.env.cameraOn = true; // kamera açıldı
  await waitFor(() => camera.status().state === "running", { timeoutMs: 3000 });
  assert.equal(spawn.alive().length, 1);
  await camera.shutdown();
});

test("bağlantı koparsa yeniden bağlanır; adaptör çıkarılıp takılınca toparlanır; tek FFmpeg, zombi yok", async () => {
  const network = fakeNetwork();
  const { camera, spawn } = makeWifiCamera(network);
  await camera.start();

  // Kamera / adaptör gitti: FFmpeg çıkar, yeniden başlatma hazırlıkta takılır.
  network.env.adapter = null;
  spawn.children[0].exit(1, null);
  await waitFor(() => camera.status().lastError?.code === "WIFI_ADAPTER_NOT_FOUND", { timeoutMs: 3000 });
  assert.equal(spawn.alive().length, 0, "adaptör yokken FFmpeg açılmaz");

  network.env.adapter = "wlx0061110095e9"; // yeniden takıldı, NetworkManager bağlandı
  await waitFor(() => camera.status().state === "running", { timeoutMs: 5000 });
  assert.equal(spawn.alive().length, 1);
  assert.equal(spawn.children.length, 2, "kontrolsüz ikinci süreç yok");

  await camera.stop();
  assert.equal(spawn.alive().length, 0, "durdurunca süreç kalmaz");
  await camera.shutdown();
});

// ------------------------------------------------------------------ NetworkManager scriptleri

const SCRIPTS = path.join(__dirname, "..", "deploy", "wifi-camera");

test("NetworkManager scriptleri: sözdizimi; kurulum profili never-default, DNS yok, ayrı tablo, MAC bağlama", () => {
  for (const name of ["setup.sh", "check.sh", "rollback.sh"]) {
    execFileSync("bash", ["-n", path.join(SCRIPTS, name)]);
  }
  const out = execFileSync("bash", [path.join(SCRIPTS, "setup.sh")], {
    encoding: "utf8",
    env: {
      ...process.env,
      DRY_RUN: "1",
      CAMERA_SSID: "CORBY CX034-5ca495",
      CAMERA_MAC: "00:61:11:00:95:E9",
      CAMERA_HOST: "192.168.1.1",
      SERVICE_USER: "faruk",
      SERVICE_UID: "1001",
    },
  });
  for (const expected of [
    "802-11-wireless.mac-address 00:61:11:00:95:e9",
    "ipv4.never-default yes",
    "ipv4.ignore-auto-dns yes",
    "ipv4.route-table 105",
    "priority\\ 105\\ to\\ 192.168.1.1/32\\ uidrange\\ 1001-1001\\ table\\ 105",
    "ipv6.method disabled",
    "ipv6.never-default yes",
    "connection.autoconnect yes",
    "connection.autoconnect-retries 0",
    "nmcli connection up rascal-wifi-camera",
  ]) {
    assert.ok(out.includes(expected), `beklenen: ${expected}\n${out}`);
  }
});

test("scriptler ağ servislerini yeniden başlatmaz; wlan0/ap0/hostapd/dnsmasq/Network Guard'ı değiştirmez", () => {
  for (const name of ["setup.sh", "check.sh", "rollback.sh"]) {
    const text = fs.readFileSync(path.join(SCRIPTS, name), "utf8");
    const code = text.split("\n").filter((line) => !line.trim().startsWith("#") && !/echo|note |warn |info /.test(line)).join("\n");
    assert.ok(!/systemctl\s+(start|stop|restart|reload|enable|disable|mask)/.test(code), `${name}: systemctl değişikliği`);
    assert.ok(!/nmcli\s+(general\s+reload|networking\s+(off|on)|radio)/.test(code), `${name}: NetworkManager geneli`);
    assert.ok(!/nmcli\s+(connection|device)\s+\S+\s+(wlan0|ap0)/.test(code), `${name}: wlan0/ap0 değişikliği`);
    assert.ok(!/(hostapd|dnsmasq)\.conf/.test(code), `${name}: hostapd/dnsmasq yapılandırması`);
  }
  const check = fs.readFileSync(path.join(SCRIPTS, "check.sh"), "utf8");
  assert.match(check, /systemctl is-enabled rascal-network-guard\.timer/, "Network Guard yalnızca okunur");
});

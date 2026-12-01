// AP adresi: merkezi ap-network.conf -> LOCAL_API_HOST -> 192.168.50.1; ap0 denetimi;
// yerel API'nin yalnızca bu tek adreste dinlemesi ve hazır değilken yeniden denemesi.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { parseApNetworkConf, ipFromCidr, resolveApiHost, addressOnInterface, DEFAULT_AP_ADDRESS, AP_NETWORK_FILE } = require("../services/ap-network");
const { createLocalApi } = require("../services/local-api.service");
const { loadConfig } = require("../config");
const { createApp } = require("../services/app");
const { connect } = require("../tools/local-client");
const { fakePwm, fakeWebrtcHubNetwork, fakeLocalCamera, silentLogger, waitFor } = require("./helpers");

// Device Manager 1.1.4'ün gerçek dosyaları (migration öncesi / sonrası).
const OLD_CONF = "# Local access point network\nAP_ADDRESS=192.168.1.1/24\nAP_DHCP_START=192.168.1.10\nAP_DHCP_END=192.168.1.200\n";
const NEW_CONF = "AP_ADDRESS=192.168.50.1/24\nAP_DHCP_START=192.168.50.10\nAP_DHCP_END=192.168.50.200\n";

const fileReader = (files) => (file) => {
  if (file in files) {
    if (files[file] instanceof Error) throw files[file];
    return files[file];
  }
  throw Object.assign(new Error("yok"), { code: "ENOENT" });
};
const errno = (code) => Object.assign(new Error(code), { code });

// ------------------------------------------------------------------ ayrıştırma ve öncelik

test("ap-network.conf ayrıştırma: KEY=value, # yorumları, boş satırlar, CRLF", () => {
  assert.deepEqual(parseApNetworkConf(OLD_CONF), {
    AP_ADDRESS: "192.168.1.1/24",
    AP_DHCP_START: "192.168.1.10",
    AP_DHCP_END: "192.168.1.200",
  });
  assert.deepEqual(parseApNetworkConf("\r\n  # yorum\r\nAP_ADDRESS=192.168.50.1/24\r\nbozuk satır\r\nlower=x\r\n"), {
    AP_ADDRESS: "192.168.50.1/24",
  });
  assert.equal(ipFromCidr("192.168.50.1/24"), "192.168.50.1");
  for (const bad of ["192.168.50.1", "192.168.50.1/33", "999.1.1.1/24", "0.0.0.0/0", '"192.168.50.1/24"', "", undefined]) {
    assert.equal(ipFromCidr(bad), null, String(bad));
  }
});

test("öncelik: merkezi dosya -> LOCAL_API_HOST -> 192.168.50.1 (eski ve yeni adres)", () => {
  const file = AP_NETWORK_FILE;
  assert.deepEqual(resolveApiHost({ file, envHost: "10.9.9.9", readFile: fileReader({ [file]: OLD_CONF }) }), {
    host: "192.168.1.1",
    source: file,
  });
  assert.deepEqual(resolveApiHost({ file, envHost: "10.9.9.9", readFile: fileReader({ [file]: NEW_CONF }) }), {
    host: "192.168.50.1",
    source: file,
  });
  // Dosya yok: ortam değişkeni, o da yoksa varsayılan (uyarı yok).
  assert.deepEqual(resolveApiHost({ file, envHost: "10.9.9.9", readFile: fileReader({}) }), {
    host: "10.9.9.9",
    source: "LOCAL_API_HOST",
    warning: null,
  });
  assert.deepEqual(resolveApiHost({ file, readFile: fileReader({}) }), { host: DEFAULT_AP_ADDRESS, source: "varsayılan", warning: null });
  assert.equal(DEFAULT_AP_ADDRESS, "192.168.50.1");
});

test("bozuk ya da okunamayan dosya: servis çökmez, uyarıyla bir sonraki kaynağa düşülür", () => {
  const file = AP_NETWORK_FILE;
  for (const content of ["AP_DHCP_START=192.168.50.10\n", "AP_ADDRESS=192.168.50.1\n", "AP_ADDRESS=0.0.0.0/0\n", ""]) {
    const result = resolveApiHost({ file, envHost: "10.9.9.9", readFile: fileReader({ [file]: content }) });
    assert.equal(result.host, "10.9.9.9", content);
    assert.match(result.warning, /AP_ADDRESS bulunamadı ya da geçersiz/);
  }
  const denied = resolveApiHost({ file, readFile: fileReader({ [file]: errno("EACCES") }) });
  assert.equal(denied.host, DEFAULT_AP_ADDRESS);
  assert.match(denied.warning, /okunamadı \(EACCES\)/);
});

test("dosya çalıştırılmaz / source edilmez", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apconf-"));
  const marker = path.join(dir, "calisti");
  const conf = path.join(dir, "ap-network.conf");
  fs.writeFileSync(conf, `AP_ADDRESS=$(touch ${marker})/24\nAP_ADDRESS2=\`touch ${marker}\`\n`);
  const result = resolveApiHost({ file: conf });
  assert.equal(result.host, DEFAULT_AP_ADDRESS);
  assert.equal(fs.existsSync(marker), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("hiçbir kaynaktan 0.0.0.0 (tüm arayüzler) kabul edilmez", () => {
  const file = AP_NETWORK_FILE;
  const result = resolveApiHost({ file, envHost: "0.0.0.0", readFile: fileReader({ [file]: "AP_ADDRESS=0.0.0.0/0\n" }) });
  assert.equal(result.host, DEFAULT_AP_ADDRESS);
  assert.match(result.warning, /LOCAL_API_HOST geçersiz/);
});

test("adres AP arayüzünde (ap0) mi: başka arayüzdeki adres sayılmaz", () => {
  const ifaces = () => ({
    ap0: [{ address: "192.168.1.1", family: "IPv4" }, { address: "192.168.50.1", family: 4 }],
    wlan0: [{ address: "10.0.0.5", family: "IPv4" }],
  });
  assert.equal(addressOnInterface("192.168.50.1", "ap0", ifaces), true);
  assert.equal(addressOnInterface("192.168.1.1", "ap0", ifaces), true);
  assert.equal(addressOnInterface("10.0.0.5", "ap0", ifaces), false, "wlan0 adresi ap0 sayılmaz");
  assert.equal(addressOnInterface("192.168.50.1", "ap0", () => ({})), false, "ap0 yok");
  assert.equal(addressOnInterface("192.168.50.1", null, () => ({})), true, "denetim kapalı");
});

// ------------------------------------------------------------------ yerel API dinleme

// node:http sunucusu sahtesi: listen çağrılarını kaydeder; failWith ile hata verir.
function fakeServerFactory() {
  const listens = [];
  const factory = () => {
    const server = new EventEmitter();
    server.listen = (port, host, cb) => {
      listens.push(host);
      const failure = factory.failWith.shift();
      setImmediate(() => (failure ? server.emit("error", errno(failure)) : cb()));
    };
    server.address = () => ({ port: 8080 });
    server.close = (cb) => cb?.();
    server.closeAllConnections = () => {};
    return server;
  };
  factory.listens = listens;
  factory.failWith = [];
  return factory;
}

function makeApi({ conf, interfaces, failWith = [] }) {
  const createServer = fakeServerFactory();
  createServer.failWith = failWith;
  const logger = silentLogger();
  const state = { conf, interfaces };
  const api = createLocalApi({
    resolveHost: () => resolveApiHost({ file: "/conf", readFile: () => state.conf }),
    isHostReady: (host) => addressOnInterface(host, "ap0", () => state.interfaces),
    port: 8080,
    session: {},
    getDeviceInfo: () => ({}),
    getHealth: () => ({}),
    bindRetryMs: 20,
    logger,
    createServer,
  });
  return { api, createServer, logger, state };
}

test("geçiş: ap0'da eski ve yeni adres birlikteyken yalnızca merkezi dosyadaki tek adreste dinlenir", async () => {
  const both = { ap0: [{ address: "192.168.1.1", family: "IPv4" }, { address: "192.168.50.1", family: "IPv4" }] };
  for (const [conf, expected] of [
    [OLD_CONF, "192.168.1.1"],
    [NEW_CONF, "192.168.50.1"],
  ]) {
    const { api, createServer } = makeApi({ conf, interfaces: both });
    api.start();
    await waitFor(() => api.status().listening);
    assert.deepEqual(createServer.listens, [expected], "tek listener, tek adres");
    assert.equal(api.status().host, expected);
    assert.equal(api.status().hostSource, "/conf");
    await api.stop();
  }
});

test("AP adresi henüz hazır değil: dinlenmez, bir kez loglanır, adres gelince dinlenir", async () => {
  const { api, createServer, logger, state } = makeApi({ conf: NEW_CONF, interfaces: { ap0: [{ address: "192.168.1.1", family: "IPv4" }] } });
  api.start();
  await waitFor(() => api.status().error === "AP_ADDRESS_NOT_READY");
  await new Promise((r) => setTimeout(r, 100)); // birkaç yeniden deneme
  assert.deepEqual(createServer.listens, [], "adres ap0'da yokken bağlanılmaz");
  assert.equal(logger.errors.filter((e) => e.includes("AP arayüzünde henüz yok")).length, 1, "log seli yok");

  state.interfaces = { ap0: [{ address: "192.168.50.1", family: "IPv4" }] }; // Device Manager adresi ekledi
  await waitFor(() => api.status().listening);
  assert.deepEqual(createServer.listens, ["192.168.50.1"]);
  await api.stop();
});

test("yeniden denemede merkezi dosya tekrar okunur (migration sırasında adres değişirse)", async () => {
  const { api, createServer, state } = makeApi({ conf: OLD_CONF, interfaces: { ap0: [{ address: "192.168.50.1", family: "IPv4" }] } });
  api.start();
  await waitFor(() => api.status().error === "AP_ADDRESS_NOT_READY");
  assert.equal(api.status().host, "192.168.1.1");
  state.conf = NEW_CONF; // Device Manager dosyayı güncelledi
  await waitFor(() => api.status().listening);
  assert.deepEqual(createServer.listens, ["192.168.50.1"]);
  await api.stop();
});

test("EADDRNOTAVAIL: mevcut yeniden deneme korunur", async () => {
  const { api, createServer, logger } = makeApi({
    conf: NEW_CONF,
    interfaces: { ap0: [{ address: "192.168.50.1", family: "IPv4" }] },
    failWith: ["EADDRNOTAVAIL", "EADDRNOTAVAIL"],
  });
  api.start();
  await waitFor(() => api.status().listening, { timeoutMs: 2000 });
  assert.deepEqual(createServer.listens, ["192.168.50.1", "192.168.50.1", "192.168.50.1"]);
  assert.equal(logger.errors.filter((e) => e.includes("EADDRNOTAVAIL")).length, 1);
  await api.stop();
});

test("adres yalnızca başka arayüzdeyse (ör. wlan0) API açılmaz", async () => {
  const { api, createServer } = makeApi({ conf: NEW_CONF, interfaces: { wlan0: [{ address: "192.168.50.1", family: "IPv4" }] } });
  api.start();
  await waitFor(() => api.status().error === "AP_ADDRESS_NOT_READY");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(createServer.listens, []);
  await api.stop();
});

// ------------------------------------------------------------------ uygulama (gerçek bağlanma)

test("uygulama: adresi merkezi dosyadan okur, ap0'da doğrular, LOCAL WebRTC bu adresle çalışır", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apconf-"));
  const conf = path.join(dir, "ap-network.conf");
  fs.writeFileSync(conf, "# Local access point network\nAP_ADDRESS=127.0.0.1/8\n");
  const KEY_HEX = "55".repeat(32);
  const config = loadConfig(
    { LOCAL_PAIRING_KEY: KEY_HEX, LOCAL_API_HOST: "10.99.99.99", DEVICE_ID: "rascal-test" },
    { readFile: () => { throw new Error("yok"); } },
  );
  config.local.apNetworkFile = conf;
  config.local.apiPort = 0; // rastgele boş port (paralel testlerle çakışmasın)
  config.local.bindRetryMs = 50;
  let ap0 = [];
  const app = createApp(config, {
    logger: silentLogger(),
    pwm: fakePwm(),
    signalRModule: fakeWebrtcHubNetwork({ failStart: true }),
    localCamera: fakeLocalCamera(),
    networkInterfaces: () => ({ ap0, lo0: [{ address: "127.0.0.1", family: "IPv4" }] }),
  });
  let link;
  try {
    await app.start();
    await waitFor(() => app.api.status().error === "AP_ADDRESS_NOT_READY");
    assert.equal(app.api.status().listening, false, "adres ap0'da yokken dinlenmez");

    ap0 = [{ address: "127.0.0.1", family: "IPv4" }];
    await waitFor(() => app.api.status().listening, { timeoutMs: 2000 });
    assert.equal(app.api.status().host, "127.0.0.1", "LOCAL_API_HOST değil, merkezi dosya kazanır");
    assert.equal(app.api.status().hostSource, conf);

    link = await connect({ host: "127.0.0.1", apiPort: app.api.status().port, clientId: "ap-test" }, Buffer.from(KEY_HEX, "hex"));
    assert.equal(app.getState(), "LOCAL");
  } finally {
    await link?.close();
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

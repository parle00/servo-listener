// Kamera kaynakları: FFmpeg girişini ve kaynağa özgü ön kontrolleri tanımlar.
//
// Süreç yönetimi (başlat / durdur / yeniden başlat / durum / kapat, yeniden
// deneme, takılma bekçisi) kaynaktan bağımsızdır ve local-camera.js'tedir.
// Bir kaynak yalnızca şunları sağlar:
//   type / describe()        kimlik ve log metni (kimlik bilgisi içermez)
//   configError              yapılandırma hatası (varsa kamera hiç başlamaz)
//   prepare()                FFmpeg'ten önce hazırlık denetimi; hazır değilse CameraError
//   inputArgs(settings)      FFmpeg giriş argümanları (-i dahil)
//   videoFilters()           (isteğe bağlı) kaynağa özgü video filtreleri; mevcut zincire eklenir
//   retryBaseMs              hazır değilken ilk yeniden deneme aralığı (sonra katlanarak artar)
//   status()                 kaynağa özgü durum (gizli bilgi içermez)
//
// Kaynaklar:
//   usb   USB/V4L2 kamera (CAMERA_TYPE=usb, varsayılan)
//   wifi  Wi-Fi kamera, ayrı USB Wi-Fi adaptörü üzerinden (CAMERA_TYPE=wifi)
//   rtsp  Genel RTSP kaynağı (eski LOCAL_CAMERA_SOURCE=rtsp; ağ denetimi yok)
// İleride csi / ip kaynakları aynı arayüzle eklenebilir.

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { findDeviceHolders } = require("./device-resource");

class CameraError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    if (details) this.details = details;
  }
}

// Wi-Fi kamera protokolleri. Yalnızca doğrulanmış olanlar burada tanımlıdır.
//   corby: CORBY CX034 — RTSP, medya UDP üzerinden, 640x352 MJPEG
//          (rtsp://<kamera>:7070/webcam; Pi üzerinde doğrulandı). MJPEG olduğu
//          için mevcut düşük gecikmeli libx264 kodlaması kullanılır.
//   rtsp:  LOCAL_CAMERA_RTSP_URL ile verilen genel RTSP adresi.
const WIFI_PROTOCOLS = {
  corby: { port: 7070, path: "/webcam", rtspTransport: "udp", codec: "mjpeg" },
};
const WIFI_PROTOCOL_NAMES = [...Object.keys(WIFI_PROTOCOLS), "rtsp"];

// Log ve hata metinlerinde URL içindeki kullanıcı adı/parolayı gizle.
function redactCredentials(text) {
  return String(text).replace(/(rtsps?:\/\/)[^/@\s]+@/gi, "$1***@");
}

// RTSP adresi geçerli mi? Geçersizse hata metni (URL'yi içermez).
function rtspUrlError(url, envName) {
  if (!url) return `${envName} gerekli (ör. rtsp://192.168.1.1:7070/webcam).`;
  let parsed = null;
  try {
    parsed = new URL(url);
  } catch {
    // aşağıda raporlanır
  }
  if (!parsed || !["rtsp:", "rtsps:"].includes(parsed.protocol) || !parsed.hostname) {
    return `${envName} geçersiz: rtsp://adres:port/yol biçiminde olmalı.`;
  }
  return null;
}

// RTSP girişi: yalnızca genel düşük gecikme seçenekleri; V4L2 seçeneği yok.
// extra: -i'den önce eklenecek giriş seçenekleri (ör. -max_delay).
function rtspInputArgs(url, rtspTransport = "udp", extra = []) {
  return ["-rtsp_transport", rtspTransport, "-fflags", "nobuffer", "-flags", "low_delay", ...extra, "-i", url];
}

const RESET_PTS_VALUES = { true: "fps", 1: "fps", yes: "fps", on: "fps", false: "off", 0: "off", no: "off", off: "off", wallclock: "wallclock" };

// CORBY düşük gecikme ayarları -> { input: [...], filters: [...] }.
//   lowLatency: RTSP yeniden sıralama tamponu kapalı (-max_delay, varsayılan 0 µs).
//   resetPts "fps": setpts=N/(ptsFps*TB) — kamera zaman damgaları yerine kare sırasına göre
//     sabit aralık. Kamera ptsFps'ten yavaşsa RTP zamanı gerçek zamanın gerisinde kalır
//     (21 fps / 30: dakikada ~15 sn); WebRTC alıcısında cihazda doğrulanmalı.
//   resetPts "wallclock": -use_wallclock_as_timestamps 1 — karenin geliş zamanı; kayma yok.
function corbyTiming({ lowLatency = true, resetPts = "fps", ptsFps = 30, maxDelayUs = 0 } = {}) {
  return {
    input: [
      ...(lowLatency ? ["-max_delay", String(maxDelayUs)] : []),
      ...(resetPts === "wallclock" ? ["-use_wallclock_as_timestamps", "1"] : []),
    ],
    filters: resetPts === "fps" ? [`setpts=N/(${ptsFps}*TB)`] : [],
  };
}

// USB/V4L2 girişi (davranış değişmedi). device === "testsrc": kamerasız test deseni.
function usbInputArgs({ device, width, height, fps, inputFormat }) {
  if (device === "testsrc") return ["-re", "-f", "lavfi", "-i", `testsrc=size=${width}x${height}:rate=${fps}`];
  return [
    "-f", "v4l2",
    "-thread_queue_size", "4",
    ...(inputFormat && inputFormat !== "auto" ? ["-input_format", inputFormat] : []),
    "-framerate", String(fps),
    "-video_size", `${width}x${height}`,
    "-fflags", "nobuffer",
    "-flags", "low_delay",
    "-i", device,
  ];
}

// ---------------------------------------------------------------------------
// usb
// ---------------------------------------------------------------------------

function createUsbCameraSource({ device, deviceExists = (p) => fs.existsSync(p), findHolders = findDeviceHolders }) {
  return {
    type: "usb",
    configError: null,
    retryBaseMs: 2000,
    describe: () => `USB ${device}`,
    async prepare() {
      if (device === "testsrc") return;
      if (!deviceExists(device)) throw new CameraError("CAMERA_NOT_FOUND", `${device} bulunamadı.`);
      const { holders } = await findHolders(device);
      if (holders.length) {
        throw new CameraError("CAMERA_BUSY", `${device} başka bir süreç tarafından kullanılıyor.`, { holders });
      }
    },
    inputArgs: (settings) => usbInputArgs({ ...settings, device }),
    status: () => ({ type: "usb", device }),
  };
}

// ---------------------------------------------------------------------------
// rtsp (eski LOCAL_CAMERA_SOURCE=rtsp)
// ---------------------------------------------------------------------------

function createRtspCameraSource({ url }) {
  return {
    type: "rtsp",
    configError: rtspUrlError(url, "LOCAL_CAMERA_SOURCE=rtsp için LOCAL_CAMERA_RTSP_URL"),
    retryBaseMs: 2000,
    describe: () => `RTSP/UDP ${redactCredentials(url)}`,
    async prepare() {},
    inputArgs: () => rtspInputArgs(url),
    status: () => ({ type: "rtsp" }),
  };
}

// ---------------------------------------------------------------------------
// wifi: ayrı USB Wi-Fi adaptörü üzerinden Wi-Fi kamera
// ---------------------------------------------------------------------------

const normalizeMac = (mac) => String(mac ?? "").trim().toLowerCase();

// Ağ arayüzleri: Linux'ta /sys/class/net (adres almamış arayüzler de görünür);
// diğer sistemlerde os.networkInterfaces().
function listInterfacesDefault() {
  try {
    return fs.readdirSync("/sys/class/net").map((name) => {
      let mac = "";
      try {
        mac = fs.readFileSync(path.join("/sys/class/net", name, "address"), "utf8").trim();
      } catch {
        // sanal arayüz
      }
      return { name, mac: normalizeMac(mac) };
    });
  } catch {
    return Object.entries(os.networkInterfaces()).map(([name, entries]) => ({ name, mac: normalizeMac(entries?.[0]?.mac) }));
  }
}

// Adaptörü bul: MAC verildiyse MAC ile (arayüz adı değişse de bulunur), yoksa adla.
function findCameraInterface({ interfaceName, mac }, listInterfaces = listInterfacesDefault) {
  const interfaces = listInterfaces();
  const wanted = normalizeMac(mac);
  if (wanted) return interfaces.find((iface) => iface.mac === wanted)?.name ?? null;
  return interfaces.some((iface) => iface.name === interfaceName) ? interfaceName : null;
}

// Arayüzün IP adresleri (ICE dışlama ve bağlantı denetimi için).
function interfaceAddresses(name, networkInterfaces = os.networkInterfaces) {
  if (!name) return [];
  return (networkInterfaces()[name] ?? []).map((entry) => entry.address);
}

// TCP bağlantı denetimi (zaman aşımlı). Bağlantı kurulursa hemen kapatılır.
function tcpProbe(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

// Bu sürecin (ve FFmpeg'in) kamera adresine giden paketleri hangi arayüzden
// çıkıyor? NetworkManager kuralı (uidrange) doğru kurulduysa kamera arayüzü.
function routeDevice(host, { execFileImpl = execFile, uid = process.getuid?.() } = {}) {
  if (process.platform !== "linux") return Promise.resolve(null);
  const args = ["-o", "route", "get", host, ...(uid === undefined ? [] : ["uid", String(uid)])];
  return new Promise((resolve) => {
    execFileImpl("ip", args, { timeout: 3000 }, (error, stdout) => {
      if (error) return resolve(null);
      resolve(/\bdev\s+(\S+)/.exec(String(stdout))?.[1] ?? null);
    });
  });
}

function createWifiCameraSource({
  interfaceName,
  mac,
  host,
  protocol = "corby",
  rtspUrl,
  reconnectIntervalMs = 3000,
  connectionTimeoutMs = 5000,
  lowLatency = true,
  resetPts = "true",
  ptsFps = 30,
  maxDelayUs = 0,
  listInterfaces = listInterfacesDefault,
  networkInterfaces = os.networkInterfaces,
  probe = tcpProbe,
  getRouteDevice = routeDevice,
}) {
  const spec = WIFI_PROTOCOLS[protocol];
  let configError = null;
  if (!WIFI_PROTOCOL_NAMES.includes(protocol)) {
    configError = `WIFI_CAMERA_PROTOCOL geçersiz: "${protocol}". Geçerli değerler: ${WIFI_PROTOCOL_NAMES.join(", ")}.`;
  } else if (!interfaceName && !mac) {
    configError = "CAMERA_TYPE=wifi için WIFI_CAMERA_MAC ya da WIFI_CAMERA_INTERFACE gerekli.";
  } else if (protocol === "rtsp") {
    configError = rtspUrlError(rtspUrl, "WIFI_CAMERA_PROTOCOL=rtsp için LOCAL_CAMERA_RTSP_URL");
  } else if (!net.isIP(String(host ?? ""))) {
    configError = "CAMERA_TYPE=wifi için WIFI_CAMERA_HOST (kameranın IP adresi) gerekli.";
  } else if (!RESET_PTS_VALUES[String(resetPts)]) {
    configError = `WIFI_CAMERA_RESET_PTS geçersiz: "${resetPts}". Geçerli değerler: true, false, wallclock.`;
  }
  // Düşük gecikme ayarları yalnızca CORBY için; genel RTSP davranışı değişmez.
  const timingOptions = { lowLatency, resetPts: RESET_PTS_VALUES[String(resetPts)] ?? "off", ptsFps, maxDelayUs };
  const timing = protocol === "corby" ? corbyTiming(timingOptions) : { input: [], filters: [] };

  const url = protocol === "rtsp" ? rtspUrl : spec && `rtsp://${host}:${spec.port}${spec.path}`;
  let target = { host: null, port: null };
  if (!configError) {
    const parsed = new URL(url);
    target = { host: parsed.hostname, port: Number(parsed.port) || 554 };
  }

  const state = { adapter: null, link: null, route: null, reachable: null, checkedAt: null, lastError: null };

  async function prepare() {
    state.checkedAt = new Date().toISOString();
    const fail = (code, message) => {
      state.lastError = code;
      throw new CameraError(code, message);
    };

    const iface = findCameraInterface({ interfaceName, mac }, listInterfaces);
    state.adapter = iface;
    if (!iface) {
      state.link = state.route = state.reachable = null;
      fail("WIFI_ADAPTER_NOT_FOUND", `Kamera Wi-Fi adaptörü bulunamadı (${mac ? `MAC ${mac}` : interfaceName}).`);
    }

    const ipv4 = (networkInterfaces()[iface] ?? []).filter((entry) => entry.family === "IPv4" || entry.family === 4);
    state.link = ipv4.length ? "connected" : "disconnected";
    if (!ipv4.length) fail("WIFI_NOT_CONNECTED", `${iface} kamera ağına bağlı değil (IPv4 adresi yok).`);

    // Kamera trafiği yanlış arayüzden (ör. aynı alt ağdaki ev ağı) çıkmamalı.
    const dev = await getRouteDevice(target.host);
    state.route = dev;
    if (dev && dev !== iface) {
      fail(
        "WIFI_ROUTE_MISMATCH",
        `${target.host} adresine giden yol ${iface} yerine ${dev} üzerinden; NetworkManager kamera kuralını kontrol edin (docs/WIFI-CAMERA.md).`,
      );
    }

    state.reachable = await probe(target.host, target.port, connectionTimeoutMs);
    if (!state.reachable) fail("CAMERA_UNREACHABLE", `Kameraya ulaşılamadı (${target.host}:${target.port}, ${connectionTimeoutMs} ms).`);
    state.lastError = null;
  }

  return {
    type: "wifi",
    configError,
    retryBaseMs: reconnectIntervalMs,
    describe: () => `Wi-Fi ${protocol} ${redactCredentials(url ?? "")}`,
    prepare,
    inputArgs: () => rtspInputArgs(url, spec?.rtspTransport ?? "udp", timing.input),
    videoFilters: () => timing.filters,
    // ICE'den dışlanacak adresler (REMOTE): kamera arayüzünün o anki adresleri.
    interfaceAddresses: () => interfaceAddresses(findCameraInterface({ interfaceName, mac }, listInterfaces), networkInterfaces),
    status: () => ({
      type: "wifi",
      protocol,
      ...(protocol === "corby" ? { timing: timingOptions } : {}),
      ...state,
    }),
  };
}

// ---------------------------------------------------------------------------
// Yapılandırmadan kaynak seçimi
// ---------------------------------------------------------------------------

// Hatalı yapılandırma için: hiç başlamayan kaynak (otomatik geçiş yok).
function invalidSource(type, message) {
  return {
    type,
    configError: message,
    retryBaseMs: 2000,
    describe: () => type,
    async prepare() {},
    inputArgs: () => [],
    status: () => ({ type }),
  };
}

// config.camera -> kaynak. CAMERA_TYPE yoksa eski LOCAL_CAMERA_SOURCE (usb | rtsp) geçerlidir.
function createCameraSource(camera, deps = {}) {
  if (camera.type) {
    if (camera.type === "usb") return createUsbCameraSource({ device: camera.device, ...deps });
    if (camera.type === "wifi") return createWifiCameraSource({ ...camera.wifi, rtspUrl: camera.rtspUrl, ...deps });
    return invalidSource(camera.type, `CAMERA_TYPE geçersiz: "${camera.type}". Geçerli değerler: usb, wifi.`);
  }
  const legacy = camera.source || "usb";
  if (legacy === "usb") return createUsbCameraSource({ device: camera.device, ...deps });
  if (legacy === "rtsp") return createRtspCameraSource({ url: camera.rtspUrl });
  return invalidSource(legacy, `LOCAL_CAMERA_SOURCE geçersiz: "${legacy}". Geçerli değerler: usb, rtsp.`);
}

module.exports = {
  CameraError,
  WIFI_PROTOCOLS,
  WIFI_PROTOCOL_NAMES,
  createCameraSource,
  createUsbCameraSource,
  createRtspCameraSource,
  createWifiCameraSource,
  findCameraInterface,
  interfaceAddresses,
  redactCredentials,
  rtspInputArgs,
  usbInputArgs,
  corbyTiming,
  routeDevice,
  tcpProbe,
};

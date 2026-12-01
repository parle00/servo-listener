// Yerel API'nin dinleyeceği AP adresi.
//
// Kaynak sırası (ilk geçerli olan kullanılır):
//   1. Rascal Device Manager'ın merkezi dosyası: /etc/rascal-device-manager/ap-network.conf
//      (AP_ADDRESS=192.168.50.1/24 — CIDR'ın IP kısmı alınır)
//   2. LOCAL_API_HOST ortam değişkeni
//   3. Varsayılan 192.168.50.1
//
// Dosya ÇALIŞTIRILMAZ / source edilmez: yalnızca "KEY=value" satırları okunur,
// "#" ile başlayan satırlar ve boş satırlar atlanır. Dosya yoksa, okunamıyorsa
// ya da AP_ADDRESS geçersizse bir sonraki kaynağa düşülür (servis çökmez).
//
// Güvenlik: yalnızca tek bir somut IPv4 adresi kabul edilir; 0.0.0.0 gibi
// "tüm arayüzler" adresleri reddedilir. Ayrıca adresin AP arayüzünde (ap0)
// mevcut olduğu doğrulanır; değilse API dinlemeye başlamaz, yeniden dener.

const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");

const AP_NETWORK_FILE = "/etc/rascal-device-manager/ap-network.conf";
const AP_INTERFACE = "ap0";
const DEFAULT_AP_ADDRESS = "192.168.50.1";

// "KEY=value" satırları -> { KEY: "value" }. Geçersiz satırlar atlanır.
function parseApNetworkConf(text) {
  const values = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match) values[match[1]] = match[2].trim();
  }
  return values;
}

// Yalnızca somut bir IPv4 adresi (0.0.0.0 ve 255.255.255.255 değil).
function usableIpv4(value) {
  return net.isIPv4(value) && value !== "0.0.0.0" && value !== "255.255.255.255";
}

// "192.168.50.1/24" -> "192.168.50.1"; geçersizse null.
function ipFromCidr(value) {
  const match = /^([0-9.]+)\/(\d{1,2})$/.exec(String(value ?? ""));
  if (!match || Number(match[2]) > 32 || !usableIpv4(match[1])) return null;
  return match[1];
}

// Dinlenecek adresi belirler. Dönüş: { host, source, warning? }
function resolveApiHost({ file = AP_NETWORK_FILE, envHost, readFile = fs.readFileSync } = {}) {
  let warning = null;
  if (file) {
    let text = null;
    try {
      text = readFile(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") warning = `${file} okunamadı (${error.code ?? error.message}).`;
    }
    if (text !== null) {
      const host = ipFromCidr(parseApNetworkConf(text).AP_ADDRESS);
      if (host) return { host, source: file };
      warning = `${file}: AP_ADDRESS bulunamadı ya da geçersiz (beklenen: AP_ADDRESS=192.168.50.1/24).`;
    }
  }
  const fromEnv = String(envHost ?? "").trim();
  if (fromEnv) {
    if (usableIpv4(fromEnv)) return { host: fromEnv, source: "LOCAL_API_HOST", warning };
    warning = `${warning ? `${warning} ` : ""}LOCAL_API_HOST geçersiz (${fromEnv}); tek bir IPv4 adresi olmalı.`;
  }
  return { host: DEFAULT_AP_ADDRESS, source: "varsayılan", warning };
}

// Adres AP arayüzünde mevcut mu? (interfaceName null ise denetim yapılmaz.)
function addressOnInterface(host, interfaceName = AP_INTERFACE, networkInterfaces = os.networkInterfaces) {
  if (!interfaceName) return true;
  const entries = networkInterfaces()[interfaceName] ?? [];
  return entries.some((entry) => (entry.family === "IPv4" || entry.family === 4) && entry.address === host);
}

module.exports = {
  AP_NETWORK_FILE,
  AP_INTERFACE,
  DEFAULT_AP_ADDRESS,
  parseApNetworkConf,
  ipFromCidr,
  resolveApiHost,
  addressOnInterface,
};

// Yerel (LOCAL) mod protokolünün kriptografik yardımcıları.
//
// Hem cihaz (session.service, udp-servo.service, local-api.service) hem de
// referans istemci (tools/local-client.js) bu dosyayı kullanır; böylece imza
// metinlerinin biçimi tek yerde tanımlıdır. Biçim docs/LOCAL-PROTOCOL.md
// dosyasında belgelenmiştir — burada değişiklik yapılırsa doküman da
// güncellenmelidir.

const crypto = require("node:crypto");

const PROTOCOL_ID = "rascal-local-v1";
const PROTOCOL_VERSION = 1;

const HEX_RE = /^[0-9a-f]+$/;
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SESSION_ID_RE = /^[0-9a-f]{32}$/;
const MAX_SEQ = Number.MAX_SAFE_INTEGER;

function isHex(value, minBytes, maxBytes) {
  return (
    typeof value === "string" &&
    value.length % 2 === 0 &&
    value.length >= minBytes * 2 &&
    value.length <= maxBytes * 2 &&
    HEX_RE.test(value)
  );
}

function isSeq(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_SEQ;
}

function hmacHex(key, message) {
  return crypto.createHmac("sha256", key).update(message, "utf8").digest("hex");
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

// Sabit sürede karşılaştırma (zamanlama saldırısına karşı).
function safeEqualHex(expectedHex, givenHex) {
  if (typeof givenHex !== "string" || givenHex.length !== expectedHex.length) {
    return false;
  }
  if (!HEX_RE.test(givenHex)) return false;
  return crypto.timingSafeEqual(
    Buffer.from(expectedHex, "hex"),
    Buffer.from(givenHex, "hex"),
  );
}

function startProofMessage({ deviceId, challengeId, serverNonce, clientNonce, clientId }) {
  return [PROTOCOL_ID, "start", deviceId, challengeId, serverNonce, clientNonce, clientId].join("|");
}

function serverProofMessage({ deviceId, sessionId, serverNonce, clientNonce }) {
  return [PROTOCOL_ID, "start-ok", deviceId, sessionId, serverNonce, clientNonce].join("|");
}

// Oturum anahtarı ağ üzerinden hiç gönderilmez: iki taraf da eşleştirme
// anahtarından ve iki nonce'tan HKDF-SHA256 ile aynı anahtarı türetir.
function deriveSessionKey(pairingKey, { serverNonce, clientNonce, sessionId }) {
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      pairingKey,
      Buffer.from(serverNonce + clientNonce, "hex"),
      Buffer.from(`${PROTOCOL_ID}|session|${sessionId}`, "utf8"),
      32,
    ),
  );
}

function httpSignatureMessage({ sessionId, seq, method, path, bodySha256 }) {
  return [PROTOCOL_ID, "http", sessionId, String(seq), method.toUpperCase(), path, bodySha256].join("|");
}

function udpMacMessage({ t, sid, seq, x, y }) {
  const parts = [PROTOCOL_ID, "udp", t, sid, String(seq)];
  if (t === "move") parts.push(String(x), String(y));
  return parts.join("|");
}

module.exports = {
  PROTOCOL_ID,
  PROTOCOL_VERSION,
  CLIENT_ID_RE,
  SESSION_ID_RE,
  isHex,
  isSeq,
  hmacHex,
  sha256Hex,
  safeEqualHex,
  startProofMessage,
  serverProofMessage,
  deriveSessionKey,
  httpSignatureMessage,
  udpMacMessage,
};

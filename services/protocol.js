// LOCAL bağlantı protokolünün (v2) kimlik doğrulama metinleri.
//
// Cihaz (local-session.js) ve referans istemci (tools/local-client.js) aynı
// dosyayı kullanır. Biçim docs/LOCAL-PROTOCOL.md'de belgelenmiştir.
//
// Eşleştirme anahtarı (32+ bayt) ağ üzerinden hiç gönderilmez. Taraflar
// birbirini HMAC-SHA256 ile doğrular ve WebRTC SDP'lerini (içlerindeki DTLS
// parmak izi dahil) bu HMAC'lere bağlar. Böylece WebRTC'nin DTLS/SRTP
// şifrelemesi, yalnızca anahtarı bilen iki taraf arasında kurulur; görüntü,
// servo ve kontrol mesajları için ayrıca özel imza/şifreleme gerekmez.

const crypto = require("node:crypto");

const PROTOCOL_ID = "rascal-local-v2";
const PROTOCOL_VERSION = 2;

const HEX_RE = /^[0-9a-f]+$/;
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function isHex(value, minBytes, maxBytes) {
  return (
    typeof value === "string" &&
    value.length % 2 === 0 &&
    value.length >= minBytes * 2 &&
    value.length <= maxBytes * 2 &&
    HEX_RE.test(value)
  );
}

function hmacHex(key, message) {
  return crypto.createHmac("sha256", key).update(message, "utf8").digest("hex");
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

// Sabit sürede karşılaştırma (zamanlama saldırısına karşı).
function safeEqualHex(expectedHex, givenHex) {
  if (typeof givenHex !== "string" || givenHex.length !== expectedHex.length || !HEX_RE.test(givenHex)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(givenHex, "hex"));
}

// İstemci -> cihaz: oturum açma kanıtı.
function startProofMessage({ deviceId, challengeId, serverNonce, clientNonce, clientId }) {
  return [PROTOCOL_ID, "start", deviceId, challengeId, serverNonce, clientNonce, clientId].join("|");
}

// Cihaz -> istemci: cihazın kanıtı + teklif (offer) SDP'sinin bütünlüğü.
function offerProofMessage({ deviceId, sessionId, serverNonce, clientNonce, sdp }) {
  return [PROTOCOL_ID, "offer", deviceId, sessionId, serverNonce, clientNonce, sha256Hex(sdp)].join("|");
}

// İstemci -> cihaz: yanıt (answer) SDP'sinin bütünlüğü.
function answerProofMessage({ deviceId, sessionId, serverNonce, clientNonce, sdp }) {
  return [PROTOCOL_ID, "answer", deviceId, sessionId, serverNonce, clientNonce, sha256Hex(sdp)].join("|");
}

module.exports = {
  PROTOCOL_ID,
  PROTOCOL_VERSION,
  CLIENT_ID_RE,
  isHex,
  hmacHex,
  sha256Hex,
  safeEqualHex,
  startProofMessage,
  offerProofMessage,
  answerProofMessage,
};

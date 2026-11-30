// docs/LOCAL-PROTOCOL.md'deki test vektörleri: mobil istemci HMAC metinlerini
// bunlarla doğrular. Bu test bozulursa doküman da güncellenmelidir.

const test = require("node:test");
const assert = require("node:assert/strict");
const protocol = require("../services/protocol");

const KEY = Buffer.from("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "hex");
const CTX = {
  deviceId: "rascal-0123456789ab",
  challengeId: "aa".repeat(16),
  serverNonce: "bb".repeat(32),
  clientNonce: "cc".repeat(16),
  clientId: "mobile-1",
  sessionId: "dd".repeat(16),
};
const SDP = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n";

test("protokol test vektörleri (docs/LOCAL-PROTOCOL.md)", () => {
  assert.equal(protocol.PROTOCOL_ID, "rascal-local-v2");
  assert.equal(
    protocol.hmacHex(KEY, protocol.startProofMessage(CTX)),
    "cb7714ae3fe256ad3cd3d37a24c2d697e83dd323a67aec9994ae8c6f07099e95",
  );
  assert.equal(protocol.sha256Hex(SDP), "74572724bdaaa3de560eec1b1c2d9c74ffb5bb0c6fa3371225a62bdef2e23c2a");
  assert.equal(
    protocol.hmacHex(KEY, protocol.offerProofMessage({ ...CTX, sdp: SDP })),
    "4c356d99799f13dc7a265ddec0a5ae68f809b2a6629a891820d21ead9414a6e2",
  );
  assert.equal(
    protocol.hmacHex(KEY, protocol.answerProofMessage({ ...CTX, sdp: SDP })),
    "2822b9076a6b31962e22e408ab47a1d8734b4e62adb3136b1beba3754398c193",
  );
});

test("sabit süreli karşılaştırma geçersiz girdide false döner", () => {
  assert.equal(protocol.safeEqualHex("ab".repeat(32), "AB".repeat(32)), false);
  assert.equal(protocol.safeEqualHex("ab".repeat(32), "ab"), false);
  assert.equal(protocol.safeEqualHex("ab".repeat(32), null), false);
  assert.equal(protocol.safeEqualHex("ab".repeat(32), "ab".repeat(32)), true);
});

test("REMOTE protokol test vektörleri (docs/REMOTE-PROTOCOL.md); LOCAL ile karışmaz", () => {
  const ids = { ...CTX, deviceConnectionId: "devConn123", viewerConnectionId: "viewConn456" };
  assert.equal(protocol.REMOTE_PROTOCOL_ID, "rascal-remote-v1");
  assert.equal(
    protocol.remote.startProofMessage(ids),
    "rascal-remote-v1|start|rascal-0123456789ab|devConn123|viewConn456|" + "aa".repeat(16) + "|" + "bb".repeat(32) + "|" + "cc".repeat(16) + "|mobile-1",
  );
  const start = protocol.hmacHex(KEY, protocol.remote.startProofMessage(ids));
  assert.equal(start, "03f73460bccb44e39ec9fb8a76c0c6c6f389b1aa29563a3698bcef8e1ccfa44d");
  assert.equal(protocol.hmacHex(KEY, protocol.remote.offerProofMessage({ ...ids, sdp: SDP })), "a7a7ce651327b17008c3d6e2daacea600c9622cfffac5a14d87b25c0a1aaa709");
  assert.equal(protocol.hmacHex(KEY, protocol.remote.answerProofMessage({ ...ids, sdp: SDP })), "236222a5c1a8ba7195c8b237e9d7b40ac3a917a8514c60ff2893c4b127c21d41");
  // Aynı girdilerle LOCAL kanıtı farklıdır (bağlam ayrımı).
  assert.notEqual(start, protocol.hmacHex(KEY, protocol.startProofMessage(CTX)));
});

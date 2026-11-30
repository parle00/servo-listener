const test = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig, remoteIceServers } = require("../config");

const load = (env) => loadConfig(env, { readFile: () => { throw new Error("yok"); } });

test("REMOTE WebRTC varsayılan kapalı; varsayılan STUN yalnızca Google, TURN yok", () => {
  const { remoteWebrtc } = load({});
  assert.equal(remoteWebrtc.enabled, false);
  assert.deepEqual(remoteWebrtc.iceServers, [{ urls: "stun:stun.l.google.com:19302" }]);
  assert.equal(remoteWebrtc.turnConfigured, false);
});

test("STUN ortam değişkeninden değiştirilebilir; boş = STUN yok; geçersiz şemalar atlanır", () => {
  assert.deepEqual(remoteIceServers({ REMOTE_STUN_URLS: "stun:a.example:3478, stun:b.example:19302" }), [
    { urls: "stun:a.example:3478" },
    { urls: "stun:b.example:19302" },
  ]);
  assert.deepEqual(remoteIceServers({ REMOTE_STUN_URLS: "" }), []);
  assert.deepEqual(remoteIceServers({ REMOTE_STUN_URLS: "http://x, turn:t:3478, stun:ok:3478" }), [{ urls: "stun:ok:3478" }]);
});

test("TURN isteğe bağlı: URL, kullanıcı adı ve parola birlikte verilirse eklenir", () => {
  assert.deepEqual(remoteIceServers({ REMOTE_STUN_URLS: "", REMOTE_TURN_URLS: "turn:t.example:3478" }), [], "kimlik bilgisi yoksa TURN yok");
  assert.deepEqual(remoteIceServers({ REMOTE_STUN_URLS: "", REMOTE_TURN_URLS: "turn:t:3478", REMOTE_TURN_USERNAME: "u" }), []);
  const servers = remoteIceServers({
    REMOTE_STUN_URLS: "",
    REMOTE_TURN_URLS: "turn:t:3478?transport=udp,turns:t:5349,stun:wrong:1",
    REMOTE_TURN_USERNAME: "u",
    REMOTE_TURN_PASSWORD: "p",
  });
  assert.deepEqual(servers, [
    { urls: "turn:t:3478?transport=udp", username: "u", credential: "p" },
    { urls: "turns:t:5349", username: "u", credential: "p" },
  ]);
  const config = load({ REMOTE_WEBRTC_ENABLED: "true", WEBRTC_HUB_URL: " https://h/hubs/webrtc ", REMOTE_TURN_URLS: "turn:t:3478", REMOTE_TURN_USERNAME: "u", REMOTE_TURN_PASSWORD: "p" });
  assert.equal(config.remoteWebrtc.enabled, true);
  assert.equal(config.remoteWebrtc.hubUrl, "https://h/hubs/webrtc");
  assert.equal(config.remoteWebrtc.turnConfigured, true);
});

test("cihaz kimliği yapılandırmadan gelir (kodda sabit değil)", () => {
  assert.equal(load({ DEVICE_ID: "rascal-275ecf9ccec0" }).device.id, "rascal-275ecf9ccec0");
  const derived = loadConfig({}, { readFile: (file) => (file === "/etc/machine-id" ? "abc\n" : "") }).device.id;
  assert.match(derived, /^rascal-[0-9a-f]{12}$/);
});

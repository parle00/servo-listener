const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const protocol = require("../services/protocol");
const { createSessionManager } = require("../services/session.service");
const { createUdpServoServer, parsePacket } = require("../services/udp-servo.service");
const { createServoController } = require("../services/servo.service");
const { fakePwm, silentLogger, SERVO_CONFIG } = require("./helpers");

const PAIRING_KEY = Buffer.alloc(32, 7);
const DEVICE_ID = "rascal-test";
const CLIENT_IP = "192.168.1.50";

function clock() {
  let t = 1000;
  const now = () => t;
  now.advance = (ms) => {
    t += ms;
  };
  return now;
}

function makeSessions(opts = {}) {
  const now = opts.now ?? clock();
  const sessions = createSessionManager({
    pairingKey: PAIRING_KEY,
    deviceId: DEVICE_ID,
    heartbeatTimeoutMs: 3000,
    logger: silentLogger(),
    now,
    sweepIntervalMs: 0,
    ...opts,
  });
  return { sessions, now };
}

// İstemci tarafı: challenge -> proof -> session; anahtarı yerelde türetir.
function openSession(sessions, { ip = CLIENT_IP, key = PAIRING_KEY, clientId = "test-app" } = {}) {
  const challenge = sessions.createChallenge(ip);
  const clientNonce = crypto.randomBytes(16).toString("hex");
  const proof = protocol.hmacHex(
    key,
    protocol.startProofMessage({
      deviceId: DEVICE_ID,
      challengeId: challenge.challengeId,
      serverNonce: challenge.serverNonce,
      clientNonce,
      clientId,
    }),
  );
  const started = sessions.startSession(
    { challengeId: challenge.challengeId, clientNonce, clientId, proof },
    ip,
  );
  const sessionKey = protocol.deriveSessionKey(key, {
    serverNonce: challenge.serverNonce,
    clientNonce,
    sessionId: started.sessionId,
  });
  return { ...started, sessionKey, challenge, clientNonce };
}

function packet(client, fields) {
  const p = { v: 1, t: "move", sid: client.sessionId, ...fields };
  p.mac = protocol.hmacHex(client.sessionKey, protocol.udpMacMessage(p));
  return Buffer.from(JSON.stringify(p));
}

async function makeUdp({ mode = "LOCAL", maxPacketsPerSec = 100 } = {}) {
  const { sessions, now } = makeSessions();
  const pwm = fakePwm();
  const servo = createServoController({ pwm, config: SERVO_CONFIG, logger: silentLogger(), initialSource: "udp" });
  await servo.init();
  const state = { mode };
  const udp = createUdpServoServer({
    host: "127.0.0.1",
    port: 0,
    sessions,
    servo,
    getMode: () => state.mode,
    maxPacketsPerSec,
    logger: silentLogger(),
    now,
  });
  return { udp, sessions, servo, pwm, now, state };
}

const rinfo = { address: CLIENT_IP, port: 40000 };

// ------------------------------------------------------------------ oturum

test("oturum: geçerli kanıt ile açılır, sunucu kanıtı doğrulanabilir", () => {
  const { sessions } = makeSessions();
  const client = openSession(sessions);

  assert.match(client.sessionId, /^[0-9a-f]{32}$/);
  assert.equal(client.clientIp, CLIENT_IP);
  const expected = protocol.hmacHex(
    PAIRING_KEY,
    protocol.serverProofMessage({
      deviceId: DEVICE_ID,
      sessionId: client.sessionId,
      serverNonce: client.challenge.serverNonce,
      clientNonce: client.clientNonce,
    }),
  );
  assert.equal(client.serverProof, expected);
  // Yanıtta oturum anahtarı ya da eşleştirme anahtarı yoktur.
  assert.ok(!JSON.stringify(client).includes(PAIRING_KEY.toString("hex")));
  assert.equal(Object.keys(client).includes("key"), false);
});

test("oturum: yanlış anahtar reddedilir (yetkisiz istemci)", () => {
  const { sessions } = makeSessions();
  assert.throws(() => openSession(sessions, { key: Buffer.alloc(32, 9) }), { code: "AUTH_FAILED" });
  assert.equal(sessions.getActive(), null);
});

test("oturum: challenge tek kullanımlık ve IP'ye bağlı", () => {
  const { sessions } = makeSessions();
  const challenge = sessions.createChallenge(CLIENT_IP);
  const clientNonce = "aa".repeat(16);
  const body = {
    challengeId: challenge.challengeId,
    clientNonce,
    clientId: "x",
    proof: protocol.hmacHex(
      PAIRING_KEY,
      protocol.startProofMessage({
        deviceId: DEVICE_ID,
        challengeId: challenge.challengeId,
        serverNonce: challenge.serverNonce,
        clientNonce,
        clientId: "x",
      }),
    ),
  };
  assert.throws(() => sessions.startSession(body, "192.168.1.99"), { code: "CHALLENGE_INVALID" });
  // Aynı challenge doğru IP ile de artık kullanılamaz.
  assert.throws(() => sessions.startSession(body, CLIENT_IP), { code: "CHALLENGE_INVALID" });
});

test("oturum: süresi dolan challenge reddedilir", () => {
  const { sessions, now } = makeSessions();
  const challenge = sessions.createChallenge(CLIENT_IP);
  now.advance(31_000);
  assert.throws(
    () =>
      sessions.startSession(
        { challengeId: challenge.challengeId, clientNonce: "aa".repeat(16), clientId: "x", proof: "00".repeat(32) },
        CLIENT_IP,
      ),
    { code: "CHALLENGE_INVALID" },
  );
});

test("oturum: eksik alanlar 400", () => {
  const { sessions } = makeSessions();
  assert.throws(() => sessions.startSession({}, CLIENT_IP), { code: "BAD_REQUEST" });
  assert.throws(() => sessions.startSession(null, CLIENT_IP), { code: "BAD_REQUEST" });
});

test("oturum: aynı anda tek aktif oturum", () => {
  const { sessions } = makeSessions();
  openSession(sessions);
  assert.throws(() => openSession(sessions, { ip: "192.168.1.60" }), { code: "SESSION_BUSY" });
});

test("oturum: eşleştirme anahtarı yoksa yerel kontrol kapalı", () => {
  const { sessions } = makeSessions({ pairingKey: null });
  assert.throws(() => sessions.createChallenge(CLIENT_IP), { code: "PAIRING_NOT_CONFIGURED" });
});

test("heartbeat: zaman aşımında oturum kapanır, dinleyici çağrılır", () => {
  const { sessions, now } = makeSessions();
  const ended = [];
  sessions.onSessionEnded((info) => ended.push(info.reason));
  const client = openSession(sessions);

  now.advance(2000);
  sessions.heartbeat(sessions.getActive());
  now.advance(2500);
  assert.ok(sessions.getActive(), "heartbeat oturumu canlı tutmalı");

  now.advance(3001);
  sessions.checkTimeouts();
  assert.equal(sessions.getActive(), null);
  assert.deepEqual(ended, ["heartbeat zaman aşımı"]);

  // Yeni oturum açılabilir; eski oturumun anahtarı geçersizdir.
  const next = openSession(sessions);
  assert.notEqual(next.sessionId, client.sessionId);
});

test("HTTP imzası: doğru imza kabul, tekrar ve eski seq reddedilir", () => {
  const { sessions } = makeSessions();
  const client = openSession(sessions);
  const sign = (seq, method = "POST", path = "/api/session/heartbeat", body = "") => ({
    sessionId: client.sessionId,
    seq: String(seq),
    method,
    path,
    bodySha256: protocol.sha256Hex(body),
    ip: CLIENT_IP,
    signature: protocol.hmacHex(
      client.sessionKey,
      protocol.httpSignatureMessage({
        sessionId: client.sessionId,
        seq,
        method,
        path,
        bodySha256: protocol.sha256Hex(body),
      }),
    ),
  });

  assert.ok(sessions.verifyHttp(sign(1)));
  assert.throws(() => sessions.verifyHttp(sign(1)), { code: "REPLAY" });
  assert.ok(sessions.verifyHttp(sign(5)));
  assert.ok(sessions.verifyHttp(sign(3)), "pencere içindeki sıra dışı (eşzamanlı) istek kabul");
  assert.throws(() => sessions.verifyHttp(sign(3)), { code: "REPLAY" });
  assert.ok(sessions.verifyHttp(sign(100)));
  assert.throws(() => sessions.verifyHttp(sign(10)), { code: "REPLAY" }, "pencereden eski");

  // Gövde değiştirilirse imza tutmaz.
  const tampered = { ...sign(101, "PUT", "/api/connection/mode", '{"mode":"LOCAL"}'), bodySha256: protocol.sha256Hex('{"mode":"REMOTE"}') };
  assert.throws(() => sessions.verifyHttp(tampered), { code: "UNAUTHORIZED" });
  // Başka IP'den aynı oturum kullanılamaz.
  assert.throws(() => sessions.verifyHttp({ ...sign(102), ip: "192.168.1.77" }), { code: "SESSION_INVALID" });
  // İmzasız istek.
  assert.throws(() => sessions.verifyHttp({ ...sign(103), signature: undefined }), { code: "UNAUTHORIZED" });
});

// ------------------------------------------------------------------ UDP paket doğrulama

test("UDP parsePacket: geçerli paket", () => {
  const raw = Buffer.from(JSON.stringify({ v: 1, t: "move", sid: "a".repeat(32), seq: 1, x: 90, y: 110, mac: "b".repeat(64) }));
  const parsed = parsePacket(raw);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.packet, { t: "move", sid: "a".repeat(32), seq: 1, x: 90, y: 110, mac: "b".repeat(64) });
});

test("UDP parsePacket: geçersiz ve eksik paketler reddedilir", () => {
  const base = { v: 1, t: "move", sid: "a".repeat(32), seq: 1, x: 90, y: 110, mac: "b".repeat(64) };
  const cases = [
    [Buffer.alloc(0), "EMPTY"],
    [Buffer.from("{not json"), "BAD_JSON"],
    [Buffer.from("[1,2]"), "BAD_FORMAT"],
    [Buffer.from("null"), "BAD_FORMAT"],
    [Buffer.from(JSON.stringify({ ...base, v: 2 })), "BAD_VERSION"],
    [Buffer.from(JSON.stringify({ ...base, extra: 1 })), "BAD_FORMAT"],
    [Buffer.from(JSON.stringify({ ...base, t: "fire" })), "BAD_FORMAT"],
    [Buffer.from(JSON.stringify({ ...base, sid: "xyz" })), "BAD_FORMAT"],
    [Buffer.from(JSON.stringify({ ...base, seq: 0 })), "BAD_SEQ"],
    [Buffer.from(JSON.stringify({ ...base, seq: "5" })), "BAD_SEQ"],
    [Buffer.from(JSON.stringify({ ...base, mac: undefined })), "BAD_FORMAT"],
    [Buffer.from(JSON.stringify({ ...base, x: undefined })), "MISSING_ANGLE"],
    [Buffer.from(JSON.stringify({ ...base, y: undefined })), "MISSING_ANGLE"],
    [Buffer.from(JSON.stringify({ ...base, x: 181 })), "BAD_ANGLE"],
    [Buffer.from(JSON.stringify({ ...base, y: -1 })), "BAD_ANGLE"],
    [Buffer.from(JSON.stringify({ ...base, x: 90.5 })), "BAD_ANGLE"],
    [Buffer.from(JSON.stringify({ ...base, x: "90" })), "BAD_ANGLE"],
    [Buffer.from(JSON.stringify({ ...base, t: "hb" })), "BAD_FORMAT"],
    [Buffer.alloc(600, 0x20), "TOO_LARGE"],
  ];
  for (const [buffer, reason] of cases) {
    assert.equal(parsePacket(buffer).reason, reason, `${buffer.toString().slice(0, 60)} -> ${reason}`);
  }
});

// ------------------------------------------------------------------ UDP servo

test("UDP: doğrulanmış paket servoyu hareket ettirir", async () => {
  const { udp, sessions, servo } = await makeUdp();
  const client = openSession(sessions);

  assert.deepEqual(udp.handleMessage(packet(client, { seq: 1, x: 30, y: 120 }), rinfo), {
    ok: true,
    type: "move",
    changed: true,
  });
  assert.deepEqual(servo.getStatus().target, { x: 150, y: 120 });
  assert.equal(udp.status().stats.applied, 1);
});

test("UDP: sınır dışı açı uygulanmaz", async () => {
  const { udp, sessions, servo } = await makeUdp();
  const client = openSession(sessions);
  assert.equal(udp.handleMessage(packet(client, { seq: 1, x: 200, y: 90 }), rinfo).reason, "BAD_ANGLE");
  assert.deepEqual(servo.getStatus().target, { x: null, y: null });
});

test("UDP: Y alt sınırı (SERVO_MIN_Y) UDP'de de geçerli", async () => {
  const { udp, sessions, servo } = await makeUdp();
  const client = openSession(sessions);
  udp.handleMessage(packet(client, { seq: 1, x: 90, y: 0 }), rinfo);
  assert.deepEqual(servo.getStatus().target, { x: 90, y: 40 });
});

test("UDP: tekrarlanan ve sırası geçmiş paketler uygulanmaz", async () => {
  const { udp, sessions, servo } = await makeUdp();
  const client = openSession(sessions);

  udp.handleMessage(packet(client, { seq: 10, x: 10, y: 100 }), rinfo);
  assert.equal(udp.handleMessage(packet(client, { seq: 10, x: 10, y: 100 }), rinfo).reason, "REPLAY");
  assert.equal(udp.handleMessage(packet(client, { seq: 9, x: 170, y: 170 }), rinfo).reason, "REPLAY");
  assert.deepEqual(servo.getStatus().target, { x: 170, y: 100 }); // seq 10'un değeri
  assert.ok(udp.handleMessage(packet(client, { seq: 11, x: 20, y: 100 }), rinfo).ok);
});

test("UDP: hatalı MAC, yanlış oturum, yanlış kaynak IP reddedilir", async () => {
  const { udp, sessions } = await makeUdp();
  const client = openSession(sessions);

  const forged = JSON.parse(packet(client, { seq: 1, x: 10, y: 100 }).toString());
  forged.x = 170; // MAC değişmeden değer değiştirildi
  assert.equal(udp.handleMessage(Buffer.from(JSON.stringify(forged)), rinfo).reason, "BAD_MAC");

  const wrongKey = { ...client, sessionKey: Buffer.alloc(32, 1) };
  assert.equal(udp.handleMessage(packet(wrongKey, { seq: 2, x: 10, y: 100 }), rinfo).reason, "BAD_MAC");

  const otherSid = { ...client, sessionId: "f".repeat(32) };
  assert.equal(udp.handleMessage(packet(otherSid, { seq: 3, x: 10, y: 100 }), rinfo).reason, "SESSION_INVALID");

  assert.equal(
    udp.handleMessage(packet(client, { seq: 4, x: 10, y: 100 }), { address: "192.168.1.77", port: 1 }).reason,
    "WRONG_SOURCE",
  );

  // Başarısız denemeler seq'i ilerletmez: geçerli seq 1 hâlâ kabul edilir.
  assert.ok(udp.handleMessage(packet(client, { seq: 1, x: 10, y: 100 }), rinfo).ok);
});

test("UDP: oturum yokken (yetkisiz) paket uygulanmaz", async () => {
  const { udp, servo } = await makeUdp();
  const fake = { sessionId: "a".repeat(32), sessionKey: Buffer.alloc(32) };
  assert.equal(udp.handleMessage(packet(fake, { seq: 1, x: 10, y: 100 }), rinfo).reason, "NO_SESSION");
  assert.deepEqual(servo.getStatus().target, { x: null, y: null });
});

test("UDP: REMOTE modda UDP hareketi uygulanmaz", async () => {
  const { udp, sessions, servo, state } = await makeUdp({ mode: "REMOTE" });
  const client = openSession(sessions);
  assert.equal(udp.handleMessage(packet(client, { seq: 1, x: 10, y: 100 }), rinfo).reason, "MODE_NOT_LOCAL");
  state.mode = "LOCAL";
  assert.ok(udp.handleMessage(packet(client, { seq: 2, x: 10, y: 100 }), rinfo).ok);
  assert.deepEqual(servo.getStatus().target, { x: 170, y: 100 });
});

test("UDP: geçmiş (kapanmış) oturumun paketleri uygulanmaz", async () => {
  const { udp, sessions, now } = await makeUdp();
  const old = openSession(sessions);
  assert.ok(udp.handleMessage(packet(old, { seq: 1, x: 10, y: 100 }), rinfo).ok);

  now.advance(3500); // heartbeat yok -> oturum kapanır
  assert.equal(udp.handleMessage(packet(old, { seq: 2, x: 20, y: 100 }), rinfo).reason, "NO_SESSION");
  assert.equal(sessions.getActive(), null);

  const fresh = openSession(sessions);
  assert.equal(udp.handleMessage(packet(old, { seq: 3, x: 20, y: 100 }), rinfo).reason, "SESSION_INVALID");
  assert.ok(udp.handleMessage(packet(fresh, { seq: 1, x: 20, y: 100 }), rinfo).ok);
});

test("UDP: hb paketi oturumu canlı tutar, servo hareket etmez", async () => {
  const { udp, sessions, servo, now } = await makeUdp();
  const client = openSession(sessions);
  for (let i = 1; i <= 5; i++) {
    now.advance(2000);
    const hb = { v: 1, t: "hb", sid: client.sessionId, seq: i };
    hb.mac = protocol.hmacHex(client.sessionKey, protocol.udpMacMessage(hb));
    assert.deepEqual(udp.handleMessage(Buffer.from(JSON.stringify(hb)), rinfo), { ok: true, type: "hb" });
  }
  assert.ok(sessions.getActive());
  assert.deepEqual(servo.getStatus().target, { x: null, y: null });
});

test("UDP: saniyede 50 paket işlenir, hız sınırı aşılınca paketler düşer", async () => {
  const { udp, sessions, now } = await makeUdp({ maxPacketsPerSec: 100 });
  const client = openSession(sessions);

  // 2 sn boyunca 50 Hz (20 ms aralık): hepsi uygulanmalı.
  let seq = 0;
  for (let i = 0; i < 100; i++) {
    now.advance(20);
    const r = udp.handleMessage(packet(client, { seq: ++seq, x: i % 181, y: 100 }), rinfo);
    assert.equal(r.ok, true, `paket ${i}: ${r.reason}`);
  }

  // Aynı anda 500 paket (sel): kova boşalınca reddedilir.
  let limited = 0;
  for (let i = 0; i < 500; i++) {
    if (udp.handleMessage(packet(client, { seq: ++seq, x: 90, y: 100 }), rinfo).reason === "RATE_LIMITED") limited++;
  }
  assert.ok(limited >= 390, `en az 390 paket sınırlanmalı (sınırlanan: ${limited})`);
});

test("UDP: büyük paket JSON ayrıştırılmadan reddedilir", async () => {
  const { udp } = await makeUdp();
  assert.equal(udp.handleMessage(Buffer.alloc(4096, 0x7b), rinfo).reason, "TOO_LARGE");
});

test("UDP: 50 Hz işleme maliyeti düşük (10.000 paket < 1 sn)", async () => {
  const { udp, sessions, now } = await makeUdp({ maxPacketsPerSec: 1000 });
  const client = openSession(sessions);
  const packets = [];
  for (let i = 1; i <= 10_000; i++) packets.push(packet(client, { seq: i, x: i % 181, y: 100 }));
  const start = process.hrtime.bigint();
  for (const p of packets) {
    now.advance(1);
    udp.handleMessage(p, rinfo);
  }
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  assert.ok(ms < 1000, `10.000 paket ${ms.toFixed(0)} ms sürdü`);
});

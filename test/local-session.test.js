// Yerel oturum: eşleştirme, imzalı SDP, gerçek werift WebRTC bağlantısı (127.0.0.1).

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { RTCPeerConnection, useH264 } = require("werift");

const { createLocalSession } = require("../services/local-session");
const protocol = require("../services/protocol");
const { fakeLocalCamera, silentLogger, waitFor, sleep } = require("./helpers");

const KEY = Buffer.from("22".repeat(32), "hex");
const DEVICE_ID = "rascal-test";
const LOOPBACK = { iceInterfaceAddresses: { udp4: "127.0.0.1" } };

function setup(options = {}) {
  const events = [];
  const moves = [];
  const camera = fakeLocalCamera(events);
  const session = createLocalSession({
    pairingKey: KEY,
    deviceId: DEVICE_ID,
    camera,
    logger: silentLogger(),
    onBegin: async () => events.push("begin"),
    onEnd: async (reason) => events.push(`end:${reason}`),
    onMove: (angles) => moves.push(angles),
    iceOptions: LOOPBACK,
    ...options,
  });
  return { session, camera, events, moves };
}

function startBody(session, { key = KEY, ip = "127.0.0.1", clientId = "test" } = {}) {
  const challenge = session.createChallenge(ip);
  const clientNonce = crypto.randomBytes(16).toString("hex");
  const proof = protocol.hmacHex(
    key,
    protocol.startProofMessage({ deviceId: DEVICE_ID, challengeId: challenge.challengeId, serverNonce: challenge.serverNonce, clientNonce, clientId }),
  );
  return { body: { challengeId: challenge.challengeId, clientNonce, clientId, proof }, ctx: { serverNonce: challenge.serverNonce, clientNonce } };
}

// Tam el sıkışma: start -> offer doğrula -> werift answer -> HMAC'li answer.
async function connect(session, { ip = "127.0.0.1", answerKey = KEY } = {}) {
  const { body, ctx } = startBody(session, { ip });
  const started = await session.startSession(body, ip);
  const proofCtx = { deviceId: DEVICE_ID, sessionId: started.sessionId, ...ctx };
  const expected = protocol.hmacHex(KEY, protocol.offerProofMessage({ ...proofCtx, sdp: started.offer.sdp }));
  assert.ok(protocol.safeEqualHex(expected, started.serverProof), "cihaz kanıtı doğrulanmalı");

  const pc = new RTCPeerConnection({
    codecs: { video: [useH264()], audio: [] },
    iceServers: [],
    iceUseDefaultStunServer: false,
    ...LOOPBACK,
  });
  const channels = {};
  const received = { rtp: 0, control: [] };
  pc.onDataChannel.subscribe((channel) => {
    channels[channel.label] = channel;
    if (channel.label === "control") channel.onMessage.subscribe((m) => received.control.push(JSON.parse(String(m))));
  });
  pc.onTrack.subscribe((track) => track.onReceiveRtp.subscribe(() => received.rtp++));
  await pc.setRemoteDescription(started.offer);
  await pc.setLocalDescription(await pc.createAnswer());
  const sdp = pc.localDescription.sdp;
  const proof = protocol.hmacHex(answerKey, protocol.answerProofMessage({ ...proofCtx, sdp }));
  return { started, pc, channels, received, answer: () => session.acceptAnswer({ sessionId: started.sessionId, sdp, proof }, ip) };
}

const opened = (channels) => waitFor(() => channels.servo?.readyState === "open" && channels.control?.readyState === "open", { timeoutMs: 5000 });

test("challenge: IP'ye bağlı, tek kullanımlık; yanlış kanıt reddedilir", async () => {
  const { session } = setup();
  const a = startBody(session);
  await assert.rejects(session.startSession(a.body, "10.0.0.9"), { code: "CHALLENGE_INVALID", status: 401 });
  await assert.rejects(session.startSession(a.body, "127.0.0.1"), { code: "CHALLENGE_INVALID" }, "tek kullanımlık");

  const wrong = startBody(session, { key: Buffer.alloc(32, 1) });
  await assert.rejects(session.startSession(wrong.body, "127.0.0.1"), { code: "AUTH_FAILED", status: 401 });
  await assert.rejects(session.startSession({}, "127.0.0.1"), { code: "BAD_REQUEST", status: 400 });
  assert.equal(session.publicStatus().active, false);
  await session.shutdown();
});

test("eşleştirme anahtarı yoksa yerel bağlantı kapalı (503)", async () => {
  const { session } = setup({ pairingKey: null });
  assert.throws(() => session.createChallenge("127.0.0.1"), { code: "PAIRING_NOT_CONFIGURED", status: 503 });
  await session.shutdown();
});

test("WebRTC: bağlanır, servo yalnızca en yeni komutu uygular, kontrol kanalı yanıt verir", async () => {
  const { session, camera, events, moves } = setup();
  const link = await connect(session);
  assert.deepEqual(events, ["begin", "local:start"]);
  assert.deepEqual(await link.answer(), { ok: true, state: "connecting" });
  await opened(link.channels);
  await waitFor(() => session.publicStatus().state === "connected");

  // Tek oturum: ikinci istemci reddedilir.
  await assert.rejects(session.startSession(startBody(session).body, "127.0.0.1"), { code: "SESSION_BUSY", status: 409 });

  const send = (m) => link.channels.servo.send(JSON.stringify(m));
  send({ t: "move", seq: 2, x: 10, y: 100 });
  await waitFor(() => moves.length === 1);
  send({ t: "move", seq: 1, x: 20, y: 100 }); // eski: atlanır
  send({ t: "move", seq: 3, x: 999, y: 100 }); // geçersiz açı
  send({ t: "move", seq: 4, x: "30", y: 100 }); // geçersiz tür
  link.channels.servo.send("{bozuk");
  send({ t: "move", seq: 5, x: 40, y: 120 });
  await waitFor(() => moves.length === 2);
  await sleep(50);
  assert.deepEqual(moves, [{ x: 10, y: 100 }, { x: 40, y: 120 }]);

  // Video izi: kamera ize yazınca istemciye ulaşır.
  camera.writeFrames(5);
  await waitFor(() => link.received.rtp >= 5);

  link.channels.control.send(JSON.stringify({ id: 1, t: "status" }));
  link.channels.control.send(JSON.stringify({ id: 2, t: "camera", settings: { fps: 15 } }));
  link.channels.control.send(JSON.stringify({ id: 3, t: "nope" }));
  await waitFor(() => link.received.control.length === 3);
  const [status, cam, error] = link.received.control;
  assert.equal(status.t, "status");
  assert.equal(status.session.moves, 2);
  assert.equal(cam.camera.settings.fps, 15);
  assert.equal(error.code, "UNKNOWN_TYPE");

  link.channels.control.send('{"t":"bye"}');
  await waitFor(() => events.includes("end:istemci kapattı"));
  assert.ok(events.includes("local:stop"));
  assert.equal(session.publicStatus().active, false);
  await link.pc.close();
  await session.shutdown();
});

test("answer: yanlış HMAC reddedilir (SDP / DTLS parmak izi değiştirilemez), tekrar gönderilemez", async () => {
  const { session } = setup();
  const link = await connect(session, { answerKey: Buffer.alloc(32, 7) });
  await assert.rejects(link.answer(), { code: "AUTH_FAILED", status: 401 });
  // Başka IP'den answer kabul edilmez.
  await assert.rejects(session.acceptAnswer({ sessionId: link.started.sessionId, sdp: "x", proof: "00".repeat(32) }, "10.0.0.9"), {
    code: "NO_SESSION",
  });
  await link.pc.close();
  await session.shutdown();
});

test("heartbeat kesilirse oturum kapanır ve kamera durur", async () => {
  const { session, events } = setup({ heartbeatTimeoutMs: 300 });
  const link = await connect(session);
  await link.answer();
  await opened(link.channels);
  await waitFor(() => session.publicStatus().state === "connected");
  // Hiç mesaj göndermiyoruz.
  await waitFor(() => events.includes("end:heartbeat zaman aşımı"), { timeoutMs: 3000 });
  assert.ok(events.includes("local:stop"));
  await link.pc.close();
  await session.shutdown();
});

test("istemci bağlanmazsa oturum zaman aşımıyla kapanır", async () => {
  const { session, events } = setup({ connectTimeoutMs: 300 });
  const link = await connect(session); // answer gönderilmiyor
  await waitFor(() => events.some((e) => e.startsWith("end:bağlantı kurulamadı")), { timeoutMs: 3000 });
  await link.pc.close();
  await session.shutdown();
});

test("ICE yalnızca oturumu açan IP ile kurulur", async () => {
  // Oturum 10.0.0.9 adına açıldı ama WebRTC 127.0.0.1'den geliyor: bağlantı kurulamaz.
  const { session, events } = setup({ connectTimeoutMs: 1500 });
  const link = await connect(session, { ip: "10.0.0.9" });
  await link.answer();
  await waitFor(() => events.some((e) => e.startsWith("end:")), { timeoutMs: 5000 });
  assert.equal(link.channels.servo?.readyState === "open", false);
  await link.pc.close();
  await session.shutdown();
});

// WebRTC oturumu (LOCAL + REMOTE): eşleştirme, imzalı SDP, gerçek werift bağlantısı (127.0.0.1).

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { RTCPeerConnection, useH264 } = require("werift");

const { createWebrtcSession } = require("../services/webrtc-session");
const protocol = require("../services/protocol");
const { fakeLocalCamera, silentLogger, waitFor, sleep } = require("./helpers");

const KEY = Buffer.from("22".repeat(32), "hex");
const DEVICE_ID = "rascal-test";
const LOOPBACK = { iceInterfaceAddresses: { udp4: "127.0.0.1" } };
const LOCAL_PEER = { kind: "local", ip: "127.0.0.1" };
const remotePeer = (viewer = "viewer-1", device = "device-conn-1") => ({ kind: "remote", viewerConnectionId: viewer, deviceConnectionId: device });

// Testlerde REMOTE de internetsiz çalışır: STUN yok, adaylar 127.0.0.1.
const REMOTE_TEST = { iceServers: [], iceOptions: LOOPBACK, connectTimeoutMs: 1500 };

function setup(options = {}) {
  const events = [];
  const moves = [];
  const camera = fakeLocalCamera(events);
  const session = createWebrtcSession({
    pairingKey: KEY,
    deviceId: DEVICE_ID,
    camera,
    logger: silentLogger(),
    onBegin: async (s) => events.push(`begin:${s.kind}`),
    onEnd: async (reason, s, code) => events.push(`end:${reason}`, `code:${code}`),
    onMove: (angles) => moves.push(angles),
    local: { iceOptions: LOOPBACK },
    remote: REMOTE_TEST,
    ...options,
  });
  return { session, camera, events, moves };
}

const PROOFS = (peer) =>
  peer.kind === "remote"
    ? protocol.remote
    : { startProofMessage: protocol.startProofMessage, offerProofMessage: protocol.offerProofMessage, answerProofMessage: protocol.answerProofMessage };
const idsFor = (peer) =>
  peer.kind === "remote"
    ? { deviceId: DEVICE_ID, deviceConnectionId: peer.deviceConnectionId, viewerConnectionId: peer.viewerConnectionId }
    : { deviceId: DEVICE_ID };

function startBody(session, peer = LOCAL_PEER, { key = KEY, proofPeer = peer, clientId = "test" } = {}) {
  const challenge = session.createChallenge(peer);
  const clientNonce = crypto.randomBytes(16).toString("hex");
  const proof = protocol.hmacHex(
    key,
    PROOFS(proofPeer).startProofMessage({ ...idsFor(proofPeer), challengeId: challenge.challengeId, serverNonce: challenge.serverNonce, clientNonce, clientId }),
  );
  return { body: { challengeId: challenge.challengeId, clientNonce, clientId, proof }, ctx: { serverNonce: challenge.serverNonce, clientNonce } };
}

// Tam el sıkışma: start -> offer doğrula -> werift answer -> HMAC'li answer.
async function connect(session, { peer = LOCAL_PEER, answerKey = KEY, answerPeer = peer } = {}) {
  const { body, ctx } = startBody(session, peer);
  const started = await session.startSession(body, peer);
  const proofCtx = { ...idsFor(peer), sessionId: started.sessionId, ...ctx };
  const expected = protocol.hmacHex(KEY, PROOFS(peer).offerProofMessage({ ...proofCtx, sdp: started.offer.sdp }));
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
  const proof = protocol.hmacHex(answerKey, PROOFS(peer).answerProofMessage({ ...proofCtx, sdp }));
  return {
    started,
    pc,
    channels,
    received,
    sdp,
    proof,
    answer: () => session.acceptAnswer({ sessionId: started.sessionId, sdp, proof }, answerPeer),
  };
}

const opened = (channels) => waitFor(() => channels.servo?.readyState === "open" && channels.control?.readyState === "open", { timeoutMs: 5000 });

// ------------------------------------------------------------------ LOCAL (değişmeyen davranış)

test("LOCAL challenge: IP'ye bağlı, tek kullanımlık; yanlış kanıt reddedilir", async () => {
  const { session } = setup();
  const a = startBody(session);
  await assert.rejects(session.startSession(a.body, { kind: "local", ip: "10.0.0.9" }), { code: "CHALLENGE_INVALID", status: 401 });
  await assert.rejects(session.startSession(a.body, LOCAL_PEER), { code: "CHALLENGE_INVALID" }, "tek kullanımlık");

  const wrong = startBody(session, LOCAL_PEER, { key: Buffer.alloc(32, 1) });
  await assert.rejects(session.startSession(wrong.body, LOCAL_PEER), { code: "AUTH_FAILED", status: 401 });
  await assert.rejects(session.startSession({}, LOCAL_PEER), { code: "BAD_REQUEST", status: 400 });
  assert.equal(session.publicStatus().active, false);
  await session.shutdown();
});

test("eşleştirme anahtarı yoksa bağlantı kapalı (503)", async () => {
  const { session } = setup({ pairingKey: null });
  assert.throws(() => session.createChallenge(LOCAL_PEER), { code: "PAIRING_NOT_CONFIGURED", status: 503 });
  assert.throws(() => session.createChallenge(remotePeer()), { code: "PAIRING_NOT_CONFIGURED", status: 503 });
  await session.shutdown();
});

test("LOCAL WebRTC: bağlanır, servo yalnızca en yeni komutu uygular, kontrol kanalı yanıt verir", async () => {
  const { session, camera, events, moves } = setup();
  const link = await connect(session);
  assert.deepEqual(events, ["begin:local", "local:start"]);
  assert.deepEqual(await link.answer(), { ok: true, state: "connecting" });
  await opened(link.channels);
  await waitFor(() => session.publicStatus().state === "connected");
  assert.equal(session.publicStatus().transport, "LOCAL");

  // Tek oturum: ikinci istemci reddedilir.
  await assert.rejects(session.startSession(startBody(session).body, LOCAL_PEER), { code: "SESSION_BUSY", status: 409 });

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

  camera.writeFrames(5);
  await waitFor(() => link.received.rtp >= 5);

  link.channels.control.send(JSON.stringify({ id: 1, t: "status" }));
  link.channels.control.send(JSON.stringify({ id: 2, t: "camera", settings: { fps: 15 } }));
  link.channels.control.send(JSON.stringify({ id: 3, t: "nope" }));
  await waitFor(() => link.received.control.length === 3);
  const [status, cam, error] = link.received.control;
  assert.equal(status.t, "status");
  assert.equal(status.session.moves, 2);
  assert.equal(status.session.transport, "LOCAL");
  assert.equal(cam.camera.settings.fps, 15);
  assert.equal(error.code, "UNKNOWN_TYPE");

  link.channels.control.send('{"t":"bye"}');
  await waitFor(() => events.includes("end:istemci kapattı"));
  assert.ok(events.includes("code:CLIENT_CLOSED"));
  assert.ok(events.includes("local:stop"));
  assert.equal(session.publicStatus().active, false);
  await link.pc.close();
  await session.shutdown();
});

test("answer: yanlış HMAC reddedilir (SDP / DTLS parmak izi değiştirilemez), başka IP'den kabul edilmez", async () => {
  const { session } = setup();
  const link = await connect(session, { answerKey: Buffer.alloc(32, 7) });
  await assert.rejects(link.answer(), { code: "AUTH_FAILED", status: 401 });
  await assert.rejects(session.acceptAnswer({ sessionId: link.started.sessionId, sdp: "x", proof: "00".repeat(32) }, { kind: "local", ip: "10.0.0.9" }), {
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
  await waitFor(() => events.includes("code:HEARTBEAT_TIMEOUT"), { timeoutMs: 3000 });
  assert.ok(events.includes("local:stop"));
  await link.pc.close();
  await session.shutdown();
});

test("istemci answer göndermezse oturum zaman aşımıyla kapanır", async () => {
  const { session, events } = setup({ local: { iceOptions: LOOPBACK, connectTimeoutMs: 300 } });
  const link = await connect(session);
  await waitFor(() => events.includes("code:ANSWER_TIMEOUT"), { timeoutMs: 3000 });
  await link.pc.close();
  await session.shutdown();
});

test("LOCAL ICE yalnızca oturumu açan IP ile kurulur", async () => {
  // Oturum 10.0.0.9 adına açıldı ama WebRTC 127.0.0.1'den geliyor: bağlantı kurulamaz.
  const { session, events } = setup({ local: { iceOptions: LOOPBACK, connectTimeoutMs: 1500 } });
  const peer = { kind: "local", ip: "10.0.0.9" };
  const link = await connect(session, { peer });
  await link.answer();
  await waitFor(() => events.some((e) => e === "code:ICE_FAILED" || e === "code:ICE_TIMEOUT"), { timeoutMs: 5000 });
  assert.equal(link.channels.servo?.readyState === "open", false);
  await link.pc.close();
  await session.shutdown();
});

// ------------------------------------------------------------------ REMOTE

test("LOCAL hiçbir koşulda STUN/TURN kullanmaz (REMOTE'ta STUN tanımlı olsa bile)", async () => {
  // Ulaşılamayan bir STUN: LOCAL bunu sorgulasaydı teklif saniyelerce gecikir ve srflx aday olurdu.
  const { session } = setup({ remote: { iceServers: [{ urls: "stun:192.0.2.1:3478" }], iceOptions: LOOPBACK } });
  const t0 = performance.now();
  const started = await session.startSession(startBody(session).body, LOCAL_PEER);
  assert.ok(performance.now() - t0 < 1000, "teklif STUN beklemeden gelmeli");
  const candidates = started.offer.sdp.match(/a=candidate:.*/g) ?? [];
  assert.ok(candidates.length > 0 && candidates.every((c) => c.includes(" typ host")), candidates.join("\n"));
  await session.shutdown();
});

test("REMOTE WebRTC: aynı peer bağlantısı (video + servo + control), yol bilgisi raporlanır", async () => {
  const { session, camera, events, moves } = setup();
  const peer = remotePeer();
  const link = await connect(session, { peer });
  assert.deepEqual(events, ["begin:remote", "local:start"]);
  await link.answer();
  await opened(link.channels);
  await waitFor(() => session.publicStatus().state === "connected");
  assert.equal(session.publicStatus().transport, "REMOTE");

  link.channels.servo.send(JSON.stringify({ t: "move", seq: 1, x: 45, y: 90 }));
  await waitFor(() => moves.length === 1);
  camera.writeFrames(3);
  await waitFor(() => link.received.rtp >= 3);

  // Seçilen ICE çifti: loopback'te doğrudan (host <-> host), TURN değil.
  await waitFor(() => session.publicStatus().path !== null);
  assert.deepEqual(session.publicStatus().path, { local: "host", remote: "host", relay: false });

  // Yalnızca oturumu açan izleyici kapatabilir.
  await assert.rejects(session.closeByPeer({ sessionId: link.started.sessionId }, remotePeer("viewer-2")), { code: "NO_SESSION" });
  await session.closeByPeer({ sessionId: link.started.sessionId }, peer);
  assert.ok(events.includes("code:CLIENT_CLOSED"));
  await link.pc.close();
  await session.shutdown();
});

test("REMOTE imzası hub bağlantı kimliklerine bağlı; LOCAL kanıtı REMOTE'ta geçmez", async () => {
  const { session } = setup();
  // LOCAL bağlamında üretilmiş kanıt -> REMOTE isteği
  const crossed = startBody(session, remotePeer(), { proofPeer: LOCAL_PEER });
  await assert.rejects(session.startSession(crossed.body, remotePeer()), { code: "AUTH_FAILED" });
  // Başka bir izleyici kimliğiyle imzalanmış kanıt
  const otherViewer = startBody(session, remotePeer(), { proofPeer: remotePeer("viewer-X") });
  await assert.rejects(session.startSession(otherViewer.body, remotePeer()), { code: "AUTH_FAILED" });
  // Challenge başka izleyiciden kullanılamaz
  const stolen = startBody(session, remotePeer("viewer-1"));
  await assert.rejects(session.startSession(stolen.body, remotePeer("viewer-2")), { code: "CHALLENGE_INVALID" });
  // Cihaz hub'a yeniden bağlandıysa (yeni connectionId) eski challenge geçmez
  const stale = startBody(session, remotePeer("viewer-1", "device-conn-1"));
  await assert.rejects(session.startSession(stale.body, remotePeer("viewer-1", "device-conn-2")), { code: "CHALLENGE_INVALID" });
  assert.equal(session.publicStatus().active, false);
  await session.shutdown();
});

test("REMOTE answer: değiştirilmiş SDP ve başka izleyiciden gelen answer reddedilir", async () => {
  const { session } = setup();
  const peer = remotePeer();
  const link = await connect(session, { peer });
  // Parmak izi değiştirilmiş SDP, orijinal kanıtla
  const tampered = link.sdp.replace(/a=fingerprint:sha-256 ([0-9A-F]{2})/, (m, h) => m.replace(h, h === "00" ? "11" : "00"));
  assert.notEqual(tampered, link.sdp);
  await assert.rejects(session.acceptAnswer({ sessionId: link.started.sessionId, sdp: tampered, proof: link.proof }, peer), { code: "AUTH_FAILED" });
  // Doğru answer ama başka izleyici bağlantısından
  await assert.rejects(session.acceptAnswer({ sessionId: link.started.sessionId, sdp: link.sdp, proof: link.proof }, remotePeer("viewer-2")), {
    code: "NO_SESSION",
  });
  await link.pc.close();
  await session.shutdown();
});

test("LOCAL oturumu açıkken REMOTE (doğrulanmış bile olsa) onu sonlandıramaz", async () => {
  const { session, events, moves } = setup();
  const link = await connect(session);
  await link.answer();
  await opened(link.channels);
  await waitFor(() => session.publicStatus().state === "connected");

  await assert.rejects(session.startSession(startBody(session, remotePeer()).body, remotePeer()), { code: "SESSION_BUSY" });
  session.peerGone(remotePeer()); // ilgisiz izleyici koptu
  await assert.rejects(session.closeByPeer({ sessionId: "x" }, remotePeer()), { code: "NO_SESSION" });

  link.channels.servo.send(JSON.stringify({ t: "move", seq: 1, x: 5, y: 100 }));
  await waitFor(() => moves.length === 1);
  assert.equal(session.publicStatus().transport, "LOCAL");
  assert.ok(!events.some((e) => e.startsWith("end:")));
  await link.pc.close();
  await session.shutdown();
});

test("REMOTE challenge seli LOCAL'in bekleyen challenge'ını silmez", async () => {
  const { session } = setup();
  const local = startBody(session); // LOCAL challenge alındı, henüz kullanılmadı
  for (let i = 0; i < 40; i++) session.createChallenge(remotePeer(`flood-${i}`));
  const started = await session.startSession(local.body, LOCAL_PEER);
  assert.ok(started.sessionId);
  await session.shutdown();
});

test("REMOTE izleyici hub'dan koparsa: bağlantı kurulmadıysa oturum kapanır", async () => {
  const { session, events } = setup();
  const peer = remotePeer();
  const link = await connect(session, { peer });
  session.peerGone(peer);
  await waitFor(() => events.includes("code:VIEWER_DISCONNECTED"));
  await link.pc.close();
  await session.shutdown();
});

test("REMOTE ICE kurulamazsa anlaşılır hata kodu (TURN yok)", async () => {
  // İstemci adayları 127.0.0.1, cihazınki ulaşılamayan bir adres: ICE başarısız.
  const { session, events } = setup({
    remote: { iceServers: [], iceOptions: { iceInterfaceAddresses: { udp4: "127.0.0.1" }, iceFilterCandidatePair: () => false }, connectTimeoutMs: 1500 },
  });
  const peer = remotePeer();
  const link = await connect(session, { peer });
  await link.answer();
  await waitFor(() => events.some((e) => e === "code:ICE_FAILED" || e === "code:ICE_TIMEOUT"), { timeoutMs: 6000 });
  const reason = events.find((e) => e.startsWith("end:"));
  assert.match(reason, /STUN ile doğrudan \(P2P\) yol bulunamadı/);
  assert.match(reason, /TURN yapılandırılmamış/);
  await link.pc.close();
  await session.shutdown();
});

test("teklif SDP'sinden istenmeyen yerel adreslerin adayları çıkarılır (kamera Wi-Fi adaptörü)", () => {
  const { withoutCandidates } = require("../services/webrtc-session");
  const sdp = [
    "v=0",
    "a=candidate:1 1 udp 2122317823 192.168.1.100 50000 typ host",
    "a=candidate:2 1 udp 2122317823 10.0.0.5 50001 typ host",
    "a=candidate:3 1 udp 1686052607 85.1.2.3 50001 typ srflx raddr 10.0.0.5 rport 50001",
    "",
  ].join("\r\n");
  const out = withoutCandidates(sdp, ["192.168.1.100"]);
  assert.ok(!out.includes("192.168.1.100"));
  assert.ok(out.includes("10.0.0.5 50001 typ host"));
  assert.ok(out.includes("typ srflx"));
  assert.equal(withoutCandidates(sdp, []), sdp);
});

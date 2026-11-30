// REMOTE signaling: SignalR WebRtcHub (sahte SignalR) + gerçek oturum ve werift.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { RTCPeerConnection, useH264 } = require("werift");

const { createWebrtcHub } = require("../services/webrtc-hub.service");
const { createWebrtcSession } = require("../services/webrtc-session");
const protocol = require("../services/protocol");
const { fakeSignalRModule, fakeLocalCamera, silentLogger, waitFor } = require("./helpers");

const KEY = Buffer.from("44".repeat(32), "hex");
const DEVICE_ID = "rascal-275ecf9ccec0";
const LOOPBACK = { iceInterfaceAddresses: { udp4: "127.0.0.1" } };

function setup({ signalR = fakeSignalRModule(), hubOptions = {}, sessionOptions = {} } = {}) {
  const logger = silentLogger();
  const events = [];
  const moves = [];
  const session = createWebrtcSession({
    pairingKey: KEY,
    deviceId: DEVICE_ID,
    camera: fakeLocalCamera(events),
    logger,
    onEnd: async (reason, s, code) => {
      events.push(`code:${code}`);
      hub.notifySessionEnded(s, reason, code);
    },
    onMove: (m) => moves.push(m),
    local: { iceOptions: LOOPBACK },
    remote: { iceServers: [], iceOptions: LOOPBACK, connectTimeoutMs: 3000 },
    ...sessionOptions,
  });
  const hub = createWebrtcHub({
    url: "https://socket.example/hubs/webrtc",
    username: "u",
    password: "p",
    deviceId: DEVICE_ID,
    session,
    logger,
    signalR,
    retryMs: 30,
    ...hubOptions,
  });
  return { hub, session, signalR, logger, events, moves, conn: () => signalR.built[0] };
}

const signal = (conn, fromConnectionId, type, payload = {}) => conn.emit("ReceiveSignal", { fromConnectionId, type, payload });
const lastSent = (conn, type, target) => conn.sent(type).filter((m) => !target || m.targetConnectionId === target).at(-1);

// İzleyici tarafı: hub üzerinden challenge -> start -> offer doğrula -> answer.
async function viewerConnect(conn, viewer = "viewer-1", { key = KEY, answer = true } = {}) {
  signal(conn, viewer, "challenge");
  await waitFor(() => lastSent(conn, "challenge", viewer));
  const challenge = lastSent(conn, "challenge", viewer).payload;
  const ids = { deviceId: DEVICE_ID, deviceConnectionId: challenge.deviceConnectionId, viewerConnectionId: viewer };
  const clientNonce = crypto.randomBytes(16).toString("hex");
  const proof = protocol.hmacHex(
    key,
    protocol.remote.startProofMessage({ ...ids, challengeId: challenge.challengeId, serverNonce: challenge.serverNonce, clientNonce, clientId: "mac-test" }),
  );
  signal(conn, viewer, "start", { challengeId: challenge.challengeId, clientNonce, clientId: "mac-test", proof });
  await waitFor(() => lastSent(conn, "offer", viewer) || lastSent(conn, "error", viewer), { timeoutMs: 5000 });
  const error = lastSent(conn, "error", viewer);
  if (error) return { error: error.payload };

  const offerMessage = lastSent(conn, "offer", viewer);
  const started = offerMessage.payload;
  const ctx = { ...ids, sessionId: started.sessionId, serverNonce: challenge.serverNonce, clientNonce };
  assert.ok(
    protocol.safeEqualHex(protocol.hmacHex(KEY, protocol.remote.offerProofMessage({ ...ctx, sdp: started.offer.sdp })), started.serverProof),
    "cihaz kanıtı (REMOTE bağlamı) doğrulanmalı",
  );
  // SignalR varsayılan 32 KB gelen mesaj sınırı
  assert.ok(Buffer.byteLength(JSON.stringify(offerMessage)) < 32 * 1024);

  if (!answer) return { started, ctx };
  const pc = new RTCPeerConnection({ codecs: { video: [useH264()], audio: [] }, iceServers: [], iceUseDefaultStunServer: false, ...LOOPBACK });
  const channels = {};
  pc.onDataChannel.subscribe((ch) => (channels[ch.label] = ch));
  await pc.setRemoteDescription(started.offer);
  await pc.setLocalDescription(await pc.createAnswer());
  const sdp = pc.localDescription.sdp;
  signal(conn, viewer, "answer", { sessionId: started.sessionId, sdp, proof: protocol.hmacHex(KEY, protocol.remote.answerProofMessage({ ...ctx, sdp })) });
  await waitFor(() => lastSent(conn, "answer-ok", viewer) || lastSent(conn, "error", viewer));
  return { pc, channels, started, ctx };
}

test("cihaz kaydı: Basic kimlik doğrulama, RegisterDevice; yeniden bağlanınca yeniden kayıt, dinleyici birikmez", async () => {
  const { hub, conn } = setup();
  await hub.start();
  const c = conn();
  assert.equal(c.url, "https://socket.example/hubs/webrtc");
  assert.equal(c.options.headers.Authorization, `Basic ${Buffer.from("u:p").toString("base64")}`);
  assert.deepEqual(c.invocations.at(-1), { method: "RegisterDevice", args: [DEVICE_ID] });
  assert.equal(hub.status().registered, true);

  const first = c.connectionId;
  await c.simulateReconnect();
  await c.simulateReconnect();
  assert.notEqual(c.connectionId, first);
  assert.equal(c.invocations.filter((i) => i.method === "RegisterDevice").length, 3);
  assert.equal(c.listenerCounts.ReceiveSignal, 1, "ReceiveSignal dinleyicisi bir kez eklenmeli");
  assert.equal(hub.status().registered, true);
  await hub.stop();
});

test("internet yoksa çökmez, yeniden dener; bağlantı gelince kaydolur", async () => {
  let fail = true;
  const { hub, conn, logger } = setup({ signalR: fakeSignalRModule({ failStart: () => fail }) });
  await hub.start();
  assert.equal(hub.status().connected, false);
  await waitFor(() => conn().startCalls >= 3);
  assert.equal(logger.errors.filter((e) => e.includes("Bağlanılamadı")).length, 1, "aynı hata bir kez loglanır");
  fail = false;
  await waitFor(() => hub.status().registered, { timeoutMs: 2000 });
  // Bağlantı kapanırsa yeniden dener
  conn().simulateClose();
  await waitFor(() => hub.status().registered && conn().startCalls >= 5, { timeoutMs: 2000 });
  await hub.stop();
});

test("eksik yapılandırma: hub başlamaz, hata fırlatmaz", async () => {
  const { hub } = setup({ hubOptions: { url: undefined } });
  await hub.start();
  assert.equal(hub.status().configured, false);
  await hub.stop();
});

test("REMOTE akışı hub üzerinden: challenge -> offer -> answer -> WebRTC; servo DataChannel'dan", async () => {
  const { hub, session, conn, moves, events } = setup();
  await hub.start();
  const v = await viewerConnect(conn());
  assert.ok(!v.error, JSON.stringify(v.error));
  await waitFor(() => v.channels.servo?.readyState === "open" && v.channels.control?.readyState === "open", { timeoutMs: 5000 });
  await waitFor(() => session.publicStatus().state === "connected");
  assert.equal(session.publicStatus().transport, "REMOTE");

  v.channels.servo.send(JSON.stringify({ t: "move", seq: 1, x: 70, y: 100 }));
  await waitFor(() => moves.length === 1);

  // Oturum kapanınca izleyiciye neden bildirilir.
  v.channels.control.send('{"t":"bye"}');
  await waitFor(() => lastSent(conn(), "session-ended", "viewer-1"));
  assert.deepEqual(
    { code: lastSent(conn(), "session-ended").payload.code, id: lastSent(conn(), "session-ended").payload.sessionId },
    { code: "CLIENT_CLOSED", id: v.started.sessionId },
  );
  assert.ok(events.includes("code:CLIENT_CLOSED"));
  await v.pc.close();
  await hub.stop();
  await session.shutdown();
});

test("yanlış eşleştirme anahtarı: AUTH_FAILED, oturum açılmaz, anahtar hub'a gönderilmez", async () => {
  const { hub, session, conn } = setup();
  await hub.start();
  const v = await viewerConnect(conn(), "viewer-1", { key: Buffer.alloc(32, 3) });
  assert.equal(v.error.code, "AUTH_FAILED");
  assert.equal(v.error.requestType, "start");
  assert.equal(session.publicStatus().active, false);
  const everything = JSON.stringify(conn().invocations);
  assert.ok(!everything.includes(KEY.toString("hex")), "eşleştirme anahtarı hiçbir mesajda olmamalı");
  await hub.stop();
  await session.shutdown();
});

test("yetkisiz / bozuk mesajlar: bilinmeyen tür, bozuk zarf, büyük payload, istek sınırı", async () => {
  const { hub, conn, session } = setup();
  await hub.start();
  const c = conn();
  signal(c, "viewer-9", "hack", {});
  await waitFor(() => lastSent(c, "error", "viewer-9"));
  assert.equal(lastSent(c, "error", "viewer-9").payload.code, "UNKNOWN_TYPE");

  const before = c.invocations.length;
  c.emit("ReceiveSignal", { type: "challenge", payload: {} }); // gönderen yok
  c.emit("ReceiveSignal", null);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(c.invocations.length, before, "gönderensiz mesaja yanıt verilmez");

  signal(c, "viewer-8", "answer", { sdp: "x".repeat(30_000) });
  await waitFor(() => lastSent(c, "error", "viewer-8"));
  assert.equal(lastSent(c, "error", "viewer-8").payload.code, "BAD_REQUEST");

  for (let i = 0; i < 12; i++) signal(c, "viewer-7", "challenge");
  await waitFor(() => c.sent("error").some((m) => m.targetConnectionId === "viewer-7" && m.payload.code === "RATE_LIMITED"));

  // Doğrulanmamış answer / close çalışan bir şeyi etkilemez
  signal(c, "viewer-6", "answer", { sessionId: "00".repeat(16), sdp: "v=0", proof: "00".repeat(32) });
  signal(c, "viewer-6", "close", { sessionId: "00".repeat(16) });
  await waitFor(() => c.sent("error").filter((m) => m.targetConnectionId === "viewer-6").length === 2);
  assert.equal(session.publicStatus().active, false);
  await hub.stop();
  await session.shutdown();
});

test("REMOTE oturumu açıkken başka izleyici kontrolü ele geçiremez", async () => {
  const { hub, conn, session } = setup();
  await hub.start();
  const v = await viewerConnect(conn(), "viewer-1");
  await waitFor(() => session.publicStatus().state === "connected", { timeoutMs: 5000 });

  const intruder = await viewerConnect(conn(), "viewer-2"); // doğru anahtarla bile
  assert.equal(intruder.error.code, "SESSION_BUSY");
  signal(conn(), "viewer-2", "close", { sessionId: v.started.sessionId });
  await waitFor(() => conn().sent("error").some((m) => m.targetConnectionId === "viewer-2" && m.payload.requestType === "close"));
  conn().emit("ViewerDisconnected", "viewer-2");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(session.publicStatus().active, true);
  assert.equal(session.publicStatus().state, "connected");
  await v.pc.close();
  await hub.stop();
  await session.shutdown();
});

test("izleyici WebRTC kurulmadan hub'dan koparsa (ViewerDisconnected) oturum temizlenir", async () => {
  const { hub, conn, session, events } = setup();
  await hub.start();
  const v = await viewerConnect(conn(), "viewer-1", { answer: false }); // teklif alındı, answer yok
  assert.equal(session.publicStatus().state, "offered");
  conn().emit("ViewerDisconnected", "viewer-1");
  await waitFor(() => events.includes("code:VIEWER_DISCONNECTED"));
  assert.equal(session.publicStatus().active, false);
  assert.ok(v.started.sessionId);
  await hub.stop();
  await session.shutdown();
});

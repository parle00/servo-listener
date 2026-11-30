// LOCAL oturum: eşleştirme + yerel WebRTC bağlantısı (werift).
//
// Akış (ayrıntılar docs/LOCAL-PROTOCOL.md):
//   1. POST /api/session/challenge  -> tek kullanımlık nonce
//   2. POST /api/session/start      -> istemci HMAC kanıtı; cihaz LOCAL moda
//                                      geçer, WebRTC teklifini (offer) üretir ve
//                                      SDP'yi kendi HMAC kanıtıyla imzalar
//   3. POST /api/session/answer     -> istemcinin HMAC'li yanıtı (answer)
//   4. WebRTC: video (SRTP) + "servo" ve "control" DataChannel'ları (DTLS)
//
// İnternet, STUN/TURN veya harici signaling yok: yalnızca yerel ağdaki host
// adayları kullanılır ve ICE çiftleri oturumun IP adresiyle sınırlıdır.
// SDP'lerdeki DTLS parmak izleri eşleştirme anahtarıyla doğrulandığı için
// bağlantı yalnızca anahtarı bilen istemciyle kurulabilir.
//
// Aynı anda tek oturum. Oturum biterse (bye, bağlantı kopması, heartbeat
// zaman aşımı) servo son konumunda kalır, kamera durur, varsayılan moda dönülür.

const crypto = require("node:crypto");
const { RTCPeerConnection, useH264 } = require("werift");
const protocol = require("./protocol");

const LOG = "[Yerel]";
const CHALLENGE_TTL_MS = 30_000;
const MAX_CHALLENGES = 16;
const MAX_SDP_BYTES = 16 * 1024;
const MAX_MESSAGE_BYTES = 1024;

class SessionError extends Error {
  constructor(code, status, message) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function normalizeIp(ip) {
  if (typeof ip !== "string") return "";
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

function parseMessage(data) {
  const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
  if (text.length > MAX_MESSAGE_BYTES) return null;
  try {
    const message = JSON.parse(text);
    return message && typeof message === "object" && !Array.isArray(message) ? message : null;
  } catch {
    return null;
  }
}

const isAngle = (value) => Number.isFinite(value) && value >= 0 && value <= 180;

function createLocalSession({
  pairingKey,
  deviceId,
  camera, // local-camera.js
  onBegin = async () => {}, // LOCAL moda geç (kamera serbest bırakılır)
  onEnd = async () => {}, // varsayılan moda dön
  onMove, // ({x, y}) => servo.applyAngles(...)
  heartbeatTimeoutMs = 3000,
  connectTimeoutMs = 15_000,
  iceOptions = {}, // { iceInterfaceAddresses, icePortRange }
  logger = console,
  now = () => performance.now(),
  randomBytes = crypto.randomBytes,
}) {
  const challenges = new Map(); // challengeId -> { serverNonce, ip, expiresAt }
  let active = null;
  let busy = false; // start/end sürerken yeni oturum açılmasın

  const timer = setInterval(checkTimeouts, 250);
  timer.unref?.();

  function requirePairing() {
    if (!pairingKey) {
      throw new SessionError("PAIRING_NOT_CONFIGURED", 503, "Cihazda eşleştirme anahtarı tanımlı değil; yerel kontrol kapalı.");
    }
  }

  // ------------------------------------------------------------ 1. challenge

  function createChallenge(ip) {
    requirePairing();
    const t = now();
    for (const [id, c] of challenges) if (c.expiresAt <= t) challenges.delete(id);
    while (challenges.size >= MAX_CHALLENGES) challenges.delete(challenges.keys().next().value);

    const challengeId = randomBytes(16).toString("hex");
    const serverNonce = randomBytes(32).toString("hex");
    challenges.set(challengeId, { serverNonce, ip: normalizeIp(ip), expiresAt: t + CHALLENGE_TTL_MS });
    return { challengeId, serverNonce, deviceId, expiresInMs: CHALLENGE_TTL_MS };
  }

  // ------------------------------------------------------------ 2. start + offer

  async function startSession(body, ip) {
    requirePairing();
    const clientIp = normalizeIp(ip);
    const { challengeId, clientNonce, clientId, proof } = body ?? {};
    if (
      !protocol.isHex(challengeId, 16, 16) ||
      !protocol.isHex(clientNonce, 16, 64) ||
      typeof clientId !== "string" ||
      !protocol.CLIENT_ID_RE.test(clientId) ||
      !protocol.isHex(proof, 32, 32)
    ) {
      throw new SessionError("BAD_REQUEST", 400, "challengeId, clientNonce, clientId ve proof gerekli.");
    }

    const challenge = challenges.get(challengeId);
    challenges.delete(challengeId); // tek kullanımlık: doğru ya da yanlış, bir kez
    if (!challenge || challenge.ip !== clientIp || challenge.expiresAt <= now()) {
      throw new SessionError("CHALLENGE_INVALID", 401, "Challenge geçersiz veya süresi dolmuş.");
    }
    const { serverNonce } = challenge;
    const expected = protocol.hmacHex(
      pairingKey,
      protocol.startProofMessage({ deviceId, challengeId, serverNonce, clientNonce, clientId }),
    );
    if (!protocol.safeEqualHex(expected, proof)) {
      throw new SessionError("AUTH_FAILED", 401, "Kimlik doğrulama başarısız.");
    }
    if (active || busy) {
      throw new SessionError("SESSION_BUSY", 409, "Başka bir aktif yerel oturum var.");
    }

    busy = true;
    const sessionId = randomBytes(16).toString("hex");
    const session = {
      id: sessionId,
      ip: clientIp,
      clientId,
      serverNonce,
      clientNonce,
      createdAt: now(),
      lastSeenAt: now(),
      state: "starting", // starting -> offered -> connecting -> connected
      answered: false,
      moveSeq: 0,
      moves: 0,
      pc: null,
      track: null,
    };
    active = session;
    logger.log(`${LOG} Oturum açılıyor (${sessionId.slice(0, 8)}, istemci ${clientId} @ ${clientIp}).`);

    try {
      await onBegin(session);
      // Kamera ayrıca başlar; hata verse bile servo kontrolü çalışır (durum kontrol kanalından okunur).
      camera.start().catch((error) => logger.error("[Yerel Kamera]", error.message));

      const pc = new RTCPeerConnection({
        codecs: { video: [useH264()], audio: [] },
        iceServers: [],
        iceUseDefaultStunServer: false, // internetsiz: STUN sorgusu yok (aksi halde 5 sn bekler)
        iceUseIpv6: false,
        bundlePolicy: "max-bundle",
        // Görüntü ve kontrol yalnızca oturumu açan IP ile akabilir.
        iceFilterCandidatePair: (pair) => normalizeIp(pair.remoteCandidate?.host) === clientIp,
        ...iceOptions,
      });
      session.pc = pc;
      session.track = camera.track.clone();
      pc.addTransceiver(session.track, { direction: "sendonly" });
      const servoChannel = pc.createDataChannel("servo", { ordered: false, maxRetransmits: 0 });
      const controlChannel = pc.createDataChannel("control");
      servoChannel.onMessage.subscribe((data) => onServoMessage(session, data));
      controlChannel.onMessage.subscribe((data) => onControlMessage(session, controlChannel, data));
      pc.connectionStateChange.subscribe((state) => onConnectionState(session, state));

      await pc.setLocalDescription(await pc.createOffer());
      if (pc.iceGatheringState !== "complete") {
        await new Promise((resolve) => {
          const done = setTimeout(resolve, 3000);
          pc.iceGatheringStateChange.subscribe((s) => {
            if (s === "complete") {
              clearTimeout(done);
              resolve();
            }
          });
        });
      }
      if (active !== session) throw new SessionError("SESSION_ENDED", 409, "Oturum başlatılırken sona erdi.");

      const sdp = pc.localDescription.sdp;
      session.state = "offered";
      return {
        sessionId,
        offer: { type: "offer", sdp },
        serverProof: protocol.hmacHex(
          pairingKey,
          protocol.offerProofMessage({ deviceId, sessionId, serverNonce, clientNonce, sdp }),
        ),
        heartbeatTimeoutMs,
      };
    } catch (error) {
      busy = false;
      await endSession("başlatılamadı");
      throw error;
    } finally {
      busy = false;
    }
  }

  // ------------------------------------------------------------ 3. answer

  async function acceptAnswer(body, ip) {
    requirePairing();
    const { sessionId, sdp, proof } = body ?? {};
    const session = active;
    if (!session || session.id !== sessionId || session.ip !== normalizeIp(ip) || session.state !== "offered") {
      throw new SessionError("NO_SESSION", 401, "Oturum yok, süresi dolmuş ya da yanıt zaten alındı.");
    }
    if (typeof sdp !== "string" || sdp.length === 0 || sdp.length > MAX_SDP_BYTES || !protocol.isHex(proof, 32, 32)) {
      throw new SessionError("BAD_REQUEST", 400, "sdp ve proof gerekli.");
    }
    const expected = protocol.hmacHex(
      pairingKey,
      protocol.answerProofMessage({
        deviceId,
        sessionId,
        serverNonce: session.serverNonce,
        clientNonce: session.clientNonce,
        sdp,
      }),
    );
    if (!protocol.safeEqualHex(expected, proof)) {
      throw new SessionError("AUTH_FAILED", 401, "Yanıt (answer) doğrulanamadı.");
    }
    session.state = "connecting";
    try {
      await session.pc.setRemoteDescription({ type: "answer", sdp });
    } catch (error) {
      await endSession("geçersiz yanıt");
      throw new SessionError("BAD_SDP", 400, `Yanıt SDP'si kullanılamadı: ${error.message}`);
    }
    return { ok: true, state: session.state };
  }

  // ------------------------------------------------------------ 4. bağlantı

  function onConnectionState(session, state) {
    if (active !== session) return;
    if (state === "connected") {
      session.state = "connected";
      session.lastSeenAt = now();
      logger.log(`${LOG} WebRTC bağlantısı kuruldu (${session.id.slice(0, 8)}).`);
    } else if (state === "failed" || state === "closed") {
      endSession(state === "failed" ? "bağlantı koptu" : "bağlantı kapandı");
    }
  }

  // Servo: sırasız/yeniden göndermesiz kanal. Yalnızca en yeni komut uygulanır.
  function onServoMessage(session, data) {
    if (active !== session) return;
    const message = parseMessage(data);
    if (!message) return;
    session.lastSeenAt = now();
    if (message.t !== "move") return; // "hb" yalnızca canlılık
    if (!Number.isSafeInteger(message.seq) || message.seq <= session.moveSeq) return;
    if (!isAngle(message.x) || !isAngle(message.y)) return;
    session.moveSeq = message.seq;
    session.moves++;
    onMove({ x: message.x, y: message.y });
  }

  // Kontrol: güvenilir, sıralı kanal. İstek { id?, t, ... } -> yanıt { id, t, ... }.
  async function onControlMessage(session, channel, data) {
    if (active !== session) return;
    const message = parseMessage(data);
    if (!message) return;
    session.lastSeenAt = now();
    const reply = (payload) => {
      try {
        if (channel.readyState === "open") channel.send(JSON.stringify({ id: message.id ?? null, ...payload }));
      } catch {
        // kanal kapanmış olabilir
      }
    };
    try {
      if (message.t === "hb") return;
      if (message.t === "bye") {
        await endSession("istemci kapattı");
      } else if (message.t === "status") {
        reply({ t: "status", ...statusFor(session) });
      } else if (message.t === "camera") {
        reply({ t: "camera", camera: await camera.updateSettings(message.settings ?? {}) });
      } else {
        reply({ t: "error", code: "UNKNOWN_TYPE", message: "Bilinmeyen mesaj türü." });
      }
    } catch (error) {
      reply({ t: "error", code: error.code ?? "ERROR", message: error.message });
    }
  }

  function checkTimeouts() {
    const session = active;
    if (!session || busy) return;
    const t = now();
    if (session.state === "connected" && t - session.lastSeenAt > heartbeatTimeoutMs) {
      endSession("heartbeat zaman aşımı");
    } else if (session.state !== "connected" && t - session.createdAt > connectTimeoutMs) {
      endSession("bağlantı kurulamadı (zaman aşımı)");
    }
  }

  // ------------------------------------------------------------ bitiş

  let ending = null;
  function endSession(reason) {
    const session = active;
    if (!session) return ending ?? Promise.resolve();
    active = null;
    ending = (async () => {
      logger.log(`${LOG} Oturum kapandı (${session.id.slice(0, 8)}, ${reason}).`);
      try {
        session.track?.stop?.();
        await session.pc?.close();
      } catch {
        // kapanış hataları önemsiz
      }
      await camera.stop().catch((error) => logger.error("[Yerel Kamera]", error.message));
      await Promise.resolve(onEnd(reason)).catch((error) => logger.error(LOG, error.message));
    })();
    return ending.finally(() => {
      ending = null;
    });
  }

  function statusFor(session) {
    return {
      session: { id: session.id.slice(0, 8), clientId: session.clientId, state: session.state, moves: session.moves },
      camera: camera.status(),
    };
  }

  function publicStatus() {
    const session = active;
    if (!session) return { active: false };
    return {
      active: true,
      clientId: session.clientId,
      state: session.state,
      ageMs: Math.round(now() - session.createdAt),
    };
  }

  async function shutdown() {
    clearInterval(timer);
    await endSession("uygulama kapanıyor");
  }

  return {
    createChallenge,
    startSession,
    acceptAnswer,
    endSession,
    publicStatus,
    getActive: () => active,
    shutdown,
  };
}

module.exports = { createLocalSession, SessionError, normalizeIp, parseMessage };

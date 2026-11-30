// Yerel kontrol oturumu yönetimi.
//
// Eşleştirme: cihaz ve istemci, ağ üzerinden hiç gönderilmeyen ortak bir
// eşleştirme anahtarını (LOCAL_PAIRING_KEY, 32+ bayt) bilir. Oturum, sunucu
// tarafından üretilen tek kullanımlık bir challenge'a HMAC ile yanıt verilerek
// açılır; oturum anahtarı HKDF ile iki tarafta ayrı ayrı türetilir.
// Ayrıntılar: docs/LOCAL-PROTOCOL.md
//
// - Aynı anda tek aktif oturum vardır.
// - Oturum, açıldığı istemci IP adresine bağlıdır.
// - HTTP ve UDP mesajları ayrı sıra numaralarıyla (seq) imzalanır. UDP'de seq
//   kesin artmalıdır (sırası geçmiş paket uygulanmaz); HTTP'de her seq bir
//   kez ve son 32'lik pencere içinde kabul edilir.
// - Heartbeat (HTTP veya UDP) gelmezse oturum kapanır; kapanan oturumun
//   anahtarıyla imzalanmış mesajlar artık hiçbir şekilde kabul edilmez.

const crypto = require("node:crypto");
const protocol = require("./protocol");

const CHALLENGE_TTL_MS = 30_000;
const MAX_CHALLENGES = 16;
const HTTP_REPLAY_WINDOW = 32;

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

function createSessionManager({
  pairingKey,
  deviceId,
  heartbeatTimeoutMs = 3000,
  logger = console,
  now = () => performance.now(),
  randomBytes = crypto.randomBytes,
  sweepIntervalMs = 250,
}) {
  const challenges = new Map(); // challengeId -> { serverNonce, ip, expiresAt }
  const listeners = new Set();
  let active = null;
  let sweepTimer = null;
  let ended = 0;

  function onSessionEnded(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function requirePairing() {
    if (!pairingKey) {
      throw new SessionError(
        "PAIRING_NOT_CONFIGURED",
        503,
        "Cihazda eşleştirme anahtarı tanımlı değil; yerel kontrol kapalı.",
      );
    }
  }

  function pruneChallenges() {
    const t = now();
    for (const [id, challenge] of challenges) {
      if (challenge.expiresAt <= t) challenges.delete(id);
    }
  }

  function createChallenge(ip) {
    requirePairing();
    pruneChallenges();

    while (challenges.size >= MAX_CHALLENGES) {
      challenges.delete(challenges.keys().next().value);
    }

    const challengeId = randomBytes(16).toString("hex");
    const serverNonce = randomBytes(32).toString("hex");
    challenges.set(challengeId, {
      serverNonce,
      ip: normalizeIp(ip),
      expiresAt: now() + CHALLENGE_TTL_MS,
    });

    return { challengeId, serverNonce, deviceId, expiresInMs: CHALLENGE_TTL_MS };
  }

  function startSession(body, ip) {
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

    pruneChallenges();
    const challenge = challenges.get(challengeId);
    // Challenge tek kullanımlıktır: doğru ya da yanlış, bir kez denenir.
    challenges.delete(challengeId);

    if (!challenge || challenge.ip !== clientIp) {
      throw new SessionError("CHALLENGE_INVALID", 401, "Challenge geçersiz veya süresi dolmuş.");
    }

    const expected = protocol.hmacHex(
      pairingKey,
      protocol.startProofMessage({
        deviceId,
        challengeId,
        serverNonce: challenge.serverNonce,
        clientNonce,
        clientId,
      }),
    );

    if (!protocol.safeEqualHex(expected, proof)) {
      throw new SessionError("AUTH_FAILED", 401, "Kimlik doğrulama başarısız.");
    }

    checkTimeouts();
    if (active) {
      throw new SessionError("SESSION_BUSY", 409, "Başka bir aktif kontrol oturumu var.");
    }

    const sessionId = randomBytes(16).toString("hex");
    const key = protocol.deriveSessionKey(pairingKey, {
      serverNonce: challenge.serverNonce,
      clientNonce,
      sessionId,
    });
    const t = now();

    active = {
      id: sessionId,
      key,
      clientId,
      ip: clientIp,
      createdAt: t,
      lastSeenAt: t,
      httpSeq: 0,
      httpSeen: new Set(),
      udpSeq: 0,
      udpPort: null,
    };

    ensureSweep();
    logger.log(`[Yerel] Oturum açıldı (${sessionId.slice(0, 8)}, istemci ${clientId} @ ${clientIp}).`);

    return {
      sessionId,
      clientIp,
      heartbeatTimeoutMs,
      serverProof: protocol.hmacHex(
        pairingKey,
        protocol.serverProofMessage({
          deviceId,
          sessionId,
          serverNonce: challenge.serverNonce,
          clientNonce,
        }),
      ),
    };
  }

  // İmzalı HTTP isteğini doğrular; geçerliyse oturumu döndürür.
  function verifyHttp({ sessionId, seq, signature, method, path, bodySha256, ip }) {
    checkTimeouts();
    const session = active;
    const seqNumber = Number(seq);

    if (!sessionId || !signature || seq === undefined) {
      throw new SessionError("UNAUTHORIZED", 401, "İmzalı oturum başlıkları gerekli.");
    }
    if (!session || session.id !== sessionId) {
      throw new SessionError("SESSION_INVALID", 401, "Oturum geçersiz veya kapanmış.");
    }
    if (normalizeIp(ip) !== session.ip) {
      throw new SessionError("SESSION_INVALID", 401, "Oturum bu istemci adresine ait değil.");
    }
    if (!/^\d{1,16}$/.test(String(seq)) || !protocol.isSeq(seqNumber)) {
      throw new SessionError("UNAUTHORIZED", 401, "Geçersiz sıra numarası.");
    }

    const expected = protocol.hmacHex(
      session.key,
      protocol.httpSignatureMessage({ sessionId, seq: seqNumber, method, path, bodySha256 }),
    );
    if (!protocol.safeEqualHex(expected, String(signature).toLowerCase())) {
      throw new SessionError("UNAUTHORIZED", 401, "İmza geçersiz.");
    }
    // HTTP istekleri ayrı TCP bağlantılarından gelebildiği için (ör. heartbeat
    // ile başka bir istek aynı anda) küçük bir kayan pencere kullanılır: her
    // seq yalnızca bir kez kabul edilir, pencereden eski olanlar reddedilir.
    if (
      seqNumber <= session.httpSeq - HTTP_REPLAY_WINDOW ||
      session.httpSeen.has(seqNumber)
    ) {
      throw new SessionError("REPLAY", 401, "Tekrarlanan veya sırası geçmiş istek.");
    }

    session.httpSeen.add(seqNumber);
    if (seqNumber > session.httpSeq) {
      session.httpSeq = seqNumber;
      for (const seen of session.httpSeen) {
        if (seen <= seqNumber - HTTP_REPLAY_WINDOW) session.httpSeen.delete(seen);
      }
    }
    session.lastSeenAt = now();
    return session;
  }

  // UDP paketini doğrular. Durumu yalnızca MAC doğruysa ve seq yeniyse
  // günceller. Dönüş: { ok: true, session } | { ok: false, reason }
  function verifyUdp(packet, ip, port) {
    const session = active;
    if (!session) return { ok: false, reason: "NO_SESSION" };
    if (normalizeIp(ip) !== session.ip) return { ok: false, reason: "WRONG_SOURCE" };
    if (packet.sid !== session.id) return { ok: false, reason: "SESSION_INVALID" };
    if (now() - session.lastSeenAt > heartbeatTimeoutMs) {
      // Zaman aşımı süpürücüden önce gelmiş olabilir: oturumu şimdi kapat.
      checkTimeouts();
      return { ok: false, reason: "SESSION_INVALID" };
    }
    // Ucuz ön kontrol (durum değiştirmez): eski seq ise MAC'e bakmadan at.
    if (packet.seq <= session.udpSeq) return { ok: false, reason: "REPLAY" };

    const expected = protocol.hmacHex(session.key, protocol.udpMacMessage(packet));
    if (!protocol.safeEqualHex(expected, packet.mac)) {
      return { ok: false, reason: "BAD_MAC" };
    }

    session.udpSeq = packet.seq;
    session.udpPort = port ?? session.udpPort;
    session.lastSeenAt = now();
    return { ok: true, session };
  }

  function heartbeat(session) {
    session.lastSeenAt = now();
    return { ok: true, heartbeatTimeoutMs };
  }

  function endSession(reason) {
    const session = active;
    if (!session) return false;
    active = null;
    ended++;
    // Anahtarı bellekte sıfırla; bu oturumun imzalı mesajları artık geçmez.
    session.key.fill(0);

    logger.log(`[Yerel] Oturum kapandı (${session.id.slice(0, 8)}, ${reason}).`);
    for (const listener of listeners) {
      try {
        listener({ sessionId: session.id, clientId: session.clientId, ip: session.ip, reason });
      } catch (error) {
        logger.error("[Yerel] Oturum kapanış dinleyicisi hatası:", error.message);
      }
    }
    if (!active) stopSweep();
    return true;
  }

  function stopSession(session, reason = "istemci kapattı") {
    if (active && active === session) endSession(reason);
  }

  function checkTimeouts() {
    if (active && now() - active.lastSeenAt > heartbeatTimeoutMs) {
      endSession("heartbeat zaman aşımı");
    }
  }

  function ensureSweep() {
    if (sweepTimer || sweepIntervalMs <= 0) return;
    sweepTimer = setInterval(checkTimeouts, sweepIntervalMs);
    sweepTimer.unref?.();
  }

  function stopSweep() {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }

  function getActive() {
    checkTimeouts();
    return active;
  }

  function publicStatus() {
    const session = getActive();
    return {
      pairingConfigured: Boolean(pairingKey),
      active: Boolean(session),
      heartbeatTimeoutMs,
      endedSessions: ended,
    };
  }

  function shutdown() {
    endSession("uygulama kapanıyor");
    stopSweep();
    challenges.clear();
  }

  return {
    createChallenge,
    startSession,
    verifyHttp,
    verifyUdp,
    heartbeat,
    stopSession,
    checkTimeouts,
    getActive,
    publicStatus,
    onSessionEnded,
    shutdown,
  };
}

module.exports = { createSessionManager, SessionError, normalizeIp };

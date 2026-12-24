// Cihaza ait WebRTC oturumu (werift) — LOCAL ve REMOTE ortak.
//
// Tek bir RTCPeerConnection: H.264 video (SRTP) + "servo" ve "control"
// DataChannel'ları (DTLS). İki taşıma arasındaki fark yalnızca signaling ve ICE:
//
//   LOCAL  (docs/LOCAL-PROTOCOL.md):  HTTP API; ICE yalnızca yerel host adayları,
//          STUN/TURN yok, ICE çiftleri istemci IP'siyle sınırlı.
//          Eş kimliği: istemci IP'si.
//   REMOTE (docs/REMOTE-PROTOCOL.md): SignalR WebRtcHub; ICE yapılandırılmış
//          STUN/TURN ile (önce doğrudan P2P, gerekirse TURN). Eş kimliği: izleyicinin
//          hub bağlantı kimliği.
//
// Akış (her iki taşımada aynı):
//   1. challenge  -> tek kullanımlık nonce (eşe bağlı, 30 sn)
//   2. start      -> istemci HMAC kanıtı; cihaz moda geçer, teklif (offer) üretir
//                    ve SDP'yi kendi HMAC kanıtıyla imzalar
//   3. answer     -> istemcinin HMAC'li yanıtı
//   4. WebRTC
// SDP'lerdeki DTLS parmak izleri eşleştirme anahtarıyla doğrulandığı için
// bağlantı yalnızca anahtarı bilen istemciyle kurulabilir. LOCAL ve REMOTE
// imza metinleri farklı öneklidir (protocol.js); biri diğerinde geçmez.
//
// Aynı anda tek oturum (LOCAL ya da REMOTE). Kamera yalnızca oturum açıkken
// yayın yapar. Oturum biterse (bye, bağlantı kopması, heartbeat zaman aşımı)
// servo son konumunda kalır, kamera durur ve cihaz yeni bağlantı bekler (IDLE).

const crypto = require("node:crypto");
const { RTCPeerConnection, useH264 } = require("werift");
const protocol = require("./protocol");

const CHALLENGE_TTL_MS = 30_000;
const MAX_CHALLENGES = 16; // taşıma başına
const MAX_SDP_BYTES = 16 * 1024;
const MAX_MESSAGE_BYTES = 1024;

const LOG = { local: "[Yerel]", remote: "[Uzak WebRTC]" };

// İmza metinleri: taşımaya göre ayrı bağlam.
const PROOFS = {
  local: {
    start: protocol.startProofMessage,
    offer: protocol.offerProofMessage,
    answer: protocol.answerProofMessage,
  },
  remote: {
    start: protocol.remote.startProofMessage,
    offer: protocol.remote.offerProofMessage,
    answer: protocol.remote.answerProofMessage,
  },
};

class SessionError extends Error {
  constructor(code, status, message) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// SDP'den verilen adreslere ait ICE aday satırlarını çıkarır.
function withoutCandidates(sdp, addresses) {
  if (!addresses.length) return sdp;
  return sdp
    .split("\r\n")
    .filter((line) => !(line.startsWith("a=candidate:") && addresses.includes(line.split(" ")[4])))
    .join("\r\n");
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

// Eş tanımı: { kind: "local", ip } | { kind: "remote", viewerConnectionId, deviceConnectionId }
function peerKey(peer) {
  return peer.kind === "local" ? normalizeIp(peer.ip) : String(peer.viewerConnectionId ?? "");
}

function createWebrtcSession({
  pairingKey,
  deviceId,
  camera, // local-camera.js
  onBegin = async () => {}, // (session) => durum LOCAL / REMOTE
  onEnd = async () => {}, // (reason, session, code) => durum IDLE
  onMove, // ({x, y}) => servo.applyAngles(...)
  heartbeatTimeoutMs = 3000,
  // LOCAL: yalnızca yerel host adayları, STUN/TURN yok.
  local = { iceOptions: {}, connectTimeoutMs: 15_000, gatherTimeoutMs: 3000 },
  // REMOTE: yapılandırılmış STUN / isteğe bağlı TURN.
  remote = { iceServers: [] },
  logger = console,
  now = () => performance.now(),
  randomBytes = crypto.randomBytes,
}) {
  const transports = {
    local: { iceOptions: {}, connectTimeoutMs: 15_000, gatherTimeoutMs: 3000, ...local },
    remote: { iceServers: [], iceOptions: {}, connectTimeoutMs: 30_000, gatherTimeoutMs: 5000, ...remote },
  };
  // Taşıma başına ayrı challenge havuzu: REMOTE'tan gelen istek seli LOCAL'deki
  // bekleyen el sıkışmayı silemez (ve tersi).
  const challenges = { local: new Map(), remote: new Map() };
  let active = null;
  let busy = false; // start/end sürerken yeni oturum açılmasın

  const timer = setInterval(checkTimeouts, 250);
  timer.unref?.();

  function requirePairing() {
    if (!pairingKey) {
      throw new SessionError("PAIRING_NOT_CONFIGURED", 503, "Cihazda eşleştirme anahtarı tanımlı değil; bağlantı kapalı.");
    }
  }

  // Eşe ait imza alanları (REMOTE'ta hub bağlantı kimlikleri de imzalanır).
  function proofFields(peer) {
    return peer.kind === "remote"
      ? { deviceId, deviceConnectionId: peer.deviceConnectionId, viewerConnectionId: peer.viewerConnectionId }
      : { deviceId };
  }

  function samePeer(session, peer) {
    return session.kind === peer.kind && session.peerKey === peerKey(peer);
  }

  // ------------------------------------------------------------ 1. challenge

  function createChallenge(peer) {
    requirePairing();
    const pool = challenges[peer.kind];
    const t = now();
    for (const [id, c] of pool) if (c.expiresAt <= t) pool.delete(id);
    while (pool.size >= MAX_CHALLENGES) pool.delete(pool.keys().next().value);

    const challengeId = randomBytes(16).toString("hex");
    const serverNonce = randomBytes(32).toString("hex");
    pool.set(challengeId, {
      serverNonce,
      peerKey: peerKey(peer),
      deviceConnectionId: peer.deviceConnectionId ?? null,
      expiresAt: t + CHALLENGE_TTL_MS,
    });
    return { challengeId, serverNonce, deviceId, expiresInMs: CHALLENGE_TTL_MS };
  }

  // Eşin (REMOTE: hub bağlantısı) bekleyen challenge'larını sil.
  function forgetPeer(peer) {
    const pool = challenges[peer.kind];
    if (!pool) return;
    for (const [id, c] of pool) if (c.peerKey === peerKey(peer)) pool.delete(id);
  }

  // ------------------------------------------------------------ 2. start + offer

  async function startSession(body, peer) {
    requirePairing();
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

    const pool = challenges[peer.kind];
    const challenge = pool.get(challengeId);
    pool.delete(challengeId); // tek kullanımlık: doğru ya da yanlış, bir kez
    if (
      !challenge ||
      challenge.peerKey !== peerKey(peer) ||
      challenge.expiresAt <= now() ||
      (peer.kind === "remote" && challenge.deviceConnectionId !== peer.deviceConnectionId)
    ) {
      throw new SessionError("CHALLENGE_INVALID", 401, "Challenge geçersiz veya süresi dolmuş.");
    }
    const { serverNonce } = challenge;
    const fields = proofFields(peer);
    const expected = protocol.hmacHex(
      pairingKey,
      PROOFS[peer.kind].start({ ...fields, challengeId, serverNonce, clientNonce, clientId }),
    );
    if (!protocol.safeEqualHex(expected, proof)) {
      throw new SessionError("AUTH_FAILED", 401, "Kimlik doğrulama başarısız.");
    }
    // Doğrulanmış istek bile çalışan oturumu sonlandırmaz.
    if (active || busy) {
      throw new SessionError("SESSION_BUSY", 409, "Başka bir aktif oturum var.");
    }

    busy = true;
    const transport = transports[peer.kind];
    const sessionId = randomBytes(16).toString("hex");
    const session = {
      id: sessionId,
      kind: peer.kind,
      peerKey: peerKey(peer),
      fields,
      clientId,
      serverNonce,
      clientNonce,
      createdAt: now(),
      lastSeenAt: now(),
      state: "starting", // starting -> offered -> connecting -> connected
      moveSeq: 0,
      moves: 0,
      path: null,
      pc: null,
      track: null,
    };
    active = session;
    const log = LOG[peer.kind];
    logger.log(`${log} Oturum açılıyor (${sessionId.slice(0, 8)}, istemci ${clientId}).`);

    try {
      await onBegin(session);
      // Kamera ayrıca başlar; hata verse bile servo kontrolü çalışır (durum kontrol kanalından okunur).
      camera.start().catch((error) => logger.error("[Kamera]", error.message));

      const pc = new RTCPeerConnection({
        codecs: { video: [useH264()], audio: [] },
        // Varsayılan Google STUN sorgusu kapalı: LOCAL'de hiç harici sorgu yok,
        // REMOTE'ta yalnızca yapılandırılan sunucular kullanılır.
        iceUseDefaultStunServer: false,
        iceUseIpv6: false,
        bundlePolicy: "max-bundle",
        ...(peer.kind === "local"
          ? {
              iceServers: [],
              // Görüntü ve kontrol yalnızca oturumu açan IP ile akabilir.
              iceFilterCandidatePair: (pair) => normalizeIp(pair.remoteCandidate?.host) === session.peerKey,
            }
          : { iceServers: transport.iceServers }),
        ...(typeof transport.iceOptions === "function" ? transport.iceOptions() : transport.iceOptions),
      });
      session.pc = pc;
      session.track = camera.track.clone();
      pc.addTransceiver(session.track, { direction: "sendonly" });
      const servoChannel = pc.createDataChannel("servo", { ordered: false, maxRetransmits: 0 });
      const controlChannel = pc.createDataChannel("control");
      servoChannel.onMessage.subscribe((data) => onServoMessage(session, data));
      controlChannel.onMessage.subscribe((data) => onControlMessage(session, controlChannel, data));
      pc.connectionStateChange.subscribe((state) => onConnectionState(session, state));

      // Tam SDP (trickle yok): adaylar toplanınca ya da süre dolunca teklif gönderilir.
      await pc.setLocalDescription(await pc.createOffer());
      if (pc.iceGatheringState !== "complete") {
        await new Promise((resolve) => {
          const done = setTimeout(resolve, transport.gatherTimeoutMs);
          pc.iceGatheringStateChange.subscribe((s) => {
            if (s === "complete") {
              clearTimeout(done);
              resolve();
            }
          });
        });
      }
      if (active !== session) throw new SessionError("SESSION_ENDED", 409, "Oturum başlatılırken sona erdi.");

      // İstenmeyen yerel adresler (ör. yalnızca kamera ağına bağlı Wi-Fi adaptörü)
      // teklif SDP'sinde aday olarak bildirilmez; imza bu SDP üzerinden hesaplanır.
      const sdp = withoutCandidates(pc.localDescription.sdp, transport.excludeLocalAddresses?.() ?? []);
      session.state = "offered";
      return {
        sessionId,
        offer: { type: "offer", sdp },
        serverProof: protocol.hmacHex(
          pairingKey,
          PROOFS[peer.kind].offer({ ...fields, sessionId, serverNonce, clientNonce, sdp }),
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

  async function acceptAnswer(body, peer) {
    requirePairing();
    const { sessionId, sdp, proof } = body ?? {};
    const session = active;
    if (!session || session.id !== sessionId || !samePeer(session, peer) || session.state !== "offered") {
      throw new SessionError("NO_SESSION", 401, "Oturum yok, süresi dolmuş ya da yanıt zaten alındı.");
    }
    if (typeof sdp !== "string" || sdp.length === 0 || sdp.length > MAX_SDP_BYTES || !protocol.isHex(proof, 32, 32)) {
      throw new SessionError("BAD_REQUEST", 400, "sdp ve proof gerekli.");
    }
    const expected = protocol.hmacHex(
      pairingKey,
      PROOFS[session.kind].answer({
        ...session.fields,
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

  // Eşin kendi oturumunu kapatması (REMOTE "close") — yalnızca oturumu açan eş.
  async function closeByPeer(body, peer) {
    const session = active;
    if (!session || session.id !== body?.sessionId || !samePeer(session, peer)) {
      throw new SessionError("NO_SESSION", 401, "Oturum yok.");
    }
    await endSession("istemci kapattı", "CLIENT_CLOSED");
    return { ok: true };
  }

  // REMOTE izleyicinin hub bağlantısı koptu: bekleyen challenge'ları sil; WebRTC
  // henüz kurulmadıysa oturumu kapat (kurulduysa heartbeat / bağlantı durumu yönetir).
  function peerGone(peer) {
    forgetPeer(peer);
    const session = active;
    if (session && samePeer(session, peer) && session.state !== "connected") {
      endSession("izleyici signaling bağlantısı koptu", "VIEWER_DISCONNECTED");
    }
  }

  // ------------------------------------------------------------ 4. bağlantı

  // Seçilen ICE çifti: host/srflx/prflx doğrudan (P2P), relay = TURN.
  async function describePath(pc) {
    try {
      const report = await pc.getStats();
      const stats = [...report.values()];
      const pair =
        stats.find((s) => s.type === "candidate-pair" && s.nominated && s.state === "succeeded") ??
        stats.find((s) => s.type === "candidate-pair" && s.state === "succeeded");
      if (!pair) return null;
      const local = stats.find((s) => s.id === pair.localCandidateId)?.candidateType ?? null;
      const remoteType = stats.find((s) => s.id === pair.remoteCandidateId)?.candidateType ?? null;
      return { local, remote: remoteType, relay: local === "relay" || remoteType === "relay" };
    } catch {
      return null;
    }
  }

  function onConnectionState(session, state) {
    if (active !== session) return;
    if (state === "connected") {
      session.state = "connected";
      session.lastSeenAt = now();
      describePath(session.pc).then((path) => {
        session.path = path;
        const how = path ? `${path.relay ? "TURN (relay)" : "doğrudan (P2P)"}: ${path.local} <-> ${path.remote}` : "yol bilinmiyor";
        logger.log(`${LOG[session.kind]} WebRTC bağlantısı kuruldu (${session.id.slice(0, 8)}, ${how}).`);
      });
    } else if (state === "failed") {
      if (session.state === "connected") endSession("bağlantı koptu", "CONNECTION_LOST");
      else endSession(iceFailureText(session), "ICE_FAILED");
    } else if (state === "closed") {
      endSession("bağlantı kapandı", "CONNECTION_CLOSED");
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
        await endSession("istemci kapattı", "CLIENT_CLOSED");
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

  // ICE kurulamadı: REMOTE'ta en olası neden NAT türüdür (STUN yetmez, TURN gerekir).
  function iceFailureText(session) {
    if (session.kind === "local") return "ICE bağlantısı kurulamadı (yerel ağ)";
    const turn = transports.remote.iceServers.some((s) => String(s.urls).startsWith("turn"));
    return turn
      ? "ICE bağlantısı kurulamadı: STUN ve TURN ile yol bulunamadı"
      : "ICE bağlantısı kurulamadı: STUN ile doğrudan (P2P) yol bulunamadı — iki taraftan biri simetrik NAT/CGNAT arkasında olabilir; TURN yapılandırılmamış";
  }

  function checkTimeouts() {
    const session = active;
    if (!session || busy) return;
    const t = now();
    if (session.state === "connected" && t - session.lastSeenAt > heartbeatTimeoutMs) {
      endSession("heartbeat zaman aşımı", "HEARTBEAT_TIMEOUT");
    } else if (session.state !== "connected" && t - session.createdAt > transports[session.kind].connectTimeoutMs) {
      if (session.state === "connecting") endSession(`${iceFailureText(session)} (zaman aşımı)`, "ICE_TIMEOUT");
      else endSession("yanıt (answer) gelmedi (zaman aşımı)", "ANSWER_TIMEOUT");
    }
  }

  // ------------------------------------------------------------ bitiş

  let ending = null;
  // code: istemciye bildirilen makine okunur neden (REMOTE'ta hub ile iletilir).
  function endSession(reason, code = "SESSION_ENDED") {
    const session = active;
    if (!session) return ending ?? Promise.resolve();
    active = null;
    session.endCode = code;
    session.endReason = reason;
    ending = (async () => {
      logger.log(`${LOG[session.kind]} Oturum kapandı (${session.id.slice(0, 8)}, ${reason}).`);
      try {
        session.track?.stop?.();
        await session.pc?.close();
      } catch {
        // kapanış hataları önemsiz
      }
      await camera.stop().catch((error) => logger.error("[Kamera]", error.message));
      await Promise.resolve(onEnd(reason, session, code)).catch((error) => logger.error(LOG[session.kind], error.message));
    })();
    return ending.finally(() => {
      ending = null;
    });
  }

  function statusFor(session) {
    return {
      session: {
        id: session.id.slice(0, 8),
        transport: session.kind.toUpperCase(),
        clientId: session.clientId,
        state: session.state,
        moves: session.moves,
        path: session.path,
      },
      camera: camera.status(),
    };
  }

  function publicStatus() {
    const session = active;
    if (!session) return { active: false };
    return {
      active: true,
      transport: session.kind.toUpperCase(),
      clientId: session.clientId,
      state: session.state,
      path: session.path,
      ageMs: Math.round(now() - session.createdAt),
    };
  }

  async function shutdown() {
    clearInterval(timer);
    await endSession("uygulama kapanıyor", "DEVICE_SHUTDOWN");
  }

  return {
    createChallenge,
    startSession,
    acceptAnswer,
    closeByPeer,
    peerGone,
    endSession,
    publicStatus,
    getActive: () => active,
    shutdown,
  };
}

module.exports = { createWebrtcSession, SessionError, normalizeIp, parseMessage, peerKey, withoutCandidates };

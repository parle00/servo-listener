// REMOTE WebRTC signaling: SignalR WebRtcHub (.NET) üzerinden.
//
// Hub yalnızca signaling mesajlarını taşır; görüntü ve servo komutları cihaz
// ile istemci arasındaki WebRTC bağlantısından (P2P ya da TURN) geçer.
// Hub sözleşmesi (değiştirilmedi):
//   Cihaz -> hub : RegisterDevice(deviceId), SendSignal({ targetConnectionId, type, payload })
//   Hub -> cihaz : ReceiveSignal({ fromConnectionId, type, payload }), ViewerDisconnected(id),
//                  DeviceDisconnected()
// Mesaj türleri ve imzalar: docs/REMOTE-PROTOCOL.md
//
// Hub ortak Basic kimlik doğrulaması kullanır; hub'a bağlanabilen herkes
// cihaza mesaj gönderebilir. Bu yüzden her istek webrtc-session.js'te
// eşleştirme anahtarıyla (HMAC) doğrulanır. Burada ayrıca istek sınırı ve
// boyut denetimi yapılır. Hub bağlantısının kurulamaması LOCAL'i etkilemez.

const { createRateLimiter } = require("./local-api.service");

const LOG = "[WebRTC Hub]";
// .NET SignalR varsayılan gelen mesaj sınırı 32 KB: gönderdiğimiz her mesaj
// bunun altında kalmalı (JSON zarfı için pay bırakıldı).
const MAX_OUTGOING_BYTES = 30 * 1024;
const MAX_INCOMING_PAYLOAD_BYTES = 24 * 1024;
const REQUEST_TYPES = ["challenge", "start", "answer", "close"];

function createWebrtcHub({
  url,
  username,
  password,
  deviceId,
  session, // webrtc-session.js
  logger = console,
  signalR = require("@microsoft/signalr"),
  retryMs = 5000,
  now = () => performance.now(),
}) {
  const configured = Boolean(url && username && password);
  let connection = null;
  let stopped = false;
  let retryTimer = null;
  let registered = false;
  let lastError = null;
  const stats = { received: 0, rejected: 0, sent: 0, sendErrors: 0 };

  // Bir izleyici: dakikada ~10 istek (LOCAL ile aynı). Toplam: dakikada ~60.
  const viewerLimit = createRateLimiter({ ratePerSec: 10 / 60, burst: 10, maxKeys: 256, now });
  const globalLimit = createRateLimiter({ ratePerSec: 1, burst: 30, maxKeys: 1, now });

  if (configured) {
    const credentials = Buffer.from(`${username}:${password}`).toString("base64");
    connection = new signalR.HubConnectionBuilder()
      .withUrl(url, { headers: { Authorization: `Basic ${credentials}` } })
      .withAutomaticReconnect([0, 2000, 5000, 10000])
      .build();

    // Dinleyiciler bağlantı başına bir kez eklenir (yeniden bağlanmada birikmez).
    connection.on("ReceiveSignal", (message) => {
      handleSignal(message).catch((error) => logger.error(LOG, "Mesaj işlenemedi:", error.message));
    });
    connection.on("ViewerDisconnected", (viewerConnectionId) => {
      if (typeof viewerConnectionId === "string") {
        session.peerGone({ kind: "remote", viewerConnectionId });
      }
    });
    connection.on("DeviceDisconnected", () => {}); // izleyicilere yönelik bildirim

    connection.onreconnecting(() => {
      registered = false;
      logger.log(LOG, "Yeniden bağlanıyor...");
    });
    // Yeni bağlantı kimliği: cihaz yeniden kaydedilir. Eski kimliğe bağlı
    // bekleyen challenge'lar imza bağlamı değiştiği için artık geçmez.
    connection.onreconnected(() => {
      logger.log(LOG, "Yeniden bağlandı.");
      register();
    });
    connection.onclose(() => {
      registered = false;
      if (stopped) return;
      logger.log(LOG, "Bağlantı kapandı.");
      scheduleRetry();
    });
  }

  async function register() {
    try {
      await connection.invoke("RegisterDevice", deviceId);
      registered = true;
      lastError = null;
      logger.log(LOG, `Cihaz kaydedildi (${deviceId}).`);
    } catch (error) {
      registered = false;
      lastError = error.message;
      logger.error(LOG, "RegisterDevice başarısız:", error.message);
    }
  }

  function scheduleRetry() {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(start, retryMs);
    retryTimer.unref?.();
  }

  async function start() {
    retryTimer = null;
    if (stopped) return;
    if (!configured) {
      logger.error(LOG, "WEBRTC_HUB_URL veya SignalR kimlik bilgileri eksik; REMOTE WebRTC kapalı.");
      return;
    }
    if (connection.state !== signalR.HubConnectionState.Disconnected) return;
    try {
      await connection.start();
      logger.log(LOG, "Bağlandı.");
      await register();
    } catch (error) {
      // İnternet yoksa: sessizce yeniden dene (aynı hata bir kez loglanır).
      if (lastError !== error.message) logger.error(LOG, "Bağlanılamadı:", error.message);
      lastError = error.message;
      scheduleRetry();
    }
  }

  async function send(targetConnectionId, type, payload) {
    const message = { targetConnectionId, type, payload };
    if (Buffer.byteLength(JSON.stringify(message)) > MAX_OUTGOING_BYTES) {
      throw Object.assign(new Error("Mesaj hub sınırını aşıyor."), { code: "MESSAGE_TOO_LARGE" });
    }
    try {
      await connection.invoke("SendSignal", message);
      stats.sent++;
    } catch (error) {
      stats.sendErrors++;
      logger.error(LOG, `SendSignal (${type}) başarısız:`, error.message);
    }
  }

  async function handleSignal(message) {
    stats.received++;
    const from = message?.fromConnectionId ?? message?.FromConnectionId;
    const type = message?.type ?? message?.Type;
    const payload = message?.payload ?? message?.Payload ?? {};
    if (typeof from !== "string" || from.length === 0 || from.length > 128 || typeof type !== "string") {
      stats.rejected++;
      return;
    }
    if (!REQUEST_TYPES.includes(type)) {
      stats.rejected++;
      await send(from, "error", { requestType: type.slice(0, 32), code: "UNKNOWN_TYPE", message: "Bilinmeyen mesaj türü." });
      return;
    }
    if (!globalLimit("all") || !viewerLimit(from)) {
      stats.rejected++;
      await send(from, "error", { requestType: type, code: "RATE_LIMITED", message: "Çok fazla istek." });
      return;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || Buffer.byteLength(JSON.stringify(payload)) > MAX_INCOMING_PAYLOAD_BYTES) {
      stats.rejected++;
      await send(from, "error", { requestType: type, code: "BAD_REQUEST", message: "Geçersiz payload." });
      return;
    }

    const peer = { kind: "remote", viewerConnectionId: from, deviceConnectionId: connection.connectionId };
    try {
      if (type === "challenge") {
        await send(from, "challenge", { ...session.createChallenge(peer), deviceConnectionId: peer.deviceConnectionId });
      } else if (type === "start") {
        const started = await session.startSession(payload, peer);
        try {
          await send(from, "offer", started);
        } catch (error) {
          await session.endSession("teklif gönderilemedi");
          throw error;
        }
      } else if (type === "answer") {
        await send(from, "answer-ok", { sessionId: payload.sessionId, ...(await session.acceptAnswer(payload, peer)) });
      } else if (type === "close") {
        await send(from, "closed", { sessionId: payload.sessionId, ...(await session.closeByPeer(payload, peer)) });
      }
    } catch (error) {
      stats.rejected++;
      await send(from, "error", {
        requestType: type,
        code: error.code ?? "ERROR",
        message: error.code ? error.message : "İstek işlenemedi.",
      });
    }
  }

  // REMOTE oturum bittiğinde izleyiciye nedenini bildir (ör. ICE_FAILED).
  function notifySessionEnded(session, reason, code) {
    if (session?.kind !== "remote" || !connection || connection.state !== signalR.HubConnectionState.Connected) return;
    send(session.peerKey, "session-ended", { sessionId: session.id, code, reason }).catch(() => {});
  }

  async function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    retryTimer = null;
    if (!connection) return;
    try {
      await connection.stop();
    } catch {
      // kapanırken hata önemli değil
    }
  }

  function status() {
    return {
      configured,
      state: connection ? String(connection.state) : "NotConfigured",
      connected: connection?.state === signalR.HubConnectionState.Connected,
      registered,
      lastError,
      stats: { ...stats },
    };
  }

  return { start, stop, status, handleSignal, notifySessionEnded };
}

module.exports = { createWebrtcHub, MAX_OUTGOING_BYTES };

// SignalR (REMOTE mod) istemcisi. Bağlantı, kimlik doğrulama (Basic) ve
// yeniden bağlanma mantığı önceki server.js'ten değiştirilmeden taşınmıştır.
// Gelen ReceiveAngles olayları onAngles() ile merkezi servo fonksiyonuna gider.

function createSignalRClient({
  url,
  username,
  password,
  onAngles,
  logger = console,
  signalR = require("@microsoft/signalr"),
  retryMs = 5000,
}) {
  const configured = Boolean(url && username && password);
  let connection = null;
  let stopped = false;
  let retryTimer = null;

  if (configured) {
    const credentials = Buffer.from(`${username}:${password}`).toString("base64");

    connection = new signalR.HubConnectionBuilder()
      .withUrl(url, {
        headers: {
          Authorization: `Basic ${credentials}`,
        },
      })
      .withAutomaticReconnect([0, 2000, 5000, 10000])
      .build();

    connection.on("ReceiveAngles", (data) => onAngles(data));

    connection.onreconnecting(() => {
      logger.log("SignalR yeniden bağlanıyor...");
    });

    connection.onreconnected(() => {
      logger.log("SignalR yeniden bağlandı.");
    });

    connection.onclose(() => {
      if (stopped) return;
      logger.log("SignalR bağlantısı kapandı.");
      scheduleRetry();
    });
  }

  function scheduleRetry() {
    if (stopped) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(start, retryMs);
  }

  async function start() {
    retryTimer = null;
    if (stopped) return;

    if (!configured) {
      // Önceden bu durumda uygulama tamamen kapanıyordu; artık yerel mod
      // SignalR olmadan da çalışabilsin diye yalnızca hata loglanıyor.
      logger.error("SignalR bağlantı bilgileri eksik. REMOTE servo kontrolü kapalı.");
      return;
    }

    if (connection.state !== signalR.HubConnectionState.Disconnected) {
      return;
    }

    try {
      await connection.start();
      logger.log("SignalR bağlantısı başarılı.");
    } catch (error) {
      logger.error("SignalR hatası:", error.message);
      scheduleRetry();
    }
  }

  async function stop() {
    stopped = true;
    clearTimeout(retryTimer);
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
    };
  }

  return { start, stop, status };
}

module.exports = { createSignalRClient };

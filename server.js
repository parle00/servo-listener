// Giriş noktası (PM2: servo-listener).
//
// REMOTE (varsayılan): servo <- SignalR (ReceiveAngles), kamera -> VDO.Ninja
// LOCAL             : servo + kamera -> cihazın WebRTC'si (werift), internetsiz
// REMOTE_WEBRTC      : aynı WebRTC, internet üzerinden (SignalR WebRtcHub signaling,
//                      STUN; REMOTE_WEBRTC_ENABLED=true ile)
// Yerel HTTP API     : http://192.168.1.1:8080 (eşleştirme ve LOCAL signaling)
//
// Bileşenler services/ altında; ayrıntılar README.md ve docs/ içinde.

require("dotenv").config({ quiet: true });

const { loadConfig } = require("./config");
const { createApp } = require("./services/app");

const config = loadConfig();
const app = createApp(config);

// PM2 varsayılan olarak SIGINT'ten ~1,6 sn sonra SIGKILL gönderir; kapanış
// bu sürenin içinde bitsin. Alt süreçler (FFmpeg, kamera) önce SIGTERM alır.
const SHUTDOWN_DEADLINE_MS = 1400;
let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  const finish = () => {
    app.servo.shutdown();
    process.exit(0);
  };

  setTimeout(finish, SHUTDOWN_DEADLINE_MS).unref();
  app.stop().then(finish, finish);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

app.start().catch((error) => {
  console.error("PWM başlatılamadı:", error.message);

  if (error.code === "EACCES") {
    console.error(
      "İzin hatası: kullanıcıyı 'gpio' grubuna ekleyin (sudo usermod -aG gpio $USER) ya da sudo ile çalıştırın.",
    );
  }

  // Önceki davranış: PWM yoksa çık (PM2 yeniden başlatır). Çıkmadan önce
  // başlatılmış olabilecek alt süreçleri temizle.
  app.stop().finally(() => process.exit(1));
});

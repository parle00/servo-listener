# servo-listener

Rascal cihazında (Raspberry Pi 4, Ubuntu Server, PM2 adı `servo-listener`) çalışan servis. Pan/tilt servolarını donanım PWM ile sürer ve USB kamera görüntüsünü aktarır.

## Çalışma modları

| Mod | Servo | Kamera | İnternet |
|---|---|---|---|
| **REMOTE** (varsayılan) | SignalR `ReceiveAngles` (`socket.rascal.com.tr`) | VDO.Ninja / WebRTC (`camera.js`) | Gerekli |
| **LOCAL** | WebRTC DataChannel | WebRTC H.264 | Gerekmez |
| **REMOTE_WEBRTC** (`REMOTE_WEBRTC_ENABLED=true`) | WebRTC DataChannel | WebRTC H.264 (P2P, STUN) | Gerekli |

LOCAL ve REMOTE_WEBRTC **aynı WebRTC bağlantısını** (cihazın kendi kamerası + DataChannel'lar) kullanır. Fark yalnızca signaling ve ICE'tadır:

| | LOCAL | REMOTE_WEBRTC |
|---|---|---|
| Signaling | Yerel HTTP API | SignalR WebRtcHub (yalnızca signaling) |
| ICE | Yalnızca yerel host adayları; STUN/TURN yok | STUN (varsayılan Google); TURN isteğe bağlı |

REMOTE_WEBRTC geçiş aşamasındadır. Gerçek cihazda doğrulanana kadar VDO.Ninja ve SignalR servo bağlantısı korunur. Uzak WebRTC oturumu yokken cihaz eskisi gibi REMOTE'ta çalışır.

LOCAL modun nasıl çalıştığı:

- İstemci, cihazın Wi-Fi ağı üzerinden **tek bir yerel WebRTC bağlantısı** kurar. Görüntü, servo komutları ve kontrol mesajları bu bağlantıdan geçer. Signaling `http://192.168.1.1:8080` adresindeki yerel HTTP API ile yapılır.
- STUN, TURN veya harici bir sunucu gerekmez.
- Yerel oturum açılınca cihaz LOCAL moda geçer: VDO.Ninja durur, SignalR hareketleri yok sayılır. Oturum bitince (çıkış, bağlantı kopması ya da 3 sn heartbeat yokluğu) servolar son konumunda kalır ve cihaz `CONNECTION_MODE`'a döner.
- Aynı anda yalnızca **tek kaynak** servoları sürer, kamera da aynı anda tek yöntemle kullanılır.

Mobil entegrasyon protokolleri (React Native örnekleri ve test vektörleri dahil):
- Yerel: **[docs/LOCAL-PROTOCOL.md](docs/LOCAL-PROTOCOL.md)**
- İnternet üzerinden: **[docs/REMOTE-PROTOCOL.md](docs/REMOTE-PROTOCOL.md)** (güvenlik riskleri dahil)

Raspberry Pi kurulum ve test adımları: **[docs/RASPBERRY-PI-DEPLOYMENT.md](docs/RASPBERRY-PI-DEPLOYMENT.md)**

## Başlatma ve test

```bash
npm install
node server.js         # ya da: pm2 restart servo-listener --update-env
npm test               # donanım gerektirmez; FFmpeg varsa gerçek kodlama testi de çalışır
```

Referans istemci (bilgisayardan, cihazın Wi-Fi ağındayken):

```bash
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key sweep --seconds 10
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key camera --sweep --seconds 30
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key view     # tarayıcı izleyici: http://127.0.0.1:8090

# REMOTE WebRTC (farklı ağdan; hub bilgileri .env'den):
node tools/local-client.js --remote --device rascal-275ecf9ccec0 online
node tools/local-client.js --remote --device rascal-275ecf9ccec0 --key-file ./pairing.key view
```

## Mimari

```
REMOTE:  SignalR ──► servo.applyAngles("signalr") ──► donanım PWM (GPIO12/13)
         camera.js (alt süreç): FFmpeg ─RTP─► werift ─WebRTC─► VDO.Ninja

LOCAL:          HTTP (local-api.service.js) ──────┐  challenge / start / answer (HMAC)
REMOTE_WEBRTC:  SignalR WebRtcHub (webrtc-hub) ───┴─► webrtc-session.js (tek oturum)
         werift RTCPeerConnection ──┬─ video:   local-camera.js: FFmpeg libx264 ─RTP(127.0.0.1)─► izi
                                    ├─ "servo":   DataChannel ─► servo.applyAngles("webrtc")
                                    └─ "control": DataChannel (heartbeat, kamera ayarı, durum, bye)
```

```
server.js                    giriş noktası (PM2), sinyal / kapanış yönetimi
config.js                    ortam değişkenleri
camera.js                    REMOTE: VDO.Ninja / WebRTC yayını (alt süreç) — değişmedi
services/
  app.js                     bileşenleri birleştirir
  servo.service.js           donanım PWM + merkezi hareket fonksiyonu (applyAngles)
  signalr.service.js         SignalR istemcisi (REMOTE)
  remote-camera.service.js   camera.js alt sürecini başlatır / durdurur
  connection.service.js      mod geçişi (REMOTE / LOCAL / REMOTE_WEBRTC) ve kamera sahipliği
  device-resource.js         /dev/video0'ı tutan süreçleri bulur (sonlandırmaz)
  local-api.service.js       yerel HTTP API (yalnızca bilgi + signaling)
  webrtc-session.js          eşleştirme, WebRTC bağlantısı, DataChannel'lar, heartbeat (LOCAL + REMOTE)
  webrtc-hub.service.js      REMOTE signaling: SignalR WebRtcHub (kayıt, mesaj yönlendirme)
  local-camera.js            FFmpeg (libx264) -> werift video izi (iki taşıma ortak)
  protocol.js                HMAC metinleri (LOCAL v2 ve REMOTE v1 bağlamları)
tools/local-client.js        referans istemci (werift; LOCAL ve --remote) ve test aracı
tools/viewer.html            tarayıcı izleyici (gecikme ölçümü için ms saati)
test/                        node:test testleri
```

### Kullanılan açık kaynak paketler

| Paket | Lisans | Kullanım |
|---|---|---|
| [werift](https://github.com/shinyoshiaki/werift-webrtc) 0.28 | MIT | WebRTC: ICE, DTLS, SRTP, SCTP DataChannel, RTCP/NACK (saf TypeScript, native derleme yok, Node ≥ 22). REMOTE (`camera.js`) zaten kullanıyordu. |
| [@microsoft/signalr](https://github.com/dotnet/aspnetcore) | MIT | REMOTE servo kontrolü (değişmedi) ve REMOTE WebRTC signaling (WebRtcHub) |
| [ws](https://github.com/websockets/ws) | MIT | VDO.Ninja signaling (`camera.js`, değişmedi) |
| [dotenv](https://github.com/motdotla/dotenv) | BSD-2-Clause | `.env` |
| FFmpeg (sistem paketi) | LGPL/GPL | H.264 kodlama (libx264) |

werift'in alt bağımlılıkları arasında `mediabunny` (MPL-2.0, dosya bazlı zayıf copyleft) bulunur; değiştirilmeden kullanıldığı için ek yükümlülük doğurmaz. Diğer tüm alt bağımlılıklar MIT, ISC, BSD veya Apache lisanslıdır. Hiçbir pakette kurulum betiği yoktur.

HTTP API ve HMAC için Node.js'in yerleşik `node:http` ve `node:crypto` modülleri yeterlidir; ek paket kullanılmaz.

## Portlar

| Port | Protokol | Kullanım |
|---|---|---|
| 8080 | TCP | Yerel API (signaling), yalnızca `192.168.1.1` |
| rastgele (ya da `LOCAL_WEBRTC_PORT_RANGE`) | UDP | Yerel WebRTC (ICE/DTLS/SRTP), yalnızca `192.168.1.1` |
| rastgele | UDP | REMOTE WebRTC (giden; STUN `19302/udp`, P2P medya) |
| — | — | REMOTE: SignalR (servo hub + WebRtcHub) ve VDO.Ninja giden bağlantıları |

Yerel API, `192.168.1.1` adresi henüz yoksa (AP geç açıldıysa) çökmez; `LOCAL_BIND_RETRY_MS` aralıklarla yeniden dener.

## Yapılandırma (`.env`)

Mevcut değişkenler değişmedi: `SIGNALR_*`, `PWM_CHIP`, `SERVO_*`, `CAMERA_DEVICE` ve VDO.Ninja için `CAMERA_*`.

| Değişken | Varsayılan | Açıklama |
|---|---|---|
| `CONNECTION_MODE` | `REMOTE` | Açılış modu ve yerel oturum bitince dönülecek mod |
| `LOCAL_ENABLED` | `true` | `false`: yerel API açılmaz |
| `DEVICE_ID` / `DEVICE_NAME` | machine-id özeti / `Rascal-Device` | |
| `LOCAL_API_HOST` / `LOCAL_API_PORT` | `192.168.1.1` / `8080` | Yerel API; WebRTC adayları da yalnızca bu adresten üretilir |
| `LOCAL_PAIRING_KEY_FILE` / `LOCAL_PAIRING_KEY` | — | Eşleştirme anahtarı (≥ 32 bayt hex). Yoksa yerel bağlantı kapalıdır. |
| `CONTROL_HEARTBEAT_TIMEOUT_MS` | `3000` | Bu süre mesaj gelmezse oturum kapanır |
| `LOCAL_BIND_RETRY_MS` | `5000` | Adres yoksa yeniden dinleme aralığı |
| `LOCAL_WEBRTC_PORT_RANGE` | — | Örn. `50000-50100`; boşsa rastgele UDP portu |
| `LOCAL_CAMERA_WIDTH` / `HEIGHT` / `FPS` | `640` / `480` / `30` | Yerel yayın (VDO.Ninja'nın `CAMERA_*` ayarlarından bağımsız) |
| `LOCAL_CAMERA_BITRATE` | `1500` | kbps |
| `LOCAL_CAMERA_INPUT_FORMAT` | `yuyv422` | V4L2 giriş biçimi (720p+ için genellikle `mjpeg`) |
| `LOCAL_CAMERA_KEYFRAME_MS` | `1000` | IDR aralığı |
| `FFMPEG_PATH` | `ffmpeg` | |
| `REMOTE_WEBRTC_ENABLED` | `false` | `true`: cihaz WebRtcHub'a kaydolur, internet üzerinden WebRTC oturumu açılabilir |
| `WEBRTC_HUB_URL` | — | Örn. `https://socket.rascal.com.tr/hubs/webrtc` (kimlik doğrulama `SIGNALR_USERNAME/PASSWORD`) |
| `REMOTE_STUN_URLS` | `stun:stun.l.google.com:19302` | Virgülle ayrılmış; boş = STUN yok |
| `REMOTE_TURN_URLS`, `REMOTE_TURN_USERNAME`, `REMOTE_TURN_PASSWORD` | — | İsteğe bağlı TURN; üçü birlikte verilmezse kullanılmaz |

## Güvenlik özeti

- Eşleştirme anahtarı ağ üzerinden hiç gönderilmez ve loglanmaz. Oturum, challenge–response (HMAC-SHA256) ile açılır; cihaz da kendini kanıtlar.
- WebRTC SDP'leri (DTLS parmak izleri dahil) bu HMAC'lere bağlıdır. Video SRTP ile, servo ve kontrol mesajları DTLS ile **şifreli ve kimliği doğrulanmış** olarak taşınır.
- Tek oturum vardır (LOCAL ya da REMOTE); açık oturumu doğrulanmış bir istek bile kesemez. LOCAL'de oturum ve ICE istemci IP'sine, REMOTE'ta hub bağlantı kimliklerine bağlıdır. LOCAL ve REMOTE imzaları ayrı bağlamdadır. Signaling istekleri hız sınırlıdır.
- WebRtcHub ortak Basic kimlik doğrulaması kullandığından cihaz kaydı taklidi ve hizmet engelleme riskleri vardır; HMAC bunları tamamen çözmez (bkz. [REMOTE-PROTOCOL.md §10](docs/REMOTE-PROTOCOL.md)).
- Mevcut SignalR kimlik doğrulaması değişmedi.

> ⚠️ `.env` git'te izleniyor ve SignalR parolasını içeriyor. Repodan çıkarılmak istenirse (`git rm --cached .env`), Pi'de `git pull` yapmadan **önce** `.env` yedeklenmelidir. Parola git geçmişinde kaldığı için değiştirilmesi önerilir.

# servo-listener

Rascal cihazında (Raspberry Pi 4, Ubuntu Server, PM2 adı `servo-listener`) çalışan servis. Pan/tilt servolarını donanım PWM ile sürer ve USB kamera görüntüsünü aktarır.

## Bağlantı

Tek bağlantı altyapısı vardır: cihazın kendi **WebRTC** bağlantısı (werift). Görüntü (H.264), servo komutları ve kontrol mesajları aynı bağlantıdan geçer. İki signaling yolu vardır; medya ve DataChannel'lar ikisinde de aynıdır:

| | LOCAL | REMOTE |
|---|---|---|
| Kullanım | Cihazın Wi-Fi ağı, internetsiz | İnternet üzerinden |
| Signaling | Yerel HTTP API `http://<AP adresi>:8080` (varsayılan `192.168.50.1`) | SignalR WebRtcHub `/hubs/webrtc` (yalnızca signaling) |
| ICE | Yalnızca yerel host adayları; STUN/TURN yok | STUN (varsayılan Google); TURN isteğe bağlı |
| İmza bağlamı | `rascal-local-v2` | `rascal-remote-v1` |

Çalışma düzeni:

- **Açılış:** donanım PWM hazırlanır ve yerel API başlar. İnternet varsa cihaz WebRtcHub'a bağlanıp kaydolur. İnternet yoksa LOCAL çalışmaya devam eder; hub bağlantısı internet gelince kendiliğinden kurulur.
- **Durum:** `IDLE` → `LOCAL` / `REMOTE` → `IDLE`.
  - `IDLE`: oturum yok ve kamera yayını çalışmaz.
  - Bir oturum açılınca ortak kamera servisi başlar.
  - Oturum bitince (çıkış, bağlantı kopması ya da 3 sn heartbeat yokluğu) kamera durur, servolar son konumunda kalır ve cihaz yeni bağlantı bekler.
- **Tek oturum:** aynı anda yalnızca bir kontrol oturumu açık olabilir (LOCAL ya da REMOTE).

Mobil entegrasyon protokolleri (React Native örnekleri ve test vektörleri dahil):
- Yerel: **[docs/LOCAL-PROTOCOL.md](docs/LOCAL-PROTOCOL.md)**
- İnternet üzerinden: **[docs/REMOTE-PROTOCOL.md](docs/REMOTE-PROTOCOL.md)** (güvenlik riskleri dahil)

Raspberry Pi kurulum ve test adımları: **[docs/RASPBERRY-PI-DEPLOYMENT.md](docs/RASPBERRY-PI-DEPLOYMENT.md)**
Wi-Fi kamera (CORBY CX034, ayrı USB Wi-Fi adaptörü, NetworkManager): **[docs/WIFI-CAMERA.md](docs/WIFI-CAMERA.md)**

## Başlatma ve test

```bash
npm install
node server.js         # ya da: pm2 restart servo-listener --update-env
npm test               # donanım gerektirmez; FFmpeg varsa gerçek kodlama testi de çalışır
```

Referans istemci:

```bash
# LOCAL (cihazın Wi-Fi ağında)
node tools/local-client.js --host 192.168.50.1 --key-file ./pairing.key camera --sweep --seconds 30
node tools/local-client.js --host 192.168.50.1 --key-file ./pairing.key view     # tarayıcı izleyici: http://127.0.0.1:8090

# REMOTE (farklı ağdan; hub bilgileri .env'den)
node tools/local-client.js --remote --device rascal-275ecf9ccec0 online
node tools/local-client.js --remote --device rascal-275ecf9ccec0 --key-file ./pairing.key view
```

## Mimari

```
LOCAL :  HTTP (local-api.service.js) ──────────┐  challenge / start / answer (HMAC)
REMOTE:  SignalR WebRtcHub (webrtc-hub.service) ┴─► webrtc-session.js (tek oturum)
         werift RTCPeerConnection ──┬─ video:     kamera kaynağı (USB/V4L2 | Wi-Fi RTSP) ─► local-camera.js: FFmpeg libx264 ─RTP(127.0.0.1)─► izi
                                    ├─ "servo":   DataChannel ─► servo.applyAngles() ─► donanım PWM (GPIO12/13)
                                    └─ "control": DataChannel (heartbeat, kamera ayarı, durum, bye)
```

```
server.js                    giriş noktası (PM2), sinyal / kapanış yönetimi
config.js                    ortam değişkenleri
services/
  app.js                     bileşenleri birleştirir; durum (IDLE / LOCAL / REMOTE)
  servo.service.js           donanım PWM + merkezi hareket fonksiyonu (applyAngles)
  webrtc-session.js          eşleştirme, WebRTC bağlantısı, DataChannel'lar, heartbeat (LOCAL + REMOTE)
  webrtc-hub.service.js      REMOTE signaling: SignalR WebRtcHub (kayıt, mesaj yönlendirme)
  local-api.service.js       yerel HTTP API (bilgi + LOCAL signaling)
  local-camera.js            ortak kamera servisi: FFmpeg süreci (libx264) -> werift video izi
  camera-source.js           kamera kaynakları: usb (V4L2), wifi (USB Wi-Fi adaptörü; corby / rtsp), giriş ve hazırlık denetimleri
  device-resource.js         /dev/video0'ı tutan süreçleri bulur (sonlandırmaz)
  protocol.js                HMAC metinleri (LOCAL v2 ve REMOTE v1 bağlamları)
tools/local-client.js        referans istemci (werift; LOCAL ve --remote) ve test aracı
deploy/wifi-camera/          Wi-Fi kamera NetworkManager scriptleri (setup / check / rollback; servo-listener'dan bağımsız, root)
tools/viewer.html            tarayıcı izleyici (ICE yolu, istatistik, gecikme ölçümü için ms saati)
test/                        node:test testleri
```

### Kullanılan açık kaynak paketler

| Paket | Lisans | Kullanım |
|---|---|---|
| [werift](https://github.com/shinyoshiaki/werift-webrtc) 0.28 | MIT | WebRTC: ICE, DTLS, SRTP, SCTP DataChannel, RTCP/NACK (saf TypeScript, native derleme yok, Node ≥ 22) |
| [@microsoft/signalr](https://github.com/dotnet/aspnetcore) | MIT | REMOTE signaling (WebRtcHub) |
| [dotenv](https://github.com/motdotla/dotenv) | BSD-2-Clause | `.env` |
| FFmpeg (sistem paketi) | LGPL/GPL | H.264 kodlama (libx264) |

werift'in alt bağımlılıkları arasında `mediabunny` (MPL-2.0, dosya bazlı zayıf copyleft) bulunur; değiştirilmeden kullanıldığı için ek yükümlülük doğurmaz. Diğer tüm alt bağımlılıklar MIT, ISC, BSD veya Apache lisanslıdır. Hiçbir pakette kurulum betiği yoktur.

HTTP API ve HMAC için Node.js'in yerleşik `node:http` ve `node:crypto` modülleri yeterlidir; ek paket kullanılmaz.

## Portlar

| Port | Protokol | Kullanım |
|---|---|---|
| 8080 | TCP | Yerel API (LOCAL signaling), yalnızca AP adresi (ap0) |
| rastgele (ya da `LOCAL_WEBRTC_PORT_RANGE`) | UDP | LOCAL WebRTC (ICE/DTLS/SRTP), yalnızca AP adresi |
| rastgele | UDP | REMOTE WebRTC (giden; STUN `19302/udp`, P2P medya) |
| 443 | TCP (giden) | SignalR WebRtcHub |

### AP adresi

Yerel API tek bir IP'de dinler; `0.0.0.0` kullanılmaz. Adres her bağlanma denemesinde şu sırayla belirlenir:

1. Rascal Device Manager'ın merkezi dosyası `/etc/rascal-device-manager/ap-network.conf` → `AP_ADDRESS=192.168.50.1/24` (IP kısmı alınır). Dosya yalnızca `KEY=value` olarak okunur, çalıştırılmaz.
2. `LOCAL_API_HOST` ortam değişkeni (dosya yoksa ya da geçersizse).
3. Varsayılan `192.168.50.1`.

Adresin `ap0` arayüzünde mevcut olduğu doğrulanır. Adres henüz yoksa (AP geç açıldıysa, migration sürüyorsa) ya da bağlanılamıyorsa (`EADDRNOTAVAIL`) servis çökmez; `LOCAL_BIND_RETRY_MS` aralıklarla dosyayı yeniden okuyup tekrar dener. Migration sırasında ap0'da eski ve yeni adres birlikte bulunabilir; API yalnızca merkezi dosyadaki adreste dinler.

## Yapılandırma (`.env`)

| Değişken | Varsayılan | Açıklama |
|---|---|---|
| `PWM_CHIP`, `SERVO_MIN_US`, `SERVO_MAX_US`, `SERVO_MIN_Y`, `SERVO_SMOOTH_MS`, `SERVO_KICK_X_DEG` | otomatik, 500, 2500, 40, 25, 0.5 | Donanım PWM ve servo hareketi |
| `DEVICE_ID` / `DEVICE_NAME` | machine-id özeti / `Rascal-Device` | |
| `LOCAL_PAIRING_KEY_FILE` / `LOCAL_PAIRING_KEY` | — | Eşleştirme anahtarı (≥ 32 bayt hex); LOCAL ve REMOTE ortak. Yoksa bağlantı kapalıdır. |
| `LOCAL_ENABLED` | `true` | `false`: yerel API açılmaz |
| `LOCAL_API_HOST` | — | Yalnızca merkezi `ap-network.conf` yoksa kullanılan yedek adres (bkz. AP adresi) |
| `LOCAL_API_PORT` | `8080` | Yerel API portu; LOCAL WebRTC adayları da API'nin bağlandığı adresten üretilir |
| `CONTROL_HEARTBEAT_TIMEOUT_MS` | `3000` | Bu süre mesaj gelmezse oturum kapanır |
| `LOCAL_BIND_RETRY_MS` | `5000` | Adres yoksa yeniden dinleme aralığı |
| `LOCAL_WEBRTC_PORT_RANGE` | — | Örn. `50000-50100`; boşsa rastgele UDP portu |
| `WEBRTC_HUB_URL` | — | Örn. `https://socket.rascal.com.tr/hubs/webrtc` |
| `SIGNALR_USERNAME` / `SIGNALR_PASSWORD` | — | Hub Basic kimlik doğrulaması |
| `REMOTE_STUN_URLS` | `stun:stun.l.google.com:19302` | Virgülle ayrılmış; boş = STUN yok |
| `REMOTE_TURN_URLS`, `REMOTE_TURN_USERNAME`, `REMOTE_TURN_PASSWORD` | — | İsteğe bağlı TURN; üçü birlikte verilmezse kullanılmaz |
| `CAMERA_TYPE` | `usb` | Kamera kaynağı: `usb` (USB/V4L2) ya da `wifi` (ayrı USB Wi-Fi adaptörü üzerinden Wi-Fi kamera, bkz. [docs/WIFI-CAMERA.md](docs/WIFI-CAMERA.md)). Servis yeniden başlatılınca geçerli olur; otomatik geçiş yok. Geçersiz değerde kamera anlaşılır bir hatayla başlamaz. |
| `USB_CAMERA_DEVICE` | `/dev/video0` | USB kamera V4L2 aygıtı (`CAMERA_DEVICE` de geçerli) |
| `WIFI_CAMERA_INTERFACE`, `WIFI_CAMERA_MAC` | — | Kamera Wi-Fi adaptörü; MAC verilirse adaptör arayüz adı değişse de MAC ile bulunur. `wifi` için en az biri zorunlu |
| `WIFI_CAMERA_HOST` | — | Kameranın IP adresi (`wifi` için zorunlu) |
| `WIFI_CAMERA_PROTOCOL` | `corby` | `corby`: CORBY CX034, RTSP/UDP MJPEG (`rtsp://<host>:7070/webcam`); `rtsp`: `LOCAL_CAMERA_RTSP_URL` ile genel RTSP |
| `WIFI_CAMERA_RECONNECT_INTERVAL_MS` | `3000` | Kamera/adaptör hazır değilken ilk yeniden deneme aralığı (katlanarak en fazla 15 sn) |
| `WIFI_CAMERA_CONNECTION_TIMEOUT_MS` | `5000` | Kameraya bağlantı denetimi zaman aşımı |
| `WIFI_CAMERA_LOW_LATENCY` | `true` | Yalnızca `corby`: RTSP girişine `-max_delay <WIFI_CAMERA_MAX_DELAY_US>` ekler (RTP yeniden sıralama tamponu) |
| `WIFI_CAMERA_MAX_DELAY_US` | `0` | `-max_delay` değeri (µs). FFmpeg varsayılanı 100000 |
| `WIFI_CAMERA_RESET_PTS` | `true` | Yalnızca `corby`: `true` → `-vf setpts=N/(PTS_FPS*TB)`; `wallclock` → `-use_wallclock_as_timestamps 1`; `false` → kamera zaman damgası. Bkz. [docs/WIFI-CAMERA.md](docs/WIFI-CAMERA.md#corby-düşük-gecikme-ayarları) |
| `WIFI_CAMERA_PTS_FPS` | `30` | `RESET_PTS=true` iken zaman damgası hızı (1–120) |
| `LOCAL_CAMERA_SOURCE`, `LOCAL_CAMERA_RTSP_URL` | `usb`, — | Eski seçim (`CAMERA_TYPE` yoksa geçerli): `rtsp` ağ denetimi olmadan doğrudan RTSP/UDP adresini okur. URL kimlik bilgileri loglanmaz |
| `CAMERA_DEVICE` | `/dev/video0` | Eski ad; `USB_CAMERA_DEVICE` önceliklidir |
| `LOCAL_CAMERA_WIDTH` / `HEIGHT` / `FPS` | `640` / `480` / `30` | Ortak kamera yayını (LOCAL ve REMOTE). `rtsp`'de giriş boyutu/kare hızı kameradandır; FPS yalnızca anahtar kare aralığı hesabında kullanılır. |
| `LOCAL_CAMERA_BITRATE` | `1500` | kbps |
| `LOCAL_CAMERA_INPUT_FORMAT` | `yuyv422` | V4L2 giriş biçimi (720p+ için genellikle `mjpeg`); yalnızca `usb` |
| `LOCAL_CAMERA_KEYFRAME_MS` | `1000` | IDR aralığı |
| `FFMPEG_PATH` | `ffmpeg` | |

## Güvenlik özeti

- Eşleştirme anahtarı ağ üzerinden hiç gönderilmez ve loglanmaz. Oturum, challenge–response (HMAC-SHA256) ile açılır; cihaz da kendini kanıtlar.
- WebRTC SDP'leri (DTLS parmak izleri dahil) bu HMAC'lere bağlıdır. Video SRTP ile, servo ve kontrol mesajları DTLS ile **şifreli ve kimliği doğrulanmış** olarak taşınır.
- **Tek oturum:** açık oturumu doğrulanmış bir istek bile kesemez.
- **Bağlama:** LOCAL'de oturum ve ICE istemci IP'sine, REMOTE'ta hub bağlantı kimliklerine bağlıdır.
- **İmza bağlamları:** LOCAL ve REMOTE ayrıdır; biri diğerinde geçmez.
- **Hız sınırı:** signaling istekleri hız sınırlıdır.
- WebRtcHub ortak Basic kimlik doğrulaması kullandığından cihaz kaydı taklidi ve hizmet engelleme riskleri vardır; HMAC bunları tamamen çözmez (bkz. [REMOTE-PROTOCOL.md §10](docs/REMOTE-PROTOCOL.md)).

> ⚠️ `.env` git'te izleniyor ve hub parolasını (`SIGNALR_PASSWORD`) içeriyor. Repodan çıkarılmak istenirse (`git rm --cached .env`), Pi'de `git pull` yapmadan **önce** `.env` yedeklenmelidir. Parola git geçmişinde kaldığı için değiştirilmesi önerilir.

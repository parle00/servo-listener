# servo-listener

Rascal cihazında (Raspberry Pi 4, Ubuntu Server, PM2 adı `servo-listener`) çalışan servis. Pan/tilt servolarını donanım PWM ile sürer ve USB kamera görüntüsünü aktarır.

## Çalışma modları

| Mod | Servo kontrolü | Kamera | İnternet |
|---|---|---|---|
| **REMOTE** (varsayılan) | SignalR `ReceiveAngles` (`socket.rascal.com.tr`) | VDO.Ninja / WebRTC | Gerekli |
| **LOCAL** | UDP, `192.168.1.1:5001` (HMAC ile doğrulanmış JSON) | RTP/UDP H.264, istemciye unicast | Gerekmez |

- Açılış modu `CONNECTION_MODE` ile belirlenir (varsayılan `REMOTE`). Yeni ayarlar hiç kullanılmazsa cihaz eskisi gibi çalışır.
- İstemci, Rascal-Device Wi-Fi ağına bağlanıp yerel HTTP API ile (`http://192.168.1.1:8080`) bir oturum açar ve `LOCAL` moda geçer. Oturum kapandığında (ya da heartbeat kesildiğinde) cihaz varsayılan moda döner.
- Aynı anda **tek kaynak** servoları sürer: `LOCAL` modda SignalR hareketleri, `REMOTE` modda UDP hareketleri uygulanmaz.
- Kamera aynı anda tek yöntemle kullanılır: mod değişirken önce mevcut yayın durdurulur, kameranın serbest kaldığı kontrol edilir, sonra diğer yöntem başlatılır.
- SignalR bağlantısı yoksa (internet kesik) yerel servisler çalışmaya devam eder.

Yerel protokolün tamamı (endpoint'ler, imza biçimi, UDP paketi, SDP): **[docs/LOCAL-PROTOCOL.md](docs/LOCAL-PROTOCOL.md)**
Raspberry Pi'ye kurulum adımları: **[docs/RASPBERRY-PI-DEPLOYMENT.md](docs/RASPBERRY-PI-DEPLOYMENT.md)**

## Başlatma

```bash
npm install            # yeni bağımlılık yok; mevcut node_modules yeterli
cp .env.example .env   # yalnızca ilk kurulumda; değerleri doldurun
node server.js         # ya da: pm2 start server.js --name servo-listener
```

Mevcut PM2 kurulumu aynen geçerlidir: `pm2 restart servo-listener`.

Testler (donanım gerektirmez; PWM, SignalR, FFmpeg ve VDO.Ninja sahteleriyle):

```bash
npm test
```

Yerel mod için referans istemci / test aracı:

```bash
LOCAL_PAIRING_KEY=$(cat pairing.key) node tools/local-client.js --host 192.168.1.1 info
LOCAL_PAIRING_KEY=$(cat pairing.key) node tools/local-client.js --host 192.168.1.1 sweep --seconds 10
LOCAL_PAIRING_KEY=$(cat pairing.key) node tools/local-client.js --host 192.168.1.1 camera --seconds 60
```

## Portlar

| Port | Protokol | Yön | Kullanım |
|---|---|---|---|
| 8080 | TCP (HTTP) | istemci → cihaz `192.168.1.1` | Yerel API |
| 5001 | UDP | istemci → cihaz `192.168.1.1` | Servo komutları |
| 5000 | UDP (RTP) | cihaz → **istemci** | H.264 video (istemci dinler) |
| RTP portu + 1 (5001) | UDP (RTCP) | cihaz → **istemci** | FFmpeg gönderen raporları (istemcinin portu; cihazdaki 5001 ile ilgisi yok) |
| — | — | — | REMOTE: SignalR (WSS/HTTPS) ve VDO.Ninja (WSS + WebRTC) giden bağlantılar, değişmedi |

Yerel API ve UDP dinleyicisi varsayılan olarak **yalnızca** `192.168.1.1` (AP arayüzü) üzerinde dinler. Bu adres henüz yoksa (AP açılmadan uygulama başladıysa) uygulama çökmez; `LOCAL_BIND_RETRY_MS` aralıklarla yeniden dener.

## Yapılandırma

Tüm değişkenler [.env.example](.env.example) içinde açıklamalarıyla birlikte listelenmiştir.

### Mevcut değişkenler (değişmedi)

| Değişken | Varsayılan | Açıklama |
|---|---|---|
| `SIGNALR_URL`, `SIGNALR_USERNAME`, `SIGNALR_PASSWORD` | — | SignalR hub ve Basic kimlik bilgileri. Artık eksik olmaları uygulamayı kapatmaz; yalnızca REMOTE servo kontrolü kapalı kalır. |
| `PWM_CHIP` | otomatik | sysfs `pwmchipN` |
| `SERVO_MIN_US`, `SERVO_MAX_US` | 500, 2500 | Darbe aralığı (µs) |
| `SERVO_MIN_Y` | 40 | Y alt sınırı (°) |
| `SERVO_SMOOTH_MS` | 25 | Yumuşatma zaman sabiti |
| `SERVO_KICK_X_DEG` | 0.5 | X öncü payı |
| `CAMERA_DEVICE` | `/dev/video0` | Kamera aygıtı (iki mod ortak kullanır) |
| `CAMERA_STREAM_ID`, `CAMERA_WIDTH`, `CAMERA_HEIGHT`, `CAMERA_FPS`, `CAMERA_BITRATE`, `CAMERA_INPUT_FORMAT`, `CAMERA_PASSWORD`, `CAMERA_MAX_VIEWERS`, `CAMERA_SIGNALING_URL`, `CAMERA_TURN_*` | camera.js'teki gibi | **Yalnızca VDO.Ninja** yayını |

### Yeni değişkenler

| Değişken | Varsayılan | Açıklama |
|---|---|---|
| `CONNECTION_MODE` | `REMOTE` | Açılış / varsayılan mod: `REMOTE` veya `LOCAL` |
| `LOCAL_REVERT_MODE_ON_SESSION_END` | `true` | Yerel oturum bitince varsayılan moda dön |
| `LOCAL_ENABLED` | `true` | `false`: yerel API ve UDP hiç açılmaz |
| `DEVICE_ID` | machine-id özeti | `rascal-xxxxxxxxxxxx` |
| `DEVICE_NAME` | `Rascal-Device` | |
| `LOCAL_API_HOST` | `192.168.1.1` | Yerel API dinleme adresi |
| `LOCAL_API_PORT` | `8080` | |
| `LOCAL_SERVO_UDP_HOST` | `LOCAL_API_HOST` | UDP dinleme adresi |
| `LOCAL_SERVO_UDP_PORT` | `5001` | |
| `LOCAL_VIDEO_RTP_PORT` | `5000` | İstemcinin varsayılan RTP portu |
| `CONTROL_HEARTBEAT_TIMEOUT_MS` | `3000` | Heartbeat gelmezse oturum kapanır |
| `LOCAL_UDP_MAX_PPS` | `100` | Oturum başına UDP paket/sn sınırı |
| `LOCAL_BIND_RETRY_MS` | `5000` | Adres yoksa yeniden dinleme aralığı |
| `LOCAL_PAIRING_KEY_FILE` / `LOCAL_PAIRING_KEY` | — | Eşleştirme anahtarı (≥32 bayt hex). Yoksa yerel oturum açılamaz. |
| `CAMERA_ENCODER` | `auto` | `auto` / `h264_v4l2m2m` / `libx264` / `libopenh264` (yalnızca yerel yayın) |
| `LOCAL_CAMERA_WIDTH`, `LOCAL_CAMERA_HEIGHT` | 1280, 720 | 1080p için 1920, 1080 |
| `LOCAL_CAMERA_FPS` | 30 | |
| `LOCAL_CAMERA_BITRATE` | 2500 | kbps |
| `LOCAL_CAMERA_INPUT_FORMAT` | `mjpeg` | V4L2 giriş biçimi |
| `LOCAL_CAMERA_GOP` | 0 | Anahtar kare aralığı (0 = FPS) |
| `FFMPEG_PATH` | `ffmpeg` | |

> **Neden `LOCAL_CAMERA_*`?** `CAMERA_WIDTH/HEIGHT/FPS/BITRATE` değerlerini çalışan VDO.Ninja yayını kullanıyor (örn. 640×480 @ 600 kbps). Yerel yayının 1280×720 @ 2500 kbps varsayılanı onları değiştirmesin diye ayrı değişkenler kullanıldı.

> **`auto` encoder:** FFmpeg'in encoder listesi okunur; `h264_v4l2m2m` (Pi donanım kodlayıcısı) varsa önce kısa bir deneme kodlamasıyla test edilir. Çalışmazsa (ya da yayın sırasında hata verirse) `libx264`, o da yoksa `libopenh264` kullanılır. FFmpeg kurulu değilse uygulama çalışmaya devam eder; yalnızca yerel kamera `FFMPEG_NOT_FOUND` olarak raporlanır.

## Güvenlik özeti

- Yerel kontrol için bant dışı paylaşılan bir **eşleştirme anahtarı** kullanılır. Anahtar ağ üzerinden hiç gönderilmez: oturum, challenge–response (HMAC-SHA256) ile açılır ve oturum anahtarı her iki tarafta HKDF ile türetilir. Cihaz da kendini istemciye kanıtlar.
- Tüm yazma istekleri ve UDP paketleri oturum anahtarıyla imzalanır. Tekrar oynatma koruması sıra numaralarıyla sağlanır. Oturum istemci IP'sine bağlıdır ve kamera görüntüsü yalnızca o IP'ye gönderilir.
- Kontrol trafiği şifrelenmez, kimlik doğrulanır. **RTP video şifreli değildir**; gizlilik Wi-Fi (WPA2/3) parolasına dayanır.
- Gizli anahtarlar ve parolalar loglanmaz; API yanıtlarında yer almaz.
- Mevcut SignalR kimlik doğrulaması (Basic) değiştirilmedi.

> ⚠️ `.env` dosyası şu anda git tarafından izleniyor ve SignalR parolasını içeriyor. `.gitignore`'a eklendi, ancak izlenen dosyalar bundan etkilenmez. Repodan çıkarılmak istenirse (`git rm --cached .env`), Pi'de `git pull` yapmadan **önce** `.env`'in yedeği alınmalıdır; aksi halde pull, Pi'deki `.env`'i siler. Parolanın git geçmişinde kaldığı da unutulmamalıdır (değiştirilmesi önerilir).

## Kod yapısı

```
server.js                     giriş noktası (PM2), sinyal / kapanış yönetimi
config.js                     ortam değişkenleri
camera.js                     VDO.Ninja / WebRTC yayını (alt süreç) — mevcut
services/
  app.js                      bileşenleri birleştirir
  servo.service.js            donanım PWM + merkezi hareket fonksiyonu (applyAngles)
  signalr.service.js          SignalR istemcisi (REMOTE)
  udp-servo.service.js        UDP dinleyicisi (LOCAL)
  session.service.js          eşleştirme, oturum, heartbeat, imza doğrulama
  connection.service.js       mod geçişi ve kamera kaynağı yönetimi
  camera.service.js           yerel RTP/H.264 yayını (FFmpeg)
  remote-camera.service.js    camera.js alt sürecinin başlat/durdur sarmalayıcısı
  device-resource.js          /dev/video0'ı tutan süreçleri bulur (sonlandırmaz)
  local-api.service.js        yerel HTTP API
  protocol.js                 imza / anahtar türetme biçimleri
tools/local-client.js         referans istemci ve test aracı
test/                         node:test testleri
```

Bağımlılıklar değişmedi; yeni modüller yalnızca Node.js yerleşik modüllerini (`node:http`, `node:dgram`, `node:crypto`, `node:child_process`) kullanır. Testler `node:test` ile çalışır.

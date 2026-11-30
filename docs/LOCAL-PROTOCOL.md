# Rascal Yerel (LOCAL) Bağlantı Protokolü — v1

Bu doküman, mobil uygulamanın Rascal cihazına **doğrudan** (Rascal-Device Wi-Fi ağı üzerinden, internet ve merkezi sunucu olmadan) bağlanması için gereken her şeyi tanımlar.

Çalışan bir referans istemci: [`tools/local-client.js`](../tools/local-client.js). Kriptografik mesaj biçimlerinin tek kaynağı: [`services/protocol.js`](../services/protocol.js). Bu doküman ile kod çelişirse kod geçerlidir.

---

## 1. Genel bakış

| Bileşen | Adres (varsayılan) | Taşıma |
|---|---|---|
| Yerel HTTP API | `http://192.168.1.1:8080` | TCP / HTTP 1.1, JSON |
| Servo kontrolü | `192.168.1.1:5001` | UDP, JSON + HMAC |
| Kamera görüntüsü | Cihaz → **istemci** `:5000` | RTP/UDP, H.264, unicast |

Cihazın iki çalışma modu vardır:

| Mod | Servo kaynağı | Kamera |
|---|---|---|
| `REMOTE` (varsayılan) | SignalR (`ReceiveAngles`) | VDO.Ninja / WebRTC |
| `LOCAL` | UDP (bu doküman) | RTP/H.264 (bu doküman) |

- Aynı anda **yalnızca bir** kaynak servoları sürer. `LOCAL` modda SignalR'dan gelen hareketler, `REMOTE` modda UDP'den gelen hareketler uygulanmaz.
- İnternet bağlantısının olması `LOCAL` modu engellemez; SignalR bağlı kalır ama hareketleri yok sayılır.
- Aynı anda **tek** aktif yerel kontrol oturumu olabilir.

### Tipik akış

```
1. GET  /api/device/info                 cihazı tanı (deviceId gerekli)
2. POST /api/session/challenge           tek kullanımlık challenge al
3. POST /api/session/start               HMAC kanıtı ile oturum aç, sessionKey'i yerelde türet
4. PUT  /api/connection/mode {LOCAL}     (imzalı) LOCAL moda geç
5. POST /api/camera/start                (imzalı) RTP yayınını başlat, SDP'yi al
6. UDP  move paketleri (~50 Hz)          servo kontrolü
   POST /api/session/heartbeat (~1 Hz)   ya da UDP "hb" paketi
7. POST /api/camera/stop                 (imzalı)
8. POST /api/session/stop                (imzalı) → cihaz varsayılan moda (REMOTE) döner
```

---

## 2. Güvenlik modeli

### 2.1 Eşleştirme anahtarı (pairing key)

- Cihaz ile istemci, **32 baytlık** (64 hex karakter) ortak bir gizli anahtarı bilir: `pairingKey`.
- Bu anahtar **ağ üzerinden hiçbir zaman gönderilmez** — ne HTTP'de, ne UDP'de. Bu sayede şifresiz HTTP kullanılmasına rağmen anahtar dinlenerek ele geçirilemez.
- Cihazda `LOCAL_PAIRING_KEY_FILE` (önerilen) veya `LOCAL_PAIRING_KEY` ile tanımlanır. Tanımlı değilse yerel oturum açılamaz (`503 PAIRING_NOT_CONFIGURED`).
- Mobil uygulamaya **bant dışı** ve güvenli bir kanalla iletilmelidir. Örnekler:
  - Rascal backend'inin HTTPS üzerinden, cihaza yetkili kullanıcıya vermesi,
  - Cihaz üzerindeki / kutusundaki QR kod (fiziksel erişim = yetki).

  Hangi yöntemin kullanılacağı bu projenin kapsamı dışındadır; cihaz yalnızca anahtarın kendisini bekler.

### 2.2 Oturum açma (challenge–response, karşılıklı doğrulama)

1. İstemci `POST /api/session/challenge` ile `challengeId` (16 bayt) ve `serverNonce` (32 bayt) alır. Challenge **30 sn** geçerlidir, **tek kullanımlıktır** ve isteği yapan **IP adresine bağlıdır**.
2. İstemci rastgele `clientNonce` (16–64 bayt) üretir ve kanıtı hesaplar:

   ```
   proof = hex( HMAC-SHA256( pairingKey,
             "rascal-local-v1|start|" + deviceId + "|" + challengeId + "|" +
             serverNonce + "|" + clientNonce + "|" + clientId ) )
   ```
3. `POST /api/session/start` → cihaz kanıtı doğrular, oturumu açar ve `sessionId` ile `serverProof` döner.
4. İstemci **cihazı doğrular** (yanlış cihaza / sahte AP'ye bağlanmamak için):

   ```
   serverProof == hex( HMAC-SHA256( pairingKey,
             "rascal-local-v1|start-ok|" + deviceId + "|" + sessionId + "|" +
             serverNonce + "|" + clientNonce ) )
   ```
   Eşleşmezse istemci bağlantıyı bırakmalıdır.
5. Her iki taraf **oturum anahtarını** ayrı ayrı türetir (anahtar ağda dolaşmaz):

   ```
   sessionKey = HKDF-SHA256(
       ikm  = pairingKey                                   (32 bayt, ham)
       salt = bytes_from_hex(serverNonce + clientNonce)    (hex birleştirilip çözülür)
       info = utf8("rascal-local-v1|session|" + sessionId)
       L    = 32 )
   ```

Kurallar:

- Tüm hex değerler **küçük harf** olmalıdır.
- `clientId`: `[A-Za-z0-9._-]`, 1–64 karakter (örn. uygulama kurulum kimliği). Loglarda görünür, gizli değildir.
- `deviceId`, `GET /api/device/info` yanıtındaki değerdir.
- HMAC anahtarı her zaman **ham bayttır** (hex metni değil).

### 2.3 Oturum kuralları

- Oturum, `session/start` isteğini yapan **IP adresine bağlıdır**. İmzalı HTTP istekleri ve UDP paketleri yalnızca bu IP'den kabul edilir.
- Kamera görüntüsü **yalnızca bu IP'ye** gönderilir; istemci başka bir hedef IP belirtemez.
- Heartbeat süresi `heartbeatTimeoutMs` (varsayılan **3000 ms**). Bu süre içinde hiçbir geçerli imzalı HTTP isteği veya UDP paketi gelmezse oturum kapanır.
- Oturum kapandığında (stop veya zaman aşımı):
  - Servolar **son pozisyonlarında kalır** (PWM kapanmaz).
  - Yerel kamera yayını durur.
  - Cihaz varsayılan moda (`CONNECTION_MODE`, normalde `REMOTE`) döner (`LOCAL_REVERT_MODE_ON_SESSION_END=true`).
  - Oturum anahtarı silinir; o oturumla imzalanmış hiçbir mesaj artık kabul edilmez.
- Bir oturum açıkken ikinci oturum `409 SESSION_BUSY` alır. Uygulama çöküp yeniden açılırsa, eski oturum heartbeat süresi (≤3 sn) dolunca kendiliğinden kapanır; sonra yeniden denenmelidir.

### 2.4 İmzalı HTTP istekleri

Oturum gerektiren her istekte üç başlık gönderilir:

| Başlık | Değer |
|---|---|
| `X-Rascal-Session` | `sessionId` |
| `X-Rascal-Seq` | Ondalık tam sayı, 1'den başlar, her istekte artar |
| `X-Rascal-Signature` | Aşağıdaki HMAC (64 hex) |

```
signature = hex( HMAC-SHA256( sessionKey,
              "rascal-local-v1|http|" + sessionId + "|" + seq + "|" +
              METHOD + "|" + path + "|" + hex(SHA-256(gövde_baytları)) ) )
```

- `METHOD` büyük harf (`POST`, `PUT`, `GET`).
- `path` sorgu dizesi olmadan yol (örn. `/api/camera/start`).
- Gövde yoksa SHA-256 boş dizinin özetidir: `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.
- İmza **gönderilen ham gövde baytları** üzerinden hesaplanır (JSON'u yeniden serileştirmeyin).
- HTTP `seq` sayacı UDP `seq` sayacından **ayrıdır**.
- Tekrar koruması: her `seq` yalnızca **bir kez** kabul edilir. Eşzamanlı istekler (örn. heartbeat ile başka bir istek) sıra dışı ulaşabildiği için en yüksek `seq`'in **32 gerisine** kadar olan ve daha önce görülmemiş değerler kabul edilir; daha eskiler `401 REPLAY` alır.

### 2.5 Sınırlar

| Sınır | Değer |
|---|---|
| HTTP gövdesi | en fazla 4096 bayt (`413`) |
| HTTP istek hızı | IP başına ~20 istek/sn (anlık 40) (`429`) |
| `challenge` + `session/start` | IP başına dakikada ~10 (anlık 10) (`429`) |
| UDP paket boyutu | en fazla 512 bayt |
| UDP paket hızı | oturum başına `LOCAL_UDP_MAX_PPS` (varsayılan 100/sn); fazlası sessizce düşürülür |

### 2.6 Şifreleme hakkında önemli not

- HTTP ve UDP kontrol trafiği **şifrelenmez, kimlik doğrulanır** (HMAC). Bir dinleyici açıları ve oturum kimliğini görebilir; ancak geçerli imza üretemez, paketleri tekrar oynatamaz veya değiştiremez.
- **RTP/UDP video akışı varsayılan olarak ŞİFRELİ DEĞİLDİR** (düz RTP, SRTP değil). Aynı Wi-Fi ağındaki ve ağ trafiğini dinleyebilen biri görüntüyü izleyebilir. Ağ güvenliği Rascal-Device Wi-Fi parolasına (WPA2/WPA3) dayanır.

---

## 3. HTTP API

Tüm yanıtlar `application/json; charset=utf-8` (SDP hariç) ve `Cache-Control: no-store` döner.

### 3.1 Hata biçimi

```json
{
  "error": {
    "code": "SESSION_BUSY",
    "message": "Başka bir aktif kontrol oturumu var.",
    "details": { }
  }
}
```

`details` yalnızca bazı hatalarda vardır. `message` Türkçedir ve kullanıcıya gösterilmek için değil, hata ayıklama içindir; istemci `code` alanına göre davranmalıdır.

| HTTP | `code` | Anlamı |
|---|---|---|
| 400 | `BAD_REQUEST` | Eksik / geçersiz alan |
| 400 | `BAD_JSON` | Gövde geçerli JSON değil |
| 401 | `UNAUTHORIZED` | İmza başlıkları eksik veya imza hatalı |
| 401 | `SESSION_INVALID` | Oturum yok, kapanmış ya da başka IP'ye ait |
| 401 | `REPLAY` | `X-Rascal-Seq` tekrar edilmiş / çok eski |
| 401 | `CHALLENGE_INVALID` | Challenge yok, süresi dolmuş, kullanılmış ya da başka IP'ye ait |
| 401 | `AUTH_FAILED` | Kanıt (`proof`) hatalı — yanlış eşleştirme anahtarı |
| 404 | `NOT_FOUND` | Bilinmeyen yol |
| 405 | `METHOD_NOT_ALLOWED` | Yol var, metot desteklenmiyor |
| 409 | `SESSION_BUSY` | Başka bir aktif oturum var |
| 409 | `MODE_NOT_LOCAL` | İşlem yalnızca LOCAL modda yapılabilir |
| 409 | `CAMERA_BUSY` | Kamera başka bir süreç tarafından kullanılıyor (`details.holders`) |
| 413 | `PAYLOAD_TOO_LARGE` | Gövde > 4096 bayt |
| 422 | `ENCODER_NOT_AVAILABLE` | İstenen encoder bu cihazda yok |
| 429 | `RATE_LIMITED` | Çok fazla istek |
| 500 | `START_FAILED` | FFmpeg başlatılamadı (`details.stderr`) |
| 500 | `INTERNAL` | Beklenmeyen hata |
| 503 | `PAIRING_NOT_CONFIGURED` | Cihazda eşleştirme anahtarı tanımlı değil |
| 503 | `FFMPEG_NOT_FOUND` | Cihazda FFmpeg kurulu değil |
| 503 | `NO_H264_ENCODER` | Kullanılabilir H.264 encoder yok |
| 503 | `CAMERA_NOT_FOUND` | Kamera aygıtı (`/dev/video0`) yok |
| 503 | `SHUTTING_DOWN` | Uygulama kapanıyor |
| 504 | `START_TIMEOUT` | Kameradan zamanında görüntü alınamadı |

### 3.2 Endpoint özeti

| Metot | Yol | Kimlik doğrulama |
|---|---|---|
| GET | `/api/device/info` | — |
| GET | `/api/device/health` | — |
| POST | `/api/session/challenge` | — |
| POST | `/api/session/start` | HMAC kanıtı (gövdede) |
| POST | `/api/session/heartbeat` | İmzalı |
| POST | `/api/session/stop` | İmzalı |
| GET | `/api/connection/mode` | — |
| PUT | `/api/connection/mode` | İmzalı |
| POST | `/api/camera/start` | İmzalı |
| POST | `/api/camera/stop` | İmzalı |
| GET | `/api/camera/status` | — |
| PUT | `/api/camera/settings` | İmzalı |
| GET | `/api/camera/sdp` | İmzalı |
| GET | `/api/servo/status` | — |

Kimlik doğrulama gerektirmeyen uçlar yalnızca okuma yapar ve gizli bilgi içermez.

### 3.3 `GET /api/device/info`

```json
{
  "deviceId": "rascal-3f9c2a1b7d10",
  "deviceName": "Rascal-Device",
  "firmwareVersion": "1.0.0",
  "protocol": { "id": "rascal-local-v1", "version": 1 },
  "connectionMode": "REMOTE",
  "defaultConnectionMode": "REMOTE",
  "signalr": { "configured": true, "state": "Connected", "connected": true },
  "localUdp": {
    "listening": true, "host": "192.168.1.1", "port": 5001, "error": null,
    "maxPacketsPerSec": 100,
    "stats": { "received": 0, "applied": 0, "heartbeats": 0, "rejected": {} }
  },
  "localApi": { "listening": true, "host": "192.168.1.1", "port": 8080, "error": null },
  "camera": {
    "activeTransport": "WEBRTC_VDO_NINJA",
    "local": { "transport": "RTP_H264_UDP", "state": "idle", "streaming": false, "...": "..." },
    "remote": { "transport": "WEBRTC_VDO_NINJA", "enabled": true, "workerRunning": true, "startedAt": "..." },
    "lastRelease": null
  },
  "session": { "pairingConfigured": true, "active": false, "heartbeatTimeoutMs": 3000, "endedSessions": 0 },
  "ports": { "http": 8080, "servoUdp": 5001, "videoRtp": 5000 },
  "supportedModes": ["REMOTE", "LOCAL"],
  "supportedTransports": {
    "REMOTE": { "servo": "SIGNALR", "video": "WEBRTC_VDO_NINJA" },
    "LOCAL":  { "servo": "UDP_JSON_HMAC", "video": "RTP_H264_UDP" }
  }
}
```

`camera.activeTransport`: `WEBRTC_VDO_NINJA` | `RTP_H264_UDP` | `NONE`.

### 3.4 `GET /api/device/health`

```json
{
  "status": "ok",
  "uptimeSec": 3605,
  "connectionMode": "LOCAL",
  "servo": { "ready": true, "activeSource": "udp" },
  "signalr": { "configured": true, "state": "Disconnected", "connected": false },
  "localApi": { "listening": true, "host": "192.168.1.1", "port": 8080, "error": null },
  "localUdp": { "listening": true, "error": null },
  "ffmpeg": { "available": true, "version": "ffmpeg version 6.1.1-...", "h264Encoders": ["h264_v4l2m2m", "libx264"], "error": null },
  "pairingConfigured": true
}
```

`status`: `ok` | `degraded` (servo hazır değil). `ffmpeg.available=false` ise `error` = `FFMPEG_NOT_FOUND`; bu durumda servo kontrolü çalışır, yalnızca yerel kamera kullanılamaz.

### 3.5 `POST /api/session/challenge`

İstek gövdesi: boş. Yanıt:

```json
{
  "challengeId": "9f0c1d2e3b4a59687766554433221100",
  "serverNonce": "c0ffee...(64 hex)...",
  "deviceId": "rascal-3f9c2a1b7d10",
  "expiresInMs": 30000
}
```

### 3.6 `POST /api/session/start`

İstek:

```json
{
  "challengeId": "9f0c1d2e3b4a59687766554433221100",
  "clientNonce": "5a7d...(32-128 hex)...",
  "clientId": "android-7f3a",
  "proof": "e1b2...(64 hex)..."
}
```

Yanıt:

```json
{
  "sessionId": "4b1e0c3d2a9f88776655443322110000",
  "clientIp": "192.168.1.23",
  "heartbeatTimeoutMs": 3000,
  "serverProof": "77aa...(64 hex)...",
  "udp": { "port": 5001 },
  "video": { "defaultPort": 5000 },
  "mode": "REMOTE"
}
```

Hatalar: `400 BAD_REQUEST`, `401 CHALLENGE_INVALID`, `401 AUTH_FAILED`, `409 SESSION_BUSY`, `429`, `503 PAIRING_NOT_CONFIGURED`.

### 3.7 `POST /api/session/heartbeat` (imzalı)

Gövde: boş. Önerilen aralık: `heartbeatTimeoutMs / 3` (≈1 sn). Servo paketleri sürekli gidiyorsa onlar da oturumu canlı tutar; yine de 1 Hz heartbeat önerilir.

```json
{ "ok": true, "heartbeatTimeoutMs": 3000, "mode": "LOCAL" }
```

### 3.8 `POST /api/session/stop` (imzalı)

Gövde: boş. `{ "ok": true }`. Oturum kapanır (bkz. 2.3).

### 3.9 `GET /api/connection/mode`

```json
{ "mode": "REMOTE", "defaultMode": "REMOTE", "servoSource": "signalr", "changedAt": "2026-11-30T10:00:00.000Z" }
```

### 3.10 `PUT /api/connection/mode` (imzalı)

İstek: `{ "mode": "LOCAL" }` veya `{ "mode": "REMOTE" }`

Yanıt:

```json
{
  "mode": "LOCAL",
  "defaultMode": "REMOTE",
  "servoSource": "udp",
  "changedAt": "2026-11-30T10:00:01.000Z",
  "changed": true,
  "camera": {
    "activeTransport": "NONE",
    "local": { "state": "idle", "streaming": false, "...": "..." },
    "remote": { "enabled": false, "...": "..." },
    "lastRelease": { "released": true, "verified": true, "holders": [] }
  }
}
```

Geçiş sırası (cihaz tarafında, sıralı ve tek seferde bir geçiş):

- **REMOTE → LOCAL**: servo kaynağı hemen UDP olur → VDO.Ninja yayını (alt süreç ve FFmpeg'i) durdurulur → kameranın serbest kaldığı kontrol edilir. Yerel kamera kendiliğinden başlamaz; `POST /api/camera/start` gerekir.
- **LOCAL → REMOTE**: servo kaynağı hemen SignalR olur → yerel FFmpeg durdurulur → serbest kontrolü → VDO.Ninja yayını yeniden başlatılır.

`lastRelease.released`: `true` (serbest), `false` (hâlâ başka bir süreçte — `holders` listesi; bu süreçler **sonlandırılmaz**), `null` (bu platformda doğrulanamadı). Geçiş birkaç saniye sürebilir; istemci zaman aşımını en az **10 sn** tutmalıdır.

### 3.11 `POST /api/camera/start` (imzalı, yalnızca LOCAL)

İstek (tümü isteğe bağlı):

```json
{ "port": 5000 }
```

- `port`: istemcinin RTP dinlediği UDP portu (1024–65535, varsayılan 5000). Çift sayı önerilir; RTCP `port+1`'e gider.
- Hedef IP **her zaman** oturumun IP'sidir. Gövdedeki başka alanlar (ör. `host`) yok sayılır.

Yanıt (yayın kameradan ilk kare alınıp gönderilmeye başladığında döner; birkaç saniye sürebilir):

```json
{
  "camera": {
    "transport": "RTP_H264_UDP",
    "state": "running",
    "streaming": true,
    "target": { "host": "192.168.1.23", "port": 5000 },
    "encoder": "libx264",
    "pid": 12345,
    "frames": 3,
    "uptimeMs": 812,
    "settings": { "width": 1280, "height": 720, "fps": 30, "bitrateKbps": 2500, "inputFormat": "mjpeg", "gop": 0, "encoder": "auto", "device": "/dev/video0" },
    "lastError": null
  },
  "sdp": "v=0\r\no=- ...\r\n..."
}
```

İstemci, **RTP soketini `camera/start`'tan önce açmalıdır** (ilk anahtar kareyi kaçırmamak için; kaçırılırsa bir sonraki en geç 1 sn sonra gelir).

Hatalar: `409 MODE_NOT_LOCAL`, `409 CAMERA_BUSY`, `422 ENCODER_NOT_AVAILABLE`, `500 START_FAILED`, `503 FFMPEG_NOT_FOUND`, `503 NO_H264_ENCODER`, `503 CAMERA_NOT_FOUND`, `504 START_TIMEOUT`.

Yayın çalışırken FFmpeg beklenmedik şekilde durursa ya da kameradan 5 sn kare gelmezse cihaz yayını otomatik yeniden başlatır (`state: "restarting"`).

### 3.12 `POST /api/camera/stop` (imzalı)

Gövde: boş. `{ "camera": { "state": "idle", "streaming": false, ... } }`

### 3.13 `GET /api/camera/status`

`PUT /api/connection/mode` yanıtındaki `camera` nesnesiyle aynıdır.

`camera.local.state`: `idle` | `starting` | `running` | `restarting` | `error` (`lastError` ile).

### 3.14 `PUT /api/camera/settings` (imzalı)

Çalışma zamanı ayarları (cihaz yeniden başlayınca `.env` değerlerine döner). Yayın açıksa yeni ayarlarla yeniden başlatılır.

```json
{ "resolution": "1080p", "fps": 30, "bitrateKbps": 4000, "encoder": "auto" }
```

| Alan | Değerler |
|---|---|
| `resolution` | `480p` (640×480), `720p` (1280×720), `1080p` (1920×1080) |
| `width` / `height` | 160–1920 / 120–1080, çift sayı |
| `fps` | 1–60 |
| `bitrateKbps` | 100–20000 |
| `encoder` | `auto`, `h264_v4l2m2m`, `libx264`, `libopenh264` |
| `gop` | 0–600 kare (0 = FPS, yani 1 sn'de bir anahtar kare) |
| `inputFormat` | ör. `mjpeg`, `yuyv422`, `auto` |

Kamera aygıt yolu API ile değiştirilemez. Kameranın desteklemediği bir çözünürlük/FPS seçilirse `camera/start` `500 START_FAILED` veya `504 START_TIMEOUT` döner.

Yanıt: `{ "camera": { ...status... } }`

### 3.15 `GET /api/camera/sdp` (imzalı)

`Content-Type: application/sdp`. Oturumun IP'si ve son `camera/start` portu için SDP (bkz. bölüm 5).

### 3.16 `GET /api/servo/status`

```json
{
  "ready": true,
  "activeSource": "udp",
  "target": { "x": 90, "y": 110 },
  "current": { "x": 90, "y": 110 },
  "moving": false,
  "lastCommand": { "source": "udp", "ageMs": 120 },
  "limits": { "min": 0, "max": 180, "minY": 40, "invertX": true },
  "stats": { "applied": 1520, "unchanged": 40, "invalid": 0, "inactiveSource": { "signalr": 3 } },
  "mode": "LOCAL"
}
```

`target` / `current` **servoya giden** açılardır: X ters çevrilmiş (`180 - x`), Y'ye alt sınır (`SERVO_MIN_Y`, varsayılan 40) uygulanmıştır. Yani istemcinin gönderdiği `x=30` burada `150` görünür.

---

## 4. UDP servo protokolü

Hedef: `192.168.1.1:5001` (`session/start` yanıtındaki `udp.port`). Kaynak IP oturumun IP'si olmalıdır; kaynak port serbesttir.

### 4.1 Hareket paketi

Tek UDP datagramında UTF-8 JSON (en fazla 512 bayt):

```json
{"v":1,"t":"move","sid":"4b1e0c3d2a9f88776655443322110000","seq":42,"x":90,"y":110,"mac":"<64 hex>"}
```

| Alan | Tür | Açıklama |
|---|---|---|
| `v` | int | Protokol sürümü, `1` |
| `t` | string | `"move"` (atlanırsa `move` kabul edilir) |
| `sid` | string | `sessionId` (32 küçük harf hex) |
| `seq` | int | UDP sıra numarası, 1'den başlar, **her pakette kesin artar** (en fazla 2^53−1) |
| `x` | int | 0–180, SignalR ile aynı anlam (cihaz X'i ters çevirir) |
| `y` | int | 0–180 (cihaz `SERVO_MIN_Y` altını kırpar) |
| `mac` | string | 64 küçük harf hex |

```
mac = hex( HMAC-SHA256( sessionKey,
        "rascal-local-v1|udp|move|" + sid + "|" + seq + "|" + x + "|" + y ) )
```

`x`, `y`, `seq` ondalık tam sayı olarak (baştaki sıfır olmadan) yazılır. Bu yüzden açılar **tam sayı** olmalıdır (mevcut SignalR sözleşmesiyle aynı). Başka alan eklenirse paket reddedilir.

### 4.2 Heartbeat paketi

```json
{"v":1,"t":"hb","sid":"4b1e...","seq":43,"mac":"<64 hex>"}
```

```
mac = hex( HMAC-SHA256( sessionKey, "rascal-local-v1|udp|hb|" + sid + "|" + seq ) )
```

`hb` paketi `move` ile **aynı** `seq` sayacını kullanır. Servo hareket etmez, yalnızca oturum canlı tutulur.

### 4.3 Cihazın davranışı

- **Latest-value-wins**: her geçerli paket hedef açıyı hemen günceller; kuyruk yoktur. Servo yeni hedefe kısa bir yumuşatmayla (`SERVO_SMOOTH_MS`, ~25 ms) gider.
- `seq` ≤ son kabul edilen `seq` olan paketler (tekrar veya sırası geçmiş) **uygulanmaz**.
- Cihaz **hiçbir yanıt / ACK göndermez**. Kaybolan paket yeniden gönderilmemelidir; bir sonraki paket onun yerini alır.
- Geçersiz paketler sessizce düşürülür ve sayılır (`GET /api/device/info` → `localUdp.stats.rejected`). Sebep kodları: `TOO_LARGE`, `EMPTY`, `BAD_JSON`, `BAD_FORMAT`, `BAD_VERSION`, `BAD_SEQ`, `MISSING_ANGLE`, `BAD_ANGLE`, `MODE_NOT_LOCAL`, `NO_SESSION`, `WRONG_SOURCE`, `SESSION_INVALID`, `REPLAY`, `BAD_MAC`, `RATE_LIMITED`, `INACTIVE_SOURCE`.
- `REMOTE` moddayken UDP hareketleri uygulanmaz (`MODE_NOT_LOCAL`).

### 4.4 İstemci önerileri

- Kontrol hızı: **en fazla 50 Hz** (20 ms). Açı değişmiyorsa paket göndermeye gerek yoktur; 1 Hz heartbeat yeterlidir.
- Bağlantı koparsa servolar son pozisyonda kalır. Yeniden bağlanınca yeni oturum açılır, `seq` sayaçları sıfırdan başlar.

---

## 5. Video: RTP / H.264

| Özellik | Değer |
|---|---|
| Codec | H.264, Constrained Baseline (yazılım encoder'ı), B-frame yok |
| RTP | RFC 6184, `packetization-mode=1` (tek NAL, STAP-A, FU-A) |
| Payload type | 96 (dinamik), saat hızı 90 000 Hz |
| Paket boyutu | ≤ 1200 bayt RTP yükü (Wi-Fi'de IP parçalanması olmaz) |
| Anahtar kare | Varsayılan her 1 sn (`gop` = FPS) |
| SPS/PPS | **Her anahtar karede bant içi** tekrarlanır (STAP-A içinde) |
| Ses | Yok |
| RTCP | FFmpeg gönderen raporları `port+1`'e gönderir; istemcinin RTCP göndermesi gerekmez |
| Şifreleme | **Yok** (bkz. 2.6) |
| Varsayılan | 1280×720 @ 30 fps, 2500 kbps |

### 5.1 SDP örneği

```
v=0
o=- 1764496800000 1 IN IP4 192.168.1.1
s=Rascal Local Camera
c=IN IP4 192.168.1.23
t=0 0
m=video 5000 RTP/AVP 96
a=rtpmap:96 H264/90000
a=fmtp:96 packetization-mode=1;profile-level-id=42e01f
a=framerate:30
```

- `c=` istemcinin IP adresidir (akışın gittiği adres); `m=` istemcinin dinlediği porttur.
- `profile-level-id`: `42e0` (Constrained Baseline) + seviye: 720p30 → `1f` (3.1), 1080p30 → `28` (4.0).
- Donanım encoder'ı (`h264_v4l2m2m`) kullanılıyorsa profil önceden bilinemediği için `profile-level-id` **verilmez**; çözücü bant içi SPS'ten okur. İstemci bu parametreye bağımlı olmamalıdır.
- `sprop-parameter-sets` verilmez; SPS/PPS bant içi gelir.

### 5.2 İstemci tarafı çözme

- Android: RTP'yi kendiniz ayrıştırıp (RFC 6184 depaketleme) `MediaCodec` (`video/avc`) ile çözebilir, ya da SDP'yi destekleyen bir oynatıcı (ör. libVLC, FFmpeg tabanlı) kullanabilirsiniz.
- iOS: RTP depaketleme + `VideoToolbox` (`VTDecompressionSession`), SPS/PPS'ten `CMVideoFormatDescription` oluşturulur.
- Masaüstü test: `ffplay -protocol_whitelist file,udp,rtp -fflags nobuffer -flags low_delay -i rascal.sdp`
- Düşük gecikme için oynatıcıda jitter buffer'ı küçük tutun (≤ 50–100 ms).
- İstemci cihazının güvenlik duvarı gelen UDP 5000'e izin vermelidir.

---

## 6. Bağlantı modu seçimi (istemci mantığı)

1. Telefon Rascal-Device Wi-Fi'sine bağlıysa `GET http://192.168.1.1:8080/api/device/info` dene (zaman aşımı ~1,5 sn).
2. Yanıt gelirse ve kullanıcı yerel kontrolü seçtiyse: oturum aç → `PUT /api/connection/mode {"mode":"LOCAL"}` → kamera başlat → UDP.
3. Yerel API'ye ulaşılamıyorsa REMOTE akışını (SignalR + VDO.Ninja) kullan.
4. Yerel kullanımdan çıkarken `POST /api/session/stop` gönder. Cihaz kendiliğinden `REMOTE`'a döner; uzak kullanıcılar kontrolü geri alır.

Not: Android, internet erişimi olmayan bir Wi-Fi'ye bağlıyken trafiği mobil veriye yönlendirebilir. Yerel isteklerin Wi-Fi ağı üzerinden gitmesi için soketler Wi-Fi `Network` nesnesine bağlanmalıdır (`ConnectivityManager.bindProcessToNetwork` / `Network.bindSocket`). iOS'ta yerel ağ izni (`NSLocalNetworkUsageDescription`) gerekir.

---

## 7. Uçtan uca örnek (sözde kod)

```
info   = GET  /api/device/info
ch     = POST /api/session/challenge
cn     = random_hex(16)
proof  = HMAC(pairingKey, "rascal-local-v1|start|" + info.deviceId + "|" + ch.challengeId + "|" + ch.serverNonce + "|" + cn + "|" + clientId)
s      = POST /api/session/start {challengeId, clientNonce: cn, clientId, proof}
assert s.serverProof == HMAC(pairingKey, "rascal-local-v1|start-ok|" + info.deviceId + "|" + s.sessionId + "|" + ch.serverNonce + "|" + cn)
key    = HKDF_SHA256(pairingKey, salt = hex2bytes(ch.serverNonce + cn), info = "rascal-local-v1|session|" + s.sessionId, 32)

signed PUT  /api/connection/mode {"mode":"LOCAL"}
open UDP socket on :5000 for RTP
signed POST /api/camera/start {"port":5000}  -> sdp
every 1 s : signed POST /api/session/heartbeat
every 20 ms (if moved): UDP {"v":1,"t":"move","sid":s.sessionId,"seq":++udpSeq,"x":X,"y":Y,"mac":HMAC(key,"rascal-local-v1|udp|move|"+sid+"|"+seq+"|"+X+"|"+Y)}
signed POST /api/camera/stop
signed POST /api/session/stop
```

Tam çalışan uygulama: [`tools/local-client.js`](../tools/local-client.js) (`startSession`, `sendMove`, `request(..., {signed:true})`).

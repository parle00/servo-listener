# Rascal Yerel (LOCAL) Bağlantı Protokolü — v2

Bu doküman mobil uygulamanın (React Native) Rascal cihazına **internet olmadan**, doğrudan Wi-Fi üzerinden bağlanması için gereken her şeyi tanımlar.

v1'deki (UDP servo + ham RTP video + imzalı HTTP istekleri) protokolün yerini alır; v1 artık desteklenmez.

İnternet üzerinden aynı WebRTC bağlantısı için bkz. [REMOTE-PROTOCOL.md](REMOTE-PROTOCOL.md). Medya ve DataChannel'lar ortak; signaling (SignalR WebRtcHub) ve ICE (STUN) farklıdır. LOCAL v2 bundan etkilenmez.

## 1. Genel bakış

Yerel bağlantı **tek bir WebRTC bağlantısıdır**:

| Kanal | Taşıma | Özellik |
|---|---|---|
| Video | WebRTC video izi, H.264 (Constrained Baseline, `packetization-mode=1`) | SRTP ile şifreli; NACK, RTCP ve jitter buffer WebRTC yığınında |
| Servo | DataChannel `servo` (`ordered: false`, `maxRetransmits: 0`) | DTLS ile şifreli; kayıp/geç paket yeniden gönderilmez, en yeni komut geçerli |
| Kontrol | DataChannel `control` (güvenilir, sıralı) | Heartbeat, kamera ayarı, durum, oturumu kapatma |

Signaling (teklif/yanıt alışverişi) cihazdaki yerel HTTP API ile yapılır: `http://192.168.50.1:8080`. Adres, cihazın AP ağ geçidi adresidir (Rascal Device Manager `AP_ADDRESS`; Wi-Fi'ye bağlanan istemcide DHCP ağ geçidi).

- STUN, TURN veya harici bir signaling sunucusu **yoktur**. İnternet gerekmez.
- ICE yalnızca yerel ağdaki host adaylarıyla çalışır.

Cihaz tarafı [werift](https://github.com/shinyoshiaki/werift-webrtc) (MIT) ile çalışır. Mobil taraf için önerilen kütüphane [react-native-webrtc](https://github.com/react-native-webrtc/react-native-webrtc) (MIT). Ek bir UDP kütüphanesi gerekmez.

### Akış

```
İstemci                                   Cihaz (192.168.50.1:8080)
  | GET  /api/device/info                  -> deviceId
  | POST /api/session/challenge            -> challengeId, serverNonce
  | POST /api/session/start  {proof}       -> cihaz LOCAL durumuna geçer, kamerayı açar,
  |                                           offer SDP + serverProof döner
  |   (serverProof'u doğrula, setRemoteDescription(offer), createAnswer)
  | POST /api/session/answer {sdp, proof}  -> ok
  |=========== WebRTC (ICE + DTLS) ===========|
  |  <- video (H.264)                          |
  |  -> "servo":   {"t":"move","seq":N,"x":..,"y":..}   50 Hz
  |  -> "control": {"t":"hb"} her 1 sn
  |  -> "control": {"t":"bye"}  (çıkış)
```

## 2. Güvenlik modeli

- **Eşleştirme anahtarı:** cihazda `LOCAL_PAIRING_KEY_FILE` ile tutulan, en az 32 baytlık (64 hex karakter) bir anahtardır. Mobil uygulamaya bant dışı ve güvenli bir kanalla verilir (ör. backend üzerinden). Anahtar ağ üzerinden **hiç gönderilmez** ve hiçbir yanıtta yer almaz.
- **Karşılıklı kimlik doğrulama:** İstemci, tek kullanımlık bir challenge'a HMAC-SHA256 ile yanıt verir. Cihaz da teklifin içine kendi HMAC'ini (`serverProof`) koyar; doğru cihaza bağlanıldığı böylece kanıtlanır.
- **SDP bütünlüğü:** `serverProof` teklif SDP'sinin SHA-256 özetini, answer `proof`'u da yanıt SDP'sinin özetini kapsar. SDP'ler iki tarafın DTLS parmak izlerini içerdiği için, araya giren biri SDP'yi değiştirip WebRTC bağlantısını ele geçiremez. Bunun sonucunda:
  - Video SRTP ile, servo ve kontrol mesajları DTLS ile şifrelenir ve kimlik doğrulanır. Ayrıca bir mesaj imzası gerekmez.
  - Görüntü v1'den farklı olarak artık **şifrelidir**.
- **Oturum izolasyonu:** Aynı anda tek oturum vardır (LOCAL ya da REMOTE); ikinci istemci `409 SESSION_BUSY` alır. İnternet üzerinden gelen istekler açık LOCAL oturumunu kesemez. Challenge, oturum ve WebRTC ICE çiftleri oturumu açan **istemci IP'sine bağlıdır**. Başka bir IP ile bağlantı kurulamaz.
- **Kaba kuvvete karşı:** Challenge tek kullanımlıktır, 30 sn geçerlidir ve IP'ye bağlıdır. `challenge`, `start` ve `answer` uçları IP başına hız sınırlıdır.

### 2.1 HMAC metinleri

`HMAC = hex(HMAC-SHA256(pairingKey, metin))` ve `sha256(x) = hex(SHA-256(UTF-8(x)))`. Tüm hex değerler **küçük harflidir**. Alanlar `|` ile birleştirilir.

```
startProof  = HMAC("rascal-local-v2|start|"  + deviceId + "|" + challengeId + "|" + serverNonce + "|" + clientNonce + "|" + clientId)
serverProof = HMAC("rascal-local-v2|offer|"  + deviceId + "|" + sessionId + "|" + serverNonce + "|" + clientNonce + "|" + sha256(offerSdp))
answerProof = HMAC("rascal-local-v2|answer|" + deviceId + "|" + sessionId + "|" + serverNonce + "|" + clientNonce + "|" + sha256(answerSdp))
```

`offerSdp` ve `answerSdp`, gönderilen ve alınan `sdp` metninin **bayt bayt aynısıdır**. Hiçbir dönüştürme yapılmaz; satır sonları `\r\n` kalır.

### 2.2 Test vektörü

| Girdi | Değer |
|---|---|
| pairingKey (hex) | `00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff` |
| deviceId | `rascal-0123456789ab` |
| challengeId | `aa` × 16 |
| serverNonce | `bb` × 32 |
| clientNonce | `cc` × 16 |
| clientId | `mobile-1` |
| sessionId | `dd` × 16 |
| sdp | `"v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n"` |

| Çıktı | Değer |
|---|---|
| startProof | `cb7714ae3fe256ad3cd3d37a24c2d697e83dd323a67aec9994ae8c6f07099e95` |
| sha256(sdp) | `74572724bdaaa3de560eec1b1c2d9c74ffb5bb0c6fa3371225a62bdef2e23c2a` |
| serverProof (offer) | `4c356d99799f13dc7a265ddec0a5ae68f809b2a6629a891820d21ead9414a6e2` |
| answerProof | `2822b9076a6b31962e22e408ab47a1d8734b4e62adb3136b1beba3754398c193` |

(Bu değerler `test/protocol.test.js` ile doğrulanır.)

## 3. HTTP API

- Tüm yanıtlar `application/json` biçimindedir.
- İstek gövdesi en fazla 32 KB olabilir.
- Hata biçimi:

```json
{ "error": { "code": "AUTH_FAILED", "message": "Kimlik doğrulama başarısız." } }
```

| Endpoint | Açıklama |
|---|---|
| `GET /api/device/info` | Cihaz kimliği ve protokol (herkese açık) |
| `GET /api/device/health` | Durum, servo, WebRtcHub, oturum, kamera, FFmpeg (herkese açık; sır içermez) |
| `POST /api/session/challenge` | Tek kullanımlık challenge |
| `POST /api/session/start` | Oturumu aç, WebRTC teklifini al |
| `POST /api/session/answer` | WebRTC yanıtını gönder |

### 3.1 `GET /api/device/info`

```json
{
  "deviceId": "rascal-3f2a9c81b7d0",
  "deviceName": "Rascal-Device",
  "firmwareVersion": "1.0.0",
  "protocol": { "id": "rascal-local-v2", "version": 2 },
  "transports": {
    "LOCAL": { "servo": "WEBRTC_DATACHANNEL", "video": "WEBRTC_H264", "signaling": "HTTP" },
    "REMOTE_WEBRTC": { "servo": "WEBRTC_DATACHANNEL", "video": "WEBRTC_H264", "signaling": "SIGNALR_WEBRTC_HUB", "protocol": "rascal-remote-v1" }
  },
  "connectionMode": "REMOTE",
  "state": "IDLE",
  "pairingConfigured": true
}
```

İstemci `protocol.version === 2` değilse bağlanmamalıdır.

| `state` | `connectionMode` (değişmedi) | Anlamı |
|---|---|---|
| `IDLE` | `REMOTE` | Oturum yok, kamera kapalı; LOCAL ya da REMOTE bağlantı bekleniyor |
| `LOCAL` | `LOCAL` | Yerel oturum açık |
| `REMOTE` | `REMOTE_WEBRTC` | İnternet üzerinden WebRTC oturumu açık |

`connectionMode` değerleri geriye uyumluluk için korunmuştur. Yeni istemciler `state` alanını kullanmalıdır.

### 3.2 `POST /api/session/challenge`

Gövde boştur.

```json
{ "challengeId": "<32 hex>", "serverNonce": "<64 hex>", "deviceId": "rascal-...", "expiresInMs": 30000 }
```

### 3.3 `POST /api/session/start`

```json
{ "challengeId": "<32 hex>", "clientNonce": "<32-128 hex, rastgele>", "clientId": "mobile-1", "proof": "<startProof>" }
```

`clientId` şu karakterlerden oluşur: `[A-Za-z0-9._-]`, 1–64 karakter.

Cihaz `LOCAL` durumuna geçer, ortak kamera yayınını başlatır ve teklifi üretir. Yanıt:

```json
{
  "sessionId": "<32 hex>",
  "offer": { "type": "offer", "sdp": "v=0\r\n..." },
  "serverProof": "<64 hex>",
  "heartbeatTimeoutMs": 3000
}
```

İstemci, `setRemoteDescription` çağırmadan **önce** `serverProof`'u doğrulamalıdır. Kanıt tutmuyorsa bağlantıyı kurmamalıdır.

### 3.4 `POST /api/session/answer`

```json
{ "sessionId": "<32 hex>", "sdp": "<answer SDP>", "proof": "<answerProof>" }
```

Yanıt `{ "ok": true, "state": "connecting" }` döner. Answer her oturum için bir kez ve yalnızca oturumu açan IP'den kabul edilir.

Answer'ı göndermeden önce ICE toplamanın bitmesini bekleyin (`iceGatheringState === "complete"`). Sunucu olmadan bu yerel ağda anında tamamlanır. Böylece trickle ICE için ayrı bir uca gerek kalmaz.

### 3.5 Hata kodları

| HTTP | `code` | Anlamı |
|---|---|---|
| 400 | `BAD_REQUEST`, `BAD_JSON`, `BAD_SDP` | Eksik/geçersiz alan veya kullanılamayan SDP |
| 401 | `CHALLENGE_INVALID` | Challenge yok, süresi dolmuş, kullanılmış ya da başka IP'ye ait |
| 401 | `AUTH_FAILED` | Kanıt yanlış (yanlış anahtar ya da değiştirilmiş SDP) |
| 401 | `NO_SESSION` | Answer için oturum yok, süresi dolmuş ya da answer zaten alınmış |
| 404 / 405 | `NOT_FOUND` / `METHOD_NOT_ALLOWED` | |
| 409 | `SESSION_BUSY` | Başka bir istemci bağlı |
| 413 | `PAYLOAD_TOO_LARGE` | Gövde 32 KB'tan büyük |
| 429 | `RATE_LIMITED` | Çok fazla istek |
| 503 | `PAIRING_NOT_CONFIGURED` | Cihazda eşleştirme anahtarı yok |

## 4. WebRTC

- **Rol:** Cihaz teklif eder (offerer), istemci yanıtlar.
- **Medya:** Teklif bir `sendonly` H.264 video izi ve iki DataChannel içerir. İstemci kamera veya mikrofon göndermez.
- **ICE:** `iceServers: []`. Cihaz yalnızca AP adresinden (`192.168.50.1`) aday üretir; UDP portu rastgeledir, `LOCAL_WEBRTC_PORT_RANGE` ile sabitlenebilir.
- **Bağlantı süresi:** Testlerde signaling, ICE ve DTLS 127.0.0.1 üzerinde toplam ~0.2 sn sürdü. Pi ve Wi-Fi'de ölçülmelidir.
- **Görüntü kodlama:**
  - Kodlayıcı libx264: `ultrafast` + `zerolatency`. B-kare ve lookahead yok; kare kopyalama yok (`-fps_mode passthrough`).
  - Varsayılan ayar 640×480 @ 30 fps, 1500 kbps.
  - Her 1 sn'de bir IDR ve SPS/PPS gönderilir. Yeni bağlanan veya paket kaybeden alıcı en geç 1 sn'de toparlanır.
- **Düşük gecikme (istemci):** Görüntüyü `RTCView` ile doğrudan gösterin, ek tampon eklemeyin. Tarayıcıda `RTCRtpReceiver.jitterBufferTarget = 0` ayarlanabilir.

## 5. DataChannel mesajları

Tüm mesajlar UTF-8 JSON metindir ve en fazla 1024 bayt olabilir. Geçersiz mesajlar sessizce yok sayılır.

### 5.1 `servo` kanalı (sırasız, yeniden göndermesiz)

```json
{ "t": "move", "seq": 42, "x": 90, "y": 110 }
```

- `seq`: oturum içinde **kesin artan** tam sayıdır. Daha küçük ya da eşit `seq`'li (geç gelen) komut uygulanmaz.
- `x`, `y`: 0–180 aralığında açılar.
  - Cihaz X'i ters çevirir ve Y alt sınırını uygular (`SERVO_MIN_Y`, varsayılan 40). Yumuşatma ve donanım PWM davranışı REMOTE ile aynıdır.
- Önerilen hız 50 Hz'dir: hareket varken her 20 ms bir komut, hareket yokken gönderim gerekmez.
- `{ "t": "hb" }` mesajı da kabul edilir (yalnızca canlılık).

### 5.2 `control` kanalı (güvenilir, sıralı)

İstek `{ "id": <isteğe bağlı>, "t": ..., ... }` biçimindedir. Yanıtta aynı `id` geri döner.

| İstek | Yanıt |
|---|---|
| `{ "t": "hb" }` | yanıt yok |
| `{ "id": 1, "t": "status" }` | `{ "id": 1, "t": "status", "session": {...}, "camera": {...} }` |
| `{ "id": 2, "t": "camera", "settings": { "resolution": "720p" } }` | `{ "id": 2, "t": "camera", "camera": {...} }` |
| `{ "t": "bye" }` | oturum kapanır |
| bilinmeyen / hatalı | `{ "id": .., "t": "error", "code": "...", "message": "..." }` |

Kamera ayarları:

| Alan | Değer |
|---|---|
| `resolution` | `480p`, `720p`, `1080p` |
| `fps` | 1–60 |
| `bitrateKbps` | 100–20000 |
| `keyframeIntervalMs` | 100–10000 |

Ayar değişince kamera ~1 sn içinde yeni ayarla yeniden başlar ve video izi kesintisiz devam eder. Ayarlar cihaz yeniden başlayınca `.env` değerlerine döner. Kameranın desteklemediği bir çözünürlük seçilirse `camera.lastError` bunu bildirir.

`camera` nesnesi şu alanları içerir:

- `state`: `idle`, `starting`, `running`, `restarting` veya `error`.
- `settings`: güncel kamera ayarları.
- `stats`: `frames`, `fps`, `restarts`, `lastPacketAgoMs`.
- `lastError`: `FFMPEG_NOT_FOUND`, `CAMERA_NOT_FOUND`, `CAMERA_BUSY`, `START_FAILED`, `START_TIMEOUT` veya `STREAM_STOPPED`.

Kamera hatası oturumu **kapatmaz**; servo kontrolü çalışmaya devam eder.

## 6. Oturum yaşam döngüsü

Oturum şu durumlarda kapanır:

| Neden | Süre |
|---|---|
| İstemci `bye` gönderdi | hemen |
| WebRTC bağlantısı koptu (`failed` / `closed`) | hemen |
| İki kanalda da mesaj yok | `heartbeatTimeoutMs` (varsayılan 3 sn) |
| Answer gelmedi ya da bağlantı kurulamadı | 15 sn |

Kapanınca:

- Servolar **son konumunda kalır**; PWM kapatılmaz.
- Kamera yayını durur.
- Cihaz `IDLE` durumuna döner ve yeni bir LOCAL ya da REMOTE bağlantı bekler.

İstemci bağlantıyı yeniden kurmak için akışı baştan (challenge) tekrarlar.

## 7. React Native örneği

Gerekli paketler: `react-native-webrtc` (MIT) ve HMAC/SHA-256 için `@noble/hashes` (MIT, saf JS, native modül gerektirmez).

```ts
import { RTCPeerConnection, RTCSessionDescription } from "react-native-webrtc";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, hexToBytes, utf8ToBytes, randomBytes } from "@noble/hashes/utils";

const BASE = "http://192.168.50.1:8080";
const P = "rascal-local-v2";
const H = (key: Uint8Array, text: string) => bytesToHex(hmac(sha256, key, utf8ToBytes(text)));
const S = (text: string) => bytesToHex(sha256(utf8ToBytes(text)));

async function post(path: string, body?: object) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${data.error?.code}: ${data.error?.message}`);
  return data;
}

export async function connectLocal(pairingKeyHex: string, onStream: (s: any) => void) {
  const key = hexToBytes(pairingKeyHex);
  const { deviceId } = await (await fetch(`${BASE}/api/device/info`)).json();
  const { challengeId, serverNonce } = await post("/api/session/challenge");
  const clientNonce = bytesToHex(randomBytes(16));
  const clientId = "mobile-1";
  const proof = H(key, [P, "start", deviceId, challengeId, serverNonce, clientNonce, clientId].join("|"));
  const { sessionId, offer, serverProof } = await post("/api/session/start", { challengeId, clientNonce, clientId, proof });

  // Cihazı ve teklifi doğrula (DTLS parmak izi dahil).
  const ctx = [deviceId, sessionId, serverNonce, clientNonce];
  if (H(key, [P, "offer", ...ctx, S(offer.sdp)].join("|")) !== serverProof) throw new Error("Cihaz doğrulanamadı");

  const pc = new RTCPeerConnection({ iceServers: [] });
  const channels: Record<string, any> = {};
  pc.addEventListener("track", (e: any) => onStream(e.streams[0]));
  pc.addEventListener("datachannel", (e: any) => (channels[e.channel.label] = e.channel));

  await pc.setRemoteDescription(new RTCSessionDescription(offer));
  await pc.setLocalDescription(await pc.createAnswer());
  await new Promise<void>((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && resolve());
  });
  const sdp = pc.localDescription!.sdp;
  await post("/api/session/answer", { sessionId, sdp, proof: H(key, [P, "answer", ...ctx, S(sdp)].join("|")) });

  let seq = 0;
  const hb = setInterval(() => channels.control?.readyState === "open" && channels.control.send('{"t":"hb"}'), 1000);
  return {
    pc,
    move: (x: number, y: number) =>
      channels.servo?.readyState === "open" && channels.servo.send(JSON.stringify({ t: "move", seq: ++seq, x, y })),
    close: () => {
      clearInterval(hb);
      try { channels.control?.send('{"t":"bye"}'); } catch {}
      pc.close();
    },
  };
}
```

Görüntü `<RTCView streamURL={stream.toURL()} objectFit="cover" />` ile gösterilir.

Not: Teklifteki video izi bir `MediaStream`'e bağlı olmayabilir. `e.streams[0]` boşsa `new MediaStream([e.track])` kullanın.

Android'de cihaz adresine düz HTTP için `android:usesCleartextTraffic="true"` (ya da yalnızca `192.168.50.1` için bir network security config) gerekir. iOS'ta `NSAppTransportSecurity` → `NSAllowsLocalNetworking`, iOS 14+ için ise `NSLocalNetworkUsageDescription` gerekir.

## 8. Bağlantı modu seçimi (istemci mantığı)

1. Cihazın Wi-Fi ağına bağlıysa `GET http://192.168.50.1:8080/api/device/info` dener (zaman aşımı ~1 sn). Yanıt varsa ve `protocol.version === 2` ise yerel bağlantıyı kurar.
2. Aksi halde internet üzerinden REMOTE WebRTC bağlantısını kurar ([REMOTE-PROTOCOL.md](REMOTE-PROTOCOL.md)).
3. Oturum kapanınca cihaz `IDLE` durumuna döner; yeni bağlantı için ayrı bir istek gerekmez.

Referans uygulama: [`tools/local-client.js`](../tools/local-client.js) (Node.js + werift) ve tarayıcı izleyici [`tools/viewer.html`](../tools/viewer.html).

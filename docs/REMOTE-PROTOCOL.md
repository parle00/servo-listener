# Rascal REMOTE WebRTC Protokolü — v1 (`rascal-remote-v1`)

Bu doküman mobil uygulamanın Rascal cihazına **internet üzerinden**, VDO.Ninja olmadan, cihazın kendi WebRTC bağlantısıyla bağlanması için gereken her şeyi tanımlar.

Medya ve kontrol tarafı LOCAL v2 ile **aynıdır** ([LOCAL-PROTOCOL.md](LOCAL-PROTOCOL.md)): tek bir RTCPeerConnection, H.264 video ve `servo` / `control` DataChannel'ları. Yalnızca iki şey farklıdır:

- **Signaling:** HTTP yerine SignalR `WebRtcHub`.
- **ICE:** yerel host adayları yerine STUN (varsayılan Google) ve isteğe bağlı TURN.

> **Durum:** Bu protokol bu Mac'te birim ve entegrasyon testleriyle doğrulandı. Gerçek Raspberry Pi, gerçek hub ve farklı internet ağları üzerinde **henüz test edilmedi**.
>
> Cihazda `REMOTE_WEBRTC_ENABLED=true` olmadıkça devre dışıdır. Geçiş süresince eski REMOTE (SignalR `ReceiveAngles` + VDO.Ninja) aynen çalışır.

## 1. Genel bakış

| | Değer |
|---|---|
| Hub | `https://socket.rascal.com.tr/hubs/webrtc` (cihazda `WEBRTC_HUB_URL`) |
| Hub kimlik doğrulaması | Mevcut ortak Basic Authentication (servo hub'ı ile aynı) |
| Cihaz kimliği | `GET /api/device/info` → `deviceId` (örn. `rascal-275ecf9ccec0`); cihazda machine-id'den türetilir ya da `DEVICE_ID` |
| Görüntü | WebRTC H.264, SRTP ile şifreli; hub'dan **geçmez** |
| Servo / kontrol | DataChannel'lar (DTLS); hub'dan **geçmez** |
| ICE | Varsayılan STUN `stun:stun.l.google.com:19302`; TURN yok (isteğe bağlı) |
| SDP | Tam SDP (trickle ICE yok): adaylar teklif/yanıtın içinde |

Hub yalnızca signaling mesajlarını taşır: challenge, teklif, yanıt, kapatma ve hata.

## 2. Hub sözleşmesi (değiştirilmedi)

| Yön | Metot / olay | Açıklama |
|---|---|---|
| cihaz → hub | `RegisterDevice(deviceId)` | Cihaz bağlanınca ve her yeniden bağlanmada çağırır |
| izleyici → hub | `IsDeviceOnline(deviceId)` → `bool` | |
| izleyici → hub | `ConnectToDevice(deviceId)` → `string` | Cihazın hub bağlantı kimliği (`deviceConnectionId`). Cihaza bildirim **gitmez** |
| her iki taraf → hub | `SendSignal({ targetConnectionId, type, payload })` | |
| hub → hedef | `ReceiveSignal({ fromConnectionId, type, payload })` | `fromConnectionId` hub tarafından doldurulur |
| hub → cihaz | `ViewerDisconnected(viewerConnectionId)` | |
| hub → izleyici | `DeviceDisconnected()` | |

## 3. Bağlantı sırası

```
İzleyici (mobil)                          Hub                       Cihaz (Pi)
  | start() (Basic auth)                    |                          | RegisterDevice(deviceId)
  | IsDeviceOnline(deviceId) -> true        |                          |
  | ConnectToDevice(deviceId) -> devConnId  |                          |
  |-- SendSignal(devConnId, "challenge", {}) ----------------------->  |
  |<------------- "challenge" {challengeId, serverNonce, deviceId, deviceConnectionId} |
  |-- "start" {challengeId, clientNonce, clientId, proof} ---------->  | doğrula, REMOTE_WEBRTC
  |                                                                    | moduna geç (VDO.Ninja durur),
  |                                                                    | kamerayı aç, ICE topla (STUN)
  |<------------- "offer" {sessionId, offer, serverProof, heartbeatTimeoutMs} |
  |  serverProof'u doğrula, setRemoteDescription, createAnswer,        |
  |  ICE toplamanın bitmesini bekle                                    |
  |-- "answer" {sessionId, sdp, proof} ----------------------------->  |
  |<------------- "answer-ok" {sessionId, ok, state}                   |
  |================ WebRTC (P2P; gerekirse TURN) ======================|
  |  <- video, -> "servo" 50 Hz, -> "control" {"t":"hb"} her 1 sn      |
  |  -> "control" {"t":"bye"}                                          |
  |<------------- "session-ended" {sessionId, code, reason}            |
```

İzleyici, cihaza giden her mesajda `targetConnectionId = deviceConnectionId` kullanır. Yanıtları yalnızca `fromConnectionId === deviceConnectionId` olan mesajlardan kabul eder.

## 4. Mesaj tipleri

### 4.1 İzleyici → cihaz

| `type` | `payload` |
|---|---|
| `challenge` | `{}` |
| `start` | `{ "challengeId": "<32 hex>", "clientNonce": "<32-128 hex>", "clientId": "mobile-1", "proof": "<startProof>" }` |
| `answer` | `{ "sessionId": "<32 hex>", "sdp": "<answer SDP>", "proof": "<answerProof>" }` |
| `close` | `{ "sessionId": "<32 hex>" }`: yalnızca oturumu açan izleyici bağlantısından kabul edilir |

`clientId` şu karakterlerden oluşur: `[A-Za-z0-9._-]`, 1–64 karakter.

### 4.2 Cihaz → izleyici

| `type` | `payload` |
|---|---|
| `challenge` | `{ "challengeId", "serverNonce", "deviceId", "deviceConnectionId", "expiresInMs": 30000 }` |
| `offer` | `{ "sessionId", "offer": { "type": "offer", "sdp" }, "serverProof", "heartbeatTimeoutMs": 3000 }` |
| `answer-ok` | `{ "sessionId", "ok": true, "state": "connecting" }` |
| `closed` | `{ "sessionId", "ok": true }` |
| `session-ended` | `{ "sessionId", "code", "reason" }` (bkz. §7) |
| `error` | `{ "requestType": "start", "code": "AUTH_FAILED", "message": "..." }` |

`error.requestType`, hatanın hangi isteğe ait olduğunu gösterir.

## 5. İmza kuralları (HMAC-SHA256, eşleştirme anahtarı)

Eşleştirme anahtarı LOCAL ile aynıdır: cihazdaki `LOCAL_PAIRING_KEY_FILE`, 32 bayt. Anahtar hub üzerinden **hiç gönderilmez**.

`HMAC = hex(HMAC-SHA256(pairingKey, metin))`, `sha256(x) = hex(SHA-256(UTF-8(x)))`. Tüm hex değerler küçük harflidir; alanlar `|` ile birleştirilir.

```
ids = deviceId | deviceConnectionId | viewerConnectionId

startProof  = HMAC("rascal-remote-v1|start|"  + ids + "|" + challengeId + "|" + serverNonce + "|" + clientNonce + "|" + clientId)
serverProof = HMAC("rascal-remote-v1|offer|"  + ids + "|" + sessionId + "|" + serverNonce + "|" + clientNonce + "|" + sha256(offerSdp))
answerProof = HMAC("rascal-remote-v1|answer|" + ids + "|" + sessionId + "|" + serverNonce + "|" + clientNonce + "|" + sha256(answerSdp))
```

Alanların kaynakları:

- `deviceConnectionId`: `ConnectToDevice` dönüşü. Cihazın `challenge` yanıtındakiyle aynı olmalıdır; değilse bağlantıyı kesin.
- `viewerConnectionId`: izleyicinin kendi hub bağlantı kimliği (`connection.connectionId`).
- `offerSdp` / `answerSdp`: gönderilen ve alınan SDP metninin bayt bayt aynısı.

Kurallar:

- **Bağlam ayrımı:** önek `rascal-remote-v1`, LOCAL'deki `rascal-local-v2`'den farklıdır. Bir bağlamda üretilmiş kanıt diğerinde geçmez.
- **Bağlantı kimliklerine bağlılık:** challenge yalnızca onu isteyen izleyici bağlantısı ve o anki cihaz bağlantısı için geçerlidir. Cihaz hub'a yeniden bağlanırsa (yeni `deviceConnectionId`) bekleyen challenge'lar geçersiz olur; izleyici `ConnectToDevice` ile baştan başlar.
- **Tek kullanım ve süre:** challenge 30 sn geçerlidir ve tek kullanımlıktır (doğru ya da yanlış, bir kez denenir). Answer her oturum için bir kez kabul edilir. Böylece yakalanmış mesajlar yeniden oynatılamaz.
- **SDP bütünlüğü:** `serverProof` ve `answerProof`, iki tarafın DTLS parmak izlerini içeren SDP'leri kapsar. Hub ya da araya giren biri SDP'yi veya ICE adaylarını değiştirirse kanıt tutmaz. İzleyici `serverProof`'u **`setRemoteDescription`'dan önce** doğrulamalıdır.

### 5.1 Test vektörü

| Girdi | Değer |
|---|---|
| pairingKey | `00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff` |
| deviceId | `rascal-0123456789ab` |
| deviceConnectionId / viewerConnectionId | `devConn123` / `viewConn456` |
| challengeId / serverNonce / clientNonce | `aa`×16 / `bb`×32 / `cc`×16 |
| clientId / sessionId | `mobile-1` / `dd`×16 |
| sdp | `"v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n"` (sha256 `74572724…e23c2a`) |

| Çıktı | Değer |
|---|---|
| startProof | `03f73460bccb44e39ec9fb8a76c0c6c6f389b1aa29563a3698bcef8e1ccfa44d` |
| serverProof | `a7a7ce651327b17008c3d6e2daacea600c9622cfffac5a14d87b25c0a1aaa709` |
| answerProof | `236222a5c1a8ba7195c8b237e9d7b40ac3a917a8514c60ff2893c4b127c21d41` |

(Bu değerler `test/protocol.test.js` ile doğrulanır.)

## 6. ICE, STUN ve TURN

- **Cihaz:**
  - `REMOTE_STUN_URLS` kullanılır (varsayılan `stun:stun.l.google.com:19302`).
  - TURN yalnızca `REMOTE_TURN_URLS`, `REMOTE_TURN_USERNAME` ve `REMOTE_TURN_PASSWORD` birlikte verilirse eklenir; şu an kapalı.
  - werift'in yerleşik varsayılan STUN sorgusu kapalıdır.
  - LOCAL bağlantıda STUN/TURN hiç kullanılmaz.
- **İzleyici:** aynı STUN'u kullanmalıdır: `new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] })`. Cihaz, TURN bilgilerini hub üzerinden **göndermez**; TURN kullanılacaksa izleyici kendi yapılandırmasından alır.
- **Tam SDP:**
  - Cihaz adayları toplayıp (en fazla 5 sn) teklifi öyle gönderir.
  - İzleyici de answer'ı `iceGatheringState === "complete"` olduktan sonra gönderir. Takılmaya karşı ~5 sn üst sınır koyup o ana kadarki adaylarla göndermesi önerilir.
  - Trickle ICE mesajı yoktur.
- **Yol seçimi:** WebRTC önce doğrudan yolu dener (host/srflx/prflx → **P2P**); TURN varsa ve doğrudan yol yoksa relay kullanılır.
- **Yolun doğrulanması:**
  - Cihaz logu: `[Uzak WebRTC] WebRTC bağlantısı kuruldu (…, doğrudan (P2P): srflx <-> srflx)`.
  - Kontrol kanalı: `{"t":"status"}` yanıtındaki `session.path` = `{ local, remote, relay }`.
  - İzleyici: `getStats()` → seçilen `candidate-pair`'in yerel ve uzak `candidateType`'ı; `relay` ise TURN.
- **Zaman aşımı:** answer'dan sonra 30 sn içinde bağlantı kurulamazsa cihaz oturumu kapatır ve `session-ended` gönderir:
  - `code: "ICE_FAILED"` ya da `"ICE_TIMEOUT"`.
  - `reason`, örneğin: "ICE bağlantısı kurulamadı: STUN ile doğrudan (P2P) yol bulunamadı — iki taraftan biri simetrik NAT/CGNAT arkasında olabilir; TURN yapılandırılmamış".
- **Beklenti:** TURN olmadan, simetrik NAT ve bazı mobil operatör CGNAT'larında bağlantı kurulamayabilir. Bu durum hata koduyla açıkça bildirilir; çözümü bir TURN sunucusudur (şu an kapsam dışı).

## 7. Oturum yaşam döngüsü

DataChannel mesajları, heartbeat ve kamera ayarları LOCAL ile aynıdır ([LOCAL-PROTOCOL.md §5](LOCAL-PROTOCOL.md)).

- **Tek oturum:** LOCAL ve REMOTE ortak tek oturumdur. Biri açıkken diğerinin `start` isteği, doğru anahtarla bile olsa `SESSION_BUSY` alır; açık oturum kesilmez.
- **Kontrol kaynağı:** oturum açılınca cihaz `REMOTE_WEBRTC` moduna geçer. VDO.Ninja durur ve kamera bu bağlantıya verilir (iki yayın aynı anda açık olmaz). Servo yalnızca DataChannel'dan sürülür; eski SignalR `ReceiveAngles` komutları uygulanmaz.
- **Bitince:** servolar son konumda kalır, kamera durur, cihaz `REMOTE`'a döner (SignalR + VDO.Ninja).

`session-ended.code` değerleri:

| code | Anlamı |
|---|---|
| `CLIENT_CLOSED` | İzleyici `bye` (DataChannel) ya da `close` (hub) gönderdi |
| `HEARTBEAT_TIMEOUT` | 3 sn boyunca hiçbir kanaldan mesaj gelmedi |
| `CONNECTION_LOST` | Kurulmuş WebRTC bağlantısı koptu |
| `CONNECTION_CLOSED` | Bağlantı kapandı |
| `ICE_FAILED` / `ICE_TIMEOUT` | WebRTC yolu bulunamadı (bkz. §6) |
| `ANSWER_TIMEOUT` | Teklif sonrası 30 sn içinde answer gelmedi |
| `VIEWER_DISCONNECTED` | WebRTC kurulmadan izleyicinin hub bağlantısı koptu |
| `DEVICE_SHUTDOWN` | Cihaz uygulaması kapanıyor |

İzleyicinin hub bağlantısı, WebRTC kurulduktan **sonra** koparsa oturum sürer; P2P bağlantı hub'a bağımlı değildir. Liveness heartbeat ile izlenir.

## 8. Hata kodları (`error.code`)

| code | Anlamı |
|---|---|
| `BAD_REQUEST` | Eksik/geçersiz alan ya da payload > 24 KB |
| `UNKNOWN_TYPE` | Bilinmeyen `type` |
| `RATE_LIMITED` | İzleyici başına (~10/dk) ya da cihaz genelinde (~60/dk) istek sınırı |
| `CHALLENGE_INVALID` | Challenge yok, süresi dolmuş, kullanılmış, başka izleyiciye ya da eski cihaz bağlantısına ait |
| `AUTH_FAILED` | Kanıt yanlış (yanlış anahtar ya da değiştirilmiş SDP) |
| `NO_SESSION` | Answer/close için uygun oturum yok |
| `SESSION_BUSY` | Başka bir oturum (LOCAL ya da REMOTE) açık |
| `BAD_SDP` | Answer SDP'si kullanılamadı |
| `TRANSPORT_DISABLED` | Cihazda `REMOTE_WEBRTC_ENABLED=false` |
| `PAIRING_NOT_CONFIGURED` | Cihazda eşleştirme anahtarı yok |

## 9. Mesaj boyutları

Sunucunun varsayılan gelen mesaj sınırı 32 KB'tır; değiştirilmeden çalışacak şekilde tasarlandı:

- **Cihazın tek SDP gönderimi (`offer`):** host + srflx adaylarıyla ~2 KB (bu Mac'te gerçek Google STUN ile ölçüldü: 2078 bayt). Cihaz 30 KB'tan büyük mesaj göndermez.
- **İzleyici `answer`:** SDP en fazla 16 KB, payload en fazla 24 KB olabilir. react-native-webrtc answer'ı tipik olarak 2–6 KB'tır.

## 10. Güvenlik değerlendirmesi ve bilinen riskler

**Uygulama katmanında sağlananlar:**

- Basic Authentication cihaz erişimi için **yeterli sayılmaz**. Her istek eşleştirme anahtarıyla (HMAC) doğrulanır; anahtarı bilmeyen biri görüntü alamaz, servo komutu gönderemez ve çalışan bir oturumu kapatamaz.
- DTLS/SRTP uçtan uca korunur. Parmak izleri imzalı SDP'lerdedir, bu yüzden hub dahil kimse görüntüyü çözemez veya araya giremez.
- Kanıtlar bağlantı kimliklerine bağlıdır ve tek kullanımlıktır (replay engellenir). LOCAL ve REMOTE bağlamları ayrıdır.
- Doğrulanmamış istekler çalışan LOCAL/REMOTE oturumunu etkilemez. REMOTE challenge havuzu LOCAL'den ayrıdır; internetten gelen sel LOCAL el sıkışmasını silemez.
- Anahtar, parola ve TURN bilgileri loglanmaz ve hub mesajlarında yer almaz. TURN bilgisi cihazdan hiç gönderilmez.

**Hub'ın ortak Basic Authentication'ından kaynaklanan ve HMAC'in çözmediği riskler:**

1. **Kimlik bilgileri fiilen paylaşımlı:** Basic kullanıcı/parola tüm cihazlarda ve (muhtemelen) mobil uygulamada aynıdır. Uygulamadan çıkarılabilir; elde eden herkes hub'a cihaz ya da izleyici olarak bağlanabilir.
2. **Cihaz kaydı taklidi:** Bu bilgileri bilen biri `RegisterDevice("rascal-275ecf9ccec0")` çağırabilir. Hub'ın davranışına göre (son kayıt kazanır) izleyicilerin `ConnectToDevice` çağrısı sahte bağlantıya yönlenir.
   - Sahte cihaz geçerli bir `serverProof` üretemez; izleyici teklifi reddeder, yani görüntü ya da kontrol sızmaz.
   - Ancak gerçek cihaza ulaşılamaz (**hizmet engelleme**). Sahte cihaz ayrıca izleyiciden kendi challenge'ı için `startProof` toplayabilir; bu kanıt gerçek cihazda işe yaramaz (challenge ve bağlantı kimliğine bağlıdır), 256 bit anahtara kaba kuvvet de pratik değildir.
3. **İstek seli / hizmet engelleme:** Herhangi bir hub istemcisi cihaza sınırsız `ReceiveSignal` gönderebilir.
   - Cihaz izleyici başına ve genel istek sınırı uygular. Genel sınır aşılırsa meşru izleyiciler de geçici olarak `RATE_LIMITED` alır.
   - Challenge havuzunu doldurarak meşru challenge'ı düşürmek mümkündür; meşru izleyici yeniden dener.
   - Bunlar yalnızca sunucu tarafında çözülebilir.
4. **Meta veri:** Hub, SDP'lerdeki IP adreslerini (cihazın genel ve yerel IP'leri, izleyicinin IP'leri) görür ve loglayabilir. Teklif yalnızca geçerli `startProof` sonrasında gönderilir.
5. **`ViewerDisconnected` ve `fromConnectionId`** hub tarafından üretilir. Hub'a güvenilmediği durumda bunlar da güvenilmezdir. Etkileri sınırlıdır: yalnızca henüz kurulmamış oturumu kapatabilir.

**Sunucu tarafı öneriler** (.NET repo, bu çalışmanın kapsamı dışında):

- Cihaz başına kimlik bilgisi ya da token: `RegisterDevice` yalnızca o cihazın kimliğiyle çağrılabilmeli.
- Kullanıcı ↔ cihaz yetkilendirmesi: `ConnectToDevice` yalnızca cihazın sahibi için çalışmalı.
- Bağlantı başına `SendSignal` hız sınırı ve `MaximumReceiveMessageSize` korunması.
- Aynı `deviceId` ile ikinci kaydın reddedilmesi ya da loglanması.

## 11. React Native örneği

LOCAL örneğindeki ([LOCAL-PROTOCOL.md §7](LOCAL-PROTOCOL.md)) `H`, `S` yardımcıları ve DataChannel kodu aynen geçerlidir. Farklı olan kısım signaling:

```ts
import * as signalR from "@microsoft/signalr";
import { RTCPeerConnection, RTCSessionDescription } from "react-native-webrtc";

const P = "rascal-remote-v1";
const STUN = [{ urls: "stun:stun.l.google.com:19302" }];

export async function connectRemote(deviceId: string, pairingKeyHex: string, basic: string, onStream: (s: any) => void) {
  const key = hexToBytes(pairingKeyHex);
  const hub = new signalR.HubConnectionBuilder()
    .withUrl("https://socket.rascal.com.tr/hubs/webrtc", { headers: { Authorization: `Basic ${basic}` } })
    .build();

  let deviceConn = "";
  const waiters: ((m: any) => void)[] = [];
  hub.on("ReceiveSignal", (m: any) => m.fromConnectionId === deviceConn && waiters.forEach((w) => w(m)));
  hub.on("DeviceDisconnected", () => { /* cihaz ayrıldı */ });
  await hub.start();

  if (!(await hub.invoke("IsDeviceOnline", deviceId))) throw new Error("Cihaz çevrimdışı");
  deviceConn = await hub.invoke("ConnectToDevice", deviceId);

  const request = (type: string, payload: object, reply: string) =>
    new Promise<any>((resolve, reject) => {
      const w = (m: any) => {
        if (m.type === reply) done(resolve, m.payload);
        else if (m.type === "error" && m.payload.requestType === type) done(reject, new Error(m.payload.code));
      };
      const t = setTimeout(() => done(reject, new Error("zaman aşımı")), 20000);
      const done = (fn: any, v: any) => { clearTimeout(t); waiters.splice(waiters.indexOf(w), 1); fn(v); };
      waiters.push(w);
      hub.invoke("SendSignal", { targetConnectionId: deviceConn, type, payload });
    });

  const ch = await request("challenge", {}, "challenge");
  if (ch.deviceConnectionId !== deviceConn) throw new Error("Beklenmeyen cihaz bağlantısı");
  const ids = [deviceId, deviceConn, hub.connectionId!].join("|");
  const clientNonce = bytesToHex(randomBytes(16));
  const clientId = "mobile-1";
  const proof = H(key, `${P}|start|${ids}|${ch.challengeId}|${ch.serverNonce}|${clientNonce}|${clientId}`);
  const { sessionId, offer, serverProof } = await request("start", { challengeId: ch.challengeId, clientNonce, clientId, proof }, "offer");
  const tail = `${sessionId}|${ch.serverNonce}|${clientNonce}`;
  if (H(key, `${P}|offer|${ids}|${tail}|${S(offer.sdp)}`) !== serverProof) throw new Error("Cihaz doğrulanamadı");

  const pc = new RTCPeerConnection({ iceServers: STUN });
  // ... "track" / "datachannel" dinleyicileri LOCAL örneğiyle aynı ...
  await pc.setRemoteDescription(new RTCSessionDescription(offer));
  await pc.setLocalDescription(await pc.createAnswer());
  await waitGatheringComplete(pc, 5000); // en fazla ~5 sn
  const sdp = pc.localDescription!.sdp;
  await request("answer", { sessionId, sdp, proof: H(key, `${P}|answer|${ids}|${tail}|${S(sdp)}`) }, "answer-ok");

  hub.on("ReceiveSignal", (m: any) => {
    if (m.fromConnectionId === deviceConn && m.type === "session-ended") {
      /* m.payload.code: ICE_FAILED, HEARTBEAT_TIMEOUT, ... kullanıcıya göster */
    }
  });
  return { pc, hub, sessionId };
}
```

Bağlantı kurulduktan sonra hub bağlantısı açık tutulabilir (`session-ended` bildirimi için) ya da kapatılabilir; P2P bağlantı etkilenmez.

## 12. Bağlantı yöntemi seçimi (istemci)

1. Cihazın Wi-Fi'sindeyse ve `http://192.168.1.1:8080/api/device/info` yanıt veriyorsa: **LOCAL** (internetsiz, en düşük gecikme).
2. Değilse ve `IsDeviceOnline(deviceId)` `true` ise: **REMOTE WebRTC** (bu doküman).
3. Geçiş süresince her ikisi de başarısızsa: eski REMOTE (SignalR servo + VDO.Ninja).

Referans istemci: `node tools/local-client.js --remote --device <deviceId> camera|sweep|view|online` (bkz. [RASPBERRY-PI-DEPLOYMENT.md](RASPBERRY-PI-DEPLOYMENT.md)).

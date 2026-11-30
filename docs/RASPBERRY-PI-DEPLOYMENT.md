# Raspberry Pi Kurulum ve Test Adımları (WebRTC: LOCAL + REMOTE)

Bu adımlar Raspberry Pi 4 (Ubuntu Server, PM2 `servo-listener`) üzerinde **sizin tarafınızdan** sırayla uygulanmak üzere hazırlanmıştır. Komutlar geliştirme sırasında Pi üzerinde **çalıştırılmamıştır**.

Bu sürümde VDO.Ninja ve eski SignalR servo bağlantısı (`/hubs/servo`) kaldırıldı. Cihaz yalnızca kendi WebRTC bağlantısını kullanır:

- **LOCAL:** yerel HTTP signaling.
- **REMOTE:** SignalR `/hubs/webrtc` signaling.

Ağ yapılandırmasına (hostapd, dnsmasq, firewall, wlan0/ap0, device-manager) dokunulmaz; aşağıdaki komutlar ağ ayarlarını yalnızca **okur**.

```bash
pm2 describe servo-listener | grep -E "exec cwd|script path"
export APP_DIR=/home/<kullanıcı>/servo-listener      # yukarıdaki çıktıya göre düzeltin
export BACKUP_DIR=$HOME/servo-listener-backup-$(date +%Y%m%d-%H%M)
```

---

## 1. Yedek

```bash
mkdir -p "$BACKUP_DIR"
cp -a "$APP_DIR" "$BACKUP_DIR/app"                       # kod + node_modules + .env
cp -a "$APP_DIR/.env" "$BACKUP_DIR/env.backup"
git -C "$APP_DIR" rev-parse HEAD > "$BACKUP_DIR/commit.txt"
pm2 save && cp ~/.pm2/dump.pm2 "$BACKUP_DIR/"
```

> `.env` git'te izleniyor ve bu sürüm onu güncelliyor: eski değişkenler kaldırıldı, hub kimlik bilgileri ve eşleştirme anahtarı yolu aynen duruyor. Pi'deki `.env`'de yerel değişiklik varsa `git pull` çakışabilir; yedek bu yüzden zorunludur.

## 2. Ön koşullar

```bash
node -v                                   # >= 22 olmalı (werift gereksinimi)
which ffmpeg && ffmpeg -hide_banner -encoders | grep -w libx264
ls -l /dev/video*
ls -l ~/.config/servo-listener/pairing.key   # -rw------- ; eşleştirme anahtarı (değişmedi)
ip -4 addr show ap0                        # 192.168.1.1 görünmeli
```

## 3. Yeni kodun yüklenmesi

```bash
pm2 stop servo-listener                    # eski sürümün VDO.Ninja alt süreci ve FFmpeg'i kapansın
cd "$APP_DIR"
git fetch
git status                                 # .env dışında yerel değişiklik olmamalı
git pull --ff-only
npm prune                                  # kaldırılan ws paketini siler (internet gerekmez)
npm ls --depth=0                           # @microsoft/signalr, dotenv, werift
npm test                                   # donanım gerektirmez; fail 0 beklenir
pgrep -fl "servo-listener-camera|rascal-local-camera" || echo "kalan FFmpeg yok"
```

## 4. Ortam değişkenleri

```bash
grep -E "^(SIGNALR_|WEBRTC_HUB_URL|REMOTE_|LOCAL_|CAMERA_DEVICE|DEVICE_)" .env | sed -E 's/(PASSWORD=).*/\1<gizli>/'
```

Beklenen: `WEBRTC_HUB_URL=https://socket.rascal.com.tr/hubs/webrtc`, `SIGNALR_USERNAME`, `SIGNALR_PASSWORD`, `REMOTE_STUN_URLS`, `LOCAL_PAIRING_KEY_FILE`, `CAMERA_DEVICE` ve `LOCAL_CAMERA_*`.

Kaldırılan değişkenler artık okunmaz; Pi'deki `.env`'de kaldıysa zararsızdır, silinebilir:

```
SIGNALR_URL  CONNECTION_MODE  REMOTE_WEBRTC_ENABLED
CAMERA_STREAM_ID  CAMERA_WIDTH  CAMERA_HEIGHT  CAMERA_FPS  CAMERA_BITRATE
CAMERA_INPUT_FORMAT  CAMERA_PASSWORD  CAMERA_MAX_VIEWERS  CAMERA_SIGNALING_URL  CAMERA_TURN_*
```

## 5. PM2 ile başlatma

```bash
pm2 restart servo-listener --update-env
pm2 logs servo-listener --lines 40 --nostream
```

Beklenen satırlar:

```
Donanım PWM hazır (pwmchip0, 500-2500 µs).
[Yerel API] Hazır: http://192.168.1.1:8080
[Durum] IDLE: bağlantı bekleniyor (kamera kapalı).
[WebRTC Hub] Bağlandı.
[WebRTC Hub] Cihaz kaydedildi (rascal-...).
```

`SignalR bağlantısı başarılı` ya da `[Kamera] VDO.Ninja...` satırları artık **görülmemelidir**. Sorun yoksa `pm2 save`.

Boştayken kamera süreci çalışmamalı:

```bash
pgrep -fl ffmpeg || echo "FFmpeg yok (beklenen)"
curl -s http://192.168.1.1:8080/api/device/info | python3 -m json.tool   # "state": "IDLE"
```

## 6. LOCAL bağlantı testi (bilgisayardan, cihazın Wi-Fi'sinde)

```bash
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key camera --sweep --seconds 30
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key view     # http://127.0.0.1:8090
```

Pi logunda bağlantı sırasında şunlar görülmeli:

- `[Yerel] Oturum açılıyor`
- `[Durum] IDLE -> LOCAL`
- `[Kamera] Yayın başladı`
- `WebRTC bağlantısı kuruldu`

Çıkışta `Oturum kapandı` ve `[Durum] LOCAL -> IDLE` görülmeli; ardından `pgrep -fl ffmpeg` boş olmalı.

## 7. REMOTE bağlantı testi (MacBook farklı bir ağda, örn. telefon hotspot'u)

```bash
DEV=rascal-275ecf9ccec0
node tools/local-client.js --remote --device $DEV online
node tools/local-client.js --remote --device $DEV --key-file ./pairing.key camera --sweep --seconds 30
node tools/local-client.js --remote --device $DEV --key-file ./pairing.key view
```

Beklenen:

- **İstemci:** `ICE yolu: doğrudan (P2P)`.
- **Pi logu:**
  - `[Uzak WebRTC] Oturum açılıyor`
  - `[Durum] IDLE -> REMOTE`
  - `WebRTC bağlantısı kuruldu (..., doğrudan (P2P): srflx <-> srflx)`
- **Çıkışta:** `REMOTE -> IDLE` ve kamera kapanır.

## 8. Oturum kuralları ve bağlantı kesilmesi

- **Tek oturum:** LOCAL açıkken REMOTE ile bağlanmayı deneyin (ya da tersi) → `SESSION_BUSY`; açık oturum kesilmemeli.
- **Heartbeat:** bağlıyken istemciyi `Ctrl+Z` ile dondurun. ~3 sn içinde `heartbeat zaman aşımı` ve `-> IDLE` görülmeli, servolar son konumda kalmalı. Ardından `kill %1`.
- **Yanlış anahtar:** `LOCAL_PAIRING_KEY=$(openssl rand -hex 32) node tools/local-client.js --host 192.168.1.1 sweep` → `401 AUTH_FAILED`.

## 9. İnternet olmadan çalışma

İnterneti **cihazın dışından** kesin (üst modemin WAN bağlantısı); SSH oturumunuz `ap0` üzerinden olmalı.

```bash
pm2 restart servo-listener && pm2 logs servo-listener --lines 30 --nostream
```

- Uygulama çökmemeli ve `[Yerel API] Hazır` görülmeli.
- `[WebRTC Hub] Bağlanılamadı: ...` yalnızca bir kez görünür.
- Adım 6 (LOCAL) çalışmalıdır.

İnterneti geri açın: yeniden başlatma gerekmeden `[WebRTC Hub] Bağlandı.` ve `Cihaz kaydedildi` görülmeli, ardından adım 7 çalışmalıdır.

## 10. Kamera ayarları

720p/1080p için kamera MJPEG gerektirebilir: `.env` → `LOCAL_CAMERA_INPUT_FORMAT=mjpeg`, `LOCAL_CAMERA_WIDTH/HEIGHT`, sonra `pm2 restart servo-listener --update-env`. Oturum sırasında ayar değiştirmek için: `... camera --resolution 720p`.

## 11. Geri dönüş

```bash
pm2 stop servo-listener
pkill -f rascal-local-camera || true
cd "$APP_DIR"
git checkout "$(cat "$BACKUP_DIR/commit.txt")" -- .
cp -a "$BACKUP_DIR/env.backup" .env
rm -rf node_modules && cp -a "$BACKUP_DIR/app/node_modules" .
pm2 restart servo-listener --update-env
```

---

## Doğrulama listesi

| # | Konu | Sonuç |
|---|---|---|
| 1 | `npm test` Pi'de `fail 0` | |
| 2 | Açılışta: PWM hazır, yerel API, hub kaydı; VDO.Ninja / eski SignalR logu yok | |
| 3 | Boştayken FFmpeg çalışmıyor, `state: IDLE` | |
| 4 | LOCAL: görüntü, 50 Hz servo, çıkışta kamera kapanıyor | |
| 5 | REMOTE: farklı ağdan P2P görüntü ve servo, çıkışta kamera kapanıyor | |
| 6 | Tek oturum: LOCAL ↔ REMOTE birbirini kesmiyor | |
| 7 | Heartbeat kesilince oturum kapanıyor, servo yerinde | |
| 8 | İnternetsiz LOCAL; internet gelince hub kendiliğinden kaydoluyor | |

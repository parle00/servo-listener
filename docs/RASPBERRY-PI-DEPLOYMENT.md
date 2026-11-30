# Raspberry Pi Kurulum ve Test Adımları (yerel WebRTC)

Bu adımlar Raspberry Pi 4 (Ubuntu Server, PM2 `servo-listener`) üzerinde **sizin tarafınızdan** sırayla uygulanmak üzere hazırlanmıştır. Komutlar geliştirme sırasında Pi üzerinde **çalıştırılmamıştır**. Donanıma bağlı her sonuç (kamera biçimi, CPU yükü, gecikme, WebRTC bağlantısı) bu adımlarda doğrulanmalıdır.

Ağ yapılandırmasına (hostapd, dnsmasq, firewall, wlan0/ap0) dokunulmaz; aşağıdaki komutlar ağ ayarlarını yalnızca **okur**.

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

> `.env` git'te izleniyor ve bu sürüm onu güncelliyor (eski UDP/RTP değişkenleri kaldırıldı, yeni kamera varsayılanları eklendi). Pi'deki `.env`'de yerel değişiklik varsa `git pull` çakışabilir; yedek bu yüzden zorunludur.

## 2. Ön koşullar

```bash
node -v                                   # >= 22 olmalı (werift gereksinimi)
which ffmpeg && ffmpeg -hide_banner -encoders | grep -w libx264
ls -l /dev/video*
v4l2-ctl -d /dev/video0 --list-formats-ext 2>/dev/null | head -40   # (v4l-utils kuruluysa)
ip -4 addr show ap0                        # 192.168.1.1 görünmeli
sudo ss -ltnp | grep -E ':8080\b' || echo "8080/tcp boş"
```

- `node -v` 22'den küçükse werift çalışmaz. Node'u güncellemek sizin kararınızdır.
- Kamera `YUYV 640x480` destekliyorsa varsayılan `.env` ayarları uygundur. MJPEG ve 720p için bkz. adım 9.
- Yeni sürüm **8080/tcp** ile rastgele **UDP** portları (WebRTC) kullanır. Eski 5000/5001 UDP portları artık kullanılmaz.
- Bir güvenlik duvarı varsa: ap0'da gelen TCP 8080 ve WebRTC UDP'sine izin verilmelidir. Port aralığını sabitlemek için `.env`'e `LOCAL_WEBRTC_PORT_RANGE=50000-50100` yazın. Güvenlik duvarı kuralı bu sürümün kapsamı dışındadır.

## 3. Yeni kodun yüklenmesi

```bash
cd "$APP_DIR"
git fetch
git status                 # .env dışında yerel değişiklik olmamalı
git pull --ff-only
npm prune                  # kaldırılan pigpio / serialport paketlerini siler (internet gerekmez)
npm ls --depth=0           # @microsoft/signalr, dotenv, werift, ws
npm test                   # donanım gerektirmeyen testler
```

Beklenen: `npm test` → `fail 0`. FFmpeg (libx264) kuruluysa gerçek FFmpeg testi de çalışır.

## 4. Ortam değişkenleri

`.env` repodan güncellenmiş gelir. Kontrol edin:

```bash
grep -E "^(CONNECTION_MODE|LOCAL_|CONTROL_)" .env
ls -l ~/.config/servo-listener/pairing.key           # -rw------- ; yoksa:
#   mkdir -p ~/.config/servo-listener && ( umask 077 && openssl rand -hex 32 > ~/.config/servo-listener/pairing.key )
```

`LOCAL_PAIRING_KEY_FILE`'daki yol (`/home/faruk/...`) Pi'deki kullanıcıyla aynı olmalıdır. Eski değişkenler (`LOCAL_SERVO_UDP_*`, `LOCAL_VIDEO_RTP_PORT`, `LOCAL_UDP_MAX_PPS`, `CAMERA_ENCODER`, `LOCAL_CAMERA_GOP`, `LOCAL_REVERT_MODE_ON_SESSION_END`) artık okunmaz; kalsalar da zararsızdır.

Test bilgisayarına anahtarı güvenli kopyalayın (bilgisayarda çalıştırın):

```bash
scp <kullanıcı>@<pi-adresi>:~/.config/servo-listener/pairing.key ./pairing.key && chmod 600 ./pairing.key
```

## 5. PM2 ile yeniden başlatma

```bash
pm2 restart servo-listener --update-env
pm2 logs servo-listener --lines 40 --nostream
```

Beklenen satırlar:

```
Donanım PWM hazır (pwmchip0, 500-2500 µs).
[Mod] Başlangıç modu: REMOTE
SignalR bağlantısı başarılı.
[Yerel API] Hazır: http://192.168.1.1:8080
```

Sorun yoksa `pm2 save`.

## 6. REMOTE (önceki sistem) kontrolü

1. Web/mobil uygulamadan servoları hareket ettirin. Logda `Servo X: ...° | Servo Y: ...°` satırları görünmeli ve servolar fiziksel olarak hareket etmeli.
2. `https://vdo.ninja/?view=<CAMERA_STREAM_ID>` açın; görüntü gelmeli.
3. `curl -s http://192.168.1.1:8080/api/device/health | python3 -m json.tool` → `"connection": {"mode": "REMOTE", ...}`, `"signalr": {"connected": true, ...}`.

## 7. Yerel bağlantı testi (bilgisayardan)

Bilgisayar Rascal-Device Wi-Fi'sine bağlı olmalı ve repo bilgisayarda bulunmalı (`npm install` bir kez).

```bash
node tools/local-client.js --host 192.168.1.1 info
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key sweep --seconds 10
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key camera --seconds 20
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key camera --sweep --seconds 60
```

Beklenen:

- `Bağlandı (... signaling + ICE + DTLS: <ms>)`.
- `sweep`: servolar akıcı hareket etmeli; `Cihaz: N komut uyguladı` ≈ gönderilen komut sayısı.
- `camera`: `[istemci] alınan kare=... fps≈26-30 IDR=...` (IDR ≈ saniyede 1) ve `durum=running`.
- Pi logunda sırasıyla: `Oturum açılıyor`, `REMOTE -> LOCAL`, `Yayın başladı`, `WebRTC bağlantısı kuruldu`. Çıkışta `Oturum kapandı`, `LOCAL -> REMOTE`.
- Çıkıştan sonra VDO.Ninja görüntüsü yeniden gelmeli (adım 6.2) ve `pgrep -fl rascal-local-camera` boş olmalı.

Diğer kontroller:

- **Yanlış anahtar:** `LOCAL_PAIRING_KEY=$(openssl rand -hex 32) node tools/local-client.js --host 192.168.1.1 sweep` → `401 AUTH_FAILED`.
- **Tek oturum:** `camera` çalışırken ikinci terminalde `sweep` → `409 SESSION_BUSY`.
- **Bağlantı kesilmesi:** `camera --seconds 60` sırasında istemciyi `Ctrl+Z` ile dondurun. ~3 sn içinde Pi logunda `Oturum kapandı (... heartbeat zaman aşımı)` görülmeli; servolar son konumda kalmalı. Ardından `kill %1`.
- **LOCAL'de SignalR yok sayılır:** yerel bağlantı açıkken web uygulamasından hareket gönderin. Servo tepki vermemeli; logda bir kez `WebRTC oturumu (LOCAL / REMOTE_WEBRTC) açıkken SignalR hareketleri uygulanmıyor` görülmeli.

## 8. Görüntü ve gecikme (tarayıcı izleyici)

```bash
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key view
# Tarayıcıda: http://127.0.0.1:8090  ->  "Bağlan"
```

Sayfada görüntü, alıcı istatistikleri (fps, atılan kare, jitter tamponu, RTT) ve büyük bir ms saati bulunur. Ok tuşları servoyu hareket ettirir.

**Uçtan uca gecikme ölçümü (glass-to-glass):**

1. Kamerayı bilgisayar ekranındaki ms saatine doğrultun.
2. Telefonla ekranın tamamını, saat ve video birlikte görünecek şekilde fotoğraflayın.
3. Fotoğraftaki iki saat değeri arasındaki fark uçtan uca gecikmedir. 5–10 fotoğrafın ortalamasını alın.
4. Aynı ölçümü REMOTE (VDO.Ninja izleyicisi) için de yaparak karşılaştırın.

Tarayıcının "jitter tamponu" değeri yalnızca alıcının bir parçasıdır; uçtan uca gecikme olarak raporlanmamalıdır.

## 9. Kamera ayarları ve kare hızı

```bash
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key camera --resolution 720p --seconds 20
top -d 1                                          # ffmpeg CPU kullanımı
cat /sys/class/thermal/thermal_zone0/temp         # sıcaklık (m°C)
```

720p/1080p için kamera MJPEG gerektirebilir: `.env` → `LOCAL_CAMERA_INPUT_FORMAT=mjpeg`, `LOCAL_CAMERA_WIDTH/HEIGHT`, sonra `pm2 restart servo-listener --update-env`.

Otomatik pozlama düşük ışıkta kare hızını düşürebilir. Önceki testte 30 yerine 8.33 fps ölçülmüştü. Kamera destekliyorsa kare hızını sabitlemek için (VDO.Ninja yayınını da etkiler; kamera yeniden takılınca sıfırlanır):

```bash
v4l2-ctl -d /dev/video0 --list-ctrls | grep -E "exposure|auto"
v4l2-ctl -d /dev/video0 --set-ctrl=exposure_dynamic_framerate=0     # eski çekirdeklerde: exposure_auto_priority=0
```

`camera` çıktısındaki `fps` değeri hangi ayarın etkili olduğunu gösterir.

## 10. REMOTE WebRTC (internet üzerinden, VDO.Ninja olmadan)

Varsayılan kapalıdır. Kapalıyken cihaz eskisi gibi çalışır (SignalR servo + VDO.Ninja).

**Pi'de etkinleştirme:**

```bash
cd "$APP_DIR"
sed -i 's/^REMOTE_WEBRTC_ENABLED=.*/REMOTE_WEBRTC_ENABLED=true/' .env
grep -E "^(REMOTE_WEBRTC_ENABLED|WEBRTC_HUB_URL|REMOTE_STUN_URLS)" .env
curl -s http://192.168.1.1:8080/api/device/info | python3 -c "import sys,json; print(json.load(sys.stdin)['deviceId'])"   # cihaz kimliği
pm2 restart servo-listener --update-env
pm2 logs servo-listener --lines 30 --nostream | grep -E "WebRTC Hub|SignalR"
```

Beklenen: `[WebRTC Hub] Bağlandı.` ve `[WebRTC Hub] Cihaz kaydedildi (rascal-...)`. Mevcut `SignalR bağlantısı başarılı.` satırı da görünmeli; servo hub'ı etkilenmez.

**MacBook'tan test (Pi'den farklı bir internet ağında, örn. telefon hotspot'u):** repo Mac'te olmalı; `.env` hub adresini ve Basic kimlik bilgilerini içerir.

```bash
DEV=rascal-275ecf9ccec0          # cihazınızın kimliği
node tools/local-client.js --remote --device $DEV online
node tools/local-client.js --remote --device $DEV --key-file ./pairing.key sweep --seconds 10
node tools/local-client.js --remote --device $DEV --key-file ./pairing.key camera --sweep --seconds 60
node tools/local-client.js --remote --device $DEV --key-file ./pairing.key view     # http://127.0.0.1:8090
```

Beklenen:

- `online` → `çevrimiçi (hub'a kayıtlı)`.
- `camera`:
  - `Bağlandı (REMOTE, ..., signaling + ICE + DTLS: <ms>)`.
  - `ICE yolu: doğrudan (P2P) — cihaz srflx <-> istemci srflx` (ya da `host`/`prflx`).
  - Kare ve fps satırları.
- Pi logunda:
  - Bağlanırken: `[Uzak WebRTC] Oturum açılıyor`, `[Mod] REMOTE -> REMOTE_WEBRTC`, `[Yerel Kamera] Yayın başladı`, `WebRTC bağlantısı kuruldu (..., doğrudan (P2P): srflx <-> srflx)`.
  - Çıkışta: `REMOTE_WEBRTC -> REMOTE`, ardından VDO.Ninja görüntüsü geri gelmeli.
- `view`: tarayıcıda "ICE yolu" satırı `doğrudan (P2P)` göstermeli; ayrıca fps, RTT, kayıp paket ve jitter görünür.

**P2P / TURN doğrulama:**

- `relay` görünmüyorsa bağlantı doğrudan P2P'dir. TURN yapılandırılmadığı için şu an `relay` görmeniz beklenmez.
- Bağlantı kurulamazsa cihaz ~30 sn içinde oturumu kapatır. İstemci şu satırı yazar: `Cihaz oturumu kapattı: ICE_TIMEOUT — ICE bağlantısı kurulamadı: STUN ile doğrudan (P2P) yol bulunamadı — ... TURN yapılandırılmamış`.
- Bu durumda iki ağdan biri büyük olasılıkla simetrik NAT veya CGNAT arkasındadır. Başka bir ağ (ev Wi-Fi'si ya da başka bir operatör) ile tekrar deneyin. Kalıcı çözüm bir TURN sunucusudur (şu an kapsam dışı).

**Diğer kontroller:**

- Yanlış anahtar: `LOCAL_PAIRING_KEY=$(openssl rand -hex 32) node tools/local-client.js --remote --device $DEV sweep` → `start -> AUTH_FAILED`.
- REMOTE açıkken yerel `camera` (ya da tersi) → `SESSION_BUSY`; açık oturum kesilmemeli.
- REMOTE açıkken web uygulamasından SignalR hareketi → servo tepki vermemeli.
- REMOTE oturumu sırasında Mac'in internetini kesin → ~3 sn içinde `heartbeat zaman aşımı`, ardından `REMOTE_WEBRTC -> REMOTE`.

## 11. İnternet olmadan çalışma

İnterneti **cihazın dışından** kesin (üst modemin WAN bağlantısı); SSH oturumunuz `ap0` üzerinden olmalı.

```bash
ping -c 2 -W 2 8.8.8.8 || echo "internet yok"
pm2 restart servo-listener && pm2 logs servo-listener --lines 30 --nostream   # çökmemeli, "Yerel API Hazır"
```

Bilgisayardan adım 7 ve 8'i tekrarlayın; bağlantı süresi internetliyle aynı olmalıdır (LOCAL'de STUN sorgusu yapılmaz). `REMOTE_WEBRTC_ENABLED=true` ise logda `[WebRTC Hub] Bağlanılamadı` bir kez görünür; bu LOCAL'i etkilemez. İnterneti geri açın; SignalR/VDO.Ninja yeniden bağlanmalı ve adım 6 geçmelidir.

## 12. Geri dönüş

```bash
pm2 stop servo-listener
pkill -f rascal-local-camera || true
cd "$APP_DIR"
git checkout "$(cat "$BACKUP_DIR/commit.txt")" -- .
cp -a "$BACKUP_DIR/env.backup" .env
npm install                                 # eski sürümün bağımlılıkları (internet gerekir) — ya da:
# rm -rf node_modules && cp -a "$BACKUP_DIR/app/node_modules" .
pm2 restart servo-listener --update-env
```

---

## Doğrulama listesi

| # | Konu | Sonuç |
|---|---|---|
| 1 | `npm test` Pi'de `fail 0` | |
| 2 | PWM, servo yönleri ve sınırları önceki gibi | |
| 3 | SignalR ile hareket, VDO.Ninja görüntüsü (REMOTE) | |
| 4 | Yerel bağlantı süresi: ___ ms | |
| 5 | 50 Hz sweep akıcı, uygulanan/gönderilen: ___ / ___ | |
| 6 | Yerel görüntü fps: ___ (640x480), ___ (720p) | |
| 7 | Uçtan uca gecikme — yerel: ___ ms, VDO.Ninja: ___ ms | |
| 8 | Uzun süreli (10+ dk) yayında gecikme artıyor mu? | |
| 9 | ffmpeg CPU: ___ %, sıcaklık: ___ °C | |
| 10 | Heartbeat kesilince oturum kapanıyor, servo yerinde | |
| 11 | Çıkışta REMOTE'a dönüş, VDO.Ninja görüntüsü geri geliyor | |
| 12 | İnternetsiz çalışma ve yeniden başlatma | |
| 13 | Tarayıcı izleyici (Chrome/Safari) bağlanıyor mu? | |
| 14 | REMOTE: hub kaydı, `online` = çevrimiçi | |
| 15 | REMOTE: farklı ağdan bağlantı süresi ___ ms, ICE yolu ___ (P2P?) | |
| 16 | REMOTE: fps ___, RTT ___ ms, kayıp ___, uçtan uca gecikme ___ ms | |
| 17 | REMOTE bitince VDO.Ninja ve SignalR servo geri geliyor | |
| 18 | REMOTE kurulamayan ağda anlaşılır ICE hatası | |

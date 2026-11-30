# Raspberry Pi Kurulum ve Test Adımları

Bu adımlar Raspberry Pi 4 (Ubuntu Server, PM2 `servo-listener`) üzerinde **sizin tarafınızdan** sırayla uygulanmak üzere hazırlanmıştır. Komutlar geliştirme sırasında Pi üzerinde **çalıştırılmamıştır**; donanıma bağlı her sonuç (kamera biçimleri, encoder, CPU yükü, gecikme) bu adımlarda doğrulanmalıdır.

Ağ yapılandırmasına (hostapd, dnsmasq, firewall, wlan0/ap0) bu sürümde dokunulmaz. Aşağıdaki komutlar ağ ayarlarını yalnızca **okur**.

Komutlardaki değişkenler:

```bash
# Uygulama dizini — PM2'nin gösterdiği "exec cwd" ile aynı olmalı:
pm2 describe servo-listener | grep -E "exec cwd|script path"
export APP_DIR=/home/<kullanıcı>/servo-listener      # yukarıdaki çıktıya göre düzeltin
export BACKUP_DIR=$HOME/servo-listener-backup-$(date +%Y%m%d-%H%M)
```

---

## 1. Mevcut uygulamanın yedeği

```bash
mkdir -p "$BACKUP_DIR"
cp -a "$APP_DIR" "$BACKUP_DIR/app"                       # kod + node_modules + .env
cp -a "$APP_DIR/.env" "$BACKUP_DIR/env.backup"           # .env ayrıca
git -C "$APP_DIR" rev-parse HEAD > "$BACKUP_DIR/commit.txt"
git -C "$APP_DIR" status --short > "$BACKUP_DIR/git-status.txt"
pm2 describe servo-listener > "$BACKUP_DIR/pm2-describe.txt"
pm2 save && cp ~/.pm2/dump.pm2 "$BACKUP_DIR/"
ls -la "$BACKUP_DIR"
```

Beklenen: `commit.txt` mevcut commit'i içerir. Geri dönüşte bu yedek kullanılır (bkz. adım 13).

> `.env` git'te izleniyor. `git pull` öncesi yedek almak zorunludur; ileride `.env` repodan çıkarılırsa pull işlemi Pi'deki `.env`'i silebilir.

## 2. Kamera aygıtlarının kontrolü

```bash
ls -l /dev/video*
id                                        # kullanıcı "video" grubunda mı?
sudo apt install -y v4l-utils             # yoksa (yalnızca tanı aracı)
v4l2-ctl --list-devices
v4l2-ctl -d /dev/video0 --list-formats-ext
```

Kontrol edin:

- USB kamera hangi `/dev/videoN`? (`bcm2835-codec` / `bcm2835-isp` aygıtları kamera değildir.) Farklıysa `.env` → `CAMERA_DEVICE`.
- `MJPG` biçiminde **1280x720 @ 30 fps** ve **1920x1080 @ 30 fps** listeleniyor mu? Listelenmiyorsa `LOCAL_CAMERA_INPUT_FORMAT`, çözünürlük veya FPS buna göre ayarlanmalıdır (ör. yalnızca `YUYV` varsa `yuyv422`; YUYV'de 720p genellikle 10 fps'ye düşer).

Kamera şu anda kullanımda mı? (VDO.Ninja izleyicisi yokken kamera boşta olmalı.)

```bash
sudo fuser -v /dev/video0 || echo "kamera boşta"
```

## 3. FFmpeg ve encoder seçenekleri

```bash
ffmpeg -version | head -1
ffmpeg -hide_banner -encoders | grep -E "264"
```

Beklenen: en az `libx264`. Pi donanım kodlayıcısı `h264_v4l2m2m` olarak görünür; görünmesi çalıştığı anlamına gelmez:

```bash
ls -l /dev/video1*                         # Pi 4'te encoder genelde /dev/video11
lsmod | grep -i bcm2835_codec || echo "bcm2835_codec yüklü değil"

# Donanım encoder deneme kodlaması (kamerasız). Hata yoksa kullanılabilir:
ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc2=size=1280x720:rate=30 \
  -frames:v 150 -pix_fmt yuv420p -c:v h264_v4l2m2m -b:v 2500k -f null - && echo "HW OK"

# Yazılım encoder hızı (720p30 için "speed" ≥ 1.0x olmalı):
ffmpeg -hide_banner -f lavfi -i testsrc2=size=1280x720:rate=30 -t 10 -pix_fmt yuv420p \
  -c:v libx264 -preset ultrafast -tune zerolatency -b:v 2500k -f null - 2>&1 | tail -2
```

Gerçek kameradan yakalama + kodlama testi (kamera boştayken, 10 sn):

```bash
ffmpeg -hide_banner -f v4l2 -input_format mjpeg -framerate 30 -video_size 1280x720 -i /dev/video0 \
  -t 10 -pix_fmt yuv420p -c:v libx264 -preset ultrafast -tune zerolatency -b:v 2500k -f null - 2>&1 | tail -2
```

`fps=` değeri ~30 ve `speed` ≥ 1.0x olmalı. 1080p için `-video_size 1920x1080` ile tekrarlayın; yazılım encoder'ı 1080p30'a yetişemezse 1080p yalnızca donanım encoder'ı ile ya da düşük FPS ile kullanılmalıdır.

Sonuca göre `.env`:

- `HW OK` ise `CAMERA_ENCODER=auto` (donanım önce denenir).
- Değilse `CAMERA_ENCODER=auto` yine çalışır (yazılıma düşer); isterseniz `CAMERA_ENCODER=libx264`.

## 4. Gerekli paketler

| Paket | Gerekli mi | Neden |
|---|---|---|
| `nodejs` (≥ 18) | Evet (zaten kurulu) | Uygulama |
| `ffmpeg` | Evet (zaten kurulu — VDO.Ninja da kullanıyor) | Yerel RTP yayını |
| `v4l-utils` | İsteğe bağlı | Kamera tanısı (`v4l2-ctl`) |
| `psmisc` | İsteğe bağlı | `fuser` tanısı |

```bash
node -v
which ffmpeg || sudo apt install -y ffmpeg
```

Yeni npm bağımlılığı **yoktur** (`package-lock.json` değişmedi).

## 5. Port çakışmaları ve AP adresi

```bash
ip -4 addr show ap0                                   # 192.168.1.1 görünmeli
sudo ss -ltnp | grep -E ':8080\b' || echo "8080/tcp boş"
sudo ss -lunp | grep -E ':(5000|5001)\b' || echo "5000-5001/udp boş"
sudo ufw status 2>/dev/null || true                   # yalnızca okuma
sudo iptables -S 2>/dev/null | head -20 || true       # yalnızca okuma
```

- 8080 veya 5001 başka bir uygulamada (ör. Wi-Fi yönetim uygulaması) kullanılıyorsa `.env`'de `LOCAL_API_PORT` / `LOCAL_SERVO_UDP_PORT` değiştirilmelidir.
- Bir güvenlik duvarı etkinse, ap0 üzerinde gelen **TCP 8080** ve **UDP 5001** izinli olmalıdır (giden RTP için genelde kural gerekmez). Bu değişiklik bu sürümün kapsamında değildir; gerekiyorsa sizin kararınızla yapılmalıdır.

## 6. Yeni kodun yüklenmesi

Mevcut yönteminizle (git):

```bash
cd "$APP_DIR"
git fetch
git status                 # yerel değişiklik var mı? (.env dışında olmamalı)
git log --oneline HEAD..origin/main
git pull --ff-only
npm test                   # donanım gerektirmeyen testler, Pi'de de çalışmalı
```

(Git yerine `rsync`/`scp` kullanıyorsanız `node_modules` ve `.env` dışındaki dosyaları kopyalayın.)

Beklenen: `npm test` → `fail 0`.

## 7. Ortam değişkenleri

Eşleştirme anahtarını oluşturun (anahtarı ekrana yazdırmayın, loglara / sohbete yapıştırmayın):

```bash
mkdir -p ~/.config/servo-listener
( umask 077 && openssl rand -hex 32 > ~/.config/servo-listener/pairing.key )
chmod 600 ~/.config/servo-listener/pairing.key
ls -l ~/.config/servo-listener/pairing.key           # -rw------- olmalı
```

`.env`'e yeni satırları ekleyin (mevcut satırlara dokunmayın):

```bash
cd "$APP_DIR"
cat >> .env <<EOF

# --- Yerel mod ---
CONNECTION_MODE=REMOTE
LOCAL_API_HOST=192.168.1.1
LOCAL_API_PORT=8080
LOCAL_SERVO_UDP_PORT=5001
LOCAL_VIDEO_RTP_PORT=5000
CONTROL_HEARTBEAT_TIMEOUT_MS=3000
LOCAL_PAIRING_KEY_FILE=$HOME/.config/servo-listener/pairing.key
CAMERA_ENCODER=auto
LOCAL_CAMERA_WIDTH=1280
LOCAL_CAMERA_HEIGHT=720
LOCAL_CAMERA_FPS=30
LOCAL_CAMERA_BITRATE=2500
LOCAL_CAMERA_INPUT_FORMAT=mjpeg
EOF
grep -E "^(CONNECTION_MODE|LOCAL_|CAMERA_ENCODER)" .env
```

Mobil uygulamaya / test bilgisayarına anahtarı güvenli bir kanalla aktarın (ör. `scp`, ya da backend üzerinden). Test bilgisayarına kopyalama örneği (bilgisayarda çalıştırılır):

```bash
scp <kullanıcı>@<pi-adresi>:~/.config/servo-listener/pairing.key ./pairing.key && chmod 600 ./pairing.key
```

## 8. PM2 ile güncelleme

```bash
pm2 restart servo-listener --update-env
pm2 logs servo-listener --lines 60 --nostream
```

Beklenen log satırları:

```
Donanım PWM hazır (pwmchip0, 500-2500 µs).
[Mod] Başlangıç modu: REMOTE
SignalR bağlantısı başarılı.
[Kamera] VDO.Ninja'ya bağlandı. İzleme adresi: https://vdo.ninja/?view=...
[Yerel API] Hazır: http://192.168.1.1:8080
[Yerel] UDP servo dinleyicisi hazır: 192.168.1.1:5001
```

`[Yerel] LOCAL_PAIRING_KEY ... tanımlı değil` görünürse adım 7'yi kontrol edin. Sorun yoksa:

```bash
pm2 save
```

## 9. Mevcut SignalR ve VDO.Ninja kontrolü (REMOTE)

1. Web / mobil uygulamadan servoları hareket ettirin → logda `Servo X: ...° | Servo Y: ...°` satırları ve fiziksel hareket.
2. `https://vdo.ninja/?view=<CAMERA_STREAM_ID>` açın → logda `[Kamera] İzleyici isteği`, görüntü gelmeli.
3. Cihazdan API durumu:

```bash
curl -s http://192.168.1.1:8080/api/device/info | python3 -m json.tool | head -40
curl -s http://192.168.1.1:8080/api/connection/mode
```

Beklenen: `"connectionMode": "REMOTE"`, `"signalr": {... "connected": true}`, `"camera": {"activeTransport": "WEBRTC_VDO_NINJA"}`.

## 10. Yerel UDP servo testi

Bir bilgisayarı **Rascal-Device** Wi-Fi'sine bağlayın, repoyu (ya da `tools/` ve `services/protocol.js` dosyalarını) bilgisayara alın. Bilgisayarda:

```bash
node tools/local-client.js --host 192.168.1.1 info
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key sweep --seconds 10
```

Beklenen:

- İstemci: `Oturum açıldı`, `Mod: LOCAL (değişti)`, `~500 paket gönderildi`, servo durumu.
- Servolar 10 sn boyunca akıcı şekilde sinüs hareketi yapar, sonunda X=90 / Y=110'a döner.
- Pi logu: `[Yerel] Oturum açıldı`, `[Mod] REMOTE -> LOCAL`, VDO.Ninja yayınının durması; çıkışta `[Yerel] Oturum kapandı`, `[Mod] LOCAL -> REMOTE (yerel oturum sona erdi)`.
- Hareket başına log satırı **olmaz** (UDP hareketleri loglanmaz).

Ek kontroller:

```bash
# Yanlış anahtar -> 401 AUTH_FAILED
LOCAL_PAIRING_KEY=$(openssl rand -hex 32) node tools/local-client.js --host 192.168.1.1 sweep --seconds 1

# LOCAL sırasında web uygulamasından hareket gönderin -> servo tepki VERMEMELİ,
# Pi logunda bir kez "[Mod] LOCAL modda SignalR hareketleri uygulanmıyor."

# Heartbeat kesilmesi: sweep çalışırken istemciyi Ctrl+Z ile dondurun.
# ~3 sn içinde Pi logunda "Oturum kapandı (... heartbeat zaman aşımı)" ve REMOTE'a dönüş;
# servolar son pozisyonda kalmalı. Ardından: kill %1
```

Paket istatistikleri: `curl -s http://192.168.1.1:8080/api/device/info | python3 -m json.tool | grep -A12 '"localUdp"'`

## 11. Yerel RTP/UDP kamera testi

Bilgisayarda (Rascal-Device Wi-Fi'sine bağlıyken). macOS / Linux güvenlik duvarı gelen UDP 5000'e izin vermelidir.

```bash
node tools/local-client.js --host 192.168.1.1 --key-file ./pairing.key camera --seconds 120 --sdp-out rascal.sdp
```

`SDP yazıldı` mesajından sonra **ikinci bir terminalde**:

```bash
ffplay -protocol_whitelist file,udp,rtp -fflags nobuffer -flags low_delay -i rascal.sdp
```

Kontrol edin:

- Görüntü ≤ 1–2 sn içinde gelmeli; Pi logunda `[Yerel Kamera] Yayın başladı -> <bilgisayar-ip>:5000 (<encoder>, 1280x720 @ 30 fps, 2500 kbps)`.
- Hangi encoder seçildi? (`h264_v4l2m2m` veya `libx264`). Logda `Donanım encoder testi (h264_v4l2m2m): ...` satırı.
- Gecikme (ekrandaki bir kronometreye kamerayı tutarak ölçün).
- Pi CPU / sıcaklık: `top -d 1` (ffmpeg satırı), `cat /sys/class/thermal/thermal_zone0/temp`.
- Yayın servo kontrolünü engellememeli: `... camera --sweep --seconds 60` ile yayın sürerken servolar 50 Hz komut alır; hareket adım 10'daki kadar akıcı olmalı.
- Tek oturum kuralı: `camera` çalışırken ikinci bir terminalde `sweep` başlatın → `409 SESSION_BUSY` almalısınız.
- 1080p: `... camera --resolution 1080p --seconds 60` ve tekrar `ffplay`.
- Çıkışta: `pgrep -fl rascal-local-rtp-stream` (Pi'de) boş olmalı; VDO.Ninja yayını tekrar çalışıyor olmalı (adım 9.2).

Kamera başka bir süreçteyse API `409 CAMERA_BUSY` ve süreç listesini döner; uygulama o süreci **sonlandırmaz**.

## 12. İnternet bağlantısı olmadan çalışma testi

SSH bağlantınızı kaybetmemek için internet bağlantısını **cihazın dışından** kesin (ör. üst modemin WAN bağlantısını / internetini kapatın). `wlan0`'ı kapatmak isterseniz SSH oturumunuzun `ap0` (192.168.1.1) üzerinden olduğundan emin olun; Wi-Fi yönetim uygulamasının bağlantıyı geri açabileceğini unutmayın.

```bash
ping -c 2 -W 2 8.8.8.8 || echo "internet yok"
pm2 logs servo-listener --lines 20 --nostream          # SignalR / VDO.Ninja yeniden bağlanma hataları beklenir
curl -s http://192.168.1.1:8080/api/device/health | python3 -m json.tool
```

Sonra adım 10 ve 11'i tekrarlayın: servo ve kamera yerel olarak çalışmalıdır.

İnternetsiz yeniden başlatma testi:

```bash
pm2 restart servo-listener
pm2 logs servo-listener --lines 30 --nostream          # uygulama çökmemeli, yerel API/UDP "Hazır" olmalı
```

AP geç açılırsa (ör. yeniden başlatmada) logda önce `dinlenemiyor (EADDRNOTAVAIL) ... yeniden denenecek`, ardından `Hazır` görülmelidir:

```bash
sudo reboot
# yeniden bağlandıktan sonra:
pm2 logs servo-listener --lines 80 --nostream | grep -E "Yerel|Mod"
```

İnterneti geri açın; `SignalR yeniden bağlandı` / `VDO.Ninja bağlantısı yeniden kuruldu` görülmeli ve adım 9 tekrar geçmelidir.

## 13. Başarısızlık halinde geri dönüş

```bash
pm2 stop servo-listener
pkill -f rascal-local-rtp-stream || true                # yerel yayından kalan FFmpeg (yalnızca bu işaretli olanlar)

cd "$APP_DIR"
git checkout "$(cat "$BACKUP_DIR/commit.txt")" -- .     # önceki sürümün dosyaları
git status --short                                      # yeni eklenen dosyalar (services/, test/ ...) kalabilir; eski kod onları kullanmaz
cp -a "$BACKUP_DIR/env.backup" .env                     # eski .env

pm2 restart servo-listener --update-env
pm2 logs servo-listener --lines 40 --nostream
```

Git kullanılamıyorsa tüm dizini yedekten geri yükleyin:

```bash
pm2 stop servo-listener
mv "$APP_DIR" "$APP_DIR.failed-$(date +%H%M)"
cp -a "$BACKUP_DIR/app" "$APP_DIR"
pm2 restart servo-listener --update-env
```

Eski sürüm aynı PM2 kaydı ile çalışır (giriş dosyası yine `server.js`). Geri dönüş sonrası adım 9'u tekrarlayın.

---

## Doğrulama listesi (Pi üzerinde)

| # | Konu | Sonuç |
|---|---|---|
| 1 | Hardware PWM ve servo yönleri / sınırları önceki gibi | |
| 2 | SignalR `ReceiveAngles` ile hareket | |
| 3 | VDO.Ninja görüntüsü | |
| 4 | Yerel API `192.168.1.1:8080` erişilebilir | |
| 5 | UDP 50 Hz servo kontrolü akıcı | |
| 6 | LOCAL'de SignalR, REMOTE'da UDP yok sayılıyor | |
| 7 | Heartbeat kesilince oturum kapanıyor, servo yerinde kalıyor | |
| 8 | RTP 720p30 görüntü, gecikme: ___ ms | |
| 9 | 1080p görüntü (encoder: ___ , fps: ___) | |
| 10 | Seçilen encoder (donanım / yazılım), CPU: ___ % | |
| 11 | Mod geçişlerinde kamera serbest kalıyor, kalıntı FFmpeg yok | |
| 12 | İnternetsiz çalışma ve yeniden başlatma | |
| 13 | AP geç açıldığında yeniden dinleme | |

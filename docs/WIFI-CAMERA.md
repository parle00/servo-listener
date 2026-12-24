# Wi-Fi Kamera (CORBY CX034) Kurulumu

Bu doküman, Wi-Fi kameranın ayrı bir USB Wi-Fi adaptörü üzerinden servo-listener'a bağlanmasını anlatır. Kapsam iki parçadır:

- **Ağ bağlantısı:** NetworkManager profili. servo-listener'dan bağımsız yönetilir ve root ister.
- **Görüntü kaynağı:** `CAMERA_TYPE=wifi`. servo-listener root olmadan çalışır.

> **Doğrulama durumu**
>
> Kod ve scriptler bu Mac'te mock testlerle doğrulandı. Gerçek USB Wi-Fi adaptörü, CORBY kamera ve Raspberry Pi üzerinde **çalıştırılmadı**; aşağıdaki adımlar Pi'de sizin tarafınızdan uygulanmalıdır.
>
> `corby` protokolü (`rtsp://<kamera>:7070/webcam`, RTSP/UDP, 640×352 MJPEG), daha önce Pi üzerinde doğrulandığı bildirilen uç noktaya dayanır. `check.sh` bunu bu kamera için yeniden doğrular. Bu doğrulama geçmeden `CAMERA_TYPE=wifi`'ye geçmeyin.

## 1. Mimari

```
wlan0 ─────── internet (varsayılan rota, DNS)                 değişmez
ap0   ─────── Rascal-Device AP 192.168.50.1 (hostapd/dnsmasq) değişmez
wlx…  ─────── yalnızca CORBY kamera ağı (NetworkManager profili: rascal-wifi-camera)

Kamera ─RTSP/UDP (MJPEG)─► FFmpeg ─H.264─► RTP ─► werift ─WebRTC─► mobil / web
```

- **Adaptör:** MAC adresiyle eşlenir (`802-11-wireless.mac-address`). Arayüz adı değişse de profil doğru adaptörde etkinleşir.
- **Varsayılan rota ve DNS:** kamera ağından varsayılan rota ve DNS alınmaz (`ipv4.never-default`, `ipv4.ignore-auto-dns`, IPv6 kapalı).
- **Aynı alt ağ çakışması:**
  - Kamera ağı 192.168.1.0/24'tür. Ev/internet ağı da 192.168.1.0/24 olabilir, hatta router'ı da 192.168.1.1'dir.
  - Bu yüzden kamera profilinin rotaları ayrı bir tabloya (`ipv4.route-table 105`) yazılır. Ana tabloya kamera alt ağı için rota eklenmez.
  - Tek bir kural yalnızca servo-listener kullanıcısının kamera adresine giden trafiğini bu tabloya yönlendirir: `priority 105 to 192.168.1.1/32 uidrange <uid> table 105`.
  - Böylece diğer kullanıcıların ve sistemin 192.168.1.1'e (ör. ev router'ı, DNS) giden trafiği wlan0'dan çıkmaya devam eder.
- **Yol denetimi:** servo-listener kameraya bağlanmadan önce yolun gerçekten kamera adaptöründen geçtiğini (`ip route get <kamera> uid <uid>`) denetler. Yol yanlışsa kameraya hiç bağlanmaz (`WIFI_ROUTE_MISMATCH`).
- **WebRTC (REMOTE):** kamera adaptörünün adresleri teklif SDP'sinde aday olarak bildirilmez ve cihaz bu adreslerden ICE denemesi yapmaz. LOCAL (ap0) ve STUN davranışı değişmez.
- **Dokunulmayanlar:** Network Guard (`rascal-network-guard`), AP recovery/rollback, hostapd, dnsmasq ve Rascal Device Manager.

## 2. Ön koşullar (Pi)

```bash
lsusb | grep -i 0bda:8176                          # Realtek RTL8188CUS
ip -br link | grep -i 00:61:11:00:95:e9 || cat /sys/class/net/*/address | grep 00:61:11:00:95:e9
nmcli -t -f DEVICE,TYPE,STATE device               # adaptör "unmanaged" olmamalı
nmcli --version                                    # routing rule uidrange için NetworkManager >= 1.34
cat /etc/rascal-device-manager/ap-network.conf     # AP_ADDRESS 192.168.50.1 olmalı (kamera 192.168.1.1 ile çakışmamalı)
pm2 describe servo-listener | grep -E "username|exec cwd"   # SERVICE_USER
```

Adaptör `unmanaged` görünüyorsa, NetworkManager'ı Device Manager'ın yapılandırması yönetmiyor olabilir. Bu durumda karar sizindir; script bu ayarı değiştirmez.

## 3. NetworkManager profili

```bash
cd "$APP_DIR"/deploy/wifi-camera
# Önce ne yapılacağını görün (sistem değişmez):
DRY_RUN=1 CAMERA_SSID='CORBY CX034-5ca495' CAMERA_MAC=00:61:11:00:95:e9 CAMERA_HOST=192.168.1.1 SERVICE_USER=<kullanıcı> ./setup.sh
# Uygula (kamera ağı parolalıysa CAMERA_PSK=... ekleyin):
sudo CAMERA_SSID='CORBY CX034-5ca495' CAMERA_MAC=00:61:11:00:95:e9 CAMERA_HOST=192.168.1.1 SERVICE_USER=<kullanıcı> ./setup.sh
```

`setup.sh` şunları yapar:

1. Yedek alır: `/var/backups/rascal-wifi-camera/<zaman>/`. Bağlantı listesi, `ip addr/route/rule`, `resolvectl` çıktısı ve `/etc/NetworkManager/system-connections` kopyalanır; dizin root:root 700'dür, çünkü Wi-Fi parolaları içerebilir.
2. `rascal-wifi-camera` profilini oluşturur ya da günceller: MAC eşlemesi, `autoconnect` (sınırsız deneme), never-default, DNS yok, IPv6 kapalı, ayrı tablo ve kural.
3. Adaptör takılıysa **yalnızca bu profili** etkinleştirir (`nmcli connection up rascal-wifi-camera`). NetworkManager'ı ya da başka bağlantıları yeniden başlatmaz.
4. Bir arayüze bağlı olmayan başka Wi-Fi profillerini raporlar. Bu profiller, kamera kapalıyken USB adaptörde otomatik bağlanabilir. Script onları değiştirmez; önerilen komutu yazdırır.

Eşdeğer elle komutlar (`<uid>` = `id -u <kullanıcı>`):

```bash
sudo nmcli connection add type wifi con-name rascal-wifi-camera ssid 'CORBY CX034-5ca495' connection.autoconnect no
sudo nmcli connection modify rascal-wifi-camera \
  802-11-wireless.mac-address 00:61:11:00:95:e9 connection.interface-name "" \
  connection.autoconnect yes connection.autoconnect-retries 0 \
  ipv4.method auto ipv4.never-default yes ipv4.ignore-auto-dns yes ipv4.dns "" \
  ipv4.route-table 105 ipv4.routing-rules "priority 105 to 192.168.1.1/32 uidrange <uid>-<uid> table 105" \
  ipv6.method disabled ipv6.never-default yes ipv6.ignore-auto-dns yes
sudo nmcli connection up rascal-wifi-camera
```

## 4. Bağlantı ve görüntü protokolü doğrulaması

```bash
sudo CAMERA_MAC=00:61:11:00:95:e9 CAMERA_HOST=192.168.1.1 SERVICE_USER=<kullanıcı> ./check.sh
```

`check.sh` salt okunurdur ve şunları denetler:

- **Adaptör ve profil:** adaptör (MAC ile) bulunuyor, profil var.
- **Kamera ağı:** adaptör DHCP'den IP almış; kural ve tablo 105 yerinde; servo-listener kullanıcısının kamera yolu adaptörden geçiyor.
- **İnternet ve yerel ağ:** varsayılan rota kamera adaptöründe değil; internet ve DNS çalışıyor; ap0, hostapd ve dnsmasq ayakta.
- **Network Guard:** durumu yalnızca okunur, devre dışı kalmalı.
- **Kamera:** ping; `ffprobe` ile akış bilgisi (beklenen: `codec_name=mjpeg|width=640|height=352`); 5 sn yakalama ile kare sayısı ve fps.

Tüm satırlar `[OK]` olmadan servo-listener'ı Wi-Fi kameraya geçirmeyin. `ffprobe` farklı bir codec veya çözünürlük gösterirse sonucu paylaşın; protokol tanımı ona göre güncellenmelidir.

Elle kısa testler:

```bash
ip -o route get 192.168.1.1 uid "$(id -u <kullanıcı>)"     # dev wlx... table 105 olmalı
ip -o route get 1.1.1.1                                     # dev wlan0 olmalı
sudo -u <kullanıcı> ffprobe -v error -rtsp_transport udp -show_streams rtsp://192.168.1.1:7070/webcam | head -20
```

## 5. servo-listener'ı Wi-Fi kameraya geçirme

`.env` (Pi):

```
CAMERA_TYPE=wifi
WIFI_CAMERA_INTERFACE=wlx0061110095e9
WIFI_CAMERA_MAC=00:61:11:00:95:e9
WIFI_CAMERA_HOST=192.168.1.1
WIFI_CAMERA_PROTOCOL=corby
WIFI_CAMERA_RECONNECT_INTERVAL_MS=3000
WIFI_CAMERA_CONNECTION_TIMEOUT_MS=5000
WIFI_CAMERA_LOW_LATENCY=true
WIFI_CAMERA_MAX_DELAY_US=0
WIFI_CAMERA_RESET_PTS=true
WIFI_CAMERA_PTS_FPS=30
```

```bash
pm2 restart servo-listener --update-env
# Bir oturum açıldığında:
pm2 logs servo-listener --lines 30 --nostream | grep Kamera
#   [Kamera] Yayın başladı (Wi-Fi corby rtsp://192.168.1.1:7070/webcam -> libx264, 1500 kbps; çözünürlük kameradan).
```

USB kameraya dönmek için `CAMERA_TYPE=usb` yazın (ya da satırı silin) ve servisi yeniden başlatın. Otomatik USB/Wi-Fi geçişi yoktur.

### CORBY düşük gecikme ayarları

Yalnızca `CAMERA_TYPE=wifi` ve `WIFI_CAMERA_PROTOCOL=corby` iken uygulanır. USB kamera, `LOCAL_CAMERA_SOURCE=rtsp` ve `WIFI_CAMERA_PROTOCOL=rtsp` değişmez.

| Ayar | FFmpeg etkisi |
|---|---|
| `WIFI_CAMERA_LOW_LATENCY=true` | Girişe `-max_delay <WIFI_CAMERA_MAX_DELAY_US>` eklenir. RTSP/UDP'de geç ya da sırasız gelen RTP paketleri beklenmez (FFmpeg varsayılanı 100 ms). `-fflags nobuffer -flags low_delay` zaten her RTSP girişinde vardır |
| `WIFI_CAMERA_RESET_PTS=true` | `-vf setpts=N/(<PTS_FPS>*TB)`: kameranın zaman damgaları yok sayılır, her kare sırayla 1/PTS_FPS aralıklı damgalanır |
| `WIFI_CAMERA_RESET_PTS=wallclock` | Girişe `-use_wallclock_as_timestamps 1` eklenir, filtre eklenmez: her kare Pi'ye geliş zamanıyla damgalanır |
| `WIFI_CAMERA_RESET_PTS=false` | Kameranın zaman damgası (önceki davranış) |

Varsayılanlarla oluşan komut (çıkış kısmı USB ile aynıdır):

```
ffmpeg -hide_banner -loglevel error -nostats -nostdin \
  -rtsp_transport udp -fflags nobuffer -flags low_delay -max_delay 0 \
  -i rtsp://192.168.1.1:7070/webcam \
  -an -vf "setpts=N/(30*TB)" -fps_mode passthrough -pix_fmt yuv420p \
  -c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -bf 0 -sc_threshold 0 \
  -forced-idr 1 -x264-params repeat-headers=1 -b:v 1500k -maxrate 1500k -bufsize 375k \
  -g 30 -force_key_frames "expr:gte(t,n_forced*1)" -metadata title=rascal-local-camera \
  -f rtp -payload_type 96 "rtp://127.0.0.1:<port>?pkt_size=1200&rtcpport=<port>"
```

Filtre zinciri birleştirilir: ileride başka bir video filtresi eklenirse tek `-vf` içinde `,` ile sıralanır. `-fps_mode passthrough` korunduğu için kare kopyalanmaz ya da atılmaz. ffplay'e özgü `-framedrop` FFmpeg'e eklenmez.

**Sabit 30 fps damgalamanın bilinen yan etkileri** (kamera ~20–22 fps verdiği için):

- **RTP zaman damgası gerçek zamandan yavaş ilerler.** Mac'te 21 fps canlı kaynakla yapılan ölçümde RTP saati gerçek zamanın ~0,71–0,75 katı ilerledi (dakikada ~15–17 sn fark). ffplay görüntüyü zaman damgasına göre değil geldiği anda gösterdiği için (`-framedrop`, `nobuffer`) bu fark ffplay'de görünmez. WebRTC alıcısının jitter buffer'ı ise RTP zaman damgası ile varış zamanını karşılaştırır: tarayıcılar bu farkı genelde kareyi hemen göstererek telafi eder, ama alıcıya göre davranış değişebilir (gecikme birikmesi ya da takılma). **Pi + gerçek istemcide doğrulanmadı.**
- **Anahtar kare aralığı uzar.** `-force_key_frames expr:gte(t,n_forced*1)` zaman damgasına göre çalışır; 21 fps'te 1 sn'lik damga aralığı gerçekte ~1,43 sn olur. Paket kaybından sonra toparlanma biraz gecikebilir.
- **Etkin bit hızı düşer.** Kodlayıcı 30 fps varsayıp kare başına 1500k/30 bit ayırır; 21 fps'te gerçek bit hızı ~1050 kbps civarında kalır.

Uzun süreli gecikme birikmesi görülürse önce `WIFI_CAMERA_RESET_PTS=wallclock` deneyin: kamera zaman damgalarını yine yok sayar ama geliş zamanını kullandığı için RTP saati gerçek zamanla aynı hızda ilerler (Mac ölçümü ~1,0×, kayma yok); bit hızı ve anahtar kare aralığı da gerçek zamana göre çalışır. Varış zamanındaki Wi-Fi titreşimi zaman damgasına yansır.

**Pi'de doğrulama (A/B):**

```bash
pm2 restart servo-listener --update-env
ps -o args= -C ffmpeg | grep rascal-local-camera   # -max_delay 0 ve -vf setpts=... görünmeli
```

1. Telefon ekranında milisaniyeli bir kronometre açıp kameraya gösterin; istemci ekranıyla birlikte fotoğraflayarak ekrandan ekrana gecikmeyi ölçün.
2. `tools/viewer.html` (ya da `chrome://webrtc-internals`) ile `jitterBufferDelay / jitterBufferEmittedCount`, `framesPerSecond`, `framesDropped` ve `freezeCount` değerlerini en az 10 dakika izleyin. Gecikme zamanla artıyor mu bakın.
3. Aynı ölçümü `WIFI_CAMERA_RESET_PTS=wallclock` ve `WIFI_CAMERA_RESET_PTS=false` ile tekrarlayın (her değişiklikte `pm2 restart servo-listener --update-env`).
4. `WIFI_CAMERA_LOW_LATENCY=false` ile karşılaştırıp `-max_delay 0`'ın sırasız paket kaynaklı bozulma (gri/yırtık kare) üretip üretmediğine bakın. Bozulma varsa `WIFI_CAMERA_MAX_DELAY_US=20000` gibi küçük bir değer deneyin.

**Geri alma:** `.env` içinde `WIFI_CAMERA_LOW_LATENCY=false` ve `WIFI_CAMERA_RESET_PTS=false` yazıp `pm2 restart servo-listener --update-env`. Komut bu değişiklik öncesiyle birebir aynı olur.

## 6. Hata durumlarında davranış

| Durum | Davranış |
|---|---|
| Açılışta kamera kapalı | Servis normal açılır. Kamera yalnızca bir oturum açıkken denenir; servo çalışır |
| Kamera sonradan açılır | Oturum açıksa `WIFI_CAMERA_RECONNECT_INTERVAL_MS` (3 sn) tabanlı, katlanarak artan (en fazla 15 sn) aralıkla yeniden denenir ve görüntü başlar |
| Yayında kamera koparsa | FFmpeg çıkar ya da 5 sn paket gelmezse takılma bekçisi süreci sonlandırır; aynı aralıklarla yeniden denenir |
| USB adaptör çıkarılırsa | `WIFI_ADAPTER_NOT_FOUND`; FFmpeg açılmaz, yeniden denenir. Takılınca NetworkManager profili otomatik bağlanır ve görüntü döner |
| Yol yanlışsa | `WIFI_ROUTE_MISMATCH`; kameraya (ve aynı alt ağdaki ev router'ına) bağlantı denenmez |
| İnternet kesilirse | LOCAL ve kamera etkilenmez; REMOTE hub bağlantısı kendi yeniden denemesini yapar |
| Oturum yoksa | FFmpeg çalışmaz, kamera denetimi yapılmaz |

- **Süreç yönetimi:** aynı anda en fazla bir FFmpeg süreci çalışır; durdurma ve kapanışta SIGTERM, ardından SIGKILL uygulanır. Hata durumu `camera.lastError` alanında görünür; aynı hata tekrar tekrar loglanmaz.
- **Düşük gecikme:** `-fflags nobuffer -flags low_delay` (CORBY'de ayrıca `-max_delay` ve zaman damgası ayarları, bkz. [CORBY düşük gecikme ayarları](#corby-düşük-gecikme-ayarları)), kare kopyalama yok (`-fps_mode passthrough`), B-kare ve lookahead yok. Kamera MJPEG verdiği için mevcut libx264 kodlaması kullanılır. Uyumlu H.264 veren bir kamera eklenirse yeniden kodlamasız kopyalama ayrıca doğrulanarak eklenmelidir.

## 7. Geri alma

```bash
# 1) servo-listener'ı USB kameraya döndürün
sed -i 's/^CAMERA_TYPE=.*/CAMERA_TYPE=usb/' "$APP_DIR/.env" && pm2 restart servo-listener --update-env
# 2) NetworkManager profilini kaldırın (rotalar ve kural da kalkar)
sudo "$APP_DIR"/deploy/wifi-camera/rollback.sh
# 3) Doğrulayın
ip -4 rule | grep 'lookup 105' || echo "kamera kuralı yok"
ip -4 route show default
```

`rollback.sh` yalnızca `rascal-wifi-camera` profilini siler. Başka bir yapılandırma değişmediği için yedekten geri yükleme normalde gerekmez; yedekler karşılaştırma için `/var/backups/rascal-wifi-camera/` altındadır.

## 8. Bilinen riskler

- **Diğer Wi-Fi profilleri:** bir arayüze bağlı olmayan profiller (ör. Device Manager'ın oluşturduğu internet profili), kamera kapalıyken USB adaptörde otomatik bağlanabilir ve varsayılan rotayı etkileyebilir. `setup.sh` bunları raporlar; arayüze (wlan0) bağlanmaları önerilir ama bu karar profil sahibine aittir.
- **Kural kullanıcı bazlıdır:** servo-listener kullanıcısının 192.168.1.1'e giden tüm trafiği kameraya gider. Aynı kullanıcıyla ev router'ına (192.168.1.1) SSH/HTTP erişimi o sürede kameraya yönlenir. Ayrı bir servis kullanıcısı bu riski kaldırır.
- **rp_filter:** `rp_filter=1` (katı) olursa kamera yanıtları düşebilir. `check.sh` değeri gösterir; Ubuntu varsayılanı 2'dir (gevşek).
- **RTSP/UDP:** NAT olmayan doğrudan bağlantıda sorun beklenmez. Kamera, Pi'deki bir güvenlik duvarıyla engellenen UDP portları kullanırsa akış gelmez.
- **CPU:** MJPEG çözme ve libx264 kodlama (640×352) Pi 4'te ek CPU kullanır. Pi'de ölçülmedi; `top -d 1` ile izleyin.
- **werift sınırı:** werift 0.28, gelen bağlantı kontrollerinden oluşan aday çiftlerinde `iceFilterCandidatePair` filtresini uygulamıyor. Kamera adaptörü bu yüzden ayrıca teklif SDP'sinden de çıkarılır.

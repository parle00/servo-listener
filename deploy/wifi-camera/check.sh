#!/usr/bin/env bash
# Rascal Wi-Fi kamera bağlantısı — salt okunur doğrulama ve görüntü protokolü testi.
#
# Hiçbir yapılandırmayı değiştirmez. Kontroller:
#   adaptör (MAC ile), NetworkManager profili, kamera ağı IP'si, yönlendirme kuralı,
#   kamera trafiğinin doğru arayüzden çıkması, internet rotası ve DNS, ap0 / hostapd /
#   dnsmasq durumu, rascal-network-guard durumu (yalnızca okunur), kameraya erişim
#   ve görüntü akışı (ffprobe, isteğe bağlı kısa yakalama).
#
# Kullanım (Pi üzerinde):
#   sudo CAMERA_MAC=00:61:11:00:95:e9 CAMERA_HOST=192.168.1.1 SERVICE_USER=faruk ./check.sh
#   CAMERA_PROTOCOL=corby (varsayılan) | rtsp (RTSP_URL ile)
#   CAPTURE_SECONDS=5     kısa görüntü yakalama testi (0: kapalı)
#   CON_NAME=rascal-wifi-camera  ROUTE_TABLE=105
set -uo pipefail

CON_NAME="${CON_NAME:-rascal-wifi-camera}"
ROUTE_TABLE="${ROUTE_TABLE:-105}"
SERVICE_USER="${SERVICE_USER:-${SUDO_USER:-}}"
CAMERA_PROTOCOL="${CAMERA_PROTOCOL:-corby}"
CAPTURE_SECONDS="${CAPTURE_SECONDS:-5}"
FAILED=0

ok() { echo "  [OK]   $*"; }
bad() { echo "  [HATA] $*"; FAILED=1; }
note() { echo "  [BİLGİ] $*"; }
section() { echo; echo "== $*"; }

[ -n "${CAMERA_MAC:-}" ] && [ -n "${CAMERA_HOST:-}" ] && [ -n "$SERVICE_USER" ] || {
  echo "CAMERA_MAC, CAMERA_HOST ve SERVICE_USER gerekli." >&2; exit 2; }
CAMERA_MAC="$(echo "$CAMERA_MAC" | tr 'A-F' 'a-f')"
SERVICE_UID="$(id -u "$SERVICE_USER")" || exit 2
as_service() { if [ "$(id -u)" = "0" ]; then sudo -u "$SERVICE_USER" "$@"; else "$@"; fi; }

case "$CAMERA_PROTOCOL" in
  corby) URL="rtsp://$CAMERA_HOST:7070/webcam" ;;  # CORBY CX034: RTSP/UDP, MJPEG
  rtsp) URL="${RTSP_URL:?RTSP_URL gerekli}" ;;
  *) echo "Bilinmeyen CAMERA_PROTOCOL: $CAMERA_PROTOCOL" >&2; exit 2 ;;
esac

section "USB Wi-Fi adaptörü"
ADAPTER=""
for dev in /sys/class/net/*; do
  [ "$(cat "$dev/address" 2>/dev/null)" = "$CAMERA_MAC" ] && ADAPTER="$(basename "$dev")"
done
if [ -n "$ADAPTER" ]; then ok "MAC $CAMERA_MAC -> $ADAPTER"; else bad "MAC $CAMERA_MAC olan adaptör yok (takılı mı? lsusb | grep 0bda:8176)"; fi

section "NetworkManager"
nmcli -t -f DEVICE,TYPE,STATE,CONNECTION device | sed 's/^/  /'
if nmcli -t -f NAME connection show | grep -Fxq "$CON_NAME"; then
  ok "profil var: $CON_NAME"
  nmcli -g 802-11-wireless.ssid,802-11-wireless.mac-address,ipv4.never-default,ipv4.ignore-auto-dns,ipv4.route-table,ipv4.routing-rules,ipv6.method connection show "$CON_NAME" | sed 's/^/        /'
else
  bad "profil yok: $CON_NAME (önce setup.sh)"
fi

section "Kamera ağı"
if [ -n "$ADAPTER" ]; then
  CAM_IP="$(ip -o -4 addr show dev "$ADAPTER" | awk '{print $4}')"
  if [ -n "$CAM_IP" ]; then ok "$ADAPTER IP: $CAM_IP (DHCP)"; else bad "$ADAPTER IPv4 adresi yok (kamera ağına bağlı değil)"; fi
  note "rp_filter: all=$(sysctl -n net.ipv4.conf.all.rp_filter) $ADAPTER=$(sysctl -n "net.ipv4.conf.$ADAPTER.rp_filter" 2>/dev/null) (1=katı: kamera yanıtları düşebilir; 2=gevşek önerilir)"
fi
if ip -4 rule | grep -q "lookup $ROUTE_TABLE"; then ok "kural: $(ip -4 rule | grep "lookup $ROUTE_TABLE" | head -1)"; else bad "tablo $ROUTE_TABLE için kural yok"; fi
ip -4 route show table "$ROUTE_TABLE" | sed 's/^/        /'
ROUTE_DEV="$(ip -o route get "$CAMERA_HOST" uid "$SERVICE_UID" 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')"
if [ -n "$ADAPTER" ] && [ "$ROUTE_DEV" = "$ADAPTER" ]; then ok "$SERVICE_USER -> $CAMERA_HOST yolu: $ROUTE_DEV"; else bad "$SERVICE_USER -> $CAMERA_HOST yolu: ${ROUTE_DEV:-yok} (beklenen: ${ADAPTER:-adaptör})"; fi

section "İnternet ve yerel ağ (değişmemeli)"
ip -4 route show default | sed 's/^/        /'
if ip -4 route show default | grep -q "dev ${ADAPTER:-__none__}"; then bad "varsayılan rota kamera adaptöründe!"; else ok "varsayılan rota kamera adaptöründe değil"; fi
INET_DEV="$(ip -o route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')"
note "internet çıkışı: ${INET_DEV:-yok}"
if ping -c 1 -W 3 1.1.1.1 >/dev/null 2>&1; then ok "internet erişimi"; else bad "internet erişimi yok"; fi
if getent hosts socket.rascal.com.tr >/dev/null; then ok "DNS çözümleme"; else bad "DNS çözümleme başarısız"; fi
if ip -4 addr show ap0 >/dev/null 2>&1; then ok "ap0: $(ip -o -4 addr show ap0 | awk '{print $4}' | tr '\n' ' ')"; else bad "ap0 yok"; fi
for svc in hostapd dnsmasq; do
  if systemctl is-active --quiet "$svc"; then ok "$svc aktif"; else bad "$svc aktif değil"; fi
done
note "rascal-network-guard.timer: $(systemctl is-enabled rascal-network-guard.timer 2>/dev/null || echo yok) / $(systemctl is-active rascal-network-guard.timer 2>/dev/null || true) (yalnızca okunur; devre dışı kalmalı)"

section "Kamera ve görüntü protokolü ($CAMERA_PROTOCOL)"
if as_service ping -c 2 -W 2 "$CAMERA_HOST" >/dev/null 2>&1; then ok "ping $CAMERA_HOST"; else note "ping yanıtı yok (kamera ICMP'yi engelliyor olabilir)"; fi
if command -v ffprobe >/dev/null; then
  OUT="$(as_service timeout 15 ffprobe -v error -rtsp_transport udp -select_streams v:0 \
    -show_entries stream=codec_name,width,height,avg_frame_rate -of compact=p=0 "$URL" 2>&1)"
  if echo "$OUT" | grep -q "codec_name="; then ok "akış: $OUT"; else bad "ffprobe akış alamadı: $(echo "$OUT" | tail -1)"; fi
else
  bad "ffprobe yok (sudo apt install -y ffmpeg)"
fi
if [ "$CAPTURE_SECONDS" -gt 0 ] 2>/dev/null; then
  CAP="$(as_service timeout $((CAPTURE_SECONDS + 15)) ffmpeg -hide_banner -nostdin -rtsp_transport udp -i "$URL" \
    -t "$CAPTURE_SECONDS" -an -f null - 2>&1 | tr '\r' '\n' | grep -o 'frame= *[0-9]*' | tail -1 | tr -d ' ')"
  FRAMES="${CAP#frame=}"
  if [ -n "$FRAMES" ] && [ "$FRAMES" -gt 0 ] 2>/dev/null; then
    ok "$CAPTURE_SECONDS sn yakalama: $FRAMES kare (~$((FRAMES / CAPTURE_SECONDS)) fps)"
  else
    bad "görüntü yakalanamadı"
  fi
fi

echo
if [ "$FAILED" = "0" ]; then echo "SONUÇ: tüm kontroller geçti."; else echo "SONUÇ: hata var (yukarıdaki [HATA] satırları)."; fi
exit "$FAILED"

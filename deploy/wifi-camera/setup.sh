#!/usr/bin/env bash
# Rascal Wi-Fi kamera bağlantısı — NetworkManager profili (ServoListener'dan bağımsız).
#
# Ayrı USB Wi-Fi adaptörünü (MAC ile bulunur) yalnızca kamera ağına bağlayan kalıcı
# bir profil oluşturur/günceller. Yapmadıkları: NetworkManager'ı ya da ağ servislerini
# yeniden başlatmaz; wlan0, ap0, hostapd, dnsmasq, Rascal Device Manager ve
# rascal-network-guard'a dokunmaz; mevcut başka profilleri değiştirmez.
#
# Yönlendirme: kamera profilinin rotaları ayrı tabloya (ROUTE_TABLE) yazılır ve
# yalnızca SERVICE_USER'ın kamera adresine giden trafiği bir kuralla o tabloya
# yönlendirilir. Böylece internet ağı aynı alt ağda (ör. 192.168.1.0/24) olsa bile
# varsayılan rota, DNS ve SSH etkilenmez.
#
# Kullanım (Pi üzerinde):
#   sudo CAMERA_SSID='CORBY CX034-5ca495' CAMERA_MAC=00:61:11:00:95:e9 \
#        CAMERA_HOST=192.168.1.1 SERVICE_USER=faruk ./setup.sh
#   CAMERA_PSK=...       kamera ağı parolalıysa (boş: açık ağ)
#   CON_NAME=rascal-wifi-camera   ROUTE_TABLE=105
#   DRY_RUN=1            yalnızca yapılacak komutları yazdır (sistem değişmez)
set -euo pipefail

CON_NAME="${CON_NAME:-rascal-wifi-camera}"
ROUTE_TABLE="${ROUTE_TABLE:-105}"
SERVICE_USER="${SERVICE_USER:-${SUDO_USER:-}}"
CAMERA_PSK="${CAMERA_PSK:-}"
DRY_RUN="${DRY_RUN:-0}"

die() { echo "HATA: $*" >&2; exit 1; }
warn() { echo "UYARI: $*" >&2; }
info() { echo "==> $*"; }
run() {
  if [ "$DRY_RUN" = "1" ]; then
    printf '+'; printf ' %q' "$@"; printf '\n'
  else
    "$@"
  fi
}

[ -n "${CAMERA_SSID:-}" ] || die "CAMERA_SSID gerekli (ör. 'CORBY CX034-5ca495')."
[ -n "${CAMERA_MAC:-}" ] || die "CAMERA_MAC gerekli (USB Wi-Fi adaptörünün MAC adresi)."
[ -n "${CAMERA_HOST:-}" ] || die "CAMERA_HOST gerekli (kameranın IP adresi)."
[ -n "$SERVICE_USER" ] || die "SERVICE_USER gerekli (ServoListener'ı çalıştıran kullanıcı)."
CAMERA_MAC="$(echo "$CAMERA_MAC" | tr 'A-F' 'a-f')"
echo "$CAMERA_MAC" | grep -Eq '^([0-9a-f]{2}:){5}[0-9a-f]{2}$' || die "CAMERA_MAC geçersiz: $CAMERA_MAC"
echo "$CAMERA_HOST" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || die "CAMERA_HOST bir IPv4 adresi olmalı: $CAMERA_HOST"
echo "$ROUTE_TABLE" | grep -Eq '^[0-9]+$' || die "ROUTE_TABLE sayı olmalı."
[ "$ROUTE_TABLE" -ge 1 ] && [ "$ROUTE_TABLE" -le 252 ] || die "ROUTE_TABLE 1-252 arasında olmalı (253-255 sistem tablolarıdır)."

if [ "$DRY_RUN" = "1" ]; then
  SERVICE_UID="${SERVICE_UID:-1000}"
else
  [ "$(id -u)" = "0" ] || die "root olarak çalıştırın (sudo)."
  command -v nmcli >/dev/null || die "nmcli bulunamadı (NetworkManager gerekli)."
  SERVICE_UID="$(id -u "$SERVICE_USER")" || die "Kullanıcı bulunamadı: $SERVICE_USER"
  # Kamera adresi bu makinenin kendi adresi olmamalı (ör. AP hâlâ 192.168.1.1 ise).
  if ip -o -4 addr show | awk '{print $4}' | cut -d/ -f1 | grep -Fxq "$CAMERA_HOST"; then
    die "$CAMERA_HOST bu makinenin kendi adresi (ap0?). Önce AP adres geçişini tamamlayın."
  fi
fi

# ---------------------------------------------------------------- 1. yedek
if [ "$DRY_RUN" != "1" ]; then
  BACKUP_DIR="/var/backups/rascal-wifi-camera/$(date +%Y%m%d-%H%M%S)"
  install -d -m 700 "$BACKUP_DIR"
  nmcli -t -f NAME,UUID,TYPE,DEVICE,AUTOCONNECT connection show >"$BACKUP_DIR/nm-connections.txt"
  nmcli device status >"$BACKUP_DIR/nm-devices.txt"
  ip addr >"$BACKUP_DIR/ip-addr.txt"
  ip -4 route show table all >"$BACKUP_DIR/ip4-routes.txt"
  ip -6 route show table all >"$BACKUP_DIR/ip6-routes.txt" 2>/dev/null || true
  ip -4 rule >"$BACKUP_DIR/ip4-rules.txt"
  resolvectl status >"$BACKUP_DIR/resolvectl.txt" 2>/dev/null || true
  [ -d /etc/NetworkManager/system-connections ] && cp -a /etc/NetworkManager/system-connections "$BACKUP_DIR/"
  if nmcli -t -f NAME connection show | grep -Fxq "$CON_NAME"; then
    cp -a "/etc/NetworkManager/system-connections/$CON_NAME.nmconnection" "$BACKUP_DIR/previous-$CON_NAME.nmconnection" 2>/dev/null || true
  fi
  info "Yedek: $BACKUP_DIR (root:root, 700; Wi-Fi parolaları içerebilir)"
fi

# ---------------------------------------------------------------- 2. profil
if [ "$DRY_RUN" = "1" ] || ! nmcli -t -f NAME connection show | grep -Fxq "$CON_NAME"; then
  info "Profil oluşturuluyor: $CON_NAME"
  run nmcli connection add type wifi con-name "$CON_NAME" ssid "$CAMERA_SSID" connection.autoconnect no
else
  info "Profil güncelleniyor: $CON_NAME"
fi

# Adaptör MAC ile eşlenir (arayüz adı değişse de bulunur); varsayılan rota, DNS ve
# IPv6 kamera ağından alınmaz; rotalar ayrı tabloda, yalnızca kamera adresi için kural.
run nmcli connection modify "$CON_NAME" \
  802-11-wireless.ssid "$CAMERA_SSID" \
  802-11-wireless.mode infrastructure \
  802-11-wireless.mac-address "$CAMERA_MAC" \
  connection.interface-name "" \
  connection.autoconnect yes \
  connection.autoconnect-retries 0 \
  ipv4.method auto \
  ipv4.never-default yes \
  ipv4.ignore-auto-dns yes \
  ipv4.dns "" \
  ipv4.route-table "$ROUTE_TABLE" \
  ipv4.routing-rules "priority $ROUTE_TABLE to $CAMERA_HOST/32 uidrange $SERVICE_UID-$SERVICE_UID table $ROUTE_TABLE" \
  ipv6.method disabled \
  ipv6.never-default yes \
  ipv6.ignore-auto-dns yes

if [ -n "$CAMERA_PSK" ]; then
  # Parola nmcli argümanı olarak kısa süreliğine süreç listesinde görünebilir.
  run nmcli connection modify "$CON_NAME" wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$CAMERA_PSK"
else
  info "CAMERA_PSK boş: açık (parolasız) kamera ağı varsayıldı."
fi

# ---------------------------------------------------------------- 3. etkinleştir
ADAPTER=""
if [ "$DRY_RUN" != "1" ]; then
  for dev in /sys/class/net/*; do
    if [ "$(cat "$dev/address" 2>/dev/null)" = "$CAMERA_MAC" ]; then ADAPTER="$(basename "$dev")"; fi
  done
fi
if [ -n "$ADAPTER" ]; then
  STATE="$(nmcli -t -f DEVICE,STATE device | awk -F: -v d="$ADAPTER" '$1==d{print $2}')"
  [ "$STATE" = "unmanaged" ] && warn "$ADAPTER NetworkManager tarafından yönetilmiyor (unmanaged); profil bu cihazda etkinleşmez."
  info "Adaptör: $ADAPTER — yalnızca bu profil etkinleştiriliyor"
  run nmcli connection up "$CON_NAME" || warn "Şu an bağlanılamadı (kamera kapalı olabilir); otomatik bağlantı yeniden deneyecek."
elif [ "$DRY_RUN" = "1" ]; then
  run nmcli connection up "$CON_NAME"
else
  warn "MAC $CAMERA_MAC olan adaptör takılı değil; takıldığında profil otomatik bağlanır."
fi

# ---------------------------------------------------------------- 4. denetim
# Arayüze bağlanmamış başka Wi-Fi profilleri, kamera ağı yokken USB adaptörde
# otomatik bağlanabilir. Değiştirilmez; yalnızca raporlanır.
if [ "$DRY_RUN" != "1" ]; then
  nmcli -t -f NAME,TYPE connection show | while IFS=: read -r name type; do
    [ "$type" = "802-11-wireless" ] || continue
    [ "$name" = "$CON_NAME" ] && continue
    bound="$(nmcli -g connection.interface-name,802-11-wireless.mac-address connection show "$name" 2>/dev/null | tr -d '\n:')"
    if [ -z "$bound" ]; then
      warn "'$name' Wi-Fi profili bir arayüze bağlı değil; USB adaptörde de otomatik bağlanabilir."
      echo "       Önerilen (elle, profil sahibinin onayıyla): nmcli connection modify '$name' connection.interface-name wlan0"
    fi
  done
fi

info "Tamam. Doğrulama: sudo CAMERA_MAC=$CAMERA_MAC CAMERA_HOST=$CAMERA_HOST SERVICE_USER=$SERVICE_USER ./check.sh"

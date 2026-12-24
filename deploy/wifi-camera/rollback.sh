#!/usr/bin/env bash
# Rascal Wi-Fi kamera bağlantısını geri al: yalnızca setup.sh'in oluşturduğu profili siler.
#
# NetworkManager profili silinince bağlantı kapanır; profilin ayrı tablodaki rotaları
# ve yönlendirme kuralı da NetworkManager tarafından kaldırılır. wlan0, ap0, hostapd,
# dnsmasq, rascal-network-guard ve diğer profiller değiştirilmez; NetworkManager
# yeniden başlatılmaz.
#
# Kullanım: sudo ./rollback.sh   (CON_NAME=rascal-wifi-camera ROUTE_TABLE=105)
# ServoListener'da önce CAMERA_TYPE=usb (ya da satırı silin) + pm2 restart.
set -euo pipefail

CON_NAME="${CON_NAME:-rascal-wifi-camera}"
ROUTE_TABLE="${ROUTE_TABLE:-105}"
[ "$(id -u)" = "0" ] || { echo "root olarak çalıştırın (sudo)." >&2; exit 1; }

if nmcli -t -f NAME connection show | grep -Fxq "$CON_NAME"; then
  nmcli connection delete "$CON_NAME"
  echo "==> Profil silindi: $CON_NAME"
else
  echo "==> Profil zaten yok: $CON_NAME"
fi

sleep 1
if ip -4 rule | grep -q "lookup $ROUTE_TABLE"; then
  echo "UYARI: tablo $ROUTE_TABLE kuralı hâlâ var:" >&2
  ip -4 rule | grep "lookup $ROUTE_TABLE" >&2
  echo "       Elle kaldırmak için: sudo ip rule del table $ROUTE_TABLE" >&2
else
  echo "==> Kamera yönlendirme kuralı yok."
fi
echo "==> Varsayılan rota:"
ip -4 route show default
echo "Yedekler: /var/backups/rascal-wifi-camera/ (başka bir değişiklik gerekirse oradan karşılaştırın)."

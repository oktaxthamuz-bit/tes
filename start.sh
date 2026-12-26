#!/data/data/com.termux/files/usr/bin/bash
set -e

cd "$(dirname "$0")"

echo "Menjalankan HIMA Downloader Server..."
echo "Buka browser HP lalu kunjungi: http://localhost:3000"
echo "Tekan Ctrl + C untuk menghentikan server."
node server.js

#!/data/data/com.termux/files/usr/bin/bash
set -e

cd "$(dirname "$0")"

echo "=== [1/4] Memperbarui paket Termux ==="
pkg update -y && pkg upgrade -y

echo "=== [2/4] Memasang Node.js, Python, dan FFmpeg ==="
pkg install -y nodejs python ffmpeg

echo "=== [3/4] Memasang / memperbarui yt-dlp ==="
python -m pip install --upgrade yt-dlp

echo "=== [4/4] Memasang dependensi server ==="
npm install --omit=dev

echo ""
echo "Selesai! Jalankan server dengan:"
echo "  bash start.sh"
echo "Lalu buka di browser HP:"
echo "  http://localhost:3000"

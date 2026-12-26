# HIMA Downloader v3 (Frontend + Backend API)

Paket lengkap pengunduh video & audio (TikTok, Instagram, Facebook) dengan pilihan **Download Biasa (SD)**, **Download HD 1080p**, dan **Download Audio MP3**, lengkap dengan animasi **GSAP + ScrollTrigger**.

Frontend (`public/index.html`) sudah terhubung otomatis ke backend (`server.js`) — tidak perlu lagi mengubah `CONFIG` atau `API_ENDPOINT`.

## Struktur File
- `server.js` — Backend API Node.js + Express (`yt-dlp` & `ffmpeg`)
- `package.json` — Konfigurasi dependensi (`express`, `cors`)
- `public/index.html` — Tampilan HP (mobile-only maks. 430px)
- `install-termux.sh` — Skrip instalasi otomatis untuk HP Android (Termux)
- `start.sh` — Skrip menjalankan server di Termux
- `Dockerfile` & `.dockerignore` — Siap deploy ke VPS / hosting berbasis Docker

---

## Opsi A: Jalankan Langsung di HP Android (Termux)

1. Ekstrak file `hima-downloader-v3.zip` ke penyimpanan HP (misalnya folder `Download`).
2. Buka aplikasi **Termux**, berikan izin penyimpanan (jika belum pernah):
   ```bash
   termux-setup-storage
   ```
3. Salin folder ke home Termux agar `npm install` berjalan lancar:
   ```bash
   cp -r ~/storage/downloads/hima-downloader-v3 ~/
   cd ~/hima-downloader-v3
   ```
4. Jalankan instalasi (cukup sekali):
   ```bash
   bash install-termux.sh
   ```
5. Nyalakan server:
   ```bash
   bash start.sh
   ```
6. Buka browser HP (Chrome/lainnya), kunjungi:
   ```
   http://localhost:3000
   ```
   Pastikan lencana di pojok kanan atas berwarna hijau bertuliskan **API Aktif**.

> Jika suatu saat tautan platform gagal karena perubahan sistem TikTok/IG/FB, perbarui `yt-dlp` di Termux:
> `python -m pip install --upgrade yt-dlp`

---

## Opsi B: Deploy Online (Hosting Cloud / VPS dengan Docker)

1. Unggah seluruh isi folder `hima-downloader-v3` ke repositori GitHub atau VPS.
2. Deploy menggunakan `Dockerfile` yang sudah disertakan (port otomatis membaca `process.env.PORT` dengan default `3000`).
3. *(Opsional)* Jika memakai domain HTTPS di balik reverse proxy, atur environment variable:
   ```
   PUBLIC_BASE_URL=https://domain-anda.com
   ```
4. Setelah online, buka alamat HTTPS hosting di browser HP. Frontend otomatis terhubung ke API yang sama.

---

## Endpoint API
- `GET /api/health` — Cek status server, `yt-dlp`, dan `ffmpeg`
- `POST /api/download` — Body JSON `{ "url": "https://..." }` untuk mengambil metadata & ukuran
- `POST /api/prepare` — Body JSON `{ "url": "https://...", "type": "standard" | "hd" | "audio", "title": "..." }` untuk menyiapkan file di server
- `GET /api/file/:id` — Mengunduh file hasil proses ke HP (kedaluwarsa otomatis dalam 10 menit)

## Catatan Penggunaan
- Kualitas **1080p** bergantung pada resolusi asli video yang diunggah kreator.
- Konversi **MP3** dan penggabungan **HD 1080p** membutuhkan **FFmpeg**.
- Gunakan hanya untuk mengunduh konten milik Anda sendiri atau yang memiliki izin pemilik hak cipta.

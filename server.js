const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");

const execFileAsync = promisify(execFile);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const YTDLP_BIN = process.env.YTDLP_BIN || "yt-dlp";
const FFMPEG_BIN = process.env.FFMPEG_BIN || "ffmpeg";

const TMP_ROOT = path.join(__dirname, "tmp");
const JOB_TTL_MS = 10 * 60 * 1000; // 10 menit
const DOWNLOAD_GRACE_MS = 2 * 60 * 1000; // 2 menit setelah unduhan dimulai (aman untuk retry browser HP)
const MAX_ACTIVE_JOBS = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 20;

const ALLOWED_DOMAINS = [
  "tiktok.com",
  "instagram.com",
  "instagr.am",
  "facebook.com",
  "fb.watch",
  "fb.com",
  "fb.gg"
];

app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(cors());
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "public")));

const jobs = new Map();
const rateBuckets = new Map();
const toolsCache = {
  checkedAt: 0,
  ytdlp: { ok: false, version: "" },
  ffmpeg: { ok: false, version: "" }
};

async function ensureTmpRoot() {
  await fsp.mkdir(TMP_ROOT, { recursive: true });
}

async function clearStaleTmpRoot() {
  await ensureTmpRoot();
  const entries = await fsp.readdir(TMP_ROOT).catch(() => []);
  await Promise.all(
    entries.map((entry) =>
      fsp.rm(path.join(TMP_ROOT, entry), { recursive: true, force: true }).catch(() => {})
    )
  );
}

async function removeJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  jobs.delete(jobId);
  await fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
}

async function cleanupExpiredJobs() {
  const now = Date.now();
  const toDelete = [];
  for (const [id, job] of jobs.entries()) {
    if (job.expiresAt <= now) {
      toDelete.push(id);
    }
  }
  await Promise.all(toDelete.map((id) => removeJob(id)));

  for (const [ip, bucket] of rateBuckets.entries()) {
    if (bucket.resetAt <= now) {
      rateBuckets.delete(ip);
    }
  }
}

setInterval(() => {
  cleanupExpiredJobs().catch(() => {});
}, 60 * 1000).unref();

function checkRateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  let bucket = rateBuckets.get(ip);

  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }

  bucket.count += 1;
  if (bucket.count > RATE_LIMIT_MAX) {
    return res.status(429).json({
      error: "Terlalu banyak permintaan. Tunggu 1 menit lalu coba lagi."
    });
  }
  return next();
}

function validateVideoUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  const host = parsed.hostname.toLowerCase();
  const allowed = ALLOWED_DOMAINS.some((domain) => host === domain || host.endsWith("." + domain));
  if (!allowed) return null;

  return parsed.toString();
}

function formatPlatformName(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.includes("tiktok")) return "TikTok";
    if (host.includes("insta")) return "Instagram";
    if (host.includes("facebook") || host.includes("fb.")) return "Facebook";
  } catch {
    // ignore
  }
  return "Video";
}

function formatDuration(seconds) {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num <= 0) return "00:00";
  const total = Math.floor(num);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (num >= 1024 * 1024 * 1024) return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(num / 1024))} KB`;
}

function sanitizeFilename(title, suffix, ext) {
  const cleanTitle = String(title || "hima-downloader")
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
    .trim()
    .replace(/\s+/g, "_")
    .slice(0, 48);
  return `${cleanTitle || "hima-downloader"}-${suffix}.${ext}`;
}

function getBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) {
    return process.env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  }
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto = forwardedProto
    ? String(forwardedProto).split(",")[0].trim()
    : req.protocol || "http";
  return `${proto}://${req.get("host")}`;
}

function isWatermarkedFormat(f) {
  const note = `${f?.format_note || ""} ${f?.format_id || ""}`.toLowerCase();
  return note.includes("watermark");
}

function estimateStreamBytes(formats, maxHeight, exactMinHeight, wantAudioOnly) {
  if (!Array.isArray(formats) || formats.length === 0) return 0;

  if (wantAudioOnly) {
    const audioOnly = formats
      .filter((f) => f.vcodec === "none" && f.acodec && f.acodec !== "none")
      .sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0));
    const best = audioOnly[0];
    return best?.filesize || best?.filesize_approx || 0;
  }

  const clean = formats.filter((f) => !isWatermarkedFormat(f));
  const pool = clean.length > 0 ? clean : formats;

  // Cari format gabungan (video + audio) terlebih dahulu
  const muxed = pool
    .filter(
      (f) =>
        f.vcodec &&
        f.vcodec !== "none" &&
        f.acodec &&
        f.acodec !== "none" &&
        (f.height || 0) > 0 &&
        (f.height || 0) <= maxHeight &&
        (f.height || 0) >= exactMinHeight
    )
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.tbr || 0) - (a.tbr || 0));

  if (muxed[0] && (muxed[0].filesize || muxed[0].filesize_approx)) {
    return muxed[0].filesize || muxed[0].filesize_approx;
  }

  // Jika video dan audio terpisah (umum untuk 1080p)
  const videoOnly = pool
    .filter(
      (f) =>
        f.vcodec &&
        f.vcodec !== "none" &&
        (f.height || 0) > 0 &&
        (f.height || 0) <= maxHeight &&
        (f.height || 0) >= exactMinHeight
    )
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.tbr || 0) - (a.tbr || 0))[0];

  const audioOnly = pool
    .filter((f) => f.vcodec === "none" && f.acodec && f.acodec !== "none")
    .sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];

  const vBytes = videoOnly?.filesize || videoOnly?.filesize_approx || 0;
  const aBytes = audioOnly?.filesize || audioOnly?.filesize_approx || 0;
  if (vBytes > 0 && aBytes > 0) return vBytes + aBytes;
  return vBytes || aBytes || 0;
}

function getBestResolutionLabel(formats) {
  if (!Array.isArray(formats)) return "HD";
  const maxH = formats.reduce((acc, f) => {
    if (f.vcodec && f.vcodec !== "none" && Number.isFinite(f.height)) {
      return Math.max(acc, f.height);
    }
    return acc;
  }, 0);
  if (maxH >= 1080) return "1080p";
  if (maxH >= 720) return `${maxH}p`;
  if (maxH > 0) return `${maxH}p`;
  return "HD";
}

async function checkTools(force = false) {
  const now = Date.now();
  if (!force && now - toolsCache.checkedAt < 60 * 1000) {
    return toolsCache;
  }

  toolsCache.checkedAt = now;

  try {
    const { stdout } = await execFileAsync(YTDLP_BIN, ["--version"], { timeout: 8000 });
    toolsCache.ytdlp = { ok: true, version: stdout.trim().split("\n")[0] || "OK" };
  } catch {
    toolsCache.ytdlp = { ok: false, version: "" };
  }

  try {
    const { stdout } = await execFileAsync(FFMPEG_BIN, ["-version"], { timeout: 8000 });
    const firstLine = (stdout.trim().split("\n")[0] || "").replace(/^ffmpeg version\s+/i, "").split(" ")[0];
    toolsCache.ffmpeg = { ok: true, version: firstLine || "OK" };
  } catch {
    toolsCache.ffmpeg = { ok: false, version: "" };
  }

  return toolsCache;
}

function mapYtDlpError(err) {
  const msg = String(err?.stderr || err?.message || "");
  if (/ENOENT/i.test(msg)) {
    return "Program yt-dlp belum terpasang di server. Jalankan bash install-termux.sh (di Termux) atau gunakan Dockerfile.";
  }
  if (/timed?\s*out|killed/i.test(msg)) {
    return "Waktu proses habis. Coba lagi atau pilih kualitas Download Biasa.";
  }
  if (/private|login|sign in|cookies|registered users|authentication/i.test(msg)) {
    return "Video bersifat privat atau memerlukan login sehingga tidak dapat diunduh.";
  }
  if (/not available|removed|deleted|404|unsupported url/i.test(msg)) {
    return "Video tidak ditemukan, sudah dihapus, atau format tautan belum didukung.";
  }
  return "Gagal memproses video dari tautan ini. Pastikan tautan publik dan yt-dlp sudah diperbarui.";
}

// 1. Cek status server, yt-dlp, dan ffmpeg
app.get("/api/health", async (_req, res) => {
  const tools = await checkTools(true);
  res.json({
    ok: true,
    ready: tools.ytdlp.ok,
    ytdlp: tools.ytdlp,
    ffmpeg: tools.ffmpeg,
    active_jobs: jobs.size
  });
});

// 2. Ambil metadata video (SD, HD 1080p, Audio MP3)
app.post("/api/download", checkRateLimit, async (req, res) => {
  const safeUrl = validateVideoUrl(req.body?.url);
  if (!safeUrl) {
    return res.status(400).json({
      error: "URL tidak valid. Gunakan tautan publik dari TikTok, Instagram, atau Facebook."
    });
  }

  const tools = await checkTools();
  if (!tools.ytdlp.ok) {
    return res.status(503).json({
      error: "yt-dlp belum terpasang di server. Jalankan skrip instalasi terlebih dahulu."
    });
  }

  try {
    const { stdout } = await execFileAsync(
      YTDLP_BIN,
      [
        "-J",
        "--no-playlist",
        "--no-warnings",
        "--socket-timeout",
        "20",
        "--retries",
        "2",
        "--",
        safeUrl
      ],
      { timeout: 45000, maxBuffer: 20 * 1024 * 1024 }
    );

    const info = JSON.parse(stdout);
    const formats = Array.isArray(info.formats) ? info.formats : [];
    const baseUrl = getBaseUrl(req);

    const sdBytes = estimateStreamBytes(formats, 720, 1, false);
    const hdBytes =
      estimateStreamBytes(formats, 1080, 720, false) ||
      estimateStreamBytes(formats, 1080, 1, false);
    const audioBytes = estimateStreamBytes(formats, 0, 0, true);
    const bestRes = getBestResolutionLabel(formats);

    const rawAuthor = info.uploader_id || info.uploader || info.channel || "kreator";
    const formattedAuthor = String(rawAuthor).startsWith("@")
      ? String(rawAuthor)
      : `@${String(rawAuthor).replace(/\s+/g, "_")}`;

    return res.json({
      platform: formatPlatformName(safeUrl),
      source_url: safeUrl,
      title: String(info.title || info.description || "Video siap diunduh").slice(0, 140),
      author: formattedAuthor.slice(0, 48),
      duration: formatDuration(info.duration),
      thumbnail: typeof info.thumbnail === "string" ? info.thumbnail : "",
      best_resolution: bestRes,
      standard_size: formatBytes(sdBytes) || "SD",
      hd_size: formatBytes(hdBytes) || bestRes,
      audio_size: formatBytes(audioBytes) || "MP3",
      ffmpeg_ready: tools.ffmpeg.ok,
      // Endpoint siap pakai untuk frontend
      prepare_url: `${baseUrl}/api/prepare`
    });
  } catch (err) {
    console.error("[metadata error]", err?.stderr || err?.message);
    return res.status(500).json({ error: mapYtDlpError(err) });
  }
});

// 3. Siapkan file (unduh + gabung HD 1080p / ekstrak MP3) lalu kirim tautan unduhan instan
app.post("/api/prepare", checkRateLimit, async (req, res) => {
  const safeUrl = validateVideoUrl(req.body?.url);
  const type = String(req.body?.type || "standard");
  const titleHint = String(req.body?.title || "hima-downloader");

  if (!safeUrl || !["standard", "hd", "audio"].includes(type)) {
    return res.status(400).json({ error: "Permintaan unduhan tidak valid." });
  }

  const tools = await checkTools();
  if (!tools.ytdlp.ok) {
    return res.status(503).json({ error: "yt-dlp belum terpasang di server." });
  }

  if (type === "audio" && !tools.ffmpeg.ok) {
    return res.status(503).json({
      error: "Konversi MP3 membutuhkan FFmpeg. Install FFmpeg terlebih dahulu di server/Termux."
    });
  }

  if (jobs.size >= MAX_ACTIVE_JOBS) {
    await cleanupExpiredJobs();
    if (jobs.size >= MAX_ACTIVE_JOBS) {
      return res.status(503).json({
        error: "Server sedang memproses terlalu banyak unduhan. Coba lagi sebentar."
      });
    }
  }

  await ensureTmpRoot();
  const jobId = crypto.randomUUID();
  const jobDir = path.join(TMP_ROOT, jobId);
  await fsp.mkdir(jobDir, { recursive: true });

  const outTemplate = path.join(jobDir, "media.%(ext)s");
  let args;
  let ext;
  let mime;
  let suffix;

  const commonArgs = [
    "--no-playlist",
    "--no-warnings",
    "--force-overwrites",
    "--socket-timeout",
    "20",
    "--retries",
    "3"
  ];

  if (type === "audio") {
    ext = "mp3";
    mime = "audio/mpeg";
    suffix = "audio";
    args = [
      ...commonArgs,
      "-x",
      "--audio-format",
      "mp3",
      "--audio-quality",
      "0",
      "-o",
      outTemplate,
      "--",
      safeUrl
    ];
  } else if (type === "hd") {
    ext = "mp4";
    mime = "video/mp4";
    suffix = "1080p";
    if (tools.ffmpeg.ok) {
      args = [
        ...commonArgs,
        "-f",
        "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080][ext=mp4]/best[height<=1080]/best",
        "--merge-output-format",
        "mp4",
        "-o",
        outTemplate,
        "--",
        safeUrl
      ];
    } else {
      args = [
        ...commonArgs,
        "-f",
        "best[height<=1080][ext=mp4]/best[ext=mp4]/best",
        "-o",
        outTemplate,
        "--",
        safeUrl
      ];
    }
  } else {
    ext = "mp4";
    mime = "video/mp4";
    suffix = "sd";
    if (tools.ffmpeg.ok) {
      args = [
        ...commonArgs,
        "-f",
        "best[height<=720][ext=mp4]/bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best",
        "--merge-output-format",
        "mp4",
        "-o",
        outTemplate,
        "--",
        safeUrl
      ];
    } else {
      args = [
        ...commonArgs,
        "-f",
        "best[height<=720][ext=mp4]/best[ext=mp4]/best",
        "-o",
        outTemplate,
        "--",
        safeUrl
      ];
    }
  }

  try {
    await execFileAsync(YTDLP_BIN, args, {
      timeout: 180000,
      maxBuffer: 10 * 1024 * 1024
    });

    const files = await fsp.readdir(jobDir);
    const chosen = files.find((f) => f.toLowerCase().endsWith(`.${ext}`)) || files[0];
    if (!chosen) {
      throw new Error("File hasil unduhan tidak ditemukan.");
    }

    const filePath = path.join(jobDir, chosen);
    const actualExt = path.extname(chosen).replace(/^\./, "").toLowerCase() || ext;
    const stats = await fsp.stat(filePath);
    const filename = sanitizeFilename(titleHint, suffix, actualExt);

    jobs.set(jobId, {
      dir: jobDir,
      filePath,
      filename,
      mime: actualExt === "mp3" ? "audio/mpeg" : mime,
      size: stats.size,
      expiresAt: Date.now() + JOB_TTL_MS
    });

    const baseUrl = getBaseUrl(req);
    return res.json({
      download_url: `${baseUrl}/api/file/${jobId}`,
      filename,
      size: formatBytes(stats.size),
      type
    });
  } catch (err) {
    await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    console.error("[prepare error]", err?.stderr || err?.message);
    return res.status(500).json({ error: mapYtDlpError(err) });
  }
});

// 4. Kirim file siap unduh ke browser HP
app.get("/api/file/:id", (req, res) => {
  const jobId = String(req.params.id || "");
  const job = jobs.get(jobId);

  if (!job || job.expiresAt <= Date.now() || !fs.existsSync(job.filePath)) {
    removeJob(jobId).catch(() => {});
    return res.status(404).send("Tautan unduhan sudah kedaluwarsa. Silakan ulangi tombol download.");
  }

  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Type", job.mime);

  return res.download(job.filePath, job.filename, (err) => {
    // Beri jeda 2 menit agar download manager HP yang mengulang permintaan tetap berhasil
    if (jobs.has(jobId)) {
      const current = jobs.get(jobId);
      current.expiresAt = Math.min(current.expiresAt, Date.now() + DOWNLOAD_GRACE_MS);
    }
    if (err && !res.headersSent) {
      res.status(500).send("Gagal mengirim file.");
    }
  });
});

// Tangkap route SPA fallback jika bukan /api/*
app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/")) return next();
  return res.sendFile(path.join(__dirname, "public", "index.html"));
});

async function startServer() {
  await clearStaleTmpRoot();
  const tools = await checkTools(true);

  app.listen(PORT, HOST, () => {
    console.log("========================================");
    console.log(`HIMA Downloader Server aktif!`);
    console.log(`Alamat lokal : http://localhost:${PORT}`);
    console.log(`yt-dlp       : ${tools.ytdlp.ok ? "OK (" + tools.ytdlp.version + ")" : "BELUM TERPASANG"}`);
    console.log(`ffmpeg       : ${tools.ffmpeg.ok ? "OK (" + tools.ffmpeg.version + ")" : "BELUM TERPASANG"}`);
    console.log("========================================");
  });
}

function handleShutdown() {
  clearStaleTmpRoot().finally(() => process.exit(0));
}

process.on("SIGINT", handleShutdown);
process.on("SIGTERM", handleShutdown);

startServer().catch((err) => {
  console.error("Gagal menjalankan server:", err);
  process.exit(1);
});

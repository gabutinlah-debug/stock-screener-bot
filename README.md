# Bot Telegram Screener Saham IDX & US

Bot otomatis untuk memindai saham Indonesia (IDX) dan Amerika Serikat (US) setiap hari bursa tutup, lalu mengirim ringkasan sinyal ke Telegram Anda.

- **100% Gratis tanpa kartu kredit**: berjalan di server cloud GitHub Actions (kuota gratis GitHub Actions sangat cukup untuk 2x scan harian ringan).
- **Berjalan tanpa laptop menyala**: setelah setup selesai, semua berjalan otomatis dan bisa dipantau atau dipicu manual langsung dari aplikasi browser/HP.
- **Satu arah (hanya kirim notifikasi)**: tidak perlu server 24 jam.

---

## Penjelasan Setiap File (Bahasa Sederhana)

- **`idx.txt`**: Daftar 50 kode saham Indonesia paling likuid (akhiran `.JK`, contoh `BBCA.JK`). Satu kode per baris, mudah ditambah/dihapus.
- **`us.txt`**: Daftar 50 kode saham besar AS (komponen S&P 100, contoh `AAPL`, `NVDA`). Satu kode per baris.
- **`config.yaml`**: Pusat pengaturan bot. Anda bisa menyalakan/mematikan pasar (`idx`/`us`), filter likuiditas, menyalakan/mematikan indikator (`enabled: true/false`), memilih mode gabungan (`AND` / `OR`), mengatur batas Stop Loss / hari tahan, serta parameter backtest.
- **`active_signals.json`**: Catatan "ingatan" bot agar tahu saham mana yang sedang dipantau, sejak tanggal berapa, di harga berapa, sudah berapa hari bursa berjalan, dan mencegah sinyal beli dikirim berulang-ulang.
- **`indicators/`**: Folder berisi otak aturan teknikal. Setiap indikator adalah satu file/class terpisah:
  - `base.py`: Cetakan dasar (aturan seragam) untuk semua indikator.
  - `ma_pullback.py`: Indikator utama (harga di bawah minimal 3 dari 4 SMA: 5, 21, 63, 252 + sedang turun beruntun).
  - `rsi_oversold.py`: Indikator opsional RSI(14) < 35.
  - `volume_spike.py`: Indikator opsional lonjakan volume > 1.5x rata-rata 20 hari.
  - `__init__.py`: Penghubung semua indikator, penggabung `AND`/`OR`, dan pengecek aturan jual (exit) global.
- **`data_fetcher.py`**: Penarik data harga harian dari Yahoo Finance (`yfinance` dengan `auto_adjust=True`) dan penyaring saham yang sepi transaksi.
- **`storage.py`**: Pembaca dan penulis `active_signals.json` secara aman (jika file kosong atau rusak, bot otomatis mulai ulang dari `{}` tanpa crash).
- **`notifier.py`**: Pembuat format laporan ringkasan dan pengirim pesan ke Telegram (otomatis memecah pesan jika melebihi batas 4096 karakter).
- **`screener.py`**: Program utama yang dijalankan oleh GitHub Actions untuk mengecek posisi aktif, mencari sinyal baru, memperbarui `active_signals.json`, dan mengirim laporan ke Telegram.
- **`backtest.py`**: Alat uji historis (misalnya 5 tahun ke belakang) memakai logika indikator yang persis sama dengan `screener.py`, lengkap dengan biaya transaksi dan pemisahan data latih (In-Sample) vs data uji (Out-of-Sample).
- **`.github/workflows/screener_idx.yml`**: Jadwal otomatis untuk bursa Indonesia (Senin–Jumat ~16:30 WIB).
- **`.github/workflows/screener_us.yml`**: Jadwal otomatis untuk bursa AS (Selasa–Sabtu ~04:30 WIB agar penutupan Jumat AS ikut ter-scan Sabtu pagi WIB).
- **`requirements.txt`**: Daftar pustaka Python yang dibutuhkan (`yfinance`, `pandas`, `requests`, `PyYAML`).

---

## Langkah Setup dari Nol (Bisa Dilakukan dari HP/Laptop)

### Langkah 1: Buat Bot Telegram & Ambil Token
1. Buka Telegram, cari **`@BotFather`** (centang biru).
2. Ketik `/newbot` lalu ikuti petunjuk:
   - Masukkan nama bot (misal: `Screener Sahamku`).
   - Masukkan username bot yang berakhiran `bot` (misal: `screener_sahamku_bot`).
3. Anda akan mendapat **HTTP API Token** (contoh bentuknya: `123456789:ABCDefGhIJKlmNoPQRsTUVwxyZ`). Simpan baik-baik, jangan dibagikan ke orang lain.
4. Klik link bot baru Anda di pesan `@BotFather`, lalu tekan tombol **START** (wajib agar bot boleh mengirimi Anda pesan).

### Langkah 2: Ambil Chat ID Telegram Anda
1. Cari bot **`@userinfobot`** di Telegram, lalu tekan **START**.
2. Catat angka **Id** yang muncul (contoh: `987654321`). Itu adalah `TELEGRAM_CHAT_ID` Anda.

### Langkah 3: Buat Repository GitHub & Upload Folder Ini
1. Daftar/login akun gratis di [github.com](https://github.com) (tidak perlu kartu kredit).
2. Buat repository baru (boleh **Private** maupun **Public**). Disarankan **Private** agar `active_signals.json` pribadi Anda hanya terlihat oleh Anda.
3. Upload seluruh isi folder `stock-screener-bot` ini ke repository tersebut (pastikan folder `.github/workflows/` ikut ter-upload di root repository).

### Langkah 4: Masukkan Rahasia ke GitHub Secrets
1. Buka repository Anda di GitHub -> tab **Settings**.
2. Di menu kiri, pilih **Secrets and variables** -> **Actions**.
3. Klik **New repository secret** dan buat 2 secret berikut:
   - Name: `TELEGRAM_TOKEN` | Secret: *(isi token dari @BotFather)*
   - Name: `TELEGRAM_CHAT_ID` | Secret: *(isi angka ID dari @userinfobot)*

### Langkah 5: Aktifkan Izin Write & Uji Coba Manual dari HP
1. Masuk ke **Settings** -> **Actions** -> **General** -> bagian **Workflow permissions**, pastikan pilih **Read and write permissions**, lalu klik **Save**.
2. Buka tab **Actions** di repository GitHub Anda.
3. Pilih **Screener Saham IDX** (atau **Screener Saham US**), lalu klik **Run workflow** -> **Run workflow**.
4. Tunggu sekitar 1–2 menit. Jika berhasil (centang hijau), notifikasi ringkasan akan langsung masuk ke Telegram Anda!
5. Setelah itu, bot akan berjalan otomatis setiap hari bursa tutup tanpa perlu menyentuh laptop.

---

## Menu Interaktif di Telegram

Bot interaktif berjalan di Cloudflare Worker gratis (`cloudflare-worker/worker.js`).

- **`/start`**: muncul tombol **Scan Saham Indo (IDX)**, **Scan Saham AS (US)**, dan **Cek Berita Saham**.
  - Scan: pilih indikator (MA Pullback / RSI Oversold / Volume Spike), mode AND/OR, dan min turun, lalu tekan **Jalankan Scan Sekarang**. Hasil masuk sekitar 45 detik kemudian.
  - Cek Berita: pilih pasar, lalu ketik kode saham (contoh `BBCA` atau `AAPL`). Bot mengirim 10 berita terbaru 7 hari terakhir dari Google News.
- **`/berita BBCA`**: langsung cek berita saham Indonesia.
- **`/news AAPL`**: langsung cek berita saham AS.
- Ketik kode saham saja (contoh `TLKM`): bot akan bertanya mau cari di berita Indo atau AS.

---

## Cara Edit Saham, Indikator, dan Backtest

- **Edit daftar saham**: Buka `idx.txt` atau `us.txt` langsung di GitHub (ikon pensil / Edit), tambah/hapus ticker per baris, lalu Commit.
- **Menyalakan/mematikan indikator**: Edit `config.yaml`, ubah `enabled: true` atau `enabled: false`, dan atur `combine_mode: "AND"` atau `"OR"`.
- **Menambah indikator baru**:
  1. Buat file baru di folder `indicators/`, turunkan dari `BaseIndicator` (`check_entry(df) -> (bool, dict)`).
  2. Daftarkan di `INDICATOR_REGISTRY` dalam `indicators/__init__.py`.
  3. Tambahkan konfigurasi indikator tersebut di `config.yaml`.
- **Menjalankan Backtest** (opsional di laptop atau Codespaces):
  ```bash
  pip install -r requirements.txt
  python backtest.py --market idx --period 5y
  python backtest.py --market us --period 5y --compare
  ```

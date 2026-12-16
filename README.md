# PDF Studio Pro Desktop

Aplikasi desktop Windows (Electron + MuPDF WebAssembly) dengan **12 alat PDF lengkap setara Adobe Acrobat Pro**, berjalan **100% offline** di komputer Anda tanpa mengirim dokumen ke internet.

## Daftar Lengkap 12 Alat PDF Studio Pro

### Keamanan & Privasi
1. **Buka Kunci PDF (Batch & ZIP)**: Hapus password buka (*User Password*) dan hapus batasan izin (*Owner Password*: cetak, salin, edit) otomatis tanpa password untuk satu maupun banyak file sekaligus, dengan pilihan simpan ke folder asal (`_unlocked.pdf`), folder tujuan, atau arsip `.zip`.
2. **Proteksi & Enkripsi PDF**: Kunci dokumen dengan standar `AES-256` (PDF 2.0), `AES-128`, atau `RC4-128`, lengkap dengan pengaturan password buka, password owner, dan 8 izin granular.
3. **Sensor / Redaksi Permanen**: Cari kata sensitif atau gunakan **Mode Regex** (dengan preset cepat Email, No. HP Indonesia, NIK 16 Digit, dan Kartu/Rekening), lalu hitamkan dan hapus teks aslinya **secara permanen** dari aliran data PDF sehingga tidak dapat disalin lagi.
4. **Cek & Verifikasi Keamanan 6-Poin**: Audit struktur PDF, password buka, kamus `/Encrypt`, matriks izin, keterbacaan halaman, serta pratinjau dokumen.

### Organisasi Halaman
5. **Gabung PDF (Merge)**: Satukan banyak file PDF, atur urutan naik/turun, dan pilih rentang halaman opsional per file (mis. `1-3, 5`).
6. **Pisah & Ekstrak Halaman (Split)**: Pecah PDF setiap `N` halaman, pisahkan per rentang (`1-3; 4-6; 7-end`), atau ekstrak halaman tertentu ke folder maupun arsip `.zip`.
7. **Atur Halaman Visual (Organize Pages)**: Tampilan grid thumbnail seluruh halaman untuk memutar (`±90°`), menggeser urutan, menduplikat, membalik urutan, atau menghapus halaman sebelum disimpan.

### Optimasi & Konversi
8. **Kompres & Optimasi PDF**: 3 tingkat kompresi (*Lossless 100%*, *Seimbang 144 DPI*, dan *Maksimal 96 DPI*) lengkap dengan statistik ukuran sebelum vs sesudah serta persentase penghematan.
9. **Konversi Dokumen Lengkap (Office, Web, Gambar, Teks)**:
   - **PDF → Word (`.docx`)**: Mode teks/format dapat diedit (paragraf, judul, tebal/miring) atau mode tata letak presisi untuk PDF scan.
   - **PDF → Excel (`.xlsx`)**: Deteksi otomatis koordinat baris & kolom per halaman ke sheet terpisah dengan format angka otomatis.
   - **PDF → HTML (`.html`)**: Halaman web mandiri siap buka atau cetak.
   - **Word (`.docx`) / Excel (`.xlsx`, `.csv`) / HTML / TXT → PDF**: Konversi dokumen Office dan web menjadi PDF vektor tajam 100% offline.
   - **PDF → Gambar (PNG / JPG)**: Ekspor hingga `300 DPI` ke folder atau `.zip`.
   - **Gambar → PDF**: Gabungkan banyak gambar menjadi PDF dengan pilihan A4/Letter/Otomatis, orientasi, dan margin.
   - **Ekstrak Teks (`.TXT`)**: Ekstrak teks terstruktur per halaman dengan tombol Salin & Simpan `.txt`.

### Edit & Penandatanganan
10. **Edit PDF Interaktif (Visual Editor)**:
    - Tambah teks bebas langsung di halaman (pilihan font, ukuran, warna, tebal/miring, latar putih untuk menimpa teks lama) + **Cari & Ganti Teks Otomatis** di seluruh PDF.
    - **Whiteout** (tutup teks/bagian lama), **Stabilo / Highlight** transparan, **Bentuk** (kotak, lingkaran, garis, panah), **Pena Bebas**, **Sisip Gambar/Logo**, dan **Stempel Cepat** (`DISETUJUI`, `LUNAS`, `RAHASIA`, `DRAFT`, `DITOLAK`, `SELESAI`).
    - Mendukung pilih/geser/ubah ukuran objek, Undo/Redo (`Ctrl+Z`/`Ctrl+Y`), zoom, multi-halaman, dan simpan permanen sebagai vektor PDF.
11. **Watermark & Nomor Halaman**: Cap teks transparan (tengah, atas, bawah, atau pola berulang/tile) dan penomoran halaman 6 posisi dengan **pratinjau langsung**.
12. **Tanda Tangan PDF (Fill & Sign)**: Gambar tanda tangan di pad interaktif (pilihan tinta Hitam/Biru/Merah) atau unggah file PNG tanda tangan, tambahkan keterangan/tanggal, lalu klik langsung di halaman PDF untuk menempatkannya.
13. **Edit & Sanitasi Metadata**: Perbarui judul, penulis, subjek, kata kunci, pembuat, dan produser — atau hapus seluruh metadata & XMP tersembunyi dalam satu klik.

## Cara Instalasi & Jadikan Aplikasi Default .PDF (Seperti Adobe Reader / Foxit / Nitro)

1. **Instal dengan Installer Windows (Disarankan)**:
   Jalankan **`dist\PDF-Studio-Pro-Setup-2.0.0.exe`** (wizard instalasi lengkap dengan pilihan folder, shortcut Desktop & Start Menu, Uninstaller Windows, serta pendaftaran otomatis asosiasi file `.pdf`).
2. **Jadikan Aplikasi Default `.pdf`**:
   - Setelah terpasang, buka **PDF Studio Pro** lalu klik tombol **"Atur sebagai Default .PDF"** di Beranda (atau menu **File → Jadikan Aplikasi PDF Default Windows...**).
   - Pada jendela *Default Apps* Windows yang terbuka, pilih **PDF Studio Pro** untuk ekstensi `.pdf`.
   - Selesai! Klik dua kali file `.pdf` mana saja di Windows Explorer akan langsung membukanya di tab **Pembaca PDF Studio Pro**.
3. **Menjalankan Langsung Tanpa Install (Mode Dev)**:
   Klik dua kali [Jalankan-Aplikasi.bat](Jalankan-Aplikasi.bat) atau jalankan `npm.cmd start`.

## Sistem Auto-Update & Rilis Otomatis via GitHub (`naufalrz/pdfpro`)

Aplikasi sudah terhubung secara default ke **GitHub Releases** (`https://github.com/naufalrz/pdfpro`) dan otomatis memeriksa pembaruan saat dibuka maupun tiap 3 jam. Saat versi baru tersedia, muncul **banner notifikasi pembaruan di bagian atas aplikasi** + **notifikasi Windows** untuk mengunduh delta update dan langsung *Restart & Pasang*.

### Cara Merilis Versi Baru ke Semua Pengguna (Otomatis 100%)
1. Pastikan seluruh perubahan sudah di-commit ke branch `main`.
2. Jalankan salah satu perintah berikut di terminal:
   - Update perbaikan kecil (`2.0.0` → `2.0.1`):
     ```powershell
     npm.cmd run release:patch
     ```
   - Update fitur baru (`2.0.0` → `2.1.0`):
     ```powershell
     npm.cmd run release:minor
     ```
3. **GitHub Actions** (`.github/workflows/release.yml`) otomatis menjalankan 36 pengujian, mem-build `PDF-Studio-Pro-Setup-*.exe` + `.blockmap` + `latest.yml`, dan menerbitkannya ke **GitHub Releases**. Dalam ~2–3 menit, semua aplikasi pengguna yang terpasang otomatis mendapat notifikasi update!

> **Catatan**: Anda juga tetap bisa mengganti sumber update ke **URL Server Sendiri** atau **Folder Lokal / LAN** lewat tombol **Update** di kiri bawah (atau menu **Bantuan → Periksa Pembaruan...**).

## Pengujian & Build Ulang Installer `.exe`

- Jalankan seluruh 36 pengujian otomatis:
  ```powershell
  npm.cmd test
  ```
- Bangun ulang installer Windows (`.exe`):
  ```powershell
  npm.cmd run build:installer
  ```

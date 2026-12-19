# PDF Studio Pro

Aplikasi PDF untuk Windows: membaca, mengedit, menandatangani, mengisi formulir, mengenali tulisan hasil scan, dan mengubah PDF dari atau ke Word, Excel, dan PowerPoint. Semua pekerjaan dilakukan di komputer Anda; dokumen tidak dikirim ke mana pun.

[![Unduh PDF Studio Pro untuk Windows](https://img.shields.io/badge/Unduh_untuk_Windows-PDF_Studio_Pro_Setup.exe-2563EB?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/naufalrz/pdfpro/releases/latest/download/PDF-Studio-Pro-Setup.exe)

## Memasang

Butuh Windows 10 atau 11, 64-bit.

1. Unduh [PDF-Studio-Pro-Setup.exe](https://github.com/naufalrz/pdfpro/releases/latest/download/PDF-Studio-Pro-Setup.exe), atau pilih versi lain di halaman [Releases](https://github.com/naufalrz/pdfpro/releases).
2. Jalankan file itu. Bila Windows menampilkan "Windows protected your PC", klik **More info**, lalu **Run anyway**. Peringatan ini muncul karena installer belum ditandatangani penerbit resmi.
3. Supaya klik dua kali pada file PDF membuka aplikasi ini, buka menu **File → Jadikan Aplikasi PDF Default**.

### Menggabungkan dari klik kanan

Pilih beberapa PDF, gambar, atau dokumen Office di File Explorer, klik kanan, lalu pilih **Gabungkan di PDF Studio Pro**. File-file itu terbuka di aplikasi, siap diurutkan.

- **Windows 10:** perintahnya langsung ada setelah aplikasi dipasang.
- **Windows 11:** perintahnya mula-mula ada di menu lama, yaitu "Show more options" atau klik kanan sambil menahan Shift. Supaya tampil di menu utama, buka **File → Menu Klik Kanan Windows** di aplikasi, lalu setujui izin administrator satu kali. Di Windows 11 yang menunya bisa diatur sendiri, perintah baru mula-mula masuk ke "App extensions"; aplikasi membukakan halaman **Settings → Personalization → Context menu → App extensions**, dan di sana nyalakan PDF Studio Pro. Perubahannya terlihat di jendela folder yang dibuka sesudah itu.

Izin administrator itu menambahkan sertifikat "PDF Studio Pro" ke penyimpanan *Trusted People* komputer, karena Windows 11 hanya menerima perintah menu dari paket yang dipercaya. Kunci sertifikatnya sudah dihapus setelah dipakai sekali, jadi sertifikat itu tidak bisa dipakai untuk menandatangani program lain. Mencopot aplikasi ikut mencopot perintahnya, tetapi sertifikatnya tertinggal; bila mau, hapus lewat `certlm.msc` → Trusted People.

## Yang bisa dilakukan

### Membaca dan mencetak

- Membuka banyak dokumen dalam tab, dengan tampilan satu atau dua halaman, gulir menerus, presentasi, dan halaman gelap.
- Mencari kata di seluruh dokumen, dan berpindah lewat daftar isi, gambar mini halaman, layer, atau lampiran.
- **Cari di Banyak File** mencari kata di semua PDF dalam folder sekaligus. Hasilnya bisa diklik untuk membuka dokumen tepat di kata itu, atau disimpan sebagai daftar Excel.
- Menyusun ulang, memutar, menyisipkan, mengganti, dan mengekstrak halaman langsung dari panel samping.
- Mencetak dengan pratinjau: beberapa halaman per lembar, buklet, poster, halaman ganjil atau genap, dan dua sisi.
- Mendengarkan isi dokumen. Windows perlu punya suara bahasa Indonesia supaya pelafalannya benar.
- Memulihkan perubahan yang belum disimpan bila aplikasi atau komputer mati mendadak.

### Mengedit

- **Edit PDF** mengubah teks dan gambar asli di halaman: ketik, ganti huruf, geser, putar, potong, atau hapus. Anda juga bisa menambah teks, gambar, bentuk, stempel, dan coretan, serta mencari dan mengganti kata di seluruh dokumen. Tulisan di halaman hasil scan juga bisa diubah setelah dikenali lewat **Kenali Teks (OCR)**: jenis, ukuran, dan warna hurufnya dicocokkan dengan aslinya.
- **Sensor Permanen** menghapus NIK, NPWP, nomor telepon, rekening, atau kata pilihan Anda dari file, bukan sekadar menutupinya.
- **Metadata & Data Tersembunyi** menunjukkan apa saja yang ikut terkirim bersama file, seperti nama penulis, lampiran, revisi lama, teks yang terlalu kecil untuk dibaca, dan tulisan lama di balik suntingan hasil scan, lalu menghapusnya.
- **Watermark, Header & Nomor** memasang cap, latar, kepala dan kaki halaman, serta nomor halaman, dan bisa menghapusnya lagi.
- **Potong & Ukuran Halaman** memotong margin, mengganti ukuran kertas, menyusun lembar cetak, dan meratakan komentar serta formulir.

### Mengubah dari dan ke PDF

- **Buat PDF** menerima Word, Excel, PowerPoint, OpenDocument, file HTML, teks, CSV, gambar, dan halaman langsung dari scanner. Tombol **Halaman Web** mengambil halaman dari alamatnya, misalnya `www.contoh.co.id/berita`. Bila Microsoft Office atau LibreOffice terpasang, hasilnya sama seperti mencetak dari sana. Tanpa keduanya dipakai mesin bawaan, dan tata letak yang rumit bisa bergeser.
- **Ekspor PDF** menghasilkan Word, Excel, PowerPoint, HTML, teks, PNG, JPG, atau TIFF. Untuk Excel, pilih cara penulisan angka di dokumen (1.234,56 atau 1,234.56) bila aplikasi tidak bisa memastikannya. Angka yang meragukan dibiarkan sebagai teks dan diberitahukan, jadi tidak ada angka yang diam-diam berubah nilainya.
- **Kenali Teks (OCR)** menjadikan hasil scan berbahasa Indonesia atau Inggris bisa dicari dan disalin. Kata yang meragukan ditandai supaya bisa Anda periksa.
- **Gabungkan File** menyatukan PDF, gambar, dan dokumen Office. Seret file ke urutan yang diinginkan, atau pindah ke **Per Halaman** untuk menyeret halaman satu file ke sela halaman file lain.
- **Gabungkan File**, **Pisah & Ekstrak**, dan **Kompres PDF** mempertahankan teks, tautan, daftar isi, dan formulir.

### Komentar, formulir, dan tanda tangan

- Stabilo, garis bawah, coret, catatan, bentuk, stempel, lampiran, dan ukuran jarak atau luas dengan skala. Komentar bisa dibalas, diekspor, dan diimpor (XFDF atau FDF), jadi bisa dipertukarkan dengan Acrobat dan Foxit.
- Mengisi formulir, membuat kolomnya sendiri atau lewat deteksi otomatis, dan mengisi banyak formulir sekaligus dari tabel Excel.
- **Tanda Tangan Gambar** untuk paraf dan tanda tangan biasa.
- **Tanda Tangan Digital** memakai sertifikat `.p12`, `.pfx`, atau sertifikat di Windows, dan memeriksa apakah dokumen berubah sesudah ditandatangani.

### Arsip, percetakan, dan banyak file

- **Bandingkan Dokumen** menandai perbedaan teks, tampilan, dan komentar dua versi.
- **Proteksi Password** dan **Buka Kunci PDF** untuk satu atau banyak file sekaligus.
- **Nomor Bates**, **Preflight**, arsip **PDF/A**, dan konversi warna ke CMYK atau abu-abu.
- **Aksesibilitas** memeriksa apakah dokumen bisa dipakai lewat pembaca layar, lalu memperbaikinya di tempat: tag dibuat otomatis, judul dan bahasa diisi, dan gambar diberi teks pengganti.
- **Proses Banyak File** menjalankan rangkaian pekerjaan yang sama ke satu folder dokumen, dan susunannya bisa disimpan.

Semua pintasan papan ketik ada di aplikasi: tekan `Ctrl+/`.

## Kapan aplikasi memakai internet

Dokumen Anda tidak pernah diunggah. Aplikasi hanya tersambung ke internet untuk:

- memeriksa dan mengunduh versi baru dari GitHub (pemeriksaan saat aplikasi dibuka bisa dimatikan di **File → Preferensi**);
- mengambil halaman web yang alamatnya Anda ketik di **Buat PDF → Halaman Web**;
- meminta stempel waktu tanda tangan digital, bila Anda mengisi alamat servernya;
- membuka tautan di dalam dokumen, setelah Anda menyetujuinya.

Komputer tanpa internet bisa diperbarui lewat **Pembaruan → Pasang dari File**.

## Mengembangkan

Butuh Node.js 22 atau lebih baru.

```
npm install
npm start                  menjalankan aplikasi
npm test                   menjalankan semua uji mesin PDF
npm run test:ui            membuka aplikasi dan setiap alatnya, mencoba alur yang umum, memastikan pekerjaan tidak hilang,
                           dan mengubah halaman web menjadi PDF lewat server di komputer sendiri (tanpa internet)
npm run build:installer    membuat installer di folder dist
```

| Folder | Isi |
|---|---|
| `src/main` | Proses utama Electron dan mesin PDF. Setiap mesin berjalan di proses terpisah, jadi dokumen yang rusak tidak ikut mematikan jendela. |
| `src/renderer` | Tampilan: pembaca, dan satu file per alat di `src/renderer/tools`. |
| `tests` | Uji mesin (`tests/run.js` menjalankan semuanya) dan uji layar di `tests/ui`. |
| `build/menu` | Perintah klik kanan Windows. Program kecilnya dikompilasi otomatis saat installer dibuat; paket `.msix` hanya dibuat ulang (`buat-paket.ps1`) bila manifesnya berubah. |
| `assets/tessdata` | Data bahasa untuk OCR. |

Tag `v*` yang didorong ke GitHub membuat installer dan menerbitkannya di halaman Releases.

## Lisensi

PDF Studio Pro berlisensi [GNU AGPL versi 3 atau yang lebih baru](LICENSE), sama dengan MuPDF, mesin PDF yang dipakainya. Anda bebas memakai, menyalin, dan mengubah aplikasi ini. Siapa pun yang menyebarkan aplikasi ini atau versi ubahannya wajib menyediakan kode sumbernya dengan lisensi yang sama.

# PDF Studio Pro

Aplikasi PDF untuk Windows: membaca, mengedit, menandatangani, mengisi formulir, mengenali tulisan hasil scan, dan mengubah PDF dari atau ke Word, Excel, dan PowerPoint. Semua pekerjaan dilakukan di komputer Anda; dokumen tidak dikirim ke mana pun.

[![Unduh PDF Studio Pro untuk Windows](https://img.shields.io/badge/Unduh_untuk_Windows-PDF_Studio_Pro_Setup.exe-2563EB?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/naufalrz/pdfpro/releases/latest/download/PDF-Studio-Pro-Setup.exe)

## Memasang

Butuh Windows 10 atau 11, 64-bit.

1. Unduh [PDF-Studio-Pro-Setup.exe](https://github.com/naufalrz/pdfpro/releases/latest/download/PDF-Studio-Pro-Setup.exe), atau pilih versi lain di halaman [Releases](https://github.com/naufalrz/pdfpro/releases).
2. Jalankan file itu. Bila Windows menampilkan "Windows protected your PC", klik **More info**, lalu **Run anyway**. Peringatan ini muncul karena installer belum ditandatangani penerbit resmi.
3. Supaya klik dua kali pada file PDF membuka aplikasi ini, buka menu **File → Jadikan Aplikasi PDF Default**.

Foto HEIC dari iPhone dibaca lewat Windows. Bila belum bisa dibuka, pasang HEIF Image Extensions dan HEVC Video Extensions dari Microsoft Store, atau kirim ulang fotonya sebagai JPG.

### Memasang di banyak komputer

Installer bisa dijalankan tanpa layar, misalnya dari skrip kantor:

```
PDF-Studio-Pro-Setup.exe /S                                 untuk pengguna yang sedang masuk
PDF-Studio-Pro-Setup.exe /S /allusers                       untuk semua pengguna, dijalankan sebagai administrator
PDF-Studio-Pro-Setup.exe /S /allusers /D=D:\Aplikasi\PDF    ke folder lain; /D paling akhir, tanpa tanda kutip
```

### Menggabungkan dari klik kanan

Pilih beberapa PDF, gambar, atau dokumen Office di File Explorer, klik kanan, lalu pilih **Gabungkan di PDF Studio Pro**. File-file itu terbuka di aplikasi, siap diurutkan.

- **Windows 10:** perintahnya langsung ada setelah aplikasi dipasang.
- **Windows 11:** perintahnya mula-mula ada di menu lama, yaitu "Show more options" atau klik kanan sambil menahan Shift. Supaya tampil di menu utama, buka **File → Menu Klik Kanan Windows** di aplikasi, lalu setujui izin administrator satu kali. Di Windows 11 yang menunya bisa diatur sendiri, perintah baru mula-mula masuk ke "App extensions"; aplikasi membukakan halaman **Settings → Personalization → Context menu → App extensions**, dan di sana nyalakan PDF Studio Pro. Perubahannya terlihat di jendela folder yang dibuka sesudah itu. Untuk gambar WebP dan HEIC, perintahnya tetap ada di menu lama.

Izin administrator itu menambahkan sertifikat "PDF Studio Pro" ke penyimpanan *Trusted People* komputer, karena Windows 11 hanya menerima perintah menu dari paket yang dipercaya. Kunci sertifikatnya sudah dihapus setelah dipakai sekali, jadi sertifikat itu tidak bisa dipakai untuk menandatangani program lain. Mencopot aplikasi ikut mencopot perintahnya, tetapi sertifikatnya tertinggal; bila mau, hapus lewat `certlm.msc` → Trusted People.

## Yang bisa dilakukan

### Membaca dan mencetak

- Membuka banyak dokumen dalam tab, dengan tampilan satu atau dua halaman, gulir menerus, presentasi, dan halaman gelap.
- Membaca dua dokumen berdampingan: klik kanan sebuah tab, lalu pilih **Buka di Samping**. **Belah Dokumen Ini** (`Ctrl+\`) menampilkan dua tempat di satu dokumen. Yang diubah, disimpan, dan dicetak selalu sisi bertanda *Dikerjakan*; sisi satunya untuk dibaca, digulir, dicari, dan disalin teksnya. **Kerjakan yang ini** menukar keduanya tanpa kehilangan perubahan. `F6` berpindah sisi.
- Membuka PDF sampai hampir 2 GB. Dokumen di atas 200 MB dibaca langsung dari filenya, jadi jangan mencabut drive-nya selama dokumen itu terbuka. Bila drive-nya terputus, sambungkan lagi lalu tekan **Coba Lagi**; perubahan yang belum disimpan ikut kembali. Hasil simpan di atas sekitar 1,8 GB belum bisa ditulis.
- Mencari kata di seluruh dokumen (`F3` ke hasil berikutnya), dan berpindah lewat daftar isi, gambar mini halaman, layer, atau lampiran.
- Menyimpan lampiran dengan aman: lampiran dari PDF unduhan tetap ditandai Windows sebagai file dari internet, dan lampiran yang ternyata program ditanyakan dulu.
- **Cari di Banyak File** mencari kata di semua PDF dalam folder sekaligus. Hasilnya bisa diklik untuk membuka dokumen tepat di kata itu, atau disimpan sebagai daftar Excel. Pencarian berikutnya di folder yang sama jauh lebih cepat, karena teks yang sudah dibaca diingat di komputer ini. Ingatan itu terenkripsi, tidak memuat file berpassword, dihapus bila 30 hari tidak dipakai, dan bisa dimatikan atau dikosongkan di alat itu.
- Menyusun ulang, memutar, menyisipkan, mengganti, dan mengekstrak halaman langsung dari panel samping.
- Mencetak dengan pratinjau: beberapa halaman per lembar, buklet, poster, halaman ganjil atau genap, dan dua sisi.
- Mencetak huruf dan garis aslinya, bukan gambar halamannya, lewat **Mutu teks: Teks asli** di dialog cetak. Dokumen panjang jauh lebih cepat disiapkan. Cara ini baru dan mati sejak awal, jadi coba dulu satu halaman di printer Anda.
- Mendengarkan isi dokumen. Windows perlu punya suara bahasa Indonesia supaya pelafalannya benar.
- Memakai layar sentuh: satu jari menggulir, dua jari memperbesar, ketuk dua kali untuk ukuran sebenarnya, dan tekan lama untuk memilih kata atau membuka menu. Saat alat gambar dipilih, satu jari menggambar dan dua jari menggeser halaman.
- Membaca dengan pembaca layar seperti Narrator atau NVDA: teks, judul, dan tautan di halaman bisa dicapai lewat papan ketik. Judul hanya dikenali bila dokumennya bertag, dan hasil scan perlu dikenali dulu lewat **Kenali Teks (OCR)**.
- **Baca Kode QR** menampilkan isi kode di halaman atau di area yang Anda tandai, lengkap dengan nama situsnya. Alamatnya hanya dibuka bila Anda memintanya. Kode QR bisa dibuat siapa pun, jadi untuk memastikan keaslian dokumen yang bertanda tangan digital, pakailah Periksa Keaslian.
- Memulihkan pekerjaan yang belum disimpan bila aplikasi atau komputer mati mendadak: di pembaca, dan di alat seperti Edit PDF, Tanda Tangan Gambar, Sensor, Formulir, Rapikan Hasil Scan, dan koreksi OCR. Catatan dari alat terenkripsi, tidak memuat password dokumen, dan dihapus begitu pekerjaannya disimpan. Daftar di Gabungkan File belum ikut dicatat.
- Memberi pilihan **Tunggu** atau **Mulai Ulang Pembaca** bila sebuah halaman lama sekali diproses. Semua tab lalu dibuka lagi beserta perubahannya.
- Memakai dokumen yang sedang dibaca langsung di alat lain, tanpa membukanya lagi.
- Mengatur tampilan di **File → Preferensi**: tulisan dan tombol sampai 150%, serta tema terang, gelap, atau mengikuti Windows. Alat yang sering dipakai bisa disematkan di paling atas.

### Mengedit

- **Edit PDF** mengubah teks dan gambar asli di halaman: ketik, ganti huruf, geser, putar, potong, atau hapus. Anda juga bisa menambah teks, gambar, bentuk, stempel, dan coretan, serta mencari dan mengganti kata di seluruh dokumen. Tulisan di halaman hasil scan juga bisa diubah setelah dikenali lewat **Kenali Teks (OCR)**: jenis, ukuran, dan warna hurufnya dicocokkan dengan aslinya. Saat disimpan, pilih **Timpa File Lama** atau **Simpan sebagai File Baru**, lalu hasilnya langsung terbuka. Tombol **Keluar Edit** mengembalikan Anda ke dokumennya, dan bertanya dulu bila masih ada perubahan yang belum disimpan.
- **Sensor Permanen** menghapus NIK, NPWP, nomor telepon, rekening, atau kata pilihan Anda dari file, bukan sekadar menutupinya.
- **Metadata & Data Tersembunyi** menunjukkan apa saja yang ikut terkirim bersama file, seperti nama penulis, lampiran, revisi lama, teks yang terlalu kecil untuk dibaca, dan tulisan lama di balik suntingan hasil scan, lalu menghapusnya.
- **Watermark, Header & Nomor** memasang cap, latar, kepala dan kaki halaman, nomor halaman, serta kode QR, dan bisa menghapusnya lagi. Kode QR dibuat tanpa internet dan dicoba dibaca kembali setelah disimpan.
- **Potong & Ukuran Halaman** memotong margin, mengganti ukuran kertas, menyusun lembar cetak, dan meratakan komentar serta formulir.

### Mengubah dari dan ke PDF

- **Buat PDF** menerima Word, Excel, PowerPoint, OpenDocument, file HTML, teks, CSV, gambar (termasuk WebP dan foto HEIC), dan halaman langsung dari scanner. Tombol **Halaman Web** mengambil halaman dari alamatnya, misalnya `www.contoh.co.id/berita`. Bila Microsoft Office atau LibreOffice terpasang, hasilnya mengikuti tata letak dari sana. Tanpa keduanya dipakai mesin bawaan, dan tata letak yang rumit bisa bergeser. Foto dokumen dan hasil scan bisa sekaligus dirapikan dengan pilihan **Rapikan foto dan hasil scan**.
- **Dokumen dari orang lain** tidak dibiarkan menghubungi server mana pun: templat dan gambar dari server lain dilepas dari salinan yang dibuka, dan Anda diberi tahu. Ini belum berlaku untuk file `.doc`, `.xls`, dan `.ppt` lama serta dokumen berpassword; putuskan internet dulu bila membukanya dari orang yang tidak dikenal.
- **Ekspor PDF** menghasilkan Word, Excel, PowerPoint, HTML, teks, PNG, JPG, atau TIFF. Untuk Excel, pilih cara penulisan angka di dokumen (1.234,56 atau 1,234.56) bila aplikasi tidak bisa memastikannya. Angka yang meragukan dibiarkan sebagai teks dan diberitahukan, jadi tidak ada angka yang diam-diam berubah nilainya.
- **Kenali Teks (OCR)** menjadikan hasil scan berbahasa Indonesia atau Inggris bisa dicari dan disalin. Kata yang meragukan ditandai supaya bisa Anda periksa. Pengenalan dokumen panjang yang terhenti bisa dilanjutkan. Hasil scan yang sudah diberi nomor halaman, cap, atau kode QR juga bisa dikenali.
- **Rapikan Hasil Scan** memutihkan kertas yang kelabu atau kekuningan, meratakan bayangan, meluruskan halaman yang miring, dan menghapus tepi gelap dari scanner. Cap, tanda tangan, stabilo, dan foto tetap berwarna, sedangkan kertas berwarna pucat ikut menjadi putih. Halaman yang berisi teks asli tidak diubah. Bandingkan hasilnya dengan aslinya sebelum disimpan, terutama bila ada tulisan pensil atau struk yang pudar: pilihan **Kuat** bisa menghilangkan tinta yang sangat tipis. Halaman kosong dicari dan ditampilkan; yang dihapus hanya yang Anda centang, dan halaman yang isinya rusak tidak dianggap kosong. Kertas yang difoto dari samping bisa ditegakkan dengan menggeser keempat titik ke sudut kertasnya; lakukan ini sebelum mengenali teksnya.
- **Gabungkan File** menyatukan PDF, gambar, dan dokumen Office. Seret file ke urutan yang diinginkan, atau pindah ke **Per Halaman** untuk menyeret halaman satu file ke sela halaman file lain. Salah menghapus atau memindahkan file di daftar bisa diurungkan dengan `Ctrl+Z`.
- **Gabungkan File**, **Pisah & Ekstrak**, dan **Kompres PDF** mempertahankan teks, tautan, daftar isi, dan formulir.
- **Kompres PDF** bisa diminta sampai ukuran tertentu, misalnya 200 KB atau 2 MB untuk situs yang membatasi unggahan. Aplikasi mencari mutu gambar tertinggi yang masih muat.

### Komentar, formulir, dan tanda tangan

- Stabilo, garis bawah, coret, catatan, bentuk, stempel, lampiran, dan ukuran jarak atau luas dengan skala. Komentar bisa dibalas, diekspor, dan diimpor (XFDF atau FDF), jadi bisa dipertukarkan dengan Acrobat dan Foxit.
- Mengisi formulir, membuat kolomnya sendiri atau lewat deteksi otomatis, dan mengisi banyak formulir sekaligus dari tabel Excel. Isian dari banyak formulir juga bisa dikumpulkan ke satu tabel, dan tabel itu bisa dipakai lagi untuk mengisi formulir.
- **Tanda Tangan Gambar** untuk paraf dan tanda tangan biasa.
- **Tanda Tangan Digital** memakai sertifikat `.p12`, `.pfx`, atau sertifikat di Windows, dan memeriksa apakah dokumen berubah sesudah ditandatangani.
- Penerbit tanda tangan yang terdaftar di PSrE Induk Indonesia, misalnya BSrE, Privy, Peruri, VIDA, dan Digisign, dikenali tanpa internet dan ditampilkan namanya. Sertifikat lembaga Anda sendiri bisa diimpor. Aplikasi tidak memeriksa apakah sertifikat penanda tangannya sudah dicabut.
- Menggabungkan atau mengubah PDF bertanda tangan digital, termasuk e-Meterai, membuat tanda tangannya tidak berlaku di file baru. **Gabungkan File** dan **Proses Banyak File** memberi tahu dulu.

### Arsip, percetakan, dan banyak file

- **Bandingkan Dokumen** menandai perbedaan teks, tampilan, dan komentar dua versi.
- **Proteksi Password** dan **Buka Kunci PDF** untuk satu atau banyak file sekaligus.
- **Nomor Bates**, **Preflight**, arsip **PDF/A**, dan konversi warna ke CMYK atau abu-abu.
- **Aksesibilitas** memeriksa apakah dokumen bisa dipakai lewat pembaca layar, lalu memperbaikinya di tempat: tag dibuat otomatis, judul dan bahasa diisi, dan gambar diberi teks pengganti.
- **Proses Banyak File** menjalankan rangkaian pekerjaan yang sama ke satu folder dokumen, dan susunannya bisa disimpan. Beberapa file dikerjakan sekaligus, hasilnya bisa dibuka begitu selesai, dan membatalkan tidak membuang file yang sudah jadi. Kode QR juga bisa dipasang di setiap file, misalnya dengan nama file di dalam alamatnya. Rangkaian **Arsipkan hasil scan** merapikan halamannya dulu, lalu mengenali teksnya dan menyimpannya sebagai PDF/A; halaman kosong hanya dihapus bila Anda memilihnya. Bila dihentikan di tengah jalan, arsip ZIP atau tabel lama dengan nama yang sama tidak diganti; hasil yang belum lengkap disimpan dengan nama lain.
- **Kumpulkan Data ke Excel** mengambil nomor, tanggal, total, atau isian formulir dari banyak PDF ke satu tabel, satu baris per file. Tandai nilainya di satu dokumen contoh, atau sebutkan label di depannya, lalu coba dulu pada beberapa file. Aturannya bisa disimpan sebagai templat; templat tidak memuat isi dokumen. PDF-nya juga bisa disalin dengan nama baru dari tabel itu, misalnya `2026-12-22_INV-001.pdf`. Hasil scan yang belum bisa dibaca dikirim ke **Kenali Teks Dulu**, lalu **Pakai di Kumpulkan Data** membawa salinannya kembali.
- Nilai yang meragukan di tabel itu dikosongkan atau diberi warna, dan alasannya ditulis di kolom "Perlu diperiksa". Hasil OCR selalu ditandai. Angka dibaca dengan cara tulis Indonesia (1.250.000,00) dan tanggal dengan hari di depan. Untuk angka penting, bandingkan juga beberapa sel yang tidak berwarna dengan dokumennya.

Daftar pintasan papan ketik ada di aplikasi: tekan `F1` atau `Ctrl+/`.

## Kapan aplikasi memakai internet

Dokumen Anda tidak pernah diunggah. Aplikasi hanya tersambung ke internet untuk:

- memeriksa dan mengunduh versi baru dari GitHub (pemeriksaan saat aplikasi dibuka bisa dimatikan di **File → Preferensi**);
- mengambil halaman web yang alamatnya Anda ketik di **Buat PDF → Halaman Web**;
- meminta stempel waktu tanda tangan digital, bila Anda mengisi alamat servernya;
- membuka tautan di dalam dokumen, setelah Anda menyetujuinya.

Komputer tanpa internet bisa diperbarui lewat **Pembaruan → Pasang dari File**.

## Bila ada masalah

Buka **Bantuan → Salin Info Diagnostik**, lalu tempelkan hasilnya saat meminta bantuan. Isinya versi aplikasi, versi Windows, memori, dan galat terakhir, tanpa nama file atau isi dokumen. Catatan galatnya hanya ada di komputer Anda, dan tidak ada yang dikirim otomatis.

## Mengembangkan

Butuh Node.js 22.12 atau lebih baru. `npm install` sekaligus mengunduh Electron, lebih dari 100 MB.

```
npm install
npm start                  menjalankan aplikasi
npm test                   menjalankan semua uji mesin PDF
npm run test:ui            membuka aplikasi dan setiap alatnya di luar layar, mencoba alur yang umum, layar sentuh, dan pembaca layar, dan memastikan pekerjaan
                           tidak hilang bila aplikasinya ditutup atau dimatikan (tanpa internet)
npm run build:installer    membuat installer di folder dist
node tests/engine-tour.js dist/win-unpacked
                           memeriksa hasil build: semua mesin dan pustakanya lengkap, tanpa membuka jendela
```

| Folder | Isi |
|---|---|
| `src/main` | Proses utama Electron dan mesin PDF. Setiap mesin berjalan di proses terpisah, jadi dokumen yang rusak tidak ikut mematikan jendela. |
| `src/renderer` | Tampilan: pembaca, dan satu file per alat di `src/renderer/tools`. |
| `tests` | Uji mesin (`tests/run.js` menjalankan semuanya) dan uji layar di `tests/ui`. |
| `build/menu` | Perintah klik kanan Windows. Program kecilnya dikompilasi otomatis saat installer dibuat; paket `.msix` hanya dibuat ulang (`buat-paket.ps1`) bila manifesnya berubah. |
| `assets/tessdata` | Data bahasa untuk OCR. |

Setiap perubahan di `main` dan setiap pull request diuji otomatis di GitHub (tab Actions, "Pengujian").

### Menerbitkan versi baru

1. Tinjau `src/main/psre-indonesia.js`: penerbit tanda tangan bisa bertambah atau dicabut. Langkah dan sumbernya ada di awal file itu.
2. Jalankan `npm run release:patch` (atau `release:minor`, `release:major`). GitHub menjalankan semua uji, membuat installer, lalu menerbitkannya di halaman Releases. Rilis yang sudah ada tidak pernah ditimpa.

Untuk mencoba membuat installer tanpa menerbitkannya, pilih alur "Rilis" di tab Actions, lalu **Run workflow**. Installer juga bisa ditandatangani supaya aplikasi menolak pembaruan yang bukan dari Anda; langkahnya ada di awal `build/kunci-rilis.js`.

## Lisensi

PDF Studio Pro berlisensi [GNU AGPL versi 3 atau yang lebih baru](LICENSE), sama dengan MuPDF, mesin PDF yang dipakainya. Anda bebas memakai, menyalin, dan mengubah aplikasi ini. Siapa pun yang menyebarkan aplikasi ini atau versi ubahannya wajib menyediakan kode sumbernya dengan lisensi yang sama.

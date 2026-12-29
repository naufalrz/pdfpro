// Menu aplikasi. Hampir setiap butir hanya mengirim aksi ke jendela; tampilan yang aktif yang menanganinya.
// Butir bantuan dikerjakan proses utama, supaya tetap bisa dipakai saat jendelanya sendiri yang bermasalah.
function buildMenuTemplate({ sendMenuAction, showAbout, openLogFolder, copyDiagnostics }) {
  const act = (label, action, accelerator, payload = null) => ({ label, ...(accelerator ? { accelerator } : {}), click: () => sendMenuAction(action, payload) });
  const view = (label, name) => act(label, 'switch-view', null, name);
  const line = { type: 'separator' };

  return [
    {
      label: '&File',
      submenu: [
        act('Buka PDF...', 'open-pdf', 'CmdOrCtrl+O'),
        act('Buat PDF...', 'create-pdf', 'CmdOrCtrl+Shift+N'),
        act('Pindai dari Scanner...', 'scan-pdf'),
        act('Ambil Halaman Web...', 'web-pdf'),
        line,
        act('Simpan', 'save-pdf', 'CmdOrCtrl+S'),
        act('Simpan Sebagai...', 'save-pdf-as', 'CmdOrCtrl+Shift+S'),
        act('Tutup Tab', 'close-tab', 'CmdOrCtrl+W'),
        line,
        act('Cetak...', 'print-pdf', 'CmdOrCtrl+P'),
        act('Properti Dokumen...', 'inspect-active', 'CmdOrCtrl+D'),
        line,
        act('Preferensi...', 'settings', 'CmdOrCtrl+K'),
        act('Jadikan Aplikasi PDF Default...', 'set-default-pdf'),
        act('Menu Klik Kanan Windows...', 'shell-menu'),
        line,
        { label: 'Keluar', accelerator: 'Alt+F4', role: 'quit' },
      ],
    },
    {
      label: '&Edit',
      submenu: [
        act('Urungkan', 'undo', 'CmdOrCtrl+Z'),
        act('Ulangi', 'redo', 'CmdOrCtrl+Y'),
        line,
        { label: 'Potong', role: 'cut' },
        { label: 'Salin', role: 'copy' },
        { label: 'Tempel', role: 'paste' },
        act('Pilih Semua', 'select-all', 'CmdOrCtrl+A'),
        line,
        act('Cari...', 'find-text', 'CmdOrCtrl+F'),
        act('Cari & Ganti...', 'find-replace', 'CmdOrCtrl+H'),
        act('Cari di Banyak File...', 'find-files', 'CmdOrCtrl+Shift+F'),
        line,
        act('Edit Teks & Gambar', 'send-to-editor', 'CmdOrCtrl+E'),
        act('Tanda Tangan Gambar', 'send-to-sign'),
        act('Tambah ke Daftar Isi', 'add-bookmark', 'CmdOrCtrl+B'),
        act('Sensor Permanen', 'switch-view', null, 'redact'),
      ],
    },
    {
      label: '&Tampilan',
      submenu: [
        act('Perbesar', 'zoom-in', 'CmdOrCtrl+='),
        act('Perkecil', 'zoom-out', 'CmdOrCtrl+-'),
        act('Ukuran Sebenarnya (100%)', 'zoom-reset', 'CmdOrCtrl+1'),
        act('Muat Satu Halaman', 'fit-page', 'CmdOrCtrl+0'),
        act('Muat Lebar', 'fit-width', 'CmdOrCtrl+2'),
        line,
        act('Satu Halaman', 'layout-single'),
        act('Gulir Menerus', 'layout-continuous'),
        act('Dua Halaman', 'layout-two'),
        line,
        act('Belah Dokumen Ini / Tutup Samping', 'split-view', 'CmdOrCtrl+\\'),
        act('Buka Tab Lain di Samping...', 'split-other'),
        line,
        act('Halaman Pertama', 'first-page', 'CmdOrCtrl+Home'),
        act('Halaman Terakhir', 'last-page', 'CmdOrCtrl+End'),
        act('Ke Halaman...', 'goto-page', 'CmdOrCtrl+G'),
        act('Putar Tampilan Searah Jarum Jam', 'rotate-cw', 'CmdOrCtrl+Shift+='),
        act('Putar Tampilan Berlawanan Jarum Jam', 'rotate-ccw', 'CmdOrCtrl+Shift+-'),
        line,
        act('Panel Samping', 'toggle-side-panel', 'F4'),
        act('Bacakan Teks', 'read-aloud', 'CmdOrCtrl+Shift+V'),
        act('Baca Kode QR di Halaman Ini', 'read-qr'),
        act('Baca Kode QR di Area', 'read-qr-area'),
        act('Mode Presentasi', 'presentation', 'F5'),
        act('Halaman Gelap', 'toggle-night-page'),
        act('Tema Terang / Gelap', 'toggle-theme', 'CmdOrCtrl+Shift+D'),
        { label: 'Layar Penuh', accelerator: 'F11', role: 'togglefullscreen' },
      ],
    },
    {
      label: '&Alat',
      submenu: [
        view('Semua Alat', 'home'),
        view('Pembaca PDF', 'reader'),
        line,
        {
          label: 'Susun Halaman',
          submenu: [view('Gabungkan File', 'merge'), view('Pisah & Ekstrak', 'split'), view('Atur Halaman', 'organize'), view('Potong & Ukuran Halaman', 'page-tools'), view('Watermark, Header & Nomor', 'watermark'), view('Nomor Bates', 'bates')],
        },
        {
          label: 'Edit & Komentar',
          submenu: [view('Edit PDF', 'editor'), view('Komentar, Daftar Isi & Ukur', 'review'), view('Formulir', 'forms'), view('Bandingkan Dokumen', 'compare')],
        },
        {
          label: 'Konversi',
          submenu: [view('Buat PDF', 'create'), view('Ekspor PDF', 'convert'), view('Kenali Teks (OCR)', 'ocr'), view('Rapikan Hasil Scan', 'tidy-scan'), view('Kompres PDF', 'compress')],
        },
        {
          label: 'Keamanan & Tanda Tangan',
          submenu: [
            view('Buka Kunci PDF', 'unlock'),
            view('Proteksi Password', 'protect'),
            view('Sensor Permanen', 'redact'),
            view('Metadata & Data Tersembunyi', 'metadata'),
            view('Tanda Tangan Gambar', 'sign'),
            view('Tanda Tangan Digital', 'digisign'),
            view('Periksa Dokumen', 'verify'),
          ],
        },
        view('Preflight, PDF/A & Warna', 'production'),
        view('Aksesibilitas', 'access'),
        view('Proses Banyak File', 'batch'),
        view('Cari di Banyak File', 'search'),
        view('Kumpulkan Data ke Excel', 'collect'),
      ],
    },
    {
      label: '&Bantuan',
      submenu: [
        act('Pintasan Keyboard', 'show-shortcuts', 'F1'),
        act('Periksa Pembaruan...', 'open-updater'),
        line,
        { label: 'Buka Folder Log', click: openLogFolder },
        { label: 'Salin Info Diagnostik', click: copyDiagnostics },
        line,
        { label: 'Tentang PDF Studio Pro', click: showAbout },
      ],
    },
  ];
}

module.exports = { buildMenuTemplate };

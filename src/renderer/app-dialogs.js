// ============================================================================
// Dialog tingkat aplikasi: properti dokumen, preferensi, pintasan, aplikasi default, pembaruan.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { showToast, formatBytes } = S;
  const { el, icon, dialog, confirm, field, select, checkbox, segments, baseName, formatDate } = S.ui;
  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------------------
  // Properti dokumen (Ctrl+D)
  // ---------------------------------------------------------------------------
  const PERMISSIONS = [
    ['print', 'Mencetak'],
    ['printHighQuality', 'Mencetak mutu tinggi'],
    ['copy', 'Menyalin teks dan gambar'],
    ['edit', 'Mengubah isi'],
    ['annotate', 'Menambah komentar'],
    ['fillForms', 'Mengisi formulir'],
    ['assemble', 'Menyusun halaman'],
    ['accessibility', 'Dibaca pembaca layar'],
  ];
  const rows = (pairs) =>
    el(
      'dl.props-list',
      {},
      pairs.filter(([, value]) => value !== null && value !== undefined && value !== '').map(([label, value]) => [el('dt', {}, label), el('dd', {}, value)])
    );
  const yesNo = (value) => (value ? 'Ya' : 'Tidak');
  const decimal = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 });

  function propertySections(p) {
    const sec = p.security;
    const paper = (size) => `${size.label ? `${size.label}, ` : ''}${decimal.format(size.widthMm)} × ${decimal.format(size.heightMm)} mm`;
    const has = p.contents;
    const count = (n, word) => (n ? `${n} ${word}` : null);
    return {
      general: el(
        'div',
        {},
        rows([
          ['Judul', p.metadata.title],
          ['Penulis', p.metadata.author],
          ['Subjek', p.metadata.subject],
          ['Kata kunci', p.metadata.keywords],
          ['Dibuat', formatDate(p.metadata.creationDate)],
          ['Diubah', formatDate(p.metadata.modDate || p.fileModifiedAt)],
          ['Aplikasi pembuat', p.metadata.creator],
          ['Pembuat PDF', p.metadata.producer],
          ...Object.entries(p.customProperties || {}),
        ]),
        rows([
          ['Lokasi', p.folder],
          ['Ukuran file', formatBytes(p.fileSize)],
          ['Versi PDF', p.pdfVersion],
          ['Standar', (p.standards || []).join(', ')],
          ['Jumlah halaman', String(p.pageCount)],
          ['Ukuran halaman', el('span', {}, p.pageSizes.slice(0, 6).map((size) => el('span.props-line', {}, p.pageSizes.length > 1 ? `${paper(size)} (hlm. ${size.pages})` : paper(size))))],
          ['Bahasa', p.language],
          ['Bertag untuk aksesibilitas', yesNo(p.tagged)],
          ['Tampil cepat di web', yesNo(p.fastWebView)],
        ])
      ),
      security: el(
        'div',
        {},
        rows([
          ['Enkripsi', sec.encrypted ? sec.method : 'Tidak dienkripsi'],
          ['Password untuk membuka', yesNo(sec.needsOpenPassword)],
          ['Dibuka sebagai', sec.openedAs === 'owner' ? 'Pemilik' : sec.openedAs === 'user' ? 'Pengguna' : null],
          ['Tanda tangan digital', has.signatures ? `${has.signatures} tanda tangan` : 'Tidak ada'],
        ]),
        sec.encrypted
          ? el(
              'ul.props-perms',
              {},
              PERMISSIONS.filter(([key]) => key in sec.permissions).map(([key, label]) =>
                el(`li${sec.permissions[key] ? '' : '.off'}`, {}, icon(sec.permissions[key] ? 'check' : 'close', 14), label, el('span.sr', {}, sec.permissions[key] ? ': boleh' : ': dilarang'))
              )
            )
          : el('p.field-hint', {}, 'Siapa pun yang memegang file ini bebas mencetak, menyalin, dan mengubahnya.')
      ),
      fonts: p.fonts.length
        ? el(
            'ul.props-fonts',
            {},
            p.fonts.map((f) => el('li', {}, el('strong', {}, f.name), el('span', {}, [f.type, f.embedded ? (f.subset ? 'tertanam sebagian' : 'tertanam') : 'tidak tertanam', f.encoding].filter(Boolean).join(' · '))))
          )
        : el('p.field-hint', {}, 'Dokumen ini tidak memakai font. Biasanya berarti isinya hasil scan; pakai Kenali Teks (OCR) agar bisa dicari.'),
      contents: rows([
        ['Daftar isi', count(has.bookmarks, 'butir') || 'Tidak ada'],
        ['Komentar', count(has.comments, 'komentar') || 'Tidak ada'],
        ['Tautan', count(has.links, 'tautan') || 'Tidak ada'],
        ['Kolom formulir', has.xfaForm ? 'Formulir XFA' : count(has.formFields, 'kolom') || 'Tidak ada'],
        ['Lampiran', has.attachments ? `${has.attachments}: ${(has.attachmentNames || []).slice(0, 5).join(', ')}` : 'Tidak ada'],
        ['Lapisan', count(has.layers, 'lapisan') || 'Tidak ada'],
        ['Skrip JavaScript', has.javascript ? `${has.javascript} skrip, tidak pernah dijalankan di sini` : 'Tidak ada'],
      ]),
    };
  }

  S.showProperties = async (section = 'general') => {
    const target = S.activeDocument();
    if (!target) {
      S.switchView('verify');
      return;
    }
    const page = el('div.props-page', {}, el('div.rd-wait', {}, el('span.spinner'), 'Membaca properti dokumen'));
    let sections = null;
    const tabs = segments('Bagian properti', [['general', 'Umum'], ['security', 'Keamanan'], ['fonts', 'Font'], ['contents', 'Isi dokumen']], section, (key) => sections && page.replaceChildren(sections[key]));
    api.getDocumentProperties({ filePath: target.filePath, password: target.password }).then((res) => {
      if (!res.ok) {
        page.replaceChildren(el('p.field-error', {}, res.error));
        return;
      }
      sections = propertySections(res);
      page.replaceChildren(sections[tabs.value]);
    });
    const choice = await dialog({
      title: target.fileName,
      width: 580,
      body: [tabs, page],
      actions: [{ label: 'Ubah Metadata', value: 'metadata' }, { label: 'Atur Proteksi', value: 'protect' }, { label: 'Tutup', value: null, primary: true }],
    });
    if (choice) S.openTool(choice);
  };

  // ---------------------------------------------------------------------------
  // Preferensi (Ctrl+K)
  // ---------------------------------------------------------------------------
  S.showSettings = async () => {
    const [settings, updater, scales] = await Promise.all([api.getSettings(), api.updaterGetState(), api.getUiScales()]);
    const author = el('input.input', { type: 'text', value: R.author, autocomplete: 'off', spellcheck: false });
    const oldTheme = settings.theme || 'system';
    const theme = segments('Tema', [['light', 'Terang'], ['dark', 'Gelap'], ['system', 'Ikuti Windows']], oldTheme, (value) => api.setSettings({ theme: value }));
    // Ukuran dan tema langsung diterapkan supaya bisa dinilai; Batal mengembalikannya.
    const scale = select(scales.choices.map((n) => [n, S.kit.percent(n * 100)]), scales.now, (value) => api.setSettings({ uiScale: Number(value) }));
    const zoom = select([['width', 'Muat lebar'], ['page', 'Muat satu halaman'], ['custom', 'Ukuran sebenarnya']], R.prefs.zoomMode);
    const reopen = checkbox('Siapkan lagi dokumen yang terakhir terbuka', settings.reopenTabs !== false);
    const fields = checkbox('Sorot kolom formulir yang bisa diisi', R.prefs.highlightFields);
    const updates = checkbox('Periksa pembaruan saat aplikasi dibuka', updater.config?.autoCheckOnStartup !== false);
    const kept = await dialog({
      title: 'Preferensi',
      width: 460,
      body: el(
        'div.stack',
        {},
        field('Nama Anda di komentar', author, 'Tertulis di setiap komentar yang Anda buat, dan ikut terbaca siapa pun yang menerima filenya.'),
        field('Tampilan awal dokumen', zoom),
        field('Ukuran tampilan', scale, scales.choices.at(-1) < 1.5 ? `Paling besar ${S.kit.percent(scales.choices.at(-1) * 100)} supaya semua tombol tetap muat di layar ini.` : 'Memperbesar tulisan dan tombol. Halaman PDF tetap memakai perbesarannya sendiri.'),
        field('Tema', theme),
        reopen,
        fields,
        updates
      ),
      actions: [
        { label: 'Batal', value: false },
        {
          label: 'Simpan',
          value: true,
          primary: true,
          run: () => {
            R.setAuthor(author.value.trim());
            R.setPref({ zoomMode: zoom.value, highlightFields: fields.input.checked });
            R.emit('prefs');
            api.setSettings({ reopenTabs: reopen.input.checked });
            api.updaterSaveConfig({ autoCheckOnStartup: updates.input.checked });
          },
        },
      ],
    });
    if (!kept && Number(scale.value) !== scales.now) api.setSettings({ uiScale: settings.uiScale });
    if (!kept && theme.value !== oldTheme) api.setSettings({ theme: oldTheme });
  };

  // ---------------------------------------------------------------------------
  // Pintasan keyboard (F1)
  // ---------------------------------------------------------------------------
  const SHORTCUTS = [
    ['Dokumen', [['Buka PDF', 'Ctrl+O'], ['Buat PDF dari file', 'Ctrl+Shift+N'], ['Simpan', 'Ctrl+S'], ['Simpan Sebagai', 'Ctrl+Shift+S / F12'], ['Cetak', 'Ctrl+P'], ['Properti dokumen', 'Ctrl+D'], ['Tutup tab', 'Ctrl+W'], ['Pindah tab', 'Ctrl+Tab'], ['Preferensi', 'Ctrl+K']]],
    ['Mencari & mengedit', [['Cari teks', 'Ctrl+F'], ['Hasil berikutnya / sebelumnya', 'F3 / Shift+F3'], ['Cari & ganti', 'Ctrl+H'], ['Cari di banyak file', 'Ctrl+Shift+F'], ['Urungkan / Ulangi', 'Ctrl+Z / Ctrl+Y'], ['Pilih semua', 'Ctrl+A'], ['Edit teks & gambar', 'Ctrl+E'], ['Tambah ke daftar isi', 'Ctrl+B'], ['Hapus komentar atau objek terpilih', 'Delete'], ['Kolom formulir berikutnya / sebelumnya', 'Tab / Shift+Tab'], ['Centang atau pilih jawaban formulir', 'Spasi / ↑ ↓']]],
    ['Berpindah halaman', [['Layar berikutnya / sebelumnya', 'PgDn / PgUp'], ['Halaman berikutnya / sebelumnya', '→ / ←'], ['Halaman pertama / terakhir', 'Home / End'], ['Ke halaman tertentu', 'Ctrl+G'], ['Kembali / maju ke posisi sebelumnya', 'Alt+← / Alt+→']]],
    ['Tampilan', [['Perbesar / Perkecil', 'Ctrl++ / Ctrl+-'], ['Zoom dengan mouse', 'Ctrl+gulir'], ['Muat satu halaman', 'Ctrl+0'], ['Ukuran sebenarnya', 'Ctrl+1'], ['Muat lebar', 'Ctrl+2'], ['Geser halaman', 'Tahan Spasi'], ['Putar tampilan', 'Ctrl+Shift++ / Ctrl+Shift+-'], ['Panel samping', 'F4'], ['Belah tampilan / kembali satu', 'Ctrl+\\'], ['Pindah antara dua sisi', 'F6'], ['Presentasi', 'F5'], ['Layar penuh', 'F11'], ['Tema terang / gelap', 'Ctrl+Shift+D'], ['Bacakan teks', 'Ctrl+Shift+V'], ['Menu untuk menyematkan alat', 'Shift+F10']]],
  ];
  S.showShortcuts = () =>
    dialog({
      title: 'Pintasan keyboard',
      width: 760,
      body: el(
        'div.keys',
        {},
        SHORTCUTS.map(([title, list]) => el('section', {}, el('h3', {}, title), list.map(([label, keys]) => el('div.keys-row', {}, el('span', {}, label), el('kbd', {}, keys)))))
      ),
    });

  // ---------------------------------------------------------------------------
  // Aplikasi PDF default
  // ---------------------------------------------------------------------------
  S.showDefaultApp = async () => {
    const status = await api.getDefaultPdfStatus();
    const text = status.isDefault
      ? 'PDF Studio Pro sudah menjadi aplikasi default. Klik dua kali file PDF di Windows akan membukanya di sini.'
      : !status.isPackaged
        ? 'Aplikasi ini sedang berjalan dari folder pengembangan, jadi Windows belum mengenalnya. Pasang lewat installer dulu, lalu buka lagi menu ini.'
        : 'Windows hanya mengizinkan Anda sendiri yang mengganti aplikasi default. Di halaman yang terbuka, cari ".pdf", lalu pilih PDF Studio Pro.';
    await dialog({
      title: 'Aplikasi PDF default',
      width: 460,
      body: el('p.dlg-text', {}, text),
      actions: [
        { label: 'Tutup', value: null },
        ...(status.isDefault || !status.isPackaged
          ? []
          : [
              {
                label: 'Buka Pengaturan Windows',
                value: 'open',
                primary: true,
                run: async () => {
                  const res = await api.openDefaultAppsSettings();
                  if (!res.ok) showToast(res.error, 'error');
                },
              },
            ]),
      ],
    });
    S.syncHomeCard();
  };

  // ---------------------------------------------------------------------------
  // Perintah "Gabungkan di PDF Studio Pro" di klik kanan Windows
  // ---------------------------------------------------------------------------
  S.showShellMenu = async () => {
    const { installed, supported, enabled, inSubmenu } = await api.getShellMenuStatus();
    const note = el('p.dlg-text', { role: 'status' });
    const set = (on) => ({
      label: on ? 'Tampilkan di Menu Utama' : 'Kembalikan ke Menu Lama',
      value: on ? 'on' : 'off',
      primary: on,
      run: async () => {
        note.className = 'dlg-text';
        note.textContent = on ? 'Menunggu izin administrator dari Windows…' : 'Mencopot perintah dari menu utama…';
        const res = await api.setShellMenu(on);
        note.classList.toggle('field-error', !res.ok);
        note.textContent = res.ok ? '' : res.error;
        return res.ok;
      },
    });
    const intro = 'Pilih beberapa file di Windows, klik kanan, lalu pilih "Gabungkan di PDF Studio Pro". Daftarnya terbuka di sini untuk diurutkan sebelum digabung.';
    const where = !installed
      ? 'Perintah ini dipasang oleh installer. Aplikasi yang sedang berjalan ini tidak dipasang lewat installer.'
      : !supported
        ? 'Perintah ini sudah ada di menu klik kanan.'
        : inSubmenu
          ? 'Tinggal satu langkah. Perintah ini sudah ada di klik kanan, di dalam submenu "App extensions". Supaya tampil langsung di menu utama, buka Pengaturan Windows lewat tombol di bawah, lalu nyalakan PDF Studio Pro di daftarnya.'
          : enabled
            ? 'Perintah ini sudah tampil di menu utama klik kanan. Kalau belum terlihat, tutup jendela folder yang sedang terbuka, lalu buka lagi.'
            : 'Sekarang perintah ini ada di menu lama: "Tampilkan opsi lainnya" (Show more options), atau tahan Shift saat klik kanan. Windows 11 meminta izin administrator satu kali supaya bisa tampil langsung di menu utama.';
    const changed = await dialog({
      title: 'Menu klik kanan Windows',
      width: 500,
      body: el(
        'div.stack',
        {},
        el('p.dlg-text', {}, intro),
        el('p.dlg-text', {}, where),
        supported && !enabled ? el('p.dlg-text.dlg-small', {}, 'Izin itu dipakai untuk memercayai sertifikat paket menu ini di komputer Anda. Kunci sertifikatnya sudah dihapus, jadi sertifikat itu tidak bisa dipakai untuk memasang program lain. Sertifikat itu tetap tersimpan setelah aplikasi dicopot. Untuk menghapusnya, jalankan certlm.msc, buka Trusted People, lalu hapus "PDF Studio Pro".') : null,
        note
      ),
      actions: [
        { label: 'Tutup', value: null },
        ...(supported ? [set(!enabled)] : []),
        ...(inSubmenu ? [{ label: 'Buka Pengaturan Windows', value: 'settings', primary: true, run: () => api.openMenuSettings() }] : []),
      ],
    });
    S.syncHomeCard();
    if (changed === 'off') showToast('Perintah kembali ke menu lama.', 'success');
    if (changed === 'on') await S.showShellMenu(); // tunjukkan letaknya sekarang, dan langkah berikutnya bila masih ada
  };

  // ---------------------------------------------------------------------------
  // Pembaruan aplikasi: tombol di bilah kiri, bilah di atas, dan dialog
  // ---------------------------------------------------------------------------
  const banner = $('global-update-banner');
  const openButton = $('btn-open-updater');
  let last = null;
  let dismissed = false;
  let announced = null; // versi yang sudah dikabarkan, supaya pemeriksaan berkala tidak mengulanginya
  let renderDialog = null;

  const progressText = (st) => `${st.percent || 0}%${st.total ? ` (${formatBytes(st.transferred || 0)} dari ${formatBytes(st.total)})` : ''}`;
  /** Bilah di atas hilang begitu unduhan gagal, jadi alasannya harus tampil di tempat lain bila dialognya tidak terbuka. */
  const download = async () => {
    const res = await api.updaterDownload();
    if (!res.ok && !renderDialog) showToast(res.error, 'error');
  };
  const install = async (filePath = null, acceptUnsigned = false) => {
    const res = await api.updaterInstall(filePath, acceptUnsigned);
    if (res.unsigned) {
      if (await confirmUnsigned(filePath)) install(filePath, true);
    } else if (!res.ok) showToast(res.error || 'Pembaruan gagal dipasang.', 'error');
  };
  /** Batal menjadi tombol utama: menekan Enter begitu saja tidak boleh menjalankan file yang tidak jelas asalnya. */
  const confirmUnsigned = (filePath) =>
    dialog({
      title: 'Installer ini tidak bertanda tangan',
      width: 460,
      body: el(
        'div.stack',
        {},
        el('p.dlg-text', {}, `PDF Studio Pro tidak bisa memastikan bahwa "${baseName(filePath)}" dibuat oleh pembuat aplikasi ini. File seperti ini bisa saja sudah diubah orang lain dan membahayakan komputer Anda.`),
        el('p.dlg-text', {}, 'Bila Anda mendapatkannya dari sumber resmi, salin juga file .sig di sampingnya ke folder yang sama, lalu pilih installer-nya lagi.')
      ),
      actions: [
        { label: 'Batal', value: false, primary: true },
        { label: 'Tetap Pasang', value: true, danger: true },
      ],
    });
  /** Untuk komputer tanpa internet: pasang dari file yang dibawa lewat flashdisk atau folder jaringan. */
  const installFromFile = async () => {
    const filePath = await api.pickInstallerExe();
    if (!filePath) return;
    if (await confirm('Pasang dari file ini?', `Aplikasi akan ditutup, lalu "${baseName(filePath)}" dijalankan. Pakai hanya file installer PDF Studio Pro dari sumber yang Anda percaya.`, { ok: 'Tutup & Pasang' })) install(filePath);
  };

  function renderUpdater(st) {
    if (!st) return;
    last = st;
    const ready = st.state === 'downloaded';
    const active = ready || st.state === 'available' || st.state === 'downloading';
    openButton.classList.toggle('has-update', active);
    $('label-update-btn').textContent = active && st.latestVersion ? `v${st.latestVersion}` : 'Pembaruan';
    banner.classList.toggle('hidden', !active || (dismissed && !ready));
    banner.replaceChildren(
      icon('refresh', 16),
      el('span.upd-text', {}, ready ? `Versi ${st.latestVersion || 'baru'} siap dipasang.` : st.state === 'downloading' ? `Mengunduh versi ${st.latestVersion || 'baru'}: ${progressText(st)}` : `Versi ${st.latestVersion} sudah tersedia.`),
      ...(st.state === 'available' ? [el('button.btn.btn-sm', { type: 'button', onclick: download }, 'Unduh')] : []),
      ...(ready ? [el('button.btn.btn-sm', { type: 'button', onclick: () => install() }, 'Pasang & Mulai Ulang')] : []),
      el('button.btn.btn-sm.btn-banner-ghost', {
        type: 'button',
        onclick: () => {
          dismissed = true;
          banner.classList.add('hidden');
        },
      }, 'Nanti')
    );
    renderDialog?.(st);
  }

  S.showUpdater = async () => {
    const body = el('div.stack');
    renderDialog = (st) =>
      body.replaceChildren(
        ...[
          el('p.dlg-text', {}, 'Versi terpasang: ', el('strong', {}, st.currentVersion || ''), st.latestVersion && st.latestVersion !== st.currentVersion ? [' · Versi terbaru: ', el('strong', {}, st.latestVersion)] : null),
          // Selagi mengunduh kalimatnya berganti tiap persen, jadi yang bersuara hanya awal dan akhirnya.
          el(`p.dlg-text${st.state === 'error' ? '.field-error' : ''}`, { role: st.state === 'downloading' ? null : 'status' }, st.state === 'idle' ? 'Tekan Periksa untuk mencari versi baru.' : st.message || ''),
          st.state === 'downloading' ? el('div.progress-track', { role: 'progressbar', 'aria-label': 'Mengunduh pembaruan', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(st.percent || 0) }, el('div.progress-fill', { style: { width: `${st.percent || 0}%` } })) : null,
          el(
            'div.rd-card-actions',
            {},
            el('button.btn', { type: 'button', disabled: ['checking', 'downloading'].includes(st.state), onclick: () => api.updaterCheck() }, st.state === 'checking' ? 'Memeriksa…' : 'Periksa'),
            st.state === 'available' ? el('button.btn.btn-primary', { type: 'button', onclick: download }, 'Unduh Pembaruan') : null,
            st.state === 'downloaded' ? el('button.btn.btn-primary', { type: 'button', onclick: () => install() }, 'Pasang & Mulai Ulang') : null,
            st.state === 'downloading' ? null : el('button.btn.btn-ghost', { type: 'button', title: 'Untuk komputer tanpa internet', onclick: installFromFile }, 'Pasang dari File')
          ),
        ].filter(Boolean)
      );
    dismissed = false;
    renderUpdater(await api.updaterGetState());
    await dialog({ title: 'Pembaruan aplikasi', width: 440, body });
    renderDialog = null;
  };
  openButton.addEventListener('click', S.showUpdater);
  api.onUpdaterStatus((st) => {
    renderUpdater(st);
    if (st.state !== 'available' || announced === st.latestVersion) return;
    announced = st.latestVersion;
    if (!renderDialog) showToast(`Versi ${st.latestVersion} sudah tersedia.`, 'info');
  });
  api.updaterGetState().then(renderUpdater);
})();

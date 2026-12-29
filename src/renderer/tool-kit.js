// ============================================================================
// TOOL KIT — kerangka bersama semua alat: pilih file, password, pratinjau halaman,
// pilihan, jalankan, dan hasil. Setiap alat di folder tools/ hanya menulis bagian khasnya.
//
//   S.tool('compress', {
//     kind: 'single' | 'multi' | 'free',
//     ownRepaint, flat(t, i)   // alat yang menyegarkan sendiri halaman yang berubah, dan halaman mana yang berupa pratinjau
//     runLabel, options(t) → isi kolom pilihan, stage(t), sync(t), problem(t),
//     note(t), preview(t, {pageIndex, maxEdge}), run(t) → hasil mesin, describe(t, res), …
//     modes: { potong: { label, …kait yang sama } }   // alat dengan beberapa tugas
//   });
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { showToast, pushHistory, formatBytes } = S;
  const { el, icon, iconButton, say, progressTrack, confirm, field, segments, colorButton, announce, debounce, clamp, baseName, stem, dirName, parseRange, rangeText } = S.ui;

  // ---------------------------------------------------------------------------
  // Daftar alat: satu sumber untuk beranda, judul halaman, dan riwayat.
  // [tampilan, ikon, nama, keterangan, kata kunci pencarian]
  // ---------------------------------------------------------------------------
  S.TOOLS = [
    [
      'Keamanan & Privasi',
      [
        ['unlock', 'unlock', 'Buka Kunci PDF', 'Hapus password dan batasan izin dari satu atau banyak file.', 'unlock dekripsi batasan'],
        ['protect', 'lock', 'Proteksi Password', 'Enkripsi AES-256 dengan password buka dan batasan izin.', 'kunci enkripsi izin'],
        ['redact', 'eyeOff', 'Sensor Permanen', 'Hapus NIK, nomor telepon, atau bagian halaman sampai tidak bisa dipulihkan.', 'redaksi redact blokir hitam'],
        ['metadata', 'info', 'Metadata & Data Tersembunyi', 'Ubah judul dan penulis, atau bersihkan jejak di dalam file.', 'properti sanitasi xmp'],
        ['verify', 'shield', 'Periksa Dokumen', 'Lihat enkripsi, izin, dan keutuhan file.', 'verifikasi cek audit'],
      ],
    ],
    [
      'Susun Halaman',
      [
        ['merge', 'layers', 'Gabungkan File', 'Satukan PDF, gambar, dan dokumen Office menjadi satu PDF.', 'merge satukan combine'],
        ['split', 'two', 'Pisah & Ekstrak', 'Pecah per halaman, rentang, ukuran file, atau daftar isi.', 'split potong ambil'],
        ['organize', 'grid', 'Atur Halaman', 'Susun ulang, putar, sisipkan, ganti, dan hapus halaman.', 'urutan rotasi thumbnail'],
        ['page-tools', 'rectangle', 'Potong & Ukuran Halaman', 'Potong margin, ubah ukuran kertas, susun lembar cetak, dan ratakan isi.', 'crop resize flatten nup booklet buku'],
        ['watermark', 'stamp', 'Watermark, Header & Nomor', 'Pasang cap, latar, header, footer, nomor halaman, dan kode QR.', 'tanda air penomoran kop background tambah buat kode qr qrcode barcode tautan'],
      ],
    ],
    [
      'Edit & Konversi',
      [
        ['create', 'filePlus', 'Buat PDF', 'Dari Word, Excel, PowerPoint, scanner, gambar, halaman web, atau halaman kosong.', 'konversi word excel powerpoint docx xlsx pptx jpg png webp heic foto scan pindai baru url alamat situs website internet'],
        ['editor', 'edit', 'Edit PDF', 'Ubah teks dan gambar asli, atau tambahkan teks, gambar, dan bentuk.', 'sunting ganti tulisan cari ganti stempel coret'],
        ['convert', 'refresh', 'Ekspor PDF', 'Ubah PDF menjadi Word, Excel, PowerPoint, HTML, gambar, atau teks.', 'konversi word excel powerpoint jpg png docx xlsx pptx'],
        ['ocr', 'scanner', 'Kenali Teks (OCR)', 'Jadikan hasil scan bisa dicari dan disalin, tanpa internet.', 'scan pindai'],
        ['tidy-scan', 'sparkle', 'Rapikan Hasil Scan', 'Putihkan kertas, luruskan halaman, dan buang tepi gelap serta halaman kosong.', 'pindai foto bersihkan putih bayangan miring kosong scanner'],
        ['compress', 'fitPage', 'Kompres PDF', 'Perkecil ukuran tanpa membuang teks dan tautan.', 'optimasi kecil ukuran'],
        ['compare', 'single', 'Bandingkan Dokumen', 'Tandai perbedaan teks dan tampilan dua versi.', 'compare beda revisi'],
      ],
    ],
    [
      'Komentar, Formulir & Tanda Tangan',
      [
        ['review', 'comment', 'Komentar, Daftar Isi & Ukur', 'Kelola komentar, daftar isi, tautan, dan hasil ukur.', 'anotasi bookmark catatan'],
        ['forms', 'form', 'Formulir', 'Isi dan buat kolom formulir, lalu ekspor datanya.', 'acroform isian form ratakan'],
        ['sign', 'sign', 'Tanda Tangan Gambar', 'Gambar, ketik, atau unggah tanda tangan lalu tempel di halaman.', 'paraf ttd signature'],
        ['digisign', 'check', 'Tanda Tangan Digital', 'Tanda tangani dengan sertifikat dan periksa keasliannya.', 'p12 pfx sertifikat pkcs'],
      ],
    ],
    [
      'Produksi & Otomasi',
      [
        ['bates', 'copy', 'Nomor Bates', 'Beri nomor unik berurutan di banyak dokumen sekaligus.', 'penomoran arsip hukum'],
        ['production', 'print', 'Preflight, PDF/A & Warna', 'Periksa kesiapan cetak, buat arsip, dan konversi warna.', 'cmyk arsip warna grayscale'],
        ['access', 'person', 'Aksesibilitas', 'Periksa dan perbaiki dokumen supaya bisa dibaca lewat pembaca layar.', 'difabel tunanetra tag pdf/ua screen reader teks pengganti alt'],
        ['batch', 'play', 'Proses Banyak File', 'Jalankan rangkaian alat yang sama ke banyak file sekaligus.', 'batch massal otomatis wizard'],
        ['search', 'search', 'Cari di Banyak File', 'Cari kata di semua PDF dalam folder, lalu buka tepat di halamannya.', 'pencarian folder arsip temukan find'],
        ['collect', 'table', 'Kumpulkan Data ke Excel', 'Ambil nomor, tanggal, total, atau isian formulir dari banyak PDF ke satu tabel.', 'rekap tabel ekstrak data faktur invoice kuitansi formulir csv xlsx'],
      ],
    ],
  ];
  const toolInfo = (view) => {
    const entry = S.TOOLS.flatMap(([, list]) => list).find(([key]) => key === view) || [view, 'tools', view, ''];
    return { icon: entry[1], name: entry[2], description: entry[3] };
  };
  S.toolInfo = toolInfo;
  /** Alat yang bisa menerima dokumen yang sedang dibaca. */
  S.takesPdf = (view) => {
    const { kind, config } = S.tools[view]?.tool || {};
    return kind === 'free' ? Boolean(config.takesDocument) : Boolean(kind) && (config.files?.accept || ['pdf']).includes('pdf');
  };

  // ---------------------------------------------------------------------------
  // Isian siap pakai. Semuanya punya `.value` yang bisa dibaca dan diisi, dan mengabarkan
  // perubahan lewat event 'input'/'change' yang didengarkan kerangka alat.
  // ---------------------------------------------------------------------------
  const kit = {};
  S.kit = kit;
  const withValue = (node, get, set) => Object.defineProperty(node, 'value', { configurable: true, get, set });

  kit.section = (title, ...nodes) => el('section.tl-sec', {}, title ? el('h2', {}, title) : null, nodes);
  kit.more = (title, ...nodes) => el('details.tl-more', {}, el('summary', {}, icon('right', 14), title), el('div.tl-sec', {}, nodes));
  kit.hint = (text) => el('p.tl-hint', {}, text);
  kit.row = (label, ...controls) => el('div.tl-row', {}, el('span', {}, label), el('div.tl-row-c', {}, controls));
  kit.pair = (...nodes) => el('div.field-row', {}, nodes);
  kit.button = (label, iconName, onclick, props = {}) => el('button.btn.btn-sm', { type: 'button', onclick, ...props }, iconName ? icon(iconName, 14) : null, label);

  /** Angka dengan satuan. `.value` selalu angka yang sah; ketikan di luar batas dirapikan saat kolom ditinggalkan. */
  kit.number = ({ label, value, min = -1e9, max = 1e9, step = 1, unit = '', hint }) => {
    let good = Number(value);
    const input = el('input.input', { type: 'number', min, max, step, value: String(value) });
    const node = field(label, el('div.tl-unit', {}, input, unit ? el('span', {}, unit) : null), hint);
    input.addEventListener('input', () => {
      const v = Number(input.value);
      if (input.value !== '' && v >= min && v <= max) good = v;
    });
    input.addEventListener('change', () => {
      if (input.value !== '' && Number.isFinite(Number(input.value))) good = clamp(Number(input.value), min, max);
      input.value = String(good);
    });
    node.input = input;
    return withValue(node, () => good, (v) => {
      good = clamp(Number(v), min, max);
      input.value = String(good);
    });
  };

  const MIN_FILE_SIZE = 10 * 1024;
  /** Batas ukuran file dengan pilihan cepat. `.value` dalam byte (1 KB = 1024 byte); `.problem()` berisi alasan bila belum benar. */
  kit.fileSize = ({ label, value, hint, quick = [200, 500, 1000, 2048] }) => {
    const units = { KB: 1024, MB: 1048576 };
    const input = el('input.input', { type: 'number', min: 0, step: 'any' });
    const unit = S.ui.select([['KB', 'KB'], ['MB', 'MB']], 'KB');
    unit.setAttribute('aria-label', 'Satuan ukuran');
    const node = field(label, el('div.tl-unit', {}, input, unit), hint);
    withValue(node, () => Math.round(Number(input.value) * units[unit.value]), (bytes) => {
      unit.value = bytes >= units.MB ? 'MB' : 'KB';
      input.value = String(Number((bytes / units[unit.value]).toFixed(2)));
    });
    const pick = (kb) => {
      node.value = kb * 1024;
      announce(node);
    };
    node.append(el('div.tl-chips', { role: 'group', 'aria-label': 'Ukuran yang sering diminta' }, quick.map((kb) => kit.button(kb >= 1024 ? `${kb / 1024} MB` : `${kb} KB`, null, () => pick(kb)))));
    node.problem = () => (node.value >= MIN_FILE_SIZE ? '' : `Isi ukuran yang ingin dicapai, paling kecil ${MIN_FILE_SIZE / 1024} KB.`);
    node.input = input;
    node.value = value;
    return node;
  };

  kit.slider = ({ label, value, min, max, step = 1, format = String }) => {
    const input = el('input.tl-range', { type: 'range', min, max, step });
    const out = el('output', {});
    const show = () => (out.textContent = format(Number(input.value)));
    input.addEventListener('input', show);
    const node = el('div.field.tl-slider', {}, el('div.tl-slider-top', {}, el('label', {}, label), out), input);
    input.setAttribute('aria-label', label);
    withValue(node, () => Number(input.value), (v) => {
      input.value = String(v ?? max);
      if (v === undefined) out.textContent = 'Beragam';
      else show();
    });
    node.value = value;
    return node;
  };

  kit.text = ({ label, value = '', placeholder = '', rows = 0, hint, maxLength, type = 'text' }) => {
    const input = rows ? el('textarea.textarea', { rows, value, placeholder, spellcheck: false }) : el('input.input', { type, value, placeholder, spellcheck: false, autocomplete: 'off' });
    if (maxLength) input.maxLength = maxLength;
    const node = field(label, input, hint);
    node.input = input;
    return withValue(node, () => input.value, (v) => (input.value = v ?? ''));
  };

  kit.password = ({ label, placeholder = '', hint }) => {
    const input = el('input.input', { type: 'password', placeholder, autocomplete: 'off' });
    const eye = iconButton('eye', 'Tampilkan password', () => {
      const hidden = input.type === 'password';
      input.type = hidden ? 'text' : 'password';
      eye.replaceChildren(icon(hidden ? 'eyeOff' : 'eye'));
      eye.title = hidden ? 'Sembunyikan password' : 'Tampilkan password';
      eye.setAttribute('aria-label', eye.title);
    });
    const node = field(label, el('div.tl-eye', {}, input, eye), hint);
    node.input = input;
    return withValue(node, () => input.value, (v) => (input.value = v ?? ''));
  };

  kit.check = (label, checked = false, hint = '') => {
    const node = S.ui.checkbox(label, checked);
    if (hint) node.lastElementChild.append(el('small', {}, hint));
    return withValue(node, () => node.input.checked, (v) => (node.input.checked = Boolean(v)));
  };

  kit.select = ({ label, options, value, hint }) => {
    const control = S.ui.select(options, value ?? options[0][0]);
    const node = field(label, control, hint);
    node.input = control;
    return withValue(node, () => control.value, (v) => (control.value = String(v)));
  };

  kit.segments = ({ label, options, value, hideLabel = false }) => {
    const seg = segments(label, options, value ?? options[0][0]);
    const node = el('div.field', {}, hideLabel ? null : el('span.tl-label', {}, label), seg);
    return withValue(node, () => seg.value, (v) => seg.set(v));
  };

  let nextGroup = 1;
  /** Pilihan dengan penjelasan: options [[kunci, judul, keterangan]]. */
  kit.choice = ({ label, options, value }) => {
    const name = `tlc${nextGroup++}`;
    const inputs = options.map(([key]) => el('input', { type: 'radio', name, value: key }));
    const node = el(
      'div.tl-choice',
      { role: 'radiogroup', 'aria-label': label },
      options.map(([, title, text], i) => el('label.tl-opt', {}, inputs[i], el('span', {}, el('strong', {}, title), text ? el('small', {}, text) : null)))
    );
    withValue(node, () => inputs.find((i) => i.checked)?.value, (v) => inputs.forEach((i) => (i.checked = i.value === v)));
    node.value = value ?? options[0][0];
    return node;
  };

  kit.color = ({ label, value, allowNone = false }) => {
    const button = colorButton({ label, value, allowNone });
    return withValue(kit.row(label, button), () => button.value, (v) => button.set(v));
  };

  /** Pilih satu file; `.value` = lokasinya, atau null. */
  kit.file = ({ label, title = 'Pilih File', filters, empty = 'Belum dipilih' }) => {
    let filePath = null;
    const name = el('span.tl-path', {}, empty);
    const pick = async () => {
      const [next] = await api.pickFiles({ title, filters });
      const usable = next && (filters === kit.IMAGES ? await S.pictureFile(next) : next);
      if (!usable) return;
      node.value = usable;
      name.textContent = baseName(next); // yang diubah dari WebP atau HEIC tetap disebut dengan nama aslinya
      name.title = next;
      announce(node);
    };
    const button = el('button.btn.btn-sm', { type: 'button', onclick: pick }, 'Pilih');
    const node = el('div.field', {}, label ? el('span.tl-label', {}, label) : null, el('div.tl-row', {}, name, button));
    node.pick = pick;
    return withValue(node, () => filePath, (v) => {
      filePath = v || null;
      name.textContent = filePath ? baseName(filePath) : empty;
      name.title = filePath || '';
      button.textContent = filePath ? 'Ganti' : 'Pilih';
    });
  };
  kit.IMAGES = [{ name: 'Gambar', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff', 'webp', 'heic', 'heif'] }];
  kit.PDFS = [{ name: 'Dokumen PDF', extensions: ['pdf'] }];
  kit.LANGUAGES = [['ind+eng', 'Indonesia dan Inggris'], ['ind', 'Indonesia'], ['eng', 'Inggris']];
  kit.DOCUMENT_LANGUAGES = [['', 'Tidak ditentukan'], ['id-ID', 'Indonesia'], ['en-US', 'Inggris (AS)'], ['en-GB', 'Inggris (Britania)'], ['ms-MY', 'Melayu'], ['ar-SA', 'Arab'], ['zh-CN', 'Mandarin'], ['ja-JP', 'Jepang']];
  kit.PAPERS = [['A4', 'A4 (210 × 297 mm)'], ['F4', 'F4 / Folio (215 × 330 mm)'], ['A3', 'A3 (297 × 420 mm)'], ['A5', 'A5 (148 × 210 mm)'], ['Letter', 'Letter (216 × 279 mm)'], ['Legal', 'Legal (216 × 356 mm)']];

  kit.VISIBLE = [['both', 'Di layar dan cetakan'], ['print', 'Hanya di cetakan'], ['screen', 'Hanya di layar']];
  kit.percent = (v) => `${Math.round(v)}%`;

  /** Isi sebuah kendali tanpa mengabarkan perubahan; undefined = nilai objek yang dipilih beragam. */
  kit.fill = (control, shown) => {
    const mixed = shown === undefined;
    const { input } = control;
    if (input?.type === 'checkbox') {
      control.value = Boolean(shown);
      input.indeterminate = mixed;
    } else if (input?.type === 'number' && mixed) input.value = '';
    else control.value = mixed && !input ? undefined : shown ?? '';
    if (input?.placeholder !== undefined && input.type !== 'number') {
      input.dataset.hint ??= input.placeholder;
      input.placeholder = mixed ? 'Beragam' : input.dataset.hint;
    }
  };
  /** Pengguna sedang mengetik di kendali ini, jadi isinya jangan ditimpa. */
  kit.isTypingIn = (control) => control.contains(document.activeElement) && document.activeElement.matches('textarea, input:not([type=checkbox], [type=radio], [type=range])');

  const ANCHORS = ['top-left', 'top-center', 'top-right', 'middle-left', 'center', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'];
  const ANCHOR_NAMES = ['kiri atas', 'tengah atas', 'kanan atas', 'kiri tengah', 'tengah', 'kanan tengah', 'kiri bawah', 'tengah bawah', 'kanan bawah'];
  /** Sembilan posisi di halaman, atau enam di tepi atas dan bawah bila `middle: false`. */
  kit.anchor = ({ label = 'Posisi', value = 'center', middle = true }) => {
    let now = value;
    const places = ANCHORS.map((key, i) => [key, ANCHOR_NAMES[i]]).filter(([key]) => middle || /^(top|bottom)/.test(key));
    const buttons = places.map(([key, name]) =>
      el('button', {
        type: 'button',
        title: name,
        'aria-label': `${label} ${name}`,
        onclick: () => {
          node.value = key;
          announce(node);
        },
      })
    );
    const node = kit.row(label, el('div.tl-anchor', { role: 'group', 'aria-label': label }, buttons));
    withValue(node, () => now, (v) => {
      now = v;
      buttons.forEach((b, i) => {
        b.classList.toggle('on', places[i][0] === v);
        b.setAttribute('aria-pressed', String(places[i][0] === v));
      });
    });
    node.value = value;
    return node;
  };

  let fontList = null;
  const loadFonts = () => (fontList ||= api.getAvailableFonts());
  kit.font = ({ label = 'Font', value = 'Arial' } = {}) => {
    const control = S.ui.select([[value, value]], value);
    const node = field(label, control);
    node.input = control;
    withValue(node, () => control.value, (v) => {
      if (![...control.options].some((o) => o.value === v)) control.append(el('option', { value: v }, v));
      control.value = v;
    });
    loadFonts().then((res) => {
      if (!res?.ok) return;
      const keep = control.value;
      const group = (name, list) => (list?.length ? el('optgroup', { label: name }, list.map((f) => el('option', { value: f.name }, f.name))) : null);
      control.replaceChildren(...[group('Sering dipakai', res.popular), group('Terpasang di Windows', res.system), group('Bawaan PDF', res.standard)].filter(Boolean));
      node.value = keep;
    });
    return node;
  };

  /** Huruf: font, ukuran, tebal, miring, warna. `read()` memakai nama kunci mesin stempel. */
  kit.textStyle = ({ font: family, size, color, bold = false }) => {
    const font = kit.font({ value: family });
    const fontSize = kit.number({ label: 'Ukuran', value: size, min: 4, max: 400, unit: 'pt' });
    const strong = kit.check('Tebal', bold);
    const italic = kit.check('Miring');
    const tint = kit.color({ label: 'Warna', value: color });
    return {
      nodes: [kit.pair(font, fontSize), el('div.tl-inline', {}, strong, italic), tint],
      read: () => ({ fontFamily: font.value, fontSize: fontSize.value, bold: strong.value, italic: italic.value, color: tint.value }),
    };
  };

  /**
   * Pilihan halaman. `.value` = '' untuk semua, atau teks rentang ("1-3, 7"); `.problem()` berisi alasan bila tidak sah.
   * `ends` menambah halaman pertama dan terakhir; pilihannya lalu berupa daftar, karena tidak muat sebagai tombol berjajar.
   */
  kit.pages = (t, { label = 'Halaman', value = 'all', parity = false, now = true, ends = false } = {}) => {
    const total = () => t.doc?.pageCount || 1;
    const input = el('input.input', { type: 'text', placeholder: 'Contoh: 1-3, 7', spellcheck: false, 'aria-label': 'Nomor halaman' });
    const error = el('div.field-error', { role: 'alert' });
    const range = el('div.tl-range-box', { hidden: true }, input, error);
    const mode = ends
      ? S.ui.select([['all', 'Semua halaman'], ['first', 'Halaman pertama'], ['last', 'Halaman terakhir'], now && ['now', 'Halaman yang sedang tampil'], ['range', 'Pilih nomor halaman']].filter(Boolean), value)
      : segments(label, [['all', 'Semua'], now && ['now', 'Halaman ini'], ['range', 'Pilih']].filter(Boolean), value);
    if (ends) mode.setAttribute('aria-label', label);
    const odd = parity ? S.ui.select([['all', 'Ganjil dan genap'], ['odd', 'Hanya halaman ganjil'], ['even', 'Hanya halaman genap']], 'all') : null;
    if (odd) odd.setAttribute('aria-label', 'Ganjil atau genap');
    const node = el('div.field', {}, el('span.tl-label', {}, label), mode, range, odd);
    mode.addEventListener('change', () => {
      range.hidden = mode.value !== 'range';
      if (mode.value === 'range') input.focus();
      else if (mode.value === 'first' || mode.value === 'last') t.viewer?.goTo(node.list()[0]); // supaya hasilnya langsung terlihat
    });
    node.list = () => {
      const one = { now: t.viewer?.current ?? 0, first: 0, last: total() - 1 }[mode.value];
      const picked = mode.value === 'all' ? Array.from({ length: total() }, (_, i) => i) : one !== undefined ? [one] : parseRange(input.value, total());
      return picked && odd && odd.value !== 'all' ? picked.filter((i) => i % 2 === (odd.value === 'odd' ? 0 : 1)) : picked;
    };
    node.problem = () => {
      if (mode.value !== 'range') return node.list().length ? '' : 'Tidak ada halaman yang cocok.';
      const list = input.value.trim() ? node.list() : null;
      const wrong = input.value.trim() && !list;
      error.textContent = wrong ? `Isi nomor 1 sampai ${total()}, contoh: 1-3, 7.` : '';
      return list?.length ? '' : wrong ? 'Nomor halaman belum benar.' : list ? 'Tidak ada halaman yang cocok.' : 'Isi nomor halamannya.';
    };
    node.mode = mode;
    node.describe = () => {
      const list = node.list();
      return !list ? '' : list.length === total() ? (total() === 1 ? '1 halaman' : `Semua ${total()} halaman`) : `${list.length} dari ${total()} halaman`;
    };
    return withValue(node, () => (mode.value === 'all' && (!odd || odd.value === 'all') ? '' : rangeText(node.list() || [])), (v) => {
      input.value = v || '';
      const key = v ? 'range' : 'all';
      if (!ends) mode.querySelector(`[data-key="${key}"]`).click();
      else {
        mode.value = key;
        announce(mode);
      }
    });
  };

  /** Tujuan hasil untuk alat banyak file. `.resolve()` menanyakan folder/ZIP bila perlu; null = dibatalkan. */
  kit.output = ({ modes = ['same', 'folder', 'zip'], zipName = 'hasil-pdf.zip' } = {}) => {
    const names = { same: 'Folder asal', folder: 'Folder lain', zip: 'Satu ZIP' };
    const mode = segments('Simpan hasil ke', modes.map((m) => [m, names[m]]), modes[0]);
    const label = el('span.tl-path');
    let dir = null;
    const pick = async () => {
      const next = await api.pickOutputFolder();
      if (next) dir = next;
      sync();
      return next;
    };
    const row = el('div.tl-row', { hidden: true }, label, el('button.btn.btn-sm', { type: 'button', onclick: pick }, 'Ubah'));
    const sync = () => {
      row.hidden = mode.value !== 'folder' || !dir;
      label.textContent = dir || '';
      label.title = dir || '';
    };
    mode.addEventListener('change', async () => {
      if (mode.value === 'folder' && !dir) await pick();
      sync();
    });
    const node = el('div.field', {}, el('span.tl-label', {}, 'Simpan hasil ke'), mode, row);
    node.resolve = async () => {
      if (mode.value === 'folder' && !dir && !(await pick())) return null;
      if (mode.value !== 'zip') return { outputMode: mode.value, outputDir: mode.value === 'folder' ? dir : null };
      const zipPath = await api.pickSaveZipPath(typeof zipName === 'function' ? zipName() : zipName);
      return zipPath ? { outputMode: 'zip', zipPath } : null;
    };
    return withValue(node, () => mode.value, () => {});
  };

  // ---------------------------------------------------------------------------
  // Kerangka alat
  // ---------------------------------------------------------------------------
  /** Ukuran dan waktu ubah file yang sama berarti isinya masih yang itu juga. */
  const sameStamp = (a, b) => a.fileSize === b.fileSize && Math.abs(a.mtimeMs - b.mtimeMs) <= 1;
  const CHANGED = 'File ini sudah diubah sejak dibuka di sini.';
  const SESSION_IDLE_MS = 3 * 60 * 1000;
  const PREVIEW_DELAY_MS = 220;
  const jobOwners = new Map(); // id pekerjaan → alat pemiliknya
  S.tools = {};

  class Tool {
    constructor(view, config) {
      Object.assign(this, { view, config, kind: config.kind || 'single', ...toolInfo(view) });
      this.panel = document.getElementById(`view-${view}`);
      this.panel.classList.add('tl');
      this.state = this.kind === 'free' ? 'ready' : 'empty';
      this.doc = null;
      this.filePath = null; // file yang dipegang alat ini, juga selama masih dibuka atau menunggu kata sandi
      this.busy = false;
      this.locked = false;
      this.dirty = false;
      this.reported = ''; // `unfinished` yang terakhir diketahui proses utama
      this.mode = config.modes ? Object.keys(config.modes)[0] : null;
      this.opening = 0;
      this.refreshPreview = debounce(() => this.viewer?.refresh('all'), PREVIEW_DELAY_MS);
    }

    /** Kait milik tugas yang sedang dipilih, lalu milik alat. */
    has(name) {
      return this.config.modes?.[this.mode]?.[name] ?? this.config[name];
    }

    hook(name, ...args) {
      const value = this.has(name);
      return typeof value === 'function' ? value(this, ...args) : value;
    }

    get visible() {
      return this.panel.classList.contains('active');
    }

    /** Filenya berubah di disk dan isi yang tampil di sini tidak bisa dipakai lagi. */
    get lost() {
      return Boolean(this.doc?.outdated && !this.doc.workPath);
    }

    /** Identitas dokumen untuk dikirim ke mesin: isi yang tampil di sini, walau file aslinya sudah berubah (lihat checkDisk). */
    get source() {
      return { filePath: this.doc.workPath || this.doc.filePath, password: this.doc.password };
    }

    // -------------------------------------------------------------------------
    // Bangun tampilan (sekali, saat alat pertama kali dibuka)
    // -------------------------------------------------------------------------
    build() {
      if (this.built) return;
      this.built = true;
      const dom = {
        file: el('div.tl-file'),
        offer: el('div.tl-offer', { role: 'status', hidden: true }),
        cover: el('div.tl-cover'),
        side: el('div.tl-side'),
        stage: el('div.tl-stage'),
        result: el('div.tl-result', { hidden: true }),
        note: el('div.tl-note', { 'aria-live': 'polite' }),
        actions: el('div.tl-actions'),
        run: el('button.btn.btn-primary', { type: 'button', onclick: () => this.execute() }),
      };
      this.dom = dom;
      this.panel.replaceChildren(
        el('header.view-header', {}, el('div', {}, el('h1.view-title', {}, this.name), el('p.view-subtitle', {}, this.description)), dom.file),
        dom.offer,
        dom.cover,
        // Halaman yang terkunci tidak menerima roda tetikus, padahal selagi menunggu tetap perlu bisa digulir.
        el('div.tl-main', { onwheel: (e) => this.locked && !e.ctrlKey && this.viewer?.root.scrollBy(e.deltaX, e.deltaY) }, dom.side, dom.stage),
        dom.result,
        el('footer.tl-foot', {}, dom.note, dom.actions, dom.run)
      );
      if (this.kind === 'single' && this.config.viewer !== false) this.buildViewer();
      if (this.kind === 'multi') {
        this.files = new S.FileList({ ...this.config.files, adders: this.hook('adders'), extra: (item) => this.hook('fileExtra', item), detail: (item) => this.hook('fileDetail', item), onChange: () => this.filesChanged() });
        dom.stage.append(this.files.root);
      }
      this.config.setup?.(this);
      const extra = this.config.stage?.(this);
      if (extra) dom.stage.append(...[extra].flat());
      this.buildOptions();
      const changed = () => this.changed();
      dom.side.addEventListener('input', changed);
      dom.side.addEventListener('change', changed);
      this.bindDrop();
      this.setState(this.state);
    }

    buildOptions() {
      const { side, actions } = this.dom;
      const { modes } = this.config;
      const notice = (this.dom.notice = el('div.tl-notice', { hidden: true }));
      if (!modes) {
        side.append(notice, ...[this.hook('options') || []].flat(3).filter(Boolean));
        actions.append(...[this.hook('actions') || []].flat().filter(Boolean));
        return;
      }
      const keys = Object.keys(modes);
      const tabs = el(
        'div.tl-modes',
        { role: 'tablist', 'aria-label': 'Tugas' },
        keys.map((key) => el('button', { type: 'button', role: 'tab', dataset: { key }, onclick: () => this.setMode(key) }, modes[key].icon ? icon(modes[key].icon, 15) : null, modes[key].label))
      );
      this.dom.modes = tabs;
      this.modePanes = new Map();
      side.append(tabs, notice);
      this.setMode(this.mode, true);
    }

    setMode(key, first = false) {
      if (!this.config.modes?.[key] || (key === this.mode && !first)) return;
      if (!first) this.hook('leave');
      this.mode = key;
      this.previewError = '';
      this.buildCompare();
      let pane = this.modePanes.get(key);
      if (!pane) {
        pane = { options: el('div.tl-pane', {}, [this.hook('options') || []].flat(3)), actions: [this.hook('actions') || []].flat().filter(Boolean) };
        this.modePanes.set(key, pane);
        this.dom.side.append(pane.options);
      }
      for (const [k, p] of this.modePanes) p.options.hidden = k !== key;
      for (const b of this.dom.modes.children) {
        b.classList.toggle('on', b.dataset.key === key);
        b.setAttribute('aria-selected', String(b.dataset.key === key));
      }
      this.dom.actions.replaceChildren(...pane.actions);
      this.dom.side.scrollTop = 0;
      if (first) return;
      this.hideResult();
      if (this.state === 'ready') {
        this.hook('enter');
        this.syncSheets();
        this.viewer?.refresh('all');
      }
      this.sync();
    }

    buildViewer() {
      const { stage } = this.dom;
      this.viewer = new S.DocView({ render: (request) => this.renderPage(request), retry: (pageIndex) => this.retryPage(pageIndex) });
      const page = el('input.rd-page', { type: 'text', inputMode: 'numeric', 'aria-label': 'Nomor halaman' });
      const total = el('span.rd-total');
      const zoom = el('span.rd-zoom', { title: 'Perbesaran' });
      const fit = (mode) => () => this.viewer.setZoomMode(mode);
      const prev = iconButton('up', 'Halaman sebelumnya', () => this.viewer.step(-1));
      const next = iconButton('down', 'Halaman berikutnya', () => this.viewer.step(1));
      page.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        const n = Math.trunc(Number(page.value));
        if (n >= 1) this.viewer.goTo(n - 1);
        this.viewer.root.focus({ preventScroll: true });
      });
      page.addEventListener('focus', () => page.select());
      page.addEventListener('blur', () => syncBar());
      const syncBar = () => {
        const { current, pages } = this.viewer;
        if (document.activeElement !== page) page.value = String(current + 1);
        total.textContent = `dari ${pages.length}`;
        zoom.textContent = `${Math.round(this.viewer.shownZoom * 100)}%`;
        prev.disabled = current <= 0;
        next.disabled = current >= pages.length - 1;
      };
      this.compareSlot = el('div.tl-compare');
      this.buildCompare();
      this.dom.tools = el('div.rd-group');
      this.dom.bar = el(
        'div.rd-bar.tl-bar',
        {},
        el('div.rd-group', {}, prev, next, page, total),
        this.dom.tools,
        el(
          'div.rd-group',
          {},
          this.compareSlot,
          iconButton('minus', 'Perkecil', () => this.viewer.zoomStep(-1)),
          zoom,
          iconButton('plus', 'Perbesar', () => this.viewer.zoomStep(1)),
          iconButton('fitWidth', 'Muat lebar', fit('width')),
          iconButton('fitPage', 'Muat halaman', fit('page'))
        )
      );
      this.viewer.zoomMode = this.config.zoomMode || 'page';
      this.viewer
        .on('page', () => {
          syncBar();
          this.hook('page', this.viewer.current);
          this.sync();
        })
        .on('zoom', syncBar)
        .on('layout', syncBar);
      this.syncBar = syncBar;
      stage.append(this.dom.bar, el('div.tl-view', {}, this.viewer.root));
    }

    /** Sakelar di bilah halaman: hasil dan aslinya, atau rancangan dan pratinjaunya (kait `faces`, yang pertama menjadi awal). */
    buildCompare() {
      if (!this.compareSlot) return;
      const faces = this.has('faces') || [['result', 'Hasil'], ['source', 'Asli']];
      this.compare = segments('Tampilan', faces, faces[0][0], () => {
        this.previewError = '';
        this.syncSheets();
        this.viewer.refresh('all');
        this.sync();
      });
      this.compareSlot.replaceChildren(this.compare);
    }

    // -------------------------------------------------------------------------
    // Keadaan
    // -------------------------------------------------------------------------
    setState(state, detail = {}) {
      this.state = state;
      this.panel.dataset.state = state;
      if (!this.built) return;
      const { cover } = this.dom;
      clearTimeout(this.coverTimer);
      if (state === 'empty') cover.replaceChildren(this.startCard());
      else if (state === 'locked') cover.replaceChildren(this.passwordCard(detail));
      else if (state === 'failed') cover.replaceChildren(this.failureCard(detail));
      else if (state === 'opening') {
        // Kebanyakan file terbuka seketika; tulisan tunggu hanya muncul bila memang lama.
        cover.replaceChildren();
        this.coverTimer = setTimeout(() => cover.replaceChildren(el('div.rd-wait', {}, el('span.spinner'), `Membuka ${baseName(detail.filePath)}`)), 250);
      } else cover.replaceChildren();
      this.renderFile();
      this.sync();
    }

    startCard() {
      const multi = this.kind === 'multi';
      const accept = this.config.files?.accept || ['pdf'];
      const pdf = accept.includes('pdf');
      const what = accept.length > 1 ? 'file' : accept[0] === 'pdf' ? 'PDF' : accept[0] === 'image' ? 'gambar' : 'dokumen';
      const use = async (tab) => {
        if (tab.info?.dirty && !(await R.withSavedFile(tab))) return;
        await this.take([tab.filePath], { password: tab.password, pageIndex: tab.view.current });
      };
      const row = (iconName, name, folder, onclick) => el('button.tl-pick', { type: 'button', title: `${folder}\\${name}`, onclick }, icon(iconName, 16), el('span', {}, name), el('small', {}, folder));
      const tabs = pdf ? R.tabs.filter((tab) => ['open', 'asleep'].includes(tab.state)).slice(0, 5) : [];
      const recent = el('div.tl-picks');
      if (pdf) {
        api.listRecent().then((items) => {
          const open = new Set(R.tabs.map((tab) => tab.filePath.toLowerCase()));
          const rest = items.filter((i) => i.exists && !open.has(i.path.toLowerCase())).slice(0, 5);
          if (rest.length) recent.replaceChildren(el('h3', {}, 'Terakhir dibuka'), ...rest.map((i) => row(i.encrypted ? 'lock' : 'file', i.fileName, i.folder, () => this.take([i.path]))));
        });
      }
      return el(
        'div.tl-start',
        {},
        el(
          'div.rd-drop',
          {},
          icon(this.icon, 26),
          el('h2', {}, this.config.startTitle || (multi ? `Pilih ${what} yang akan diproses` : 'Pilih PDF yang akan diproses')),
          el('p', {}, multi ? 'Bisa beberapa file sekaligus, atau seret ke sini.' : 'Atau seret file ke sini.'),
          el('button.btn.btn-primary', { type: 'button', onclick: () => this.pick() }, multi ? 'Pilih File' : 'Pilih PDF')
        ),
        this.has('starters') ? el('div.tl-starters', {}, el('span', {}, 'Mulai dari'), this.hook('starters')) : null,
        tabs.length ? el('div.tl-picks', {}, el('h3', {}, 'Sedang terbuka'), tabs.map((tab) => row('file', tab.fileName, dirName(tab.filePath), () => use(tab)))) : null,
        recent
      );
    }

    passwordCard({ filePath, wrong, pageIndex }) {
      const input = el('input.input', { type: 'password', autocomplete: 'off', placeholder: 'Password', 'aria-label': 'Password dokumen' });
      const submit = () => input.value && this.open(filePath, { password: input.value, pageIndex, force: true });
      input.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
      setTimeout(() => this.visible && input.focus(), 0);
      return el(
        'div.rd-card',
        {},
        el('div.rd-card-icon', {}, icon('lock', 22)),
        el('h2', {}, 'Dokumen ini dilindungi password'),
        el('p', {}, `Masukkan password untuk membuka ${baseName(filePath)}.`),
        input,
        wrong ? el('div.field-error', { role: 'alert' }, 'Password salah. Periksa huruf besar dan kecilnya.') : null,
        el('div.rd-card-actions', {}, el('button.btn', { type: 'button', onclick: () => this.clear() }, 'Batal'), el('button.btn.btn-primary', { type: 'button', onclick: submit }, 'Buka'))
      );
    }

    failureCard({ filePath, error }) {
      return el(
        'div.rd-card',
        {},
        el('div.rd-card-icon.bad', {}, icon('warning', 22)),
        el('h2', {}, 'Dokumen gagal dibuka'),
        el('p', {}, error),
        el('p.path', {}, filePath),
        el('div.rd-card-actions', {}, el('button.btn', { type: 'button', onclick: () => this.clear() }, 'Tutup'), el('button.btn.btn-primary', { type: 'button', onclick: () => this.pick() }, 'Pilih File Lain'))
      );
    }

    renderFile() {
      const { file } = this.dom;
      if (!this.doc || this.state !== 'ready') {
        file.replaceChildren();
        return;
      }
      const { doc } = this;
      file.replaceChildren(
        icon(doc.encrypted ? 'lock' : 'file', 17),
        el('div.tl-file-text', { title: doc.filePath }, el('strong', {}, doc.fileName), el('span', {}, [doc.pageCount ? `${doc.pageCount} halaman` : '', formatBytes(doc.fileSize)].filter(Boolean).join(' · '))),
        el('button.btn.btn-sm', { type: 'button', onclick: () => this.pick() }, 'Ganti File'),
        this.has('quit') ? iconButton('close', `Keluar dari ${this.name}`, () => this.hook('quit')) : iconButton('close', 'Tutup file ini', () => this.clear())
      );
    }

    /** Tawarkan dokumen yang sedang dibaca tanpa melepas file yang masih dipegang alat ini. */
    offer({ filePath, fileName }) {
      if (this.declined === filePath) return;
      this.dom.offer.hidden = false;
      this.dom.offer.replaceChildren(
        icon('book', 16),
        el('span', {}, 'Alat ini masih memakai file lain.'),
        el('button.btn.btn-sm', { type: 'button', title: filePath, onclick: () => S.openTool(this.view) }, 'Pakai ', el('strong', {}, fileName), ' yang sedang dibaca'),
        iconButton('close', 'Tetap pakai file yang ada di sini', () => {
          this.declined = filePath;
          this.hideOffer();
        })
      );
    }

    hideOffer() {
      if (this.built) this.dom.offer.hidden = true;
    }

    // -------------------------------------------------------------------------
    // File
    // -------------------------------------------------------------------------
    async pick() {
      if (this.kind === 'multi') {
        await this.files.pick();
        return;
      }
      if (this.kind === 'single' && this.refuseWhileBusy()) return;
      const picked = await api.pickSinglePdf();
      const [filePath] = await this.askUnsaved(picked ? [picked] : []);
      if (filePath) await this.open(filePath);
    }

    /** File yang dipilih atau dijatuhkan sendiri di alat ini. Alat yang bekerja di dalam pembaca memang memakai perubahan yang belum disimpan. */
    askUnsaved(paths) {
      return this.config.redirect ? paths : S.askUnsaved(paths);
    }

    /** Terima file dari seret-lepas, daftar terakhir, atau pembaca. */
    async take(paths, options = {}) {
      if (this.kind === 'single' && this.refuseWhileBusy()) return;
      if (this.kind === 'multi') {
        await this.files.add(paths);
        for (const item of this.files.items.filter((i) => options.password && i.filePath === paths[0])) item.password = options.password;
        return;
      }
      if (this.hook('take', paths, options)) return;
      const pdf = paths.find((p) => S.kindOf(p) === 'pdf');
      if (!pdf) showToast('Alat ini hanya menerima PDF. Jenis file lain bisa dijadikan PDF lewat Buat PDF.', 'warning');
      else {
        if (paths.length > 1) showToast('Alat ini mengerjakan satu file; file pertama yang dipakai.', 'info');
        await this.open(pdf, options);
      }
    }

    /** Lanjutkan dokumen ini di alat lain. */
    async handOver(view, options = {}) {
      const { filePath, password } = this.doc;
      const pageIndex = this.viewer?.current || 0;
      S.switchView(view);
      await S.tools[view].tool.load({ filePath, password, pageIndex }, options);
    }

    /** Dipanggil kerangka aplikasi: pakai dokumen yang sedang dibaca. */
    async load(file, options = {}) {
      this.build();
      if (options.mode) this.setMode(options.mode);
      if (this.kind === 'free') await this.hook('take', [file.filePath], file);
      else if (this.doc?.filePath.toLowerCase() === file.filePath.toLowerCase() && this.state === 'ready') {
        await this.checkDisk();
        this.viewer?.goTo(file.pageIndex || 0);
      } else await this.take([file.filePath], file);
      this.hook('loaded', options);
    }

    /** Hasil pekerjaan yang sedang berjalan milik dokumen ini, jadi dokumennya tidak diganti di tengah jalan. */
    refuseWhileBusy() {
      if (this.busy) showToast(`${this.name} masih bekerja. Tunggu sampai selesai, atau batalkan dulu.`, 'info');
      return this.busy;
    }

    /** Ketikan yang masih terbuka di halaman dijadikan bagian pekerjaan; baru sesudah itu `dirty` bisa dipercaya. */
    settle() {
      if (this.state === 'ready') this.hook('settle');
    }

    /** Daftar yang sudah disusun tetapi belum dikerjakan, dalam kata-kata untuk pertanyaan sebelum menutup; '' bila tidak ada. */
    get unfinished() {
      return (this.state === 'ready' && this.hook('unfinished')) || '';
    }

    async mayDiscard() {
      this.settle();
      return !this.dirty || confirm('Buang pekerjaan ini?', `Yang sudah Anda siapkan di ${this.name} belum disimpan.`, { ok: 'Buang', danger: true });
    }

    async open(filePath, { password = '', pageIndex = 0, force = false } = {}) {
      // Alat yang bekerja di dalam pembaca hanya memakai kartu pilih file di sini.
      if (this.config.redirect) {
        await this.config.redirect(this, filePath, { password, page: pageIndex });
        return true;
      }
      if (!force && (this.refuseWhileBusy() || !(await this.mayDiscard()))) return false;
      const turn = ++this.opening;
      if (filePath !== this.restoring?.filePath) S.drafts.leave(this);
      this.declined = null;
      this.hideOffer();
      this.closeSession();
      this.hideResult();
      this.setDirty(false);
      this.doc = null;
      this.filePath = filePath;
      this.setState('opening', { filePath });
      const info = await this.readDocument(filePath, password);
      if (turn !== this.opening) {
        if (info.sessionId) api.sessionClose({ sessionId: info.sessionId });
        return false;
      }
      if (info.code === 'PASSWORD_REQUIRED' || info.code === 'PASSWORD_WRONG') {
        this.setState('locked', { filePath, pageIndex, wrong: Boolean(password) });
        return false;
      }
      if (!info.ok) {
        S.drafts.leave(this);
        this.setState('failed', { filePath, error: info.error });
        return false;
      }
      this.adopt(info, password);
      for (const w of info.warnings || []) showToast(w, 'warning');
      this.setState('ready');
      this.begin(() => {
        this.viewer.setPages(info.pages, { fresh: true });
        if (this.visible) this.viewer.activate();
        if (pageIndex > 0) this.viewer.goTo(pageIndex, { silent: true });
      });
      await S.drafts.arrive(this);
      return true;
    }

    /** Alat bisa membaca file dengan caranya sendiri, misalnya Periksa Dokumen yang juga menerima file terkunci. */
    async readDocument(filePath, password) {
      if (!this.config.read) return api.sessionOpen({ filePath, password });
      const { size, mtimeMs } = await api.statFile(filePath);
      return { fileSize: size, mtimeMs, ...(await this.config.read(this, filePath, password)) };
    }

    /** Alat mengosongkan rancangan lamanya dulu, baru halamannya digambar: pratinjau dokumen ini tidak boleh memuat rancangan dokumen sebelumnya. */
    begin(showPages) {
      const start = () => {
        this.starting = this.hook('opened');
        this.hook('enter');
        this.syncSheets();
      };
      if (this.viewer) {
        this.viewer.together(() => {
          showPages();
          this.syncBar();
          start();
        });
      } else start();
      this.sync();
    }

    adopt(info, password) {
      this.sessionId = info.sessionId;
      this.doc = { ...info, password };
      this.renderNotice();
    }

    renderNotice() {
      const { outdated, workPath, hasSignatures } = this.doc;
      const text = outdated
        ? workPath
          ? 'File ini sudah diubah atau dipindahkan. Pekerjaan Anda di sini tetap memakai isi sebelumnya, jadi simpan hasilnya sebagai file baru.'
          : `${CHANGED} Muat ulang untuk melanjutkan.`
        : hasSignatures && this.config.changes !== false
          ? 'Dokumen ini bertanda tangan digital. Mengubah isinya membuat tanda tangan itu tidak berlaku.'
          : '';
      this.dom.notice.hidden = !text;
      this.dom.notice.replaceChildren(icon('warning', 15), el('div', {}, text, outdated ? el('button.btn.btn-sm', { type: 'button', onclick: async () => (await this.mayDiscard()) && this.reload() }, 'Muat Ulang') : null));
    }

    /** Baca ulang dari disk. Pekerjaan yang belum disimpan ikut dibuang; pemanggil yang menanyakannya. */
    async reload() {
      const { doc } = this;
      const { filePath, password } = doc;
      const info = await this.readDocument(filePath, password);
      if (this.doc !== doc) {
        if (info.sessionId) api.sessionClose({ sessionId: info.sessionId });
        return;
      }
      this.setDirty(false);
      if (!info.ok) {
        this.setState(info.code?.startsWith('PASSWORD') ? 'locked' : 'failed', { filePath, error: info.error });
        this.doc = null;
        return;
      }
      this.closeSession();
      this.adopt(info, password);
      this.renderFile();
      this.begin(() => {
        this.viewer.setPages(info.pages);
        this.viewer.refresh('all');
      });
    }

    /** @param sure pekerjaannya sudah disimpan, atau pengguna sudah setuju membuangnya */
    async clear({ sure = false } = {}) {
      if (this.refuseWhileBusy() || !(sure || (await this.mayDiscard()))) return;
      this.opening++;
      S.drafts.leave(this);
      this.hideOffer();
      this.closeSession();
      this.setDirty(false);
      this.doc = null;
      this.filePath = null;
      this.hideResult();
      this.viewer?.setPages([]);
      this.hook('cleared');
      this.setState('empty');
    }

    filesChanged() {
      // Daftar yang dikosongkan selagi bekerja tidak menghentikan pekerjaannya: kemajuan dan tombol Batalkan tetap harus terlihat.
      const state = this.files.items.length || this.busy ? 'ready' : 'empty';
      if (this.state !== state) {
        if (state === 'empty') this.hideResult();
        this.setState(state);
      }
      this.hook('filesChanged');
      this.sync();
    }

    // -------------------------------------------------------------------------
    // Sesi dokumen: hanya untuk menampilkan halaman, ditutup bila alat lama tidak dilihat
    // -------------------------------------------------------------------------
    closeSession() {
      clearTimeout(this.idleTimer);
      if (this.sessionId) api.sessionClose({ sessionId: this.sessionId });
      this.sessionId = null;
    }

    wake() {
      this.waking ||= (async () => {
        const { doc } = this;
        const info = await api.sessionOpen(this.source);
        if (!info.ok) return info;
        if (this.doc === doc && (doc.workPath || sameStamp(info, doc))) {
          this.sessionId = info.sessionId;
          return info;
        }
        // Isi filenya bukan lagi yang tampil di sini; halaman lamanya tidak boleh tercampur dengan yang baru.
        api.sessionClose({ sessionId: info.sessionId });
        if (this.doc === doc) this.checkDisk();
        return { ok: false, cancelled: true, error: CHANGED };
      })().finally(() => (this.waking = null));
      return this.waking;
    }

    /** Panggil fungsi sesi pembaca untuk dokumen ini. */
    async call(fn, payload = {}) {
      if (!this.doc) return { ok: false, cancelled: true, error: 'Dokumen sudah ditutup.' };
      if (!this.sessionId) {
        const info = await this.wake();
        if (!info.ok) return info;
      }
      const res = await api[fn]({ ...payload, sessionId: this.sessionId });
      if (res?.code !== 'SESSION_LOST' && res?.code !== 'ENGINE_STOPPED') return res;
      const info = await this.wake();
      return info.ok ? api[fn]({ ...payload, sessionId: this.sessionId }) : info;
    }

    /**
     * Cocokkan dengan file di disk. Pekerjaan di sini menyebut nomor halaman dan letak di isi yang tampil, jadi tidak boleh
     * diterapkan ke isi lain: selama masih ada yang belum disimpan, alat tetap memakai salinan isi sebelumnya.
     * @returns {Promise<boolean>} false bila dokumennya baru saja dimuat ulang
     */
    async checkDisk() {
      const { doc } = this;
      if (!doc?.mtimeMs || this.state !== 'ready' || (doc.outdated && this.dirty)) return true;
      const now = await api.statFile(doc.filePath);
      if (this.doc !== doc) return false;
      if (now.away) return true; // belum tentu berubah; diperiksa lagi lain kali
      if (doc.outdated ? !now.ok : now.ok ? sameStamp({ fileSize: now.size, mtimeMs: now.mtimeMs }, doc) : !this.dirty) return true;
      if (!this.dirty) {
        await this.reload();
        return false;
      }
      const kept = this.sessionId ? await api.sessionKeepVersion({ sessionId: this.sessionId }) : null;
      if (this.doc !== doc) return false;
      Object.assign(doc, { outdated: true, workPath: kept?.ok ? kept.filePath : null });
      this.renderNotice();
      this.sync();
      return true;
    }

    enter() {
      this.build();
      clearTimeout(this.idleTimer);
      if (this.state === 'empty') this.setState('empty');
      if (this.state === 'ready') {
        this.viewer?.activate();
        if (!this.busy) this.checkDisk();
      }
      this.hook('shown');
    }

    leave() {
      if (!this.built) return;
      this.hideOffer();
      this.viewer?.deactivate();
      this.hook('hidden');
      clearTimeout(this.idleTimer);
      // Sesi alat yang masih punya pekerjaan tidak ditutup: di situlah isi sebelumnya tersimpan bila filenya berubah di disk.
      this.idleTimer = setTimeout(() => !this.visible && !this.dirty && !this.busy && this.closeSession(), SESSION_IDLE_MS);
    }

    // -------------------------------------------------------------------------
    // Pratinjau
    // -------------------------------------------------------------------------
    get previewing() {
      return Boolean(this.has('preview')) && this.compare?.value !== 'source' && !this.hook('previewOff');
    }

    async renderPage(request) {
      if (this.doc && this.previewing) {
        const page = this.viewer.pages[request.pageIndex];
        const maxEdge = page ? Math.round(clamp(Math.max(page.width, page.height) * request.scale, 64, 3600)) : 800;
        const res = await this.hook('preview', { pageIndex: request.pageIndex, maxEdge });
        if (res?.ok && res.previewDataUrl) {
          const image = new Image();
          image.src = res.previewDataUrl;
          await image.decode();
          this.setPreviewError(res.warnings?.[0] || '');
          return { ok: true, image, width: image.naturalWidth, height: image.naturalHeight, revision: Infinity };
        }
        if (res && !res.cancelled) this.setPreviewError(res.error || 'Pratinjau gagal dibuat.');
        else if (!res) this.setPreviewError('');
      }
      return this.call('sessionRender', { ...request, ...this.hook('layer') });
    }

    /** Pengguna meminta lagi halaman yang ditahan karena membuat pembacanya macet, lihat reader-watch.js. */
    async retryPage(pageIndex) {
      if (!this.doc) return;
      await api.retryPage({ ...this.source, pageIndex });
      this.hook('retried', pageIndex);
    }

    /** Jumlah atau ukuran halaman hasil bisa berbeda dari dokumen asalnya (ubah ukuran, susun lembar). */
    syncSheets() {
      if (!this.viewer || this.state !== 'ready') return;
      const next = (this.previewing && this.hook('sheets')) || this.doc.pages;
      const now = this.viewer.pages;
      if (next === now || (next.length === now.length && next.every((p, i) => p.width === now[i].width && p.height === now[i].height))) return;
      this.viewer.setPages(next);
      this.syncBar();
    }

    setPreviewError(text) {
      if (this.previewError === text) return;
      this.previewError = text;
      this.sync();
    }

    // -------------------------------------------------------------------------
    // Pilihan berubah → ringkasan, tombol utama, dan pratinjau
    // -------------------------------------------------------------------------
    changed() {
      if (this.dirty) S.drafts.changed(this, true); // pilihan di kolom kiri ikut dicatat
      this.sync();
      this.syncSheets();
      if (this.previewing && this.state === 'ready' && !this.config.ownRepaint) {
        if (this.viewer) this.viewer.noDetail = true;
        this.refreshPreview();
      }
    }

    sync() {
      if (!this.built) return;
      const { run, note, bar } = this.dom;
      this.hook('sync');
      const { unfinished } = this;
      if (unfinished !== this.reported) {
        // Pesan saat tampilannya berhenti menyebut daftar yang hilang, jadi proses utama perlu tahu sebelum itu terjadi.
        this.reported = unfinished;
        S.reportUnsaved?.();
      }
      if (this.viewer) this.viewer.noDetail = this.previewing && (this.config.flat ? (i) => this.config.flat(this, i) : true);
      if (this.compare) this.compare.hidden = !this.has('preview') || Boolean(this.hook('previewOff'));
      if (bar) bar.hidden = this.state !== 'ready';
      const label = this.hook('runLabel');
      run.hidden = !label;
      run.textContent = label || '';
      if (this.busy) return;
      const lost = this.lost ? `${CHANGED} Muat ulang dulu.` : '';
      const problem = this.state === 'ready' ? lost || (this.kind === 'multi' ? this.files.problem({ min: this.config.minFiles }) : '') || this.hook('problem') || '' : ' ';
      this.problem = problem;
      run.disabled = this.state !== 'ready' || Boolean(problem);
      note.className = `tl-note${this.previewError && !problem ? ' warn' : ''}`;
      note.setAttribute('aria-live', 'polite');
      note.replaceChildren(...(this.state === 'ready' ? [el('span', {}, problem || this.previewError || this.hook('note') || '')] : []));
    }

    /** Alat memanggilnya pada setiap perubahan, juga bila keadaannya sama, supaya drafnya ikut diperbarui. */
    setDirty(on) {
      S.drafts.changed(this, on);
      if (this.dirty === on) return;
      this.dirty = on;
      S.reportUnsaved?.();
    }

    touch(on = true) {
      this.setDirty(on);
      this.hideResult();
      this.changed();
    }

    // -------------------------------------------------------------------------
    // Jalankan
    // -------------------------------------------------------------------------
    /** Dialog simpan di folder asal dengan akhiran nama. null = dibatalkan. */
    async saveAs(suffix = '', { ext = 'pdf', name = null, from = this.doc?.filePath } = {}) {
      const types = { pdf: 'Dokumen PDF', docx: 'Microsoft Word', xlsx: 'Microsoft Excel', pptx: 'Microsoft PowerPoint', html: 'Halaman Web', txt: 'File Teks', csv: 'Tabel CSV', zip: 'Arsip ZIP', json: 'Data JSON', fdf: 'Data Formulir FDF', xfdf: 'Data XFDF', png: 'Gambar PNG', jpg: 'Gambar JPEG', tiff: 'Gambar TIFF' };
      const file = name || `${stem(from || 'dokumen')}${suffix}.${ext}`;
      return api.pickSave({ title: 'Simpan Hasil', defaultName: from ? `${dirName(from)}\\${file}` : file, filters: [{ name: types[ext] || ext.toUpperCase(), extensions: [ext] }] });
    }

    /** Tujuan untuk alat yang menulis ke file yang sama; null = dibatalkan. File yang sudah berubah di disk tidak ditimpa. */
    async ownPath(suffix) {
      return this.doc.outdated ? this.saveAs(suffix) : this.doc.filePath;
    }

    /** Hasil yang ditulis ke file lain menjadi dokumen yang dikerjakan di sini; aslinya tetap seperti semula. */
    async follow(res) {
      if (!res.ok || res.outputPath.toLowerCase() === this.doc.filePath.toLowerCase()) return res;
      const at = this.viewer.position();
      await this.open(res.outputPath, { password: this.doc.password, force: true });
      if (this.state === 'ready') this.viewer.restore(at);
      return { ...res, reloaded: true };
    }

    /** Pekerjaan mesin milik alat ini: progres tampil di kaki alat dan bisa dibatalkan. */
    async job(fn, payload) {
      const promise = api[fn](payload);
      const id = api.lastJobId();
      jobOwners.set(id, this);
      this.jobId = id;
      if (this.busy) this.showProgress({});
      try {
        return await promise;
      } finally {
        jobOwners.delete(id);
        if (this.jobId === id) {
          this.jobId = null;
          if (this.progress) this.progress.stop.hidden = true; // hasilnya masih dibuka atau diperiksa, tetapi pekerjaannya sudah selesai
        }
      }
    }

    /** @param {boolean} progress.saved hasilnya sudah atau pasti tertulis, jadi tidak ada lagi yang bisa dibatalkan */
    showProgress({ current, total, message, saved = false }) {
      const { note } = this.dom;
      const known = total > 0 && current >= 0;
      if (!note.classList.contains('busy')) {
        const text = el('span');
        const track = progressTrack(this.name);
        const stop = el('button.btn.btn-sm', { type: 'button', onclick: () => { stop.disabled = true; api.cancelJob(this.jobId); } }, 'Batalkan');
        // Barisnya dipakai terus sampai selesai: tombolnya tetap memegang fokus, dan pembaca layar tidak membacakan setiap angka.
        note.className = 'tl-note busy';
        note.setAttribute('aria-live', 'off');
        note.replaceChildren(el('span.spinner'), el('div.tl-progress', {}, text, track), stop);
        this.progress = { text, track, stop, job: null };
      }
      const { text, track, stop, job } = this.progress;
      text.textContent = message || (known ? `${current} dari ${total}` : 'Memproses');
      track.show(known ? current / total : null);
      stop.hidden = !this.jobId || Boolean(saved);
      if (job !== this.jobId) stop.disabled = false;
      this.progress.job = this.jobId;
    }

    /** @param options untuk alat yang mengurus penyimpanannya sendiri (kait `save`), misalnya menanyakan tujuannya lebih dulu */
    async execute(options = {}) {
      if (this.busy) return this.saving ?? null; // yang menutup aplikasi menunggu penyimpanan yang sudah berjalan
      if (this.state !== 'ready') return null;
      this.settle(); // ketikan atau potongan yang masih terbuka juga pekerjaan yang bisa disimpan
      this.sync();
      if (this.problem) {
        showToast(this.problem, 'info');
        return null;
      }
      return this.has('save') ? this.hook('save', options) : this.work(() => this.hook('run'));
    }

    /** Halaman dan pilihannya dikunci selagi hasilnya ditulis: yang diubah sesudah pekerjaan dimulai tidak akan ikut tersimpan. */
    lock(on) {
      if (this.locked === on) return;
      this.locked = on;
      const parts = [this.dom.side, this.dom.stage];
      if (on) {
        this.boxes?.cancel();
        if (parts.some((part) => part.contains(document.activeElement))) document.activeElement.blur();
      }
      for (const part of parts) part.inert = on;
      if (!on && this.visible && document.activeElement === document.body) this.viewer?.root.focus({ preventScroll: true });
    }

    /**
     * Jalankan sebuah tugas dengan tombol terkunci, lalu tampilkan hasil atau kesalahannya.
     * @param keepDirty tugasnya tidak menyimpan pekerjaan di halaman (mencari, mendeteksi), jadi halamannya tetap bisa dipakai
     */
    async work(task, { describe = (res) => this.hook('describe', res), keepDirty = false } = {}) {
      if (this.busy) return null;
      this.settle();
      this.busy = true;
      this.hideResult();
      this.panel.classList.add('busy');
      this.dom.run.disabled = true;
      const from = this.doc?.filePath || null; // sebagian alat membuka hasilnya sendiri, jadi asalnya dicatat dulu
      const steps = this.files ? [...this.files.past, ...this.files.future] : [];
      let res = null;
      const slow = setTimeout(() => say(`${this.name}, sedang berjalan.`), 600);
      try {
        const same = await this.checkDisk();
        if (this.lost) res = { ok: false, error: `${CHANGED} Muat ulang dulu.` };
        else if (same) {
          if (!keepDirty && (this.boxes || this.dirty)) this.lock(true);
          res = await task();
        } else showToast(`${baseName(from || '')} baru saja berubah di disk dan sudah dimuat ulang. Periksa lagi, lalu ulangi.`, 'warning');
      } catch (err) {
        console.error(err);
        S.logError(err, `alat ${this.view}`);
        res = { ok: false, error: 'Terjadi kesalahan di aplikasi. Coba lagi.' };
      } finally {
        clearTimeout(slow);
        this.busy = false;
        this.panel.classList.remove('busy');
      }
      try {
        if (res?.ok) {
          if (!keepDirty) this.setDirty(false);
          this.files?.forget(steps);
          await this.finish(res, describe?.(res) || '', from);
        } else if (res && !res.cancelled) this.fail(res.error || 'Proses gagal.');
      } finally {
        this.lock(false);
      }
      if (this.files && !this.files.items.length && this.state === 'ready') this.setState('empty');
      this.sync();
      return res;
    }

    hideResult() {
      if (this.dom) this.dom.result.hidden = true;
    }

    fail(message) {
      const { result } = this.dom;
      result.className = 'tl-result bad';
      result.hidden = false;
      result.replaceChildren(icon('warning', 17), el('div.tl-result-text', { role: 'alert' }, el('strong', {}, message)), iconButton('close', 'Tutup pesan', () => this.hideResult()));
    }

    /**
     * @param res hasil mesin, dengan tambahan dari alat:
     *   silent   tidak ada yang perlu ditampilkan
     *   reloaded alat sudah membuka ulang hasilnya sendiri
     *   title    judul pengganti nama file
     *   actions  tombol lanjutan: [[label, jalankan]]
     */
    async finish(res, detail = '', from = this.doc?.filePath || null) {
      if (res.silent) return;
      const { result } = this.dom;
      const target = res.outputPath || res.outputDir || null;
      const isPdf = /\.pdf$/i.test(target || '');
      const password = res.openPassword ?? this.doc?.password ?? '';
      const name = res.outputFileName || (target ? baseName(target) : res.title || 'Selesai');
      const size = res.outputSize ? formatBytes(res.outputSize) : '';
      const warnings = [...new Set(res.warnings || [])];
      const buttons = (res.actions || []).map(([label, run]) => el('button.btn.btn-sm.btn-primary', { type: 'button', onclick: run }, label));
      if (res.outputPath) buttons.push(el('button.btn.btn-sm', { type: 'button', onclick: () => (isPdf ? R.open(target, { password }) : api.openPath(target).then((r) => !r.ok && showToast(r.error, 'error'))) }, 'Buka'));
      if (target) buttons.push(el('button.btn.btn-sm', { type: 'button', onclick: () => (res.outputPath ? api.showInFolder(target) : api.openPath(target)) }, res.outputPath ? 'Tampilkan di Folder' : 'Buka Folder'));
      result.className = `tl-result${warnings.length ? ' warn' : ''}`;
      result.hidden = false;
      result.replaceChildren(
        icon(warnings.length ? 'warning' : 'check', 17),
        el(
          'div.tl-result-text',
          { role: 'status' },
          el('strong', { title: target }, res.title || name),
          el('span', {}, [res.title && target ? name : '', detail || size].filter(Boolean).join(' · ')),
          warnings.length ? el('ul', {}, warnings.map((w) => el('li', {}, w))) : null
        ),
        ...buttons,
        iconButton('close', 'Tutup pesan', () => this.hideResult())
      );
      if (!target) return;
      this.record(res, from);
      if (this.doc && !res.reloaded && target.toLowerCase() === this.doc.filePath.toLowerCase()) await this.reload();
    }

    /** Catat hasilnya di riwayat, dan segarkan tab pembaca yang menampilkan file itu. `refresh`: lihat S.refreshReaderIfOpen. */
    record(res, from = this.doc?.filePath || null, refresh = {}) {
      const target = res.outputPath || res.outputDir;
      pushHistory({ kind: /\.pdf$/i.test(target) ? 'pdf' : 'file', badgeText: this.has('label') || this.name, view: this.view, fileName: res.outputFileName || baseName(target), sourcePath: from, outputPath: target, outputSize: res.outputSize });
      return S.refreshReaderIfOpen(target, refresh);
    }

    // -------------------------------------------------------------------------
    // Seret file ke alat
    // -------------------------------------------------------------------------
    bindDrop() {
      const { panel } = this;
      const carries = (e) => e.dataTransfer?.types.includes('Files');
      panel.addEventListener('dragover', (e) => {
        if (!carries(e)) return;
        e.preventDefault();
        panel.classList.add('dropping');
      });
      panel.addEventListener('dragleave', (e) => !panel.contains(e.relatedTarget) && panel.classList.remove('dropping'));
      panel.addEventListener('drop', () => panel.classList.remove('dropping'), true); // juga bila bagian di dalamnya menerima file itu sendiri
      panel.addEventListener('drop', async (e) => {
        if (!carries(e)) return;
        e.preventDefault();
        const dropped = { x: e.clientX, y: e.clientY };
        const paths = await this.askUnsaved([...e.dataTransfer.files].map((f) => api.getPathForFile(f)).filter(Boolean));
        if (paths.length) this.take(paths, { dropped });
      });
    }
  }

  S.tool = (view, config) => {
    if (!document.getElementById(`view-${view}`)) return null;
    const tool = new Tool(view, config);
    const command = (name) => () => !tool.locked && tool.hook(name);
    /** Alat dengan daftar file tanpa riwayat sendiri: yang diurungkan perubahan daftarnya. */
    const travel = (name) => () => !tool.locked && (tool.has(name) ? tool.hook(name) : tool.files?.[name]());
    S.tools[view] = {
      kit: true,
      tool,
      hasFile: () => (tool.kind === 'multi' ? Boolean(tool.files?.items.length) : tool.state !== 'empty'),
      load: (file, options) => tool.load(file, options),
      run: (options) => tool.execute(options),
      undo: travel('undo'),
      redo: travel('redo'),
      selectAll: command('selectAll'),
      saveAs: config.saveAs && command('saveAs'),
      print: config.print && command('print'),
      find: config.find && ((options) => !tool.locked && tool.hook('find', options)),
      viewer: () => (tool.state === 'ready' ? tool.viewer : null),
      isDirty: () => tool.dirty || Boolean(tool.unfinished),
    };
    return tool;
  };

  // Alat yang baru dilihat dibangun dan disegarkan; yang ditinggalkan melepas gambar halamannya.
  let shown = null;
  document.addEventListener('app:view', ({ detail }) => {
    const next = S.tools[detail]?.tool || null;
    if (shown && shown !== next) shown.leave();
    shown = next;
    next?.enter();
  });

  // Program lain mengubah file yang sedang tampil di alat.
  window.addEventListener('focus', async () => {
    const tool = shown;
    const doc = tool?.doc;
    if (!doc || tool.busy || (await tool.checkDisk()) || tool.doc?.filePath !== doc.filePath) return;
    showToast(`"${doc.fileName}" berubah di disk dan sudah dimuat ulang.`, 'info');
  });

  // Ctrl+V: file yang disalin di Explorer, atau gambar di papan klip untuk alat yang menerima gambar.
  document.addEventListener('paste', async (e) => {
    const tool = shown;
    if (!tool || R.isTyping() || S.ui.isDialogOpen()) return;
    const files = [...(e.clipboardData?.files || [])];
    const paths = files.map((f) => api.getPathForFile(f)).filter(Boolean);
    if (!paths.length && tool.config.files?.accept.includes('image') && files.some((f) => f.type.startsWith('image/'))) {
      const res = await api.clipboardImageFile();
      if (res.ok) paths.push(res.filePath);
    }
    const kept = await tool.askUnsaved(paths);
    if (kept.length) tool.take(kept);
  });

  api.onEngineJob((event) => {
    const tool = jobOwners.get(event.jobId);
    if (!tool?.busy || event.type !== 'progress') return;
    tool.showProgress(event);
    tool.hook('progress', event);
  });
  /** Alat pemilik pekerjaan; bilah pekerjaan umum tidak mengulang progres yang sudah tampil di alatnya. */
  S.jobOwner = (jobId) => jobOwners.get(jobId)?.view || null;
})();

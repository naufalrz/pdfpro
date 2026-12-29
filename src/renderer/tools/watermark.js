// Watermark, latar, header & footer, nomor halaman, kode QR, dan pencabutan stempel buatan aplikasi ini.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit } = S;
  const { el, menu, icon, formatDate, rangeText } = S.ui;

  const NUMBERS = [['decimal', '1, 2, 3'], ['roman', 'i, ii, iii'], ['ROMAN', 'I, II, III'], ['alpha', 'a, b, c'], ['ALPHA', 'A, B, C']];
  const TOKENS = [['{n}', 'Nomor halaman'], ['{total}', 'Jumlah halaman'], ['{tanggal}', 'Tanggal hari ini'], ['{tanggal:d mmmm yyyy}', 'Tanggal panjang'], ['{jam}', 'Jam'], ['{nama_file}', 'Nama file'], ['{judul}', 'Judul dokumen']];
  const { VISIBLE, percent, textStyle } = kit;

  /** Sumber gambar atau halaman PDF. */
  function artwork(what) {
    const image = kit.file({ label: 'Gambar', title: `Pilih Gambar untuk ${what}`, filters: kit.IMAGES });
    const pdf = kit.file({ label: 'File PDF', title: `Pilih PDF untuk ${what}`, filters: kit.PDFS });
    const page = kit.number({ label: 'Halaman ke-', value: 1, min: 1 });
    const password = kit.password({ label: 'Password file itu', placeholder: 'Kosongkan bila tidak ada' });
    const pdfBox = el('div.tl-sec', {}, pdf, kit.pair(page, password));
    return {
      image,
      pdfBox,
      ready: (type) => type === 'image' ? Boolean(image.value) : type === 'pdf' ? Boolean(pdf.value) : true,
      read: (type) => (type === 'image' ? { imagePath: image.value } : type === 'pdf' ? { pdfPath: pdf.value, pdfPageIndex: page.value - 1, pdfPassword: password.value } : {}),
    };
  }

  const preview = (fn, build) => (t, { pageIndex, maxEdge }) => {
    const part = build(t);
    return part ? api[fn]({ ...t.source, ...part, previewOnly: true, previewPageIndex: pageIndex, previewMaxEdge: maxEdge }) : null;
  };
  const save = (fn, suffix, build) => async (t) => {
    const outputPath = await t.saveAs(suffix);
    return outputPath ? t.job(fn, { ...t.source, ...build(t), outputPath }) : null;
  };
  /** Tombol yang menyisipkan kode seperti {n} di tempat kursor sebuah kolom teks. */
  function insertButton(t, input, label, face = {}) {
    const insert = el(face.text ? 'button.btn.btn-sm' : 'button.tb', {
      type: 'button',
      title: 'Sisipkan nomor, tanggal, atau nama file',
      'aria-label': label,
      onclick: () =>
        menu(insert, TOKENS.map(([code, name]) => ({
          label: name,
          shortcut: code.length < 12 ? code : '',
          action: () => {
            const at = input.selectionStart ?? input.value.length;
            input.setRangeText(code, at, input.selectionEnd ?? at, 'end');
            input.focus();
            t.changed();
          },
        }))),
    }, icon('plus', 14), face.text);
    return insert;
  }
  const changedPages = (t, res) => `Terpasang di ${res.pagesModified} halaman`;

  // ---------------------------------------------------------------------------
  // Watermark
  // ---------------------------------------------------------------------------
  const watermark = {
    label: 'Watermark',
    icon: 'stamp',
    runLabel: 'Pasang Watermark',
    options(t) {
      const type = kit.segments({ label: 'Jenis', options: [['text', 'Teks'], ['image', 'Gambar'], ['pdf', 'Halaman PDF']] });
      const text = kit.text({ label: 'Teks', value: 'RAHASIA', rows: 2 });
      const presets = el('div.tl-chips', {}, ['RAHASIA', 'DRAF', 'SALINAN', 'BATAL', 'LUNAS'].map((word) => kit.button(word, null, () => {
        text.value = word;
        t.changed();
      })));
      const style = textStyle({ size: 54, color: '#dc2626', bold: true });
      const textBox = el('div.tl-sec', {}, text, presets, style.nodes);
      const art = artwork('Watermark');
      const scale = kit.slider({ label: 'Ukuran di halaman', value: 50, min: 5, max: 100, format: percent });

      const tile = kit.check('Ulangi memenuhi halaman');
      const position = kit.anchor({ value: 'center' });
      const angle = kit.slider({ label: 'Kemiringan', value: 45, min: -90, max: 90, format: (v) => `${v}°` });
      const opacity = kit.slider({ label: 'Kepekatan', value: 22, min: 1, max: 100, format: percent });
      const layer = kit.segments({ label: 'Letak', options: [['over', 'Di atas isi'], ['under', 'Di bawah isi']] });
      const pages = kit.pages(t);
      const visibility = kit.select({ label: 'Tampil', options: VISIBLE });
      const offsetX = kit.number({ label: 'Geser ke kanan', value: 0, min: -2000, max: 2000, unit: 'mm' });
      const offsetY = kit.number({ label: 'Geser ke bawah', value: 0, min: -2000, max: 2000, unit: 'mm' });
      const replace = kit.check('Ganti watermark lama dari aplikasi ini', true);
      t.mark = { type, text, textBox, art, scale, style, tile, position, angle, opacity, layer, pages, visibility, offsetX, offsetY, replace };
      type.addEventListener('change', () => (angle.value = type.value === 'text' ? 45 : 0));
      return [
        kit.section(null, type, textBox, art.image, art.pdfBox, scale),
        kit.section('Tampilan', tile, position, angle, opacity, layer),
        kit.section(null, pages),
        kit.more('Opsi lanjutan', kit.pair(offsetX, offsetY), visibility, replace),
      ];
    },
    sync({ mark: m }) {
      const type = m.type.value;
      m.textBox.hidden = type !== 'text';
      m.art.image.hidden = type !== 'image';
      m.art.pdfBox.hidden = type !== 'pdf';
      m.scale.hidden = type === 'text';
      m.position.hidden = m.tile.value;
    },
    problem({ mark: m }) {
      if (m.type.value === 'text' && !m.text.value.trim()) return 'Isi teks watermark.';
      if (!m.art.ready(m.type.value)) return m.type.value === 'image' ? 'Pilih gambar watermark.' : 'Pilih PDF untuk watermark.';
      return m.pages.problem();
    },
    note: ({ mark: m }) => m.pages.describe(),
  };
  const readWatermark = ({ mark: m }) => ({
    replaceExisting: m.replace.value,
    watermark: {
      enabled: true,
      type: m.type.value,
      ...(m.type.value === 'text' ? { text: m.text.value, ...m.style.read() } : { ...m.art.read(m.type.value), scale: m.scale.value / 100 }),
      position: m.tile.value ? 'tile' : m.position.value,
      angle: m.angle.value,
      opacity: m.opacity.value / 100,
      layer: m.layer.value,
      visibility: m.visibility.value,
      units: 'mm',
      offsetX: m.offsetX.value,
      offsetY: m.offsetY.value,
      pageRange: m.pages.value,
    },
  });
  watermark.preview = preview('applyWatermark', (t) => (watermark.problem(t) ? null : readWatermark(t)));
  watermark.run = save('applyWatermark', '_watermark', readWatermark);
  watermark.describe = changedPages;

  // ---------------------------------------------------------------------------
  // Latar
  // ---------------------------------------------------------------------------
  const background = {
    label: 'Latar Halaman',
    icon: 'layers',
    runLabel: 'Pasang Latar',
    options(t) {
      const type = kit.segments({ label: 'Jenis', options: [['color', 'Warna'], ['image', 'Gambar'], ['pdf', 'Halaman PDF']] });
      const color = kit.color({ label: 'Warna', value: '#fef9c3' });
      const art = artwork('Latar');
      const fit = kit.select({ label: 'Penyesuaian', options: [['cover', 'Penuhi halaman'], ['contain', 'Muat seluruhnya'], ['stretch', 'Tarik sampai pas'], ['tile', 'Ulangi']] });
      const opacity = kit.slider({ label: 'Kepekatan', value: 100, min: 1, max: 100, format: percent });
      const pages = kit.pages(t);
      const visibility = kit.select({ label: 'Tampil', options: VISIBLE });
      const replace = kit.check('Ganti latar lama dari aplikasi ini', true);
      t.back = { type, color, art, fit, opacity, pages, visibility, replace };
      type.addEventListener('change', () => (fit.value = type.value === 'pdf' ? 'contain' : 'cover'));
      return [
        kit.section(null, type, color, art.image, art.pdfBox, fit, opacity),
        kit.section(null, pages),
        kit.more('Opsi lanjutan', visibility, replace),
        kit.hint('Latar dipasang di belakang isi halaman. Halaman hasil scan menutup seluruh latarnya.'),
      ];
    },
    sync({ back: b }) {
      const type = b.type.value;
      b.color.hidden = type !== 'color';
      b.art.image.hidden = type !== 'image';
      b.art.pdfBox.hidden = type !== 'pdf';
      b.fit.hidden = type === 'color';
    },
    problem: ({ back: b }) => (b.art.ready(b.type.value) ? b.pages.problem() : b.type.value === 'image' ? 'Pilih gambar latar.' : 'Pilih PDF untuk latar.'),
    note: ({ back: b }) => b.pages.describe(),
  };
  const readBackground = ({ back: b }) => ({
    replaceExisting: b.replace.value,
    background: { enabled: true, type: b.type.value, color: b.color.value, ...b.art.read(b.type.value), fit: b.fit.value, opacity: b.opacity.value / 100, visibility: b.visibility.value, pageRange: b.pages.value },
  });
  background.preview = preview('applyWatermark', (t) => (background.problem(t) ? null : readBackground(t)));
  background.run = save('applyWatermark', '_latar', readBackground);
  background.describe = changedPages;

  // ---------------------------------------------------------------------------
  // Header & footer
  // ---------------------------------------------------------------------------
  const SLOTS = [['header', 'left', 'Atas kiri'], ['header', 'center', 'Atas tengah'], ['header', 'right', 'Atas kanan'], ['footer', 'left', 'Bawah kiri'], ['footer', 'center', 'Bawah tengah'], ['footer', 'right', 'Bawah kanan']];
  const header = {
    label: 'Header, Footer & Nomor',
    icon: 'text',
    runLabel: 'Pasang Header & Footer',
    options(t) {
      const slots = {};
      const rows = SLOTS.map(([band, side, label]) => {
        const input = el('input.input', { type: 'text', spellcheck: false, 'aria-label': label, placeholder: label });
        const insert = insertButton(t, input, `Sisipkan kode di ${label.toLowerCase()}`);
        slots[`${band}-${side}`] = input;
        return el('div.tl-slot', {}, input, insert);
      });
      const set = (patch) => {
        for (const input of Object.values(slots)) input.value = '';
        for (const [key, value] of Object.entries(patch)) slots[key].value = value;
        t.changed();
      };
      const presets = el('div.tl-chips', {}, [
        ['Nomor di bawah', { 'footer-center': '{n}' }],
        ['Halaman 1 dari 9', { 'footer-center': 'Halaman {n} dari {total}' }],
        ['Judul dan nomor', { 'header-left': '{judul}', 'footer-right': '{n}' }],
        ['Nama file dan tanggal', { 'footer-left': '{nama_file}', 'footer-right': '{tanggal}' }],
      ].map(([name, patch]) => kit.button(name, null, () => set(patch))));
      slots['footer-center'].value = 'Halaman {n} dari {total}';
      const style = textStyle({ size: 10, color: '#334155' });
      const pages = kit.pages(t);
      const start = kit.number({ label: 'Nomor pertama', value: 1, min: 0, max: 100000 });
      const numberStyle = kit.select({ label: 'Gaya nomor', options: NUMBERS });
      const side = kit.number({ label: 'Jarak kiri kanan', value: 13, min: 0, max: 200, unit: 'mm' });
      const edge = kit.number({ label: 'Jarak atas bawah', value: 9, min: 0, max: 200, unit: 'mm' });
      const mirror = kit.check('Tukar kiri dan kanan di halaman genap', false, 'Untuk dokumen yang dicetak bolak-balik.');
      const replace = kit.check('Ganti header dan footer lama dari aplikasi ini', true);
      const visibility = kit.select({ label: 'Tampil', options: VISIBLE });
      t.head = { slots, style, pages, start, numberStyle, side, edge, mirror, replace, visibility };
      return [
        kit.section('Teks', presets, el('div.tl-slots', {}, rows.slice(0, 3)), el('div.tl-slots', {}, rows.slice(3))),
        kit.section('Huruf', style.nodes),
        kit.section(null, pages, kit.pair(start, numberStyle)),
        kit.more('Opsi lanjutan', kit.pair(side, edge), mirror, visibility, replace),
      ];
    },
    problem({ head: h }) {
      return Object.values(h.slots).some((i) => i.value.trim()) ? h.pages.problem() : 'Isi minimal satu teks.';
    },
    note: ({ head: h }) => h.pages.describe(),
  };
  const readHeader = ({ head: h }) => {
    const band = (name) => Object.fromEntries(['left', 'center', 'right'].map((side) => [side, h.slots[`${name}-${side}`].value]));
    return {
      header: band('header'),
      footer: band('footer'),
      ...h.style.read(),
      pageRange: h.pages.value,
      startNumber: h.start.value,
      numberStyle: h.numberStyle.value,
      units: 'mm',
      marginX: h.side.value,
      marginY: h.edge.value,
      mirror: h.mirror.value,
      visibility: h.visibility.value,
      replaceExisting: h.replace.value,
    };
  };
  header.preview = preview('applyHeaderFooter', (t) => (header.problem(t) ? null : readHeader(t)));
  header.run = save('applyHeaderFooter', '_header', readHeader);
  header.describe = changedPages;

  // ---------------------------------------------------------------------------
  // Kode QR
  // ---------------------------------------------------------------------------
  const LEVELS = [['M', 'Sedang, untuk surat biasa'], ['L', 'Rendah, kotaknya lebih besar'], ['Q', 'Tinggi'], ['H', 'Paling tinggi, untuk lembar yang sering dilipat']];
  /** Alamat tanpa https:// dibaca ponsel sebagai teks biasa. */
  const BARE_ADDRESS = /^(www\.|[a-z0-9-]+(\.[a-z0-9-]+)*\.(id|com|net|org|info)(\/|$))\S*$/i;
  const qr = {
    label: 'Kode QR',
    icon: 'qr',
    runLabel: 'Tambah Kode QR',
    options(t) {
      const text = kit.text({ label: 'Alamat, teks, atau nomor dokumen', placeholder: 'https://', rows: 3 });
      const bare = kit.hint('Awali alamatnya dengan https:// supaya ponsel langsung mengenalinya sebagai alamat.');
      const caption = kit.text({ label: 'Tulisan di bawah kode', placeholder: 'Boleh dikosongkan' });
      const isAuto = kit.check('Ukuran otomatis', true, 'Mengikuti panjang isinya, supaya mudah dipindai dari kertas.');
      const size = kit.number({ label: 'Lebar kode', value: 25, min: 5, max: 500, unit: 'mm' });
      const about = kit.hint('');
      const position = kit.anchor({ value: 'bottom-right' });
      const pages = kit.pages(t, { ends: true });
      const level = kit.select({ label: 'Ketahanan terhadap noda', options: LEVELS });
      const margin = kit.number({ label: 'Jarak dari tepi', value: 10, min: 0, max: 500, unit: 'mm' });
      const offsetX = kit.number({ label: 'Geser ke kanan', value: 0, min: -2000, max: 2000, unit: 'mm' });
      const offsetY = kit.number({ label: 'Geser ke bawah', value: 0, min: -2000, max: 2000, unit: 'mm' });
      const replace = kit.check('Ganti kode QR lama dari aplikasi ini', true);
      t.qr = { text, bare, caption, isAuto, size, about, position, pages, level, margin, offsetX, offsetY, replace };
      return [
        kit.section(null, text, bare, el('div.tl-chips', {}, insertButton(t, text.input, 'Sisipkan kode di isi kode QR', { text: 'Sisipkan' })), caption),
        kit.section('Ukuran dan letak', isAuto, size, about, position),
        kit.section(null, pages),
        kit.more('Opsi lanjutan', level, margin, kit.pair(offsetX, offsetY), replace),
        kit.hint('Kode QR hanya mengantar ke alamat atau teks. Kode ini tidak menggantikan tanda tangan digital.'),
      ];
    },
    sync({ qr: q }) {
      q.bare.hidden = !BARE_ADDRESS.test(q.text.value.trim());
      q.size.hidden = q.isAuto.value;
      if (!q.text.value.trim()) q.about.textContent = '';
    },
    problem: ({ qr: q }) => (q.text.value.trim() ? q.pages.problem() : 'Isi alamat atau teks untuk kode QR.'),
    note: ({ qr: q }) => q.pages.describe(),
  };
  const readQr = ({ qr: q }) => ({
    text: q.text.value,
    caption: q.caption.value,
    sizeMm: q.isAuto.value ? null : q.size.value,
    level: q.level.value,
    position: q.position.value,
    margin: q.margin.value,
    offsetX: q.offsetX.value,
    offsetY: q.offsetY.value,
    units: 'mm',
    pageRange: q.pages.value,
    replaceExisting: q.replace.value,
  });
  const drawQr = preview('applyQrCode', (t) => (qr.problem(t) ? null : readQr(t)));
  /** Ukuran terkecil bergantung pada isinya, jadi baru diketahui setelah kodenya digambar. */
  qr.preview = async (t, request) => {
    const res = await drawQr(t, request);
    if (res?.ok) {
      const mm = (value) => `${value.toLocaleString('id-ID')} mm`;
      t.qr.about.textContent = `${t.qr.isAuto.value ? `Lebarnya ${mm(res.qr.sizeMm)}, sudah termasuk tepi putih. ` : 'Lebar sudah termasuk tepi putih. '}Untuk isi ini paling kecil ${mm(res.qr.minMm)}.`;
    } else if (res && !res.cancelled) t.qr.about.textContent = '';
    return res;
  };
  qr.run = save('applyQrCode', '_qr', readQr);
  /** Dokumen panjang hanya diperiksa contohnya, jadi jumlahnya disebut. */
  qr.describe = (t, res) => {
    const { checked, unreadable } = res.qr;
    if (!checked || unreadable.length) return changedPages(t, res);
    return `${changedPages(t, res)}, dan ${checked < res.pagesModified ? `${checked} di antaranya ` : ''}sudah dicoba dibaca kembali`;
  };

  // ---------------------------------------------------------------------------
  // Cabut stempel
  // ---------------------------------------------------------------------------
  const KINDS = { watermark: 'Watermark', background: 'Latar', headerFooter: 'Header & footer', pageNumber: 'Nomor halaman', bates: 'Nomor Bates', qrCode: 'Kode QR', signature: 'Tanda tangan gambar' };
  const remove = {
    label: 'Hapus Stempel',
    icon: 'trash',
    runLabel: 'Hapus yang Dipilih',
    options(t) {
      t.found = { list: el('div.tl-checks'), items: [] };
      return [kit.section('Ditemukan di dokumen ini', t.found.list), kit.hint('Yang bisa dicabut hanya stempel yang dipasang lewat PDF Studio Pro. Isi asli halaman tidak disentuh.')];
    },
    async enter(t) {
      const { found, doc } = t;
      found.items = [];
      found.list.replaceChildren(el('span.spinner'));
      const res = await api.listStamps(t.source);
      if (t.doc !== doc) return;
      if (!res.ok) found.list.replaceChildren(el('p.tl-hint', {}, res.error));
      else if (!res.stamps.length) found.list.replaceChildren(el('p.tl-hint', {}, 'Tidak ada stempel dari aplikasi ini.'));
      else {
        found.items = res.stamps.map((stamp) => ({
          stamp,
          box: kit.check(
            `${KINDS[stamp.kind] || stamp.kind}${stamp.label ? `: ${stamp.label}` : ''}`,
            stamp.kind !== 'signature',
            [`Halaman ${rangeText(stamp.pages)}`, stamp.created ? formatDate(stamp.created) : ''].filter(Boolean).join(' · ')
          ),
        }));
        found.list.replaceChildren(...found.items.map((i) => i.box));
      }
      t.changed();
    },
    problem: ({ found }) => (!found.items.length ? 'Tidak ada stempel yang bisa dihapus.' : found.items.some((i) => i.box.value) ? '' : 'Pilih stempel yang akan dihapus.'),
    note: ({ found }) => `${found.items.filter((i) => i.box.value).length} stempel dipilih`,
  };
  const readRemove = ({ found }) => {
    const picked = found.items.filter((i) => i.box.value).map((i) => i.stamp);
    const ids = picked.map((s) => s.id).filter(Boolean);
    // Stempel buatan versi lama tidak punya id, jadi jenisnya yang dipakai.
    return { kinds: [...new Set(picked.map((s) => s.kind))], ids: ids.length === picked.length ? ids : [] };
  };
  remove.preview = preview('removeStamps', (t) => (remove.problem(t) ? null : readRemove(t)));
  remove.run = save('removeStamps', '_tanpa stempel', readRemove);
  remove.describe = (t, res) => `${res.removedCount} stempel dihapus dari ${res.pagesModified} halaman`;

  S.tool('watermark', { startTitle: 'Pilih PDF yang akan diberi cap atau nomor', modes: { watermark, header, qr, background, remove } });
})();

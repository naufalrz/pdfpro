// Ekspor PDF ke Word, Excel, PowerPoint, halaman web, gambar, dan teks.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit, showToast } = S;
  const { el, rangeText } = S.ui;

  const count = (n, what) => (n ? `${n.toLocaleString('id-ID')} ${what}` : '');
  const joined = (...parts) => parts.filter(Boolean).join(', ');

  /** Halaman hasil pindai yang ikut dalam pilihan `pages`, nomor mulai dari 1. */
  const scannedIn = (t, pages) => (t.scans || []).filter((i) => (pages.list() || []).includes(i)).map((i) => i + 1);
  const scanText = (list, total) => (list.length === total ? (total === 1 ? 'Halaman ini hasil pindai' : 'Semua halaman ini hasil pindai') : `Halaman ${rangeText(list.map((n) => n - 1))} hasil pindai`);

  /**
   * Satu tugas ekspor ke dokumen. Halaman hasil pindai tidak punya teks untuk diambil, jadi pengenalan
   * teks ditawarkan begitu halaman seperti itu ikut terpilih.
   */
  function documentMode({ label, icon, ext, api: fn, runLabel, options, read, note, describe }) {
    return {
      label,
      icon,
      runLabel,
      options(t) {
        const own = options(t);
        const pages = kit.pages(t);
        const ocr = kit.check('Kenali teksnya (OCR)', true, 'Tanpa ini halaman hasil pindai hanya menjadi gambar.');
        const language = kit.select({ label: 'Bahasa tulisannya', options: kit.LANGUAGES });
        const scan = kit.section('Halaman hasil pindai', ocr, language);
        t[ext] = { ...own.fields, pages, ocr, language, scan };
        return [kit.section('Bentuk hasil', own.nodes), scan, kit.section('', pages)];
      },
      sync(t) {
        const f = t[ext];
        f.scan.hidden = !scannedIn(t, f.pages).length;
        f.language.hidden = !f.ocr.value;
      },
      problem: (t) => t[ext].pages.problem(),
      note(t) {
        const f = t[ext];
        const scanned = scannedIn(t, f.pages);
        return scanned.length ? scanText(scanned, f.pages.list().length) : note || f.pages.describe();
      },
      async run(t) {
        const f = t[ext];
        const outputPath = await t.saveAs('', { ext });
        if (!outputPath) return null;
        const ocr = !f.scan.hidden && f.ocr.value ? f.language.value : false;
        return t.job(fn, { ...t.source, pageRange: f.pages.value, ...read(f), ocr, outputPath });
      },
      describe: (t, res) => describe(res.stats || {}, res),
    };
  }

  const word = documentMode({
    label: 'Word',
    icon: 'paragraph',
    ext: 'docx',
    api: 'pdfToWord',
    runLabel: 'Ekspor ke Word',
    options() {
      const mode = kit.choice({
        label: 'Bentuk hasil',
        options: [
          ['editable', 'Mudah diedit', 'Paragraf, judul, daftar, dan tabel menjadi unsur Word biasa.'],
          ['layout', 'Persis seperti PDF', 'Setiap tulisan ditaruh di tempat aslinya dengan kotak teks.'],
        ],
      });
      return { fields: { mode }, nodes: [mode] };
    },
    read: (f) => ({ mode: f.mode.value }),
    describe: (s, res) => joined(count(res.pageCount, 'halaman'), count(s.tables, 'tabel'), count(s.images, 'gambar')),
  });

  const excel = documentMode({
    label: 'Excel',
    icon: 'table',
    ext: 'xlsx',
    api: 'pdfToExcel',
    runLabel: 'Ekspor ke Excel',
    options() {
      const sheets = kit.choice({
        label: 'Lembar kerja',
        options: [
          ['page', 'Satu lembar per halaman', ''],
          ['table', 'Satu lembar per tabel', 'Tulisan di luar tabel tidak ikut.'],
          ['single', 'Semuanya di satu lembar', 'Cocok untuk tabel yang bersambung ke halaman berikutnya.'],
        ],
      });
      const numbers = kit.select({
        label: 'Penulisan angka di dokumen',
        options: [['auto', 'Kenali otomatis'], ['id', 'Indonesia, 1.234,56'], ['en', 'Inggris, 1,234.56'], ['text', 'Biarkan sebagai teks']],
        hint: 'Kode berawalan nol dan nomor panjang seperti NIK selalu disimpan sebagai teks.',
      });
      return { fields: { sheets, numbers }, nodes: [sheets, numbers] };
    },
    read: (f) => ({ sheetMode: f.sheets.value, numbers: f.numbers.value }),
    describe: (s) => joined(count(s.sheets, 'lembar'), count(s.tables, 'tabel')),
  });

  const powerpoint = documentMode({
    label: 'PowerPoint',
    icon: 'present',
    ext: 'pptx',
    api: 'pdfToPptx',
    runLabel: 'Ekspor ke PowerPoint',
    options() {
      const mode = kit.choice({
        label: 'Bentuk hasil',
        options: [
          ['editable', 'Mudah diedit', 'Teks, gambar, dan bentuk menjadi objek PowerPoint.'],
          ['layout', 'Slide bergambar', 'Tampilannya persis sama. Teksnya disimpan di catatan slide.'],
        ],
      });
      return { fields: { mode }, nodes: [mode] };
    },
    read: (f) => ({ mode: f.mode.value }),
    describe: (s, res) => joined(count(s.slides ?? res.pageCount, 'slide'), count(s.images, 'gambar')),
  });

  const html = documentMode({
    label: 'Halaman Web',
    icon: 'link',
    ext: 'html',
    api: 'pdfToHtml',
    runLabel: 'Ekspor ke HTML',
    options() {
      const mode = kit.choice({
        label: 'Bentuk hasil',
        options: [
          ['flow', 'Mengalir', 'Teksnya menyesuaikan lebar layar, termasuk di ponsel.'],
          ['layout', 'Persis seperti PDF', 'Tata letak setiap halaman dipertahankan.'],
        ],
      });
      return { fields: { mode }, nodes: [mode, kit.hint('Gambarnya disimpan di dalam file yang sama, jadi cukup satu file untuk dikirim.')] };
    },
    read: (f) => ({ mode: f.mode.value }),
    describe: (s, res) => joined(count(res.pageCount, 'halaman'), count(s.images, 'gambar')),
  });

  const image = {
    label: 'Gambar',
    icon: 'image',
    runLabel: 'Simpan sebagai Gambar',
    options(t) {
      const format = kit.segments({ label: 'Format', options: [['png', 'PNG'], ['jpeg', 'JPG'], ['tiff', 'TIFF']] });
      const dpi = kit.select({ label: 'Resolusi', value: '150', options: [['96', '96 dpi, untuk layar'], ['150', '150 dpi, dokumen kantor'], ['200', '200 dpi'], ['300', '300 dpi, siap cetak'], ['600', '600 dpi, sangat tajam']] });
      const quality = kit.slider({ label: 'Mutu JPG', value: 88, min: 30, max: 100, format: kit.percent });
      const gray = kit.check('Abu-abu');
      const transparent = kit.check('Latar transparan');
      const marks = kit.check('Sertakan komentar', true);
      const together = kit.check('Semua halaman dalam satu file', true);
      const pages = kit.pages(t);
      const output = kit.output({ modes: ['folder', 'zip'], zipName: () => `${S.ui.stem(t.doc.filePath)}-gambar.zip` });
      t.image = { format, dpi, quality, gray, transparent, marks, together, pages, output };
      return [kit.section('Gambar', format, dpi, quality, el('div.tl-checks', {}, gray, transparent, marks, together)), kit.section('', pages), kit.section('Hasil', output)];
    },
    sync({ image: f }) {
      f.quality.hidden = f.format.value !== 'jpeg';
      f.transparent.hidden = f.format.value !== 'png';
      f.together.hidden = f.format.value !== 'tiff';
    },
    problem: (t) => t.image.pages.problem(),
    note(t) {
      const f = t.image;
      const list = f.pages.list();
      const page = t.doc.pages[list[0]];
      const k = Number(f.dpi.value) / 72;
      return `${list.length} gambar, ${Math.round(page.width * k).toLocaleString('id-ID')} × ${Math.round(page.height * k).toLocaleString('id-ID')} piksel`;
    },
    async run(t) {
      const f = t.image;
      const target = await f.output.resolve();
      if (!target) return null;
      return t.job('pdfToImages', {
        ...t.source,
        format: f.format.value,
        dpi: Number(f.dpi.value),
        jpegQuality: f.quality.value,
        colorMode: f.gray.value ? 'gray' : 'rgb',
        transparent: f.format.value === 'png' && f.transparent.value,
        includeAnnotations: f.marks.value,
        multiPage: f.format.value === 'tiff' ? f.together.value : null,
        pageRange: f.pages.value,
        ...target,
      });
    },
    describe: (t, res) => count(res.count, 'gambar'),
  };

  const text = {
    label: 'Teks',
    icon: 'text',
    runLabel: 'Simpan sebagai Teks',
    options(t) {
      const layout = kit.check('Pertahankan letak kolom', false, 'Jarak antarkolom diganti spasi, cocok untuk tabel.');
      const headers = kit.check('Tulis nomor halaman di antara halaman', true);
      const notes = kit.check('Sertakan isi komentar');
      const pages = kit.pages(t);
      t.text = { layout, headers, notes, pages };
      return [kit.section('Teks', el('div.tl-checks', {}, layout, headers, notes)), kit.section('', pages)];
    },
    actions: (t) => kit.button('Salin Teks', 'copy', () => t.work(() => copyText(t))),
    problem: (t) => t.text.pages.problem(),
    note(t) {
      const scanned = scannedIn(t, t.text.pages);
      return scanned.length ? `${scanText(scanned, t.text.pages.list().length)}, teksnya perlu dikenali dulu` : t.text.pages.describe();
    },
    async run(t) {
      const saveTxtPath = await t.saveAs('', { ext: 'txt' });
      return saveTxtPath ? t.job('extractText', { ...textRequest(t), saveTxtPath }) : null;
    },
    describe: (t, res) => `${count(res.wordCount, 'kata') || 'Tidak ada teks'} dari ${res.pageCount} halaman`,
  };
  const textRequest = (t) => ({ ...t.source, pageRange: t.text.pages.value, layout: t.text.layout.value, includePageHeaders: t.text.headers.value, includeAnnotations: t.text.notes.value });

  async function copyText(t) {
    const res = await t.job('extractText', { ...textRequest(t), maxChars: 5e6 });
    if (!res.ok) return res;
    if (!res.wordCount) return { ok: false, error: 'Tidak ada teks di halaman itu. Bila hasil pindai, kenali dulu teksnya lewat OCR.' };
    await api.copyText(res.text);
    showToast(`${res.wordCount.toLocaleString('id-ID')} kata disalin`, 'success');
    return { ok: true, silent: true };
  }

  const pictures = {
    label: 'Ambil Gambar di Dalamnya',
    icon: 'download',
    runLabel: 'Ambil Gambar',
    options(t) {
      const small = kit.check('Lewati gambar kecil', true, 'Ikon dan garis hias yang lebarnya di bawah 32 piksel.');
      const pages = kit.pages(t);
      const output = kit.output({ modes: ['folder', 'zip'], zipName: () => `${S.ui.stem(t.doc.filePath)}-gambar-asli.zip` });
      t.pictures = { small, pages, output };
      return [kit.section('Gambar', small, kit.hint('Foto dan gambar di dalam PDF disimpan dengan mutu aslinya, satu file per gambar.')), kit.section('', pages), kit.section('Hasil', output)];
    },
    problem: (t) => t.pictures.pages.problem(),
    note: (t) => t.pictures.pages.describe(),
    async run(t) {
      const f = t.pictures;
      const target = await f.output.resolve();
      return target ? t.job('extractImages', { ...t.source, pageRange: f.pages.value, minSize: f.small.value ? 32 : 1, ...target }) : null;
    },
    describe: (t, res) => count(res.count, 'gambar'),
  };

  S.tool('convert', {
    startTitle: 'Pilih PDF yang akan diekspor',
    changes: false,
    modes: { word, excel, powerpoint, html, image, text, pictures },

    async opened(t) {
      const { doc } = t;
      t.scans = null;
      const res = await api.inspectOcrPages(t.source);
      if (t.doc !== doc || !res.ok) return;
      t.scans = res.pages.filter((p) => p.kind === 'scan' && !p.ocr).map((p) => p.pageIndex);
      t.sync();
    },
    cleared: (t) => (t.scans = null),
  });
})();

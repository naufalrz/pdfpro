// Buat PDF dari dokumen Office, teks, gambar, scanner, papan klip, alamat web, atau halaman kosong.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit, showToast, pushHistory } = S;
  const { el, dialog, field, select, checkbox, clamp, stem, baseName } = S.ui;

  const MM = 72 / 25.4;
  // Teks dan halaman web tidak membawa ukuran kertas; di lembar kerja ukurannya sering tidak pernah diatur.
  const NO_PAPER = /\.(txt|md|html?|csv|xlsx?|ods)$/i;
  const PROGRAMS = [
    ['word', 'Word', /\.(docx?|rtf|odt)$/i],
    ['excel', 'Excel', /\.(xlsx?|ods)$/i],
    ['powerpoint', 'PowerPoint', /\.(pptx?|odp)$/i],
  ];
  const isScan = (item) => item.origin === 'Dari scanner';
  const today = () => new Date().toLocaleDateString('sv');
  const names = (list) => `Microsoft ${new Intl.ListFormat('id').format(list)}`;

  /** Siapa yang mengubah dokumennya, supaya pengguna tahu seberapa setia hasilnya. */
  function converterNote(items, engines) {
    if (!engines) return '';
    const needed = PROGRAMS.filter(([, , pattern]) => items.some((i) => pattern.test(i.filePath)));
    if (!needed.length) return '';
    const missing = needed.filter(([key]) => !engines[key]).map(([, name]) => name);
    if (!missing.length) return `Diubah lewat ${names(needed.map(([, name]) => name))} di komputer ini, jadi hasilnya sama seperti mencetak dari sana.`;
    if (engines.libreoffice) return 'Diubah lewat LibreOffice di komputer ini.';
    return `${names(missing)} tidak terpasang, jadi dipakai mesin bawaan. Teks, tabel, dan gambar tetap ada, tetapi tata letak yang rumit bisa bergeser.`;
  }

  async function createBlank() {
    const size = select([...kit.PAPERS, ['custom', 'Ukuran lain']], 'A4');
    const landscape = checkbox('Mendatar (landscape)', false);
    const amount = el('input.input', { type: 'number', min: '1', max: '1000', value: '1' });
    const width = kit.number({ label: 'Lebar', value: 210, min: 10, max: 5000, unit: 'mm' });
    const height = kit.number({ label: 'Tinggi', value: 297, min: 10, max: 5000, unit: 'mm' });
    const own = kit.pair(width, height);
    const sync = () => {
      own.hidden = size.value !== 'custom';
      landscape.hidden = !own.hidden;
    };
    size.addEventListener('change', sync);
    sync();
    const ok = await dialog({
      title: 'PDF kosong',
      width: 420,
      body: [el('div.field-row', {}, field('Ukuran kertas', size), field('Jumlah halaman', amount)), own, landscape],
      actions: [{ label: 'Batal', value: false }, { label: 'Buat', value: true, primary: true }],
    });
    if (!ok) return;
    const outputPath = await api.pickSavePdfPath('Dokumen kosong.pdf');
    if (!outputPath) return;
    const res = await api.createBlankPdf({
      size: size.value === 'custom' ? { width: width.value * MM, height: height.value * MM } : size.value,
      orientation: landscape.input.checked ? 'landscape' : 'portrait',
      pageCount: clamp(Math.trunc(Number(amount.value)) || 1, 1, 1000),
      outputPath,
    });
    if (!res.ok) {
      showToast(res.error, 'error');
      return;
    }
    pushHistory({ kind: 'pdf', badgeText: 'PDF Kosong', view: 'create', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
    await S.reader.open(res.outputPath);
  }

  /** Pindaian masuk ke daftar seperti gambar lain. Bila menjadi isi pertama, pilihannya disesuaikan untuk dokumen kertas. */
  async function addFromScanner(t) {
    if (t.scanning) return;
    t.scanning = true;
    const res = await api.scanPages({ first: t.files.items.filter(isScan).length + 1 });
    t.scanning = false;
    if (!res.ok) {
      if (!res.cancelled) showToast(res.error, 'error');
      return;
    }
    if (!t.files.items.length) {
      t.form.size.value = 'auto';
      t.form.searchable.value = true;
      t.form.bookmarks.value = false;
    }
    await t.files.add(res.files);
    for (const warning of res.warnings || []) showToast(warning, 'warning');
  }

  /** Alamat web yang akan diambil beserta susunannya; null = dibatalkan. `problem` menjelaskan kegagalan sebelumnya. */
  async function askAddresses(t, typed, problem) {
    const last = t.web || { pageSize: 'A4', landscape: false, look: 'print', footer: true };
    const address = el('textarea.textarea', { rows: 3, value: typed, spellcheck: false, placeholder: 'www.contoh.co.id/berita', 'aria-label': 'Alamat halaman web' });
    const pageSize = select(kit.PAPERS, last.pageSize);
    const look = select([['print', 'Rupa cetak dari situsnya'], ['screen', 'Seperti di layar komputer']], last.look);
    const landscape = checkbox('Mendatar (landscape)', last.landscape);
    const footer = checkbox('Cantumkan alamat dan tanggal di kaki halaman', last.footer);
    const trouble = problem && el('div.field-error', { role: 'alert' }, problem);
    const ok = await dialog({
      title: 'Halaman web menjadi PDF',
      width: 480,
      body: [
        trouble,
        field('Alamat halaman, satu per baris', address),
        el('div.field-row', {}, field('Ukuran kertas', pageSize), field('Tampilan', look)),
        landscape,
        footer,
        el('div.field-hint', {}, 'Aplikasi membuka alamat ini lewat internet sebagai pengunjung biasa. Untuk halaman yang perlu login, simpan dulu halamannya dari browser sebagai file HTML, lalu tambahkan filenya di sini.'),
      ],
      actions: [{ label: 'Batal', value: false }, { label: 'Ambil Halaman', value: true, primary: true }],
      onOpen: () => address.focus(),
    });
    if (!ok) return null;
    t.web = { pageSize: pageSize.value, landscape: landscape.input.checked, look: look.value, footer: footer.input.checked };
    return address.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }

  /** Halaman web masuk ke daftar sebagai PDF, jadi bisa diurutkan dan disatukan bersama dokumen lain. */
  async function addFromWeb(t) {
    if (t.fetching) return;
    t.fetching = true;
    try {
      let typed = '';
      let problem = '';
      for (;;) {
        const addresses = await askAddresses(t, typed, problem);
        if (!addresses) return;
        const failed = addresses.length ? [] : [['', 'Isi alamat halaman webnya dulu.']];
        for (const url of addresses) {
          const res = await api.captureWebPage({ url, ...t.web });
          if (res.cancelled) return;
          if (!res.ok) failed.push([url, res.error]);
          else await t.files.add([res.filePath]);
          for (const warning of res.warnings || []) showToast(warning, 'warning');
        }
        if (!failed.length) return;
        // Alamat yang gagal tetap tertulis, supaya salah ketik cukup dibetulkan.
        typed = failed.map(([url]) => url).join('\n');
        problem = failed.map(([url, error]) => (failed.length > 1 ? `${url}: ${error}` : error)).join(' ');
      }
    } finally {
      t.fetching = false;
    }
  }

  async function addFromClipboard(t) {
    const res = await api.clipboardImageFile();
    if (res.ok) await t.files.add([res.filePath]);
    else showToast(res.error, 'info');
  }

  S.tool('create', {
    kind: 'multi',
    startTitle: 'Pilih dokumen atau gambar yang akan dijadikan PDF',
    files: { accept: ['office', 'image'], reorder: true },

    starters: (t) => [
      kit.button('Scanner', 'scanner', () => addFromScanner(t)),
      kit.button('Halaman Web', 'globe', () => addFromWeb(t)),
      kit.button('Papan Klip', 'clipboard', () => addFromClipboard(t)),
      kit.button('Halaman Kosong', 'filePlus', createBlank),
    ],
    adders: (t) => [
      ['scanner', 'Tambah halaman dari scanner', () => addFromScanner(t)],
      ['globe', 'Tambah halaman web dari alamatnya', () => addFromWeb(t)],
      ['clipboard', 'Tempel gambar dari papan klip', () => addFromClipboard(t)],
    ],
    scan: (t) => addFromScanner(t),
    web: (t) => addFromWeb(t),

    setup(t) {
      api.detectOfficeEngines().then((res) => {
        t.engines = res?.ok ? res : null;
        t.sync();
      });
    },

    options(t) {
      const mode = kit.segments({ label: 'Jadikan', options: [['apart', 'PDF terpisah'], ['one', 'Satu PDF']] });
      mode.addEventListener('change', () => (t.modeChosen = true));
      const bookmarks = kit.check('Jadikan nama file judul daftar isi', true);
      const output = kit.output({ zipName: 'dokumen-pdf.zip' });

      const size = kit.select({ label: 'Ukuran halaman', options: [...kit.PAPERS, ['auto', 'Seukuran gambarnya']] });
      const direction = kit.segments({ label: 'Arah kertas', options: [['auto', 'Otomatis'], ['portrait', 'Tegak'], ['landscape', 'Mendatar']] });
      const fit = kit.select({ label: 'Penempatan', options: [['fit', 'Muat seluruhnya'], ['fill', 'Penuhi halaman, tepinya terpotong'], ['actual', 'Ukuran sebenarnya']] });
      const perPage = kit.select({ label: 'Gambar per halaman', options: ['1', '2', '4', '6', '9'].map((n) => [n, n]) });
      const margin = kit.number({ label: 'Margin', value: 10, min: 0, max: 100, unit: 'mm' });
      const layout = kit.pair(margin, perPage);
      const tidy = kit.check('Rapikan foto dan hasil scan', false, 'Kertas diputihkan, halaman miring diluruskan, dan tepi gelap dihapus. Foto biasa tidak diubah.');
      const searchable = kit.check('Kenali teksnya supaya bisa dicari', false, 'Untuk hasil scan dan foto dokumen.');
      const language = kit.select({ label: 'Bahasa tulisannya', options: kit.LANGUAGES });
      const images = kit.section('Gambar', size, direction, fit, layout, tidy, searchable, language);

      const converter = kit.hint('');
      const paper = kit.select({ label: 'Kertas untuk teks, halaman web, dan tabel', options: [['auto', 'Mengikuti dokumennya'], ...kit.PAPERS] });
      const turn = kit.segments({ label: 'Arah kertas', options: [['auto', 'Otomatis'], ['portrait', 'Tegak'], ['landscape', 'Mendatar']] });
      const papers = el('div.tl-sec', {}, paper, turn);
      const documents = kit.section('Dokumen', converter, papers);

      const ready = kit.hint('Halamannya sudah menjadi PDF. Simpan dengan tombol di bawah, atau tambahkan file lain untuk disatukan.');
      const result = kit.section('Hasil', ready, mode, bookmarks, output);
      t.form = { ready, result, mode, bookmarks, output, size, direction, fit, perPage, margin, tidy, searchable, language, images, converter, paper, turn, papers, documents };
      return [result, documents, images];
    },

    /** Beberapa foto biasanya satu dokumen; beberapa berkas Office biasanya dokumen yang berbeda. */
    filesChanged(t) {
      if (!t.modeChosen) t.form.mode.value = t.files.items.length && t.files.items.every((i) => i.kind === 'image') ? 'one' : 'apart';
    },

    sync(t) {
      const { form: f, files, engines } = t;
      const { items } = files;
      const single = items.length < 2;
      t.joined = !single && f.mode.value === 'one';
      f.mode.hidden = single;
      f.bookmarks.hidden = !t.joined;
      f.output.hidden = single || t.joined;
      f.ready.hidden = !(single && items[0]?.kind === 'pdf');
      f.result.hidden = single && f.ready.hidden;
      const pictures = items.some((i) => i.kind === 'image');
      f.images.hidden = !pictures;
      f.language.hidden = !f.searchable.value;
      f.direction.hidden = f.fit.hidden = f.margin.hidden = f.size.value === 'auto';
      f.perPage.hidden = f.size.value === 'auto' || !t.joined || items.filter((i) => i.kind === 'image').length < 2;
      f.tidy.hidden = !f.perPage.hidden && f.perPage.value !== '1'; // yang dirapikan hanya gambar yang memenuhi halamannya
      const note = converterNote(items, engines);
      f.converter.textContent = note;
      f.converter.hidden = !note;
      f.papers.hidden = !items.some((i) => NO_PAPER.test(i.filePath));
      f.documents.hidden = !note && f.papers.hidden;
    },

    runLabel: (t) => (t.joined ? 'Satukan Menjadi PDF' : t.files.items.length > 1 ? `Buat ${t.files.items.length} PDF` : 'Buat PDF'),
    note: (t) => (t.joined ? `${t.files.items.length} file menjadi satu PDF, sesuai urutan di daftar` : ''),

    async run(t) {
      const { form: f, joined } = t;
      const { items } = t.files;
      let target;
      if (joined || items.length === 1) {
        const name = items.every(isScan) ? `Hasil pindai ${today()}.pdf` : joined ? 'gabungan.pdf' : `${stem(items[0].filePath)}.pdf`;
        const outputPath = await t.saveAs('', { name, from: items[0].filePath });
        target = outputPath && { outputPath };
      } else {
        target = await f.output.resolve();
        // Pindaian, gambar dari papan klip, dan halaman web tidak punya folder asal.
        if (target?.outputMode === 'same' && items.some((i) => i.origin)) {
          const outputDir = await api.pickOutputFolder();
          target = outputDir && { outputMode: 'folder', outputDir };
        }
      }
      if (!target) return null;

      for (const item of items) t.files.setResult(item, null);
      const res = await t.job('createPdfs', {
        items: items.map(({ filePath, password }) => ({ filePath, password })),
        combine: joined,
        addBookmarks: f.bookmarks.value,
        image: {
          pageSize: f.size.value.toLowerCase(),
          orientation: f.direction.value,
          fitMode: f.fit.value,
          marginPt: f.size.value === 'auto' ? 0 : f.margin.value * MM,
          imagesPerPage: f.perPage.hidden ? 1 : Number(f.perPage.value),
        },
        office: { pageSize: f.paper.value.toLowerCase(), orientation: f.turn.value },
        tidy: !f.images.hidden && !f.tidy.hidden && f.tidy.value,
        ocr: !f.images.hidden && f.searchable.value ? { language: f.language.value } : null,
        ...target,
      });

      const refused = [...(res.failed || []), ...(res.skipped || []), ...(res.filePath && !res.ok ? [res] : [])];
      const outcomes = res.results || items.map((i) => refused.find((r) => r.filePath === i.filePath));
      outcomes.forEach((r, i) => r && showOutcome(t, items[i], r));
      t.files.renderSummary();
      if (joined && res.ok) return { ...res, sourceCount: items.length };
      if (!res.ok || !res.results || items.length === 1) return res;
      const share = `${res.createdCount} dari ${items.length} file`;
      return {
        ...res,
        title: res.stopped ? `Dihentikan. ${share} sudah menjadi PDF` : `${res.failedCount ? share : `${res.createdCount} file`} menjadi PDF`,
        warnings: [
          ...(res.failedCount ? [`${res.failedCount} file gagal. Alasannya ada di baris file itu.`] : []),
          ...res.results.flatMap((r) => (r.ok ? r.warnings.map((w) => `${baseName(r.filePath)}: ${w}`) : [])),
        ],
      };
    },
    describe: (_t, res) => [res.sourceCount ? `${res.totalPages} halaman dari ${res.sourceCount} file` : '', res.tidied ? `${res.tidied} halaman dirapikan` : ''].filter(Boolean).join(', '),
  });

  function showOutcome(t, item, r) {
    if (r.ok) t.files.setResult(item, { ok: true, text: `Menjadi ${r.outputFileName}`, outputPath: r.outputPath });
    else if (r.unfinished) t.files.setResult(item, { ok: false, skipped: true, text: 'Belum dibuat' });
    else t.files.reject(item, r);
  }
})();

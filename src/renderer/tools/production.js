// Kesiapan cetak dan arsip: preflight, PDF/A, ubah warna, dan tanda cetak.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit } = S;
  const { el, icon, rangeText } = S.ui;

  const MM = 72 / 25.4;
  const CHIPS = 12; // nomor halaman yang ditulis satu per satu di sebuah temuan

  // ---------------------------------------------------------------------------
  // Pemeriksaan yang berjalan sendiri saat dokumen dibuka
  // ---------------------------------------------------------------------------
  /** Sekali untuk setiap dokumen dan pilihan. Hasil untuk dokumen yang sudah ditutup dibuang. */
  async function examine(t, slot, key, fn, payload, show) {
    const now = t[slot];
    if (now?.doc === t.doc && now.key === key) return;
    const mine = (t[slot] = { doc: t.doc, key, busy: true, res: null, error: '' });
    show(t);
    t.sync();
    const res = await api[fn]({ ...t.source, ...payload });
    if (t[slot] !== mine) return;
    Object.assign(mine, { busy: false, res: res.ok ? res : null, error: res.ok ? '' : res.error || 'Pemeriksaan gagal.' });
    show(t);
    t.sync();
  }
  const waiting = (text) => el('div.rd-wait', {}, el('span.spinner'), text);

  /** Satu temuan: tingkat, penjelasan, dan halaman yang bisa didatangi. */
  function finding(t, { severity = 'error', title, message, pages = [] }) {
    const links = pages.slice(0, CHIPS).map((n) => el('button.pf-page', { type: 'button', 'aria-label': `Ke halaman ${n}`, onclick: () => t.viewer.goTo(n - 1) }, String(n)));
    return el(
      `div.pf-item.${severity}`,
      {},
      icon(severity === 'info' ? 'info' : severity === 'ok' ? 'check' : 'warning', 15),
      el(
        'div',
        {},
        title ? el('strong', {}, title) : null,
        message ? el('p', {}, message) : null,
        links.length ? el('div.pf-pages', {}, el('span', {}, 'Halaman'), links, pages.length > CHIPS ? el('span', {}, `dan ${pages.length - CHIPS} lainnya`) : null) : null
      )
    );
  }

  // ---------------------------------------------------------------------------
  // Preflight
  // ---------------------------------------------------------------------------
  const RANK = { error: 0, warning: 1, info: 2 };
  const pagesText = (pages = []) => (pages.length ? `halaman ${rangeText(pages.map((n) => n - 1))}` : '');

  function factRows({ facts: f }) {
    const loose = (f.fonts || []).filter((font) => !font.embedded).length;
    return [
      ['Versi PDF', f.pdfVersion],
      ['Ukuran halaman', (f.pageSizes || []).map((s) => `${s.label}${f.pageSizes.length > 1 ? ` (${pagesText(s.pages)})` : ''}`).join('\n')],
      ['Huruf', f.fonts?.length ? `${f.fonts.length} jenis, ${loose ? `${loose} tidak ditanam` : 'semuanya ditanam'}` : 'Tidak ada'],
      ['Ruang warna', (f.colorSpaces || []).join(', ') || 'Tidak ada'],
      ['Gambar', f.images?.count ? `${f.images.count} gambar${f.images.lowestDpi ? `, terendah ${Math.round(f.images.lowestDpi)} dpi` : ''}` : 'Tidak ada'],
      ['Bertanda (tagged)', f.tagged ? 'Ya' : 'Tidak'],
      ['Dibuat dengan', f.producer || 'Tidak diketahui'],
    ].filter(([, value]) => value);
  }

  function showAudit(t) {
    const { report, facts } = t.pre;
    const { busy, res, error } = t.audit;
    t.pre.more.hidden = !res;
    if (busy) return report.replaceChildren(waiting('Memeriksa dokumen'));
    if (!res) return report.replaceChildren(el('p.field-error', {}, error));
    const issues = [...(res.issues || [])].sort((a, b) => RANK[a.severity] - RANK[b.severity]);
    const serious = issues.filter((i) => i.severity !== 'info');
    const errors = issues.filter((i) => i.severity === 'error').length;
    const title = serious.length ? [errors ? `${errors} masalah` : '', serious.length - errors ? `${serious.length - errors} peringatan` : ''].filter(Boolean).join(', ') : 'Siap dicetak';
    report.replaceChildren(
      el(`div.pf-sum${serious.length ? (errors ? '.bad' : '.warn') : '.good'}`, {}, icon(serious.length ? 'warning' : 'check', 17), el('strong', {}, title)),
      ...(serious.length ? [] : [kit.hint('Huruf ditanam, gambar cukup tajam, dan tidak ada isi yang mengganggu pencetakan.')]),
      ...issues.map((issue) => finding(t, issue))
    );
    facts.replaceChildren(...factRows(res).flatMap(([name, value]) => [el('dt', {}, name), el('dd', {}, value)]));
    return undefined;
  }

  const looseFonts = (t) => (t.audit?.res?.facts.fonts || []).filter((font) => !font.embedded);

  const preflight = {
    label: 'Preflight',
    icon: 'shield',
    runLabel: 'Simpan Laporan',
    options(t) {
      const dpi = kit.select({ label: 'Gambar dianggap tajam mulai', value: '150', options: [['100', '100 dpi, cukup untuk layar'], ['150', '150 dpi, cetak kantor'], ['220', '220 dpi, cetak bagus'], ['300', '300 dpi, percetakan']] });
      const report = el('div.tl-sec');
      const facts = el('dl.pf-facts');
      const more = kit.more('Rincian dokumen', facts);
      t.pre = { dpi, report, facts, more };
      dpi.addEventListener('change', () => preflight.enter(t));
      return [kit.section('Hasil pemeriksaan', report), kit.section('', more), kit.section('', dpi)];
    },
    actions(t) {
      t.embedButton = kit.button('Tanamkan Huruf', 'text', () =>
        t.work(
          async () => {
            const outputPath = await t.saveAs('_huruf');
            return outputPath ? t.job('embedMissingFonts', { ...t.source, outputPath }) : null;
          },
          { describe: (res) => `${res.embedded.length} huruf ditanam${res.missing?.length ? `, ${res.missing.length} tidak ada di komputer ini: ${res.missing.map((m) => m.name || m).join(', ')}` : ''}` }
        )
      );
      return t.embedButton;
    },
    enter: (t) => examine(t, 'audit', t.pre.dpi.value, 'runPreflightAudit', { minImageDpi: Number(t.pre.dpi.value) }, showAudit),
    sync: (t) => (t.embedButton.hidden = !looseFonts(t).length),
    problem: (t) => (t.audit?.busy ? 'Memeriksa dokumen' : t.audit?.error || ''),
    note: () => 'Laporan berisi semua temuan dan rincian dokumen.',
    async run(t) {
      const outputPath = await t.saveAs('_preflight', { ext: 'html' });
      return outputPath ? t.job('exportPreflightReport', { ...t.source, format: 'html', minImageDpi: Number(t.pre.dpi.value), outputPath }) : null;
    },
    describe: () => 'Laporan tersimpan',
  };

  // ---------------------------------------------------------------------------
  // PDF/A
  // ---------------------------------------------------------------------------
  const LEVELS = [
    ['2b', 'PDF/A-2b', 'Pilihan umum untuk arsip.'],
    ['1b', 'PDF/A-1b', 'Paling ketat. Dipakai bila penerimanya memintanya.'],
    ['2u', 'PDF/A-2u', 'Seperti 2b, dan semua teksnya bisa dicari.'],
    ['3b', 'PDF/A-3b', 'Boleh memuat file lampiran.'],
  ];
  const levelName = (key) => (key ? `PDF/A-${key}` : '');

  function showValidation(t) {
    const { report } = t.pdfa;
    const { busy, res, error } = t.archive;
    if (busy) return report.replaceChildren(waiting('Memeriksa dokumen'));
    if (!res) return report.replaceChildren(el('p.field-error', {}, error));
    const state = res.declared && res.compliant ? 'good' : res.declared ? 'bad' : 'warn';
    const title = state === 'good' ? `Sudah memenuhi ${levelName(res.declared)}` : state === 'bad' ? `Mengaku ${levelName(res.declared)}, tetapi tidak memenuhinya` : 'Belum PDF/A';
    const list = (res.violations || []).map((v) => finding(t, { severity: state === 'bad' ? 'error' : 'warning', message: v.message, pages: v.pages }));
    report.replaceChildren(
      el(`div.pf-sum.${state}`, {}, icon(state === 'good' ? 'check' : 'warning', 17), el('strong', {}, title)),
      ...(list.length ? [el('details.tl-more', { open: list.length <= 4 }, el('summary', {}, icon('right', 14), `${list.length} hal yang belum sesuai`), el('div.tl-sec', {}, list))] : [])
    );
    return undefined;
  }

  const pdfa = {
    label: 'Arsip PDF/A',
    icon: 'folder',
    runLabel: (t) => `Jadikan ${levelName(t.pdfa.level.value)}`,
    options(t) {
      const report = el('div.tl-sec');
      const level = kit.choice({ label: 'Jenis arsip', options: LEVELS, value: '2b' });
      const changes = el('div.tl-sec', { hidden: true });
      t.pdfa = { report, level, changes };
      level.addEventListener('change', () => pdfa.enter(t));
      return [kit.section('Keadaan sekarang', report), changes, kit.section('Jadikan', level), kit.hint('Huruf ditanam, warna diberi profil sRGB, lalu password, skrip, dan isi bergerak dihapus. File asli tidak berubah.')];
    },
    enter(t) {
      if (t.pdfa.from !== t.doc) t.pdfa.changes.hidden = true;
      t.pdfa.from = t.doc;
      return examine(t, 'archive', t.pdfa.level.value, 'validatePdfA', { conformance: t.pdfa.level.value }, showValidation);
    },
    problem: (t) => (t.archive?.error ? t.archive.error : t.archive?.res?.declared === t.pdfa.level.value && t.archive.res.compliant ? `Dokumen ini sudah ${levelName(t.pdfa.level.value)}.` : ''),
    note: () => 'Dokumen arsip tampil sama di komputer mana pun.',
    async run(t) {
      const { level, changes } = t.pdfa;
      const outputPath = await t.saveAs('_pdfa');
      if (!outputPath) return null;
      const res = await t.job('convertToPdfA', { ...t.source, conformance: level.value, outputPath });
      if (!res.ok) return res;
      changes.hidden = !res.changes?.length;
      changes.replaceChildren(el('h2', {}, 'Yang diubah'), el('ul.pf-changes', {}, (res.changes || []).map((text) => el('li', {}, text))));
      return { ...res, openPassword: '', warnings: [...(res.compliant === false ? (res.violations || []).map((v) => `Belum sesuai: ${v.message}`) : []), ...(res.warnings || [])] };
    },
    describe: (t, res) => (res.compliant === false ? 'Tersimpan, tetapi belum sepenuhnya memenuhi PDF/A' : `Memenuhi ${levelName(res.conformance || t.pdfa.level.value)}`),
  };

  // ---------------------------------------------------------------------------
  // Pilihan yang punya pratinjau
  // ---------------------------------------------------------------------------
  const previewOf = (fn, read) => (t, { pageIndex, maxEdge }) => (read(t).pages.list()?.includes(pageIndex) ? api[fn]({ ...t.source, ...read(t).request(), previewOnly: true, previewPageIndex: pageIndex, previewMaxEdge: maxEdge }) : null);
  const saveWith = (fn, suffix, read) => async (t) => {
    const outputPath = await t.saveAs(typeof suffix === 'function' ? suffix(t) : suffix);
    return outputPath ? t.job(fn, { ...t.source, ...read(t).request(), outputPath }) : null;
  };

  const TARGETS = { grayscale: ['Abu-abu', '_abu-abu'], cmyk: ['CMYK', '_cmyk'], rgb: ['RGB', '_rgb'] };
  const tone = (t) => t.tone;
  const colors = {
    label: 'Ubah Warna',
    icon: 'ellipse',
    runLabel: (t) => `Jadikan ${TARGETS[t.tone.mode.value][0]}`,
    options(t) {
      const mode = kit.choice({
        label: 'Ubah semua warna menjadi',
        options: [
          ['grayscale', 'Abu-abu', 'Untuk dicetak tanpa tinta warna.'],
          ['cmyk', 'CMYK', 'Empat tinta yang dipakai percetakan.'],
          ['rgb', 'RGB', 'Untuk layar dan printer kantor.'],
        ],
      });
      const pages = kit.pages(t);
      const help = kit.hint('Warna CMYK dihitung dengan rumus umum. Untuk hasil yang harus persis, mintalah percetakan memakai profil mesinnya.');
      t.tone = { mode, pages, help, request: () => ({ mode: mode.value, pageRange: pages.value }) };
      return [kit.section(null, mode, help), kit.section(null, pages), kit.hint('Teks tetap teks dan garis tetap tajam saat diperbesar.')];
    },
    sync: ({ tone: f }) => (f.help.hidden = f.mode.value !== 'cmyk'),
    preview: previewOf('convertColorSpace', tone),
    problem: (t) => t.tone.pages.problem(),
    note: (t) => t.tone.pages.describe(),
    run: saveWith('convertColorSpace', (t) => TARGETS[t.tone.mode.value][1], tone),
    describe: (t) => `Warna menjadi ${TARGETS[t.tone.mode.value][0]}`,
  };

  // ---------------------------------------------------------------------------
  // Tanda cetak
  // ---------------------------------------------------------------------------
  const signs = (t) => t.signs;
  const marks = {
    label: 'Tanda Cetak',
    icon: 'grid',
    runLabel: 'Tambah Tanda Cetak',
    options(t) {
      const box = {
        cropMarks: kit.check('Garis potong', true, 'Menunjukkan tempat kertas dipotong.'),
        bleedMarks: kit.check('Garis batas lebihan (bleed)'),
        registration: kit.check('Tanda register', true, 'Untuk meluruskan setiap tinta.'),
        colorBars: kit.check('Balok warna'),
        pageInfo: kit.check('Nama file, halaman, dan tanggal', true),
      };
      const bleed = kit.number({ label: 'Lebihan di luar garis potong', value: 3, min: 0, max: 50, step: 0.5, unit: 'mm' });
      const pages = kit.pages(t);
      t.signs = { box, bleed, pages, request: () => ({ ...Object.fromEntries(Object.entries(box).map(([key, node]) => [key, node.value])), bleedPt: bleed.value * MM, pageRange: pages.value }) };
      return [kit.section('Tanda', el('div.tl-checks', {}, Object.values(box)), bleed), kit.section(null, pages), kit.hint('Lembarnya menjadi lebih besar supaya tanda muat di luar halaman. Isi halaman tidak bergeser dan tidak berubah ukuran.')];
    },
    /** Ukuran lembar hasil diketahui dari pratinjau pertama, lalu halaman disusun ulang dengan ukuran itu. */
    sheets: (t) => (t.sheetSize?.key === JSON.stringify(t.signs.request()) && t.sheetSize.doc === t.doc ? t.doc.pages.map((page, i) => ({ ...page, ...t.sheetSize.sizes.get(i) })) : null),
    async preview(t, { pageIndex, maxEdge }) {
      const { doc } = t;
      const request = t.signs.request();
      if (marks.problem(t) || !t.signs.pages.list()?.includes(pageIndex)) return null;
      const key = JSON.stringify(request);
      const res = await api.addPrinterMarks({ ...t.source, ...request, previewOnly: true, previewPageIndex: pageIndex, previewMaxEdge: maxEdge });
      if (t.doc !== doc || !res.ok || key !== JSON.stringify(t.signs.request()) || (t.sheetSize?.key === key && t.sheetSize.doc === doc)) return res;
      t.sheetSize = { key, doc, sizes: new Map(res.sheets.map(({ pageIndex: i, width, height }) => [i, { width, height }])) };
      t.syncSheets();
      return { ok: false, cancelled: true };
    },
    problem: (t) => (Object.values(t.signs.box).some((b) => b.value) ? t.signs.pages.problem() : 'Pilih tanda yang akan dipasang.'),
    note: (t) => t.signs.pages.describe(),
    run: saveWith('addPrinterMarks', '_tanda-cetak', signs),
    describe: () => 'Tanda cetak terpasang',
  };

  S.tool('production', {
    startTitle: 'Pilih PDF yang akan diperiksa',
    modes: { preflight, pdfa, colors, marks },
    cleared(t) {
      t.audit = t.archive = t.sheetSize = null;
    },
  });
})();

// Aksesibilitas: apakah dokumen bisa dipakai lewat pembaca layar, dan perbaikan yang bisa dilakukan di tempat.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { kit } = S;
  const { el, icon, rangeText } = S.ui;

  const LOOK = { fail: ['bad', 'close'], manual: ['warn', 'info'], pass: ['good', 'check'] };
  const ORDER = Object.keys(LOOK); // yang perlu dikerjakan ditaruh paling atas di kelompoknya
  const TAG_NAMES = [['P', 'paragraf'], ['LI', 'butir daftar'], ['Table', 'tabel'], ['Figure', 'gambar'], ['Link', 'tautan'], ['Form', 'kolom isian']];

  const openAt = (t, page, panel) => R.open(t.doc.filePath, { password: t.doc.password, page }).then((tab) => tab?.state === 'open' && panel && R.openPanel(panel));
  /** Tempat memperbaiki masalah yang tidak bisa diperbaiki di alat ini. */
  const REMEDIES = {
    protect: ['Ubah Izinnya', 'lock', (t) => t.handOver('protect')],
    ocr: ['Kenali Teksnya', 'scanner', (t) => t.handOver('ocr')],
    forms: ['Buka Formulir', 'form', (t) => t.handOver('forms')],
    editor: ['Ubah Warnanya', 'edit', (t) => t.handOver('editor')],
    bookmarks: ['Buat Daftar Isi', 'bookmark', (t) => openAt(t, 0, 'outline')],
    listen: ['Buka di Pembaca', 'speaker', (t) => openAt(t, 0)],
  };

  // ---------------------------------------------------------------------------
  // Laporan
  // ---------------------------------------------------------------------------
  function ruleCard(t, check) {
    const [tone, iconName] = LOOK[check.state];
    const pages = check.pages?.length ? el('button.ax-pages', { type: 'button', title: 'Buka halaman pertamanya di pembaca', onclick: () => openAt(t, check.pages[0]) }, `Halaman ${rangeText(check.pages)}`) : null;
    const remedy = REMEDIES[check.fix];
    return el(
      `section.vf.${tone}`,
      {},
      icon(iconName, 18),
      el(
        'div',
        {},
        el('h3', {}, check.title),
        check.detail ? el('p', {}, check.detail) : null,
        check.names?.length ? el('p', {}, check.names.join(', ')) : null,
        pages,
        check.state === 'fail' && check.fix === 'here' ? el('p.ax-here', {}, 'Bisa diperbaiki lewat panel di kiri.') : null,
        check.state !== 'pass' && remedy ? kit.button(remedy[0], remedy[1], () => remedy[2](t)) : null
      )
    );
  }

  function drawReport(t) {
    const { report } = t.doc;
    const { fail, pass, manual } = report.summary;
    const judged = report.checks.filter((c) => c.state !== 'skip').sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state));
    const groups = [...new Set(report.checks.map((c) => c.group))].filter((group) => judged.some((c) => c.group === group));
    const skipped = report.checks.filter((c) => c.state === 'skip');
    t.sheet.replaceChildren(
      el(`div.vf-head.${fail ? 'bad' : 'good'}`, {}, el('div', {}, el('h2', {}, fail ? `${fail} hal perlu diperbaiki` : 'Tidak ada masalah yang ditemukan'), el('p', {}, [`${pass} sudah benar`, manual ? `${manual} perlu Anda nilai sendiri` : ''].filter(Boolean).join(', ')))),
      ...groups.map((group) => el('div.ax-group', {}, el('h2', {}, group), judged.filter((c) => c.group === group).map((c) => ruleCard(t, c)))),
      skipped.length ? el('details.ax-skipped', {}, el('summary', {}, icon('right', 12), `${skipped.length} aturan tidak dinilai`), el('ul', {}, skipped.map((c) => el('li', {}, `${c.title}. ${c.detail}`)))) : ''
    );
    t.sheet.scrollTop = 0;
  }

  // ---------------------------------------------------------------------------
  // Perbaikan
  // ---------------------------------------------------------------------------
  /** Ciri gambar untuk mengenalinya lagi di file yang sudah berubah: rupanya cukup diwakili panjang dan ujung pratinjaunya. */
  const lookOfFigure = ({ previewDataUrl: url }) => (url ? `${url.length}${url.slice(-64)}` : '');

  function figureRow(t, figure) {
    const text = el('textarea.textarea', { rows: 3, maxLength: 1000, placeholder: 'Jelaskan isi gambar ini', 'aria-label': `Teks pengganti gambar di halaman ${figure.pageIndex + 1}`, value: figure.problem === 'file' ? '' : figure.alt, oninput: () => t.touch() });
    const node = el(
      'div.ax-figure',
      {},
      el('button', { type: 'button', title: 'Buka halamannya di pembaca', onclick: () => openAt(t, figure.pageIndex) }, figure.previewDataUrl ? el('img', { src: figure.previewDataUrl, alt: '' }) : icon('image', 22), el('span', {}, `Halaman ${figure.pageIndex + 1}${figure.whole ? ', letaknya tidak diketahui' : ''}`)),
      text
    );
    return { id: figure.id, was: figure.alt, first: text.value, page: figure.pageIndex, look: lookOfFigure(figure), text, node };
  }
  const alts = (t) => t.form.figures.filter((f) => f.text.value.trim() && f.text.value.trim() !== f.was).map((f) => ({ id: f.id, text: f.text.value.trim() }));

  function fillForm(t) {
    const { form } = t;
    const { report } = t.doc;
    form.title.value = report.title || report.suggestedTitle;
    form.titleHint.hidden = !report.suggestedTitle;
    const language = report.language || 'id-ID';
    const known = [...form.language.input.options].find((o) => o.value.toLowerCase() === language.toLowerCase()) || [...form.language.input.options].find((o) => o.value && o.value.split('-')[0] === language.toLowerCase());
    if (!known) form.language.input.append(el('option', { value: language }, language));
    // Bahasa yang jelas keliru langsung diganti dengan bahasa isinya.
    const wrong = report.guessedLanguage && !language.toLowerCase().startsWith(report.guessedLanguage) && /^(id|en)\b/i.test(language);
    form.language.value = wrong ? { id: 'id-ID', en: 'en-US' }[report.guessedLanguage] : known?.value || language;
    form.tag.hidden = !report.canTag;
    form.tag.value = report.canTag;
    form.figures = report.figures.map((f) => figureRow(t, f));
    form.images.hidden = !report.tagged || !form.figures.length;
    const rest = report.figureCount - form.figures.length;
    form.list.replaceChildren(...form.figures.map((f) => f.node), rest > 0 ? el('p.tl-hint', {}, `${rest} gambar lain bisa diisi setelah yang ini disimpan.`) : '');
  }

  /** Yang akan berubah bila disimpan sekarang. */
  function changesOf(t) {
    const { form, doc } = t;
    const { report } = doc;
    const failing = (id) => report.checks.some((c) => c.id === id && c.state === 'fail');
    return [
      form.tag.value && 'tag',
      form.title.value.trim() && (form.title.value.trim() !== report.title || failing('title')) && 'judul',
      form.language.value !== report.language && 'bahasa',
      failing('tabs') && 'urutan Tab',
      alts(t).length && `${alts(t).length} teks pengganti`,
    ].filter(Boolean);
  }

  S.tool('access', {
    startTitle: 'Pilih PDF yang akan diperiksa',
    viewer: false,

    async read(t, filePath, password) {
      const report = t.next?.filePath === filePath ? t.next : await api.checkAccessibility({ filePath, password });
      t.next = null;
      if (!report.ok) return report;
      const { fileName, fileSize, pageCount, hasSignatures } = report;
      return { ok: true, filePath, fileName, fileSize, pageCount, hasSignatures, pages: [], report };
    },

    stage(t) {
      t.sheet = el('div.vf-sheet');
      return t.sheet;
    },

    options(t) {
      const title = kit.text({ label: 'Judul dokumen', placeholder: 'Contoh: Laporan Tahunan 2026', hint: 'Diusulkan dari halaman pertama.' });
      const language = kit.select({ label: 'Bahasa dokumen', options: kit.DOCUMENT_LANGUAGES.filter(([value]) => value), hint: 'Dipakai pembaca layar untuk memilih pelafalan.' });
      const tag = kit.check('Tandai otomatis', true, 'Judul, paragraf, daftar, tabel, gambar, dan tautan dikenali dari tata letaknya. Rupa halaman tidak berubah.');
      const list = el('div.ax-figures');
      const images = kit.section('Teks pengganti gambar', list);
      t.form = { title, titleHint: title.lastElementChild, language, tag, list, images, figures: [] };
      return [kit.section('Perbaiki di sini', tag, title, language), images];
    },

    opened(t) {
      fillForm(t);
      drawReport(t);
    },

    draft({ form }) {
      const figures = form.figures.filter((f) => f.text.value !== f.first).map(({ id, was, page, look, text }) => ({ id, was, page, look, text: text.value }));
      return { title: form.title.value, language: form.language.value, tag: form.tag.value, figures };
    },
    restore(t, { title, language, tag, figures }, { changed }) {
      const { form } = t;
      const lost = [];
      for (const kept of figures) {
        // Di file yang sama nomor gambarnya sudah pasti; di file yang berubah gambarnya harus benar-benar sama.
        const same = form.figures.filter((f) => (changed ? f.page === kept.page && f.was === kept.was && f.look && f.look === kept.look : f.id === kept.id));
        const figure = same.find((f) => f.id === kept.id) || (same.length === 1 ? same[0] : null);
        if (figure) figure.text.value = kept.text;
        else lost.push(`Halaman ${kept.page + 1}: teks pengganti "${kept.text.slice(0, 80)}"`);
      }
      form.title.value = title;
      if ([...form.language.input.options].some((o) => o.value === language)) form.language.value = language;
      if (!form.tag.hidden) form.tag.value = tag;
      t.touch();
      return lost;
    },

    runLabel: 'Simpan Perbaikan',
    problem: (t) => (changesOf(t).length ? '' : 'Belum ada yang diubah.'),
    note: (t) => `Memperbaiki ${changesOf(t).join(', ')}`,

    async run(t) {
      const { form, doc } = t;
      const again = /_aksesibel$/i.test(doc.fileName.replace(/\.pdf$/i, ''));
      const outputPath = await t.saveAs(again ? '' : '_aksesibel');
      if (!outputPath) return null;
      const before = doc.report.summary.fail;
      const { password } = doc;
      const res = await t.job('fixAccessibility', { ...t.source, title: form.title.value.trim(), language: form.language.value, autoTag: form.tag.value, altTexts: alts(t), outputPath });
      if (!res.ok) return res;
      // Yang tersisa, misalnya teks pengganti untuk gambar yang baru ditandai, dilanjutkan di file hasilnya.
      t.next = { ...res.report, filePath: res.outputPath };
      await t.open(res.outputPath, { password, force: true });
      const left = res.report.summary.fail;
      const made = TAG_NAMES.map(([key, name]) => [(res.tags?.[key] || 0), name]).filter(([n]) => n).map(([n, name]) => `${n} ${name}`);
      const headings = Object.entries(res.tags || {}).reduce((n, [key, count]) => n + (/^H[1-6]$/.test(key) ? count : 0), 0);
      if (headings) made.unshift(`${headings} judul`);
      return { ...res, reloaded: true, detail: [left ? `${Math.max(0, before - left)} masalah teratasi, ${left} tersisa` : 'Semua masalah teratasi', made.length ? `ditandai ${made.join(', ')}` : ''].filter(Boolean).join(' · ') };
    },
    describe: (t, res) => res.detail,
  });
})();

// Kenali teks (OCR): hasil pindai menjadi PDF yang bisa dicari, lalu kata yang meragukan diperiksa dan dibetulkan.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit, showToast } = S;
  const { el, iconButton } = S.ui;

  const percent = (v) => `${Math.round(v)}%`;

  /** Halaman pilihan pengguna yang benar-benar akan dikenali. */
  function plan(t) {
    const list = t.rec.pages.list() || [];
    if (!t.kinds || !t.rec.skip.value) return { work: list, skipped: [] };
    return { work: list.filter((i) => t.kinds[i].needed), skipped: list.filter((i) => !t.kinds[i].needed) };
  }
  /** Kenapa halaman-halaman ini dilewati. */
  function whySkipped(t, list) {
    const empty = list.filter((i) => t.kinds[i].kind === 'blank').length;
    return empty === list.length ? 'kosong' : `sudah punya teks${empty ? ' atau kosong' : ''}`;
  }

  const recognize = {
    label: 'Kenali Teks',
    icon: 'search',
    runLabel: 'Kenali Teks',
    options(t) {
      const language = kit.select({ label: 'Bahasa tulisannya', options: kit.LANGUAGES });
      const pages = kit.pages(t);
      const skip = kit.check('Lewati halaman yang sudah punya teks', true);
      const deskew = kit.check('Luruskan halaman yang miring', true);
      const dpi = kit.select({ label: 'Ketelitian', value: '300', options: [['200', '200 dpi, lebih cepat'], ['300', '300 dpi, disarankan'], ['400', '400 dpi, untuk huruf kecil']] });
      const output = kit.choice({
        label: 'Simpan sebagai',
        options: [
          ['pdf', 'PDF yang bisa dicari', 'Tampilannya tetap, teksnya bisa dicari dan disalin.'],
          ['docx', 'Dokumen Word', ''],
          ['txt', 'Teks saja', ''],
        ],
      });
      t.rec = { language, pages, skip, deskew, dpi, output };
      return [kit.section('', language, pages, el('div.tl-checks', {}, skip, deskew)), kit.section('Hasil', output), kit.more('Opsi lain', dpi), kit.hint('Pengenalan berjalan di komputer ini tanpa internet. Satu halaman biasanya perlu beberapa detik.')];
    },
    problem(t) {
      const pages = t.rec.pages.problem();
      if (pages) return pages;
      const { work, skipped } = plan(t);
      return work.length ? '' : `Semua halaman yang dipilih ${whySkipped(t, skipped)}.`;
    },
    note(t) {
      const { work, skipped } = plan(t);
      return `${work.length} halaman akan dikenali${skipped.length ? `, ${skipped.length} dilewati karena ${whySkipped(t, skipped)}` : ''}`;
    },
    async run(t) {
      const { rec: f, doc } = t;
      const outputType = f.output.value;
      const outputPath = await t.saveAs('_ocr', { ext: outputType });
      if (!outputPath) return null;
      t.recognized = false;
      const res = await t.job('runOcrPdf', {
        ...t.source,
        language: f.language.value,
        pageRange: f.pages.value,
        mode: f.skip.value ? 'auto' : 'force',
        deskew: f.deskew.value,
        dpi: Number(f.dpi.value),
        outputType,
        outputPath,
      });
      if (res.cancelled && t.recognized) showToast('Dihentikan. Halaman yang sudah dikenali dicatat selama 3 hari, jadi bisa dilanjutkan dengan menekan Kenali Teks lagi.', 'info');
      if (!res.ok || outputType !== 'pdf' || !res.lowConfidence?.length) return res;
      const review = { filePath: res.outputPath, password: doc.password, words: res.lowConfidence };
      return { ...res, actions: [[`Periksa ${res.lowConfidence.length} Kata`, () => startReview(t, review)]] };
    },
    progress(t, { stage, current }) {
      if (stage === 'ocr' && current > 0) t.recognized = true;
    },
    describe(t, res) {
      const parts = [`${res.recognizedCount} halaman dikenali${res.resumedCount ? `, ${res.resumedCount} di antaranya sudah selesai sebelumnya` : ''}`];
      if (res.averageConfidence) parts.push(`ketelitian rata-rata ${percent(res.averageConfidence)}`);
      if (res.lowConfidence?.length) parts.push(`${res.lowConfidence.length} kata meragukan`);
      return parts.join(', ');
    },
  };

  // ---------------------------------------------------------------------------
  // Kata yang meragukan
  // ---------------------------------------------------------------------------
  async function startReview(t, { filePath, password, words }) {
    t.incoming = { filePath, words };
    if (await t.open(filePath, { password, force: true })) t.setMode('check');
  }

  const changedWords = (t) => (t.words || []).filter((w) => w.text !== w.was);

  function listWords(t) {
    const rows = (t.words || []).map((word, i) => {
      const input = el('input.input', {
        type: 'text',
        value: word.text,
        spellcheck: false,
        'aria-label': `Kata ${i + 1}, halaman ${word.pageIndex + 1}`,
        onfocus: () => {
          t.marks.show(word);
          input.select();
        },
        oninput: () => {
          word.text = input.value.trim();
          row.classList.toggle('changed', word.text !== word.was);
          t.setDirty(changedWords(t).length > 0);
        },
        onkeydown: (e) => {
          const step = e.key === 'Enter' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
          if (!step) return;
          e.preventDefault();
          t.words[i + step]?.input.focus();
        },
      });
      const row = el('div.oc-row', {}, input, el('span', { title: 'Nomor halaman' }, `hal. ${word.pageIndex + 1}`), el('span', { title: 'Keyakinan mesin' }, percent(word.confidence)), iconButton('trash', 'Hapus kata ini dari teks', () => {
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }));
      word.input = input;
      return row;
    });
    t.wordList.replaceChildren(
      ...(rows.length
        ? [kit.hint('Klik sebuah kata untuk melihatnya di halaman, betulkan ejaannya, lalu tekan Enter untuk kata berikutnya.'), el('div.oc-list', {}, rows)]
        : [kit.hint(t.reviewed ? 'Semua kata yang meragukan sudah diperiksa.' : 'Setelah sebuah dokumen dikenali, kata yang meragukan muncul di sini untuk diperiksa.')])
    );
    t.marks.set(t.mode === 'check' ? t.words || [] : []);
  }

  const check = {
    label: 'Periksa Kata Meragukan',
    icon: 'edit',
    runLabel: (t) => (t.words?.length ? 'Simpan Perbaikan' : null),
    options(t) {
      t.wordList = el('div.tl-sec');
      return t.wordList;
    },
    enter(t) {
      listWords(t);
      // Ejaan hanya bisa diperiksa bila hurufnya terbaca.
      if (t.words?.length) t.viewer.setZoomMode('width');
    },
    leave: (t) => t.marks.set([]),
    problem: (t) => (changedWords(t).length ? '' : t.words?.length ? `${t.words.length} kata meragukan, belum ada yang diubah` : ' '),
    note: (t) => `${changedWords(t).length} kata diubah`,
    async run(t) {
      const corrections = changedWords(t).map(({ pageIndex, xNorm, yNorm, wNorm, hNorm, text }) => ({ pageIndex, xNorm, yNorm, wNorm, hNorm, text }));
      // Yang diperbaiki adalah hasil OCR yang tadi dibuat, jadi langsung ditulis ke file yang sama.
      const outputPath = await t.ownPath('_ocr');
      if (!outputPath) return null;
      const res = await t.job('correctOcrText', { ...t.source, corrections, outputPath });
      if (res.ok) t.incoming = { filePath: res.outputPath, words: t.words.filter((w) => w.text === w.was), reviewed: true };
      return t.follow(res);
    },
    describe: () => 'Perbaikan disimpan',
  };

  S.tool('ocr', {
    startTitle: 'Pilih PDF hasil pindai',
    modes: { recognize, check },

    setup(t) {
      t.marks = new S.PageMarks(t.viewer, { onPick: (word) => word.input?.focus() });
    },

    async opened(t) {
      const { doc, incoming } = t;
      const mine = incoming?.filePath.toLowerCase() === doc.filePath.toLowerCase() ? incoming : null;
      t.incoming = null;
      t.reviewed = Boolean(mine?.reviewed);
      t.words = mine
        ? mine.words.map(({ pageIndex, text, confidence, xNorm, yNorm, wNorm, hNorm, rects }) => ({ pageIndex, text, was: text, confidence, xNorm, yNorm, wNorm, hNorm, kind: 'doubt', title: `${text} (${percent(confidence)})`, rects: rects || [{ xNorm, yNorm, wNorm, hNorm }] }))
        : null;
      if (t.mode === 'check' && !mine) t.setMode('recognize');
      t.kinds = null;
      const res = await api.inspectOcrPages(t.source);
      if (t.doc !== doc || !res.ok) return;
      t.kinds = res.pages;
      t.sync();
    },
    draft: (t) => (changedWords(t).length ? { reviewed: t.reviewed, words: t.words.map(({ input, ...word }) => word) } : null),
    restore(t, { reviewed, words }, { changed }) {
      // Perbaikan ditujukan ke letak hurufnya. Bila filenya sudah lain, di letak itu bisa ada kata lain.
      if (changed) return words.filter((w) => w.text !== w.was).map((w) => `Halaman ${w.pageIndex + 1}: "${w.was}" menjadi "${w.text}"`);
      Object.assign(t, { reviewed, words });
      if (t.mode === 'check') listWords(t);
      else t.setMode('check');
      t.setDirty(true);
      t.sync();
      return [];
    },
    cleared(t) {
      t.words = t.kinds = null;
      t.marks.set([]);
    },
  });
})();

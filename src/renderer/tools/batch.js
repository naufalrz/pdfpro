// Proses banyak file: rangkaian langkah yang sama untuk semua PDF di daftar, bisa disimpan sebagai susunan.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit, showToast } = S;
  const { el, icon, iconButton, menu, prompt, confirm, stem, dirName } = S.ui;
  const { percent } = kit;

  // ---------------------------------------------------------------------------
  // Langkah yang tersedia, dalam urutan pengerjaannya. Urutannya tetap supaya hasilnya selalu benar:
  // teks dikenali sebelum halaman berubah, dan kunci atau tanda tangan dipasang paling akhir.
  // `secret` tidak ikut tersimpan di susunan.
  // ---------------------------------------------------------------------------
  const PLACES = [['footer-center', 'Bawah tengah'], ['footer-left', 'Bawah kiri'], ['footer-right', 'Bawah kanan'], ['header-center', 'Atas tengah'], ['header-left', 'Atas kiri'], ['header-right', 'Atas kanan']];
  const STEPS = {
    unlock: { label: 'Hapus Password dan Batasan', icon: 'unlock', hint: 'Isi password setiap file di barisnya.' },
    ocr: {
      label: 'Kenali Teks (OCR)',
      icon: 'scanner',
      hint: 'Halaman yang sudah punya teks dilewati.',
      fields: () => ({ language: kit.select({ label: 'Bahasa tulisannya', options: kit.LANGUAGES }) }),
    },
    rotate: { label: 'Putar Halaman', icon: 'rotateCw', fields: () => ({ angle: kit.segments({ label: 'Arah', options: [['90', 'Ke kanan'], ['270', 'Ke kiri'], ['180', 'Terbalik']] }) }) },
    resize: { label: 'Ubah Ukuran Halaman', icon: 'fitPage', fields: () => ({ size: kit.select({ label: 'Ukuran kertas', options: kit.PAPERS, value: 'A4' }) }) },
    watermark: {
      label: 'Watermark',
      icon: 'stamp',
      fields: () => ({ text: kit.text({ label: 'Teks', value: 'RAHASIA', maxLength: 120 }), color: kit.color({ label: 'Warna', value: '#dc2626' }), opacity: kit.slider({ label: 'Kepekatan', value: 22, min: 1, max: 100, format: percent }) }),
      problem: ({ text }) => (text.value.trim() ? '' : 'Isi teks watermark.'),
    },
    header: {
      label: 'Nomor Halaman atau Header',
      icon: 'text',
      fields: () => ({
        place: kit.select({ label: 'Letak', options: PLACES }),
        text: kit.text({ label: 'Teks', value: 'Halaman {n} dari {total}', maxLength: 200, hint: '{n} nomor halaman, {total} jumlah halaman, {nama_file} nama file, {tanggal} tanggal hari ini.' }),
      }),
      problem: ({ text }) => (text.value.trim() ? '' : 'Isi teks header atau nomor halaman.'),
      read({ place, text }) {
        const [band, side] = place.value.split('-');
        return { [band]: { [side]: text.value } };
      },
      write({ place, text }, options) {
        const band = options.header ? 'header' : 'footer';
        const [side, value] = Object.entries(options[band] || {})[0] || [];
        if (side) [place.value, text.value] = [`${band}-${side}`, value];
      },
    },
    flatten: {
      label: 'Ratakan Formulir dan Komentar',
      icon: 'layers',
      fields: () => ({ forms: kit.check('Kolom formulir', true), comments: kit.check('Komentar dan coretan', true) }),
      problem: ({ forms, comments }) => (forms.value || comments.value ? '' : 'Pilih yang ingin diratakan.'),
    },
    clean: { label: 'Hapus Data Tersembunyi', icon: 'eyeOff', hint: 'Metadata, skrip, lampiran, teks tersembunyi, dan riwayat perubahan.' },
    grayscale: { label: 'Jadikan Abu-abu', icon: 'ellipse', hint: 'Teks tetap bisa dicari dan disalin.' },
    compress: {
      label: 'Kompres',
      icon: 'fitWidth',
      fields: () => ({ level: kit.select({ label: 'Tingkat', value: 'balanced', options: [['lossless', 'Tanpa mengubah mutu'], ['balanced', 'Seimbang, gambar 144 dpi'], ['maximum', 'Paling kecil, gambar 96 dpi']] }) }),
    },
    pdfa: {
      label: 'Jadikan Arsip PDF/A',
      icon: 'folder',
      pdfOnly: true,
      fields: () => ({ conformance: kit.select({ label: 'Jenis arsip', options: [['2b', 'PDF/A-2b, pilihan umum'], ['1b', 'PDF/A-1b, paling ketat'], ['2u', 'PDF/A-2u, semua teks bisa dicari'], ['3b', 'PDF/A-3b, boleh berlampiran']] }) }),
    },
    protect: {
      label: 'Pasang Password',
      icon: 'lock',
      pdfOnly: true,
      secret: ['userPassword'],
      fields: () => ({ userPassword: kit.password({ label: 'Password untuk membuka', hint: 'Sama untuk semua file. Dokumen tidak bisa dibuka tanpa password ini.' }) }),
      problem: ({ userPassword }) => (userPassword.value ? '' : 'Isi password yang akan dipasang.'),
    },
    sign: {
      label: 'Tanda Tangan Digital',
      icon: 'shield',
      pdfOnly: true,
      secret: ['certPassword'],
      fields: () => ({
        certPath: kit.file({ label: 'File sertifikat', title: 'Pilih Sertifikat', filters: [{ name: 'Sertifikat P12 atau PFX', extensions: ['p12', 'pfx'] }] }),
        certPassword: kit.password({ label: 'Password sertifikat' }),
        reason: kit.text({ label: 'Alasan', placeholder: 'Boleh kosong', maxLength: 200 }),
      }),
      problem: ({ certPath }) => (certPath.value ? '' : 'Pilih file sertifikat untuk tanda tangan digital.'),
      hint: 'Tanpa stempel di halaman. Tanda tangannya terlihat di panel tanda tangan pembaca PDF.',
    },
  };
  const ORDER = Object.keys(STEPS);

  const READY_MADE = {
    email: { name: 'Siapkan untuk email', steps: [{ action: 'clean' }, { action: 'compress', options: { level: 'balanced' } }], suffix: '_email' },
    scan: { name: 'Arsipkan hasil scan', steps: [{ action: 'ocr' }, { action: 'pdfa' }], suffix: '_arsip' },
    final: { name: 'Finalkan dokumen', steps: [{ action: 'header' }, { action: 'flatten' }, { action: 'clean' }], suffix: '_final' },
    word: { name: 'Ubah ke Word', steps: [], format: 'docx' },
  };

  const FORMATS = [['pdf', 'PDF'], ['docx', 'Microsoft Word'], ['xlsx', 'Microsoft Excel'], ['pptx', 'Microsoft PowerPoint'], ['txt', 'Teks'], ['jpg', 'Gambar JPEG per halaman'], ['png', 'Gambar PNG per halaman']];
  const isPicture = (format) => format === 'jpg' || format === 'png';

  // ---------------------------------------------------------------------------
  // Susunan langkah
  // ---------------------------------------------------------------------------
  /** Satu langkah di panel: isiannya, nilainya untuk mesin, dan masalahnya. */
  function makeStep(t, action, options = {}) {
    const spec = STEPS[action];
    const fields = spec.fields?.() || {};
    if (spec.write) spec.write(fields, options);
    else for (const [key, value] of Object.entries(options)) if (fields[key] && value !== undefined) fields[key].value = value;
    const node = el(
      'div.bt-step',
      {},
      el('div.bt-step-head', {}, icon(spec.icon, 16), el('strong', {}, spec.label), iconButton('close', `Hapus langkah ${spec.label}`, () => {
        t.steps = t.steps.filter((s) => s.action !== action);
        drawSteps(t);
      })),
      Object.values(fields),
      spec.hint ? kit.hint(spec.hint) : null
    );
    const read = () => (spec.read ? spec.read(fields) : Object.fromEntries(Object.entries(fields).map(([key, f]) => [key, f.value])));
    return {
      action,
      node,
      read,
      problem: () => spec.problem?.(fields) || '',
      /** Untuk disimpan: tanpa password. */
      keep: () => ({ action, options: Object.fromEntries(Object.entries(read()).filter(([key]) => !spec.secret?.includes(key))) }),
    };
  }

  function drawSteps(t) {
    t.steps.sort((a, b) => ORDER.indexOf(a.action) - ORDER.indexOf(b.action));
    t.form.list.replaceChildren(...t.steps.map((s) => s.node));
    t.changed();
  }
  function addStep(t, action) {
    t.steps.push(makeStep(t, action));
    drawSteps(t);
    const { node } = t.steps.find((s) => s.action === action);
    node.scrollIntoView({ block: 'nearest' });
    node.querySelector('input, select, textarea')?.focus({ preventScroll: true });
  }

  const saved = (t) => t.recipes || [];
  function apply(t, recipe) {
    t.steps = recipe.steps.filter((s) => STEPS[s.action]).map((s) => makeStep(t, s.action, s.options));
    t.form.format.value = recipe.format || 'pdf';
    t.form.suffix.value = recipe.suffix ?? '_hasil';
    if (recipe.dpi) t.form.dpi.value = String(recipe.dpi);
    t.form.numbers.value = recipe.numbers || 'auto';
    drawSteps(t);
  }
  function drawRecipes(t) {
    const pick = (recipe) => kit.button(recipe.name, null, () => apply(t, recipe));
    t.form.recipes.replaceChildren(...Object.values(READY_MADE).map(pick), ...saved(t).map((recipe) => el('span.bt-saved', {}, pick(recipe), iconButton('close', `Hapus susunan ${recipe.name}`, () => forget(t, recipe)))));
  }
  async function store(t, recipes) {
    t.recipes = recipes;
    drawRecipes(t);
    await api.setSettings({ batchRecipes: recipes });
  }
  async function remember(t) {
    const name = (await prompt('Simpan susunan langkah', { label: 'Nama susunan', ok: 'Simpan' }))?.trim();
    if (!name) return;
    const same = saved(t).some((r) => r.name.toLowerCase() === name.toLowerCase());
    if (same && !(await confirm('Ganti susunan lama?', `Sudah ada susunan bernama "${name}".`, { ok: 'Ganti' }))) return;
    const { format, suffix, dpi, numbers } = t.form;
    const recipe = { name, steps: t.steps.map((s) => s.keep()), format: format.value, suffix: suffix.value, dpi: Number(dpi.value), numbers: numbers.value };
    await store(t, [...saved(t).filter((r) => r.name.toLowerCase() !== name.toLowerCase()), recipe]);
    const hidden = t.steps.some((s) => STEPS[s.action].secret);
    showToast(`Susunan "${name}" tersimpan.${hidden ? ' Password tidak ikut disimpan.' : ''}`, 'success');
  }
  async function forget(t, recipe) {
    if (await confirm('Hapus susunan ini?', `Susunan "${recipe.name}" dihapus dari daftar.`, { ok: 'Hapus', danger: true })) await store(t, saved(t).filter((r) => r !== recipe));
  }

  S.tool('batch', {
    kind: 'multi',
    startTitle: 'Pilih PDF yang akan diproses',
    files: { accept: ['pdf'], reorder: false, unique: true },

    options(t) {
      const list = el('div.bt-steps');
      const recipes = el('div.tl-chips');
      const addButton = kit.button('Tambah Langkah', 'plus', () => {
        const used = new Set(t.steps.map((s) => s.action));
        menu(addButton, ORDER.map((action) => ({ label: STEPS[action].label, icon: STEPS[action].icon, disabled: used.has(action), action: () => addStep(t, action) })));
      });
      const saveButton = kit.button('Simpan Susunan', 'save', () => remember(t));
      const format = kit.select({ label: 'Simpan sebagai', options: FORMATS });
      const dpi = kit.select({ label: 'Resolusi gambar', value: '150', options: [['96', '96 dpi, layar'], ['150', '150 dpi, dokumen kantor'], ['300', '300 dpi, siap cetak']] });
      const numbers = kit.select({
        label: 'Penulisan angka di dokumen',
        options: [['auto', 'Kenali otomatis'], ['id', 'Indonesia, 1.234,56'], ['en', 'Inggris, 1,234.56'], ['text', 'Biarkan sebagai teks']],
        hint: 'Dipakai untuk mengubah angka di PDF menjadi angka Excel.',
      });
      const output = kit.output({ zipName: () => 'hasil-proses.zip' });
      const suffix = kit.text({ label: 'Tambahan nama file', value: '_hasil', maxLength: 60, hint: 'File asli tidak pernah diubah.' });
      t.steps = [];
      t.form = { list, recipes, addButton, saveButton, format, dpi, numbers, output, suffix };
      drawRecipes(t);
      api.getSettings().then((settings) => {
        t.recipes = Array.isArray(settings.batchRecipes) ? settings.batchRecipes : [];
        drawRecipes(t);
      });
      return [kit.section('Susunan siap pakai', recipes), kit.section('Langkah', list, el('div.tl-row', {}, addButton, saveButton)), kit.section('Hasil', format, dpi, numbers, output, suffix)];
    },

    sync({ form, steps }) {
      form.dpi.hidden = !isPicture(form.format.value);
      form.numbers.hidden = form.format.value !== 'xlsx';
      form.saveButton.hidden = !steps.length && form.format.value === 'pdf'; // mengubah format saja juga susunan
    },

    /** Dipakai alat lain yang menitipkan file beserta langkahnya. */
    prepare(t, actions) {
      for (const action of actions) if (!t.steps.some((s) => s.action === action)) addStep(t, action);
    },

    runLabel: 'Proses Semua',
    problem({ steps, form }) {
      const format = form.format.value;
      if (!steps.length && format === 'pdf') return 'Tambahkan langkah, atau pilih susunan siap pakai.';
      const only = format !== 'pdf' && steps.find((s) => STEPS[s.action].pdfOnly);
      if (only) return `${STEPS[only.action].label} hanya berlaku bila hasilnya PDF.`;
      const has = (action) => steps.some((s) => s.action === action);
      if (has('pdfa') && has('protect')) return 'Arsip PDF/A tidak boleh berpassword. Hapus salah satu langkahnya.';
      return steps.map((s) => s.problem()).find(Boolean) || '';
    },
    note: ({ files, steps }) => `${files.ready.length} file${steps.length ? `, ${steps.length} langkah` : ''}`,

    progress(t, { itemId }) {
      if (!itemId || t.running === itemId) return;
      t.running = itemId;
      for (const item of t.files.items) t.files.setBusy(item, item.id === itemId);
    },

    async run(t) {
      const { form, files } = t;
      const target = await form.output.resolve();
      if (!target) return null;
      for (const item of files.items) files.setResult(item, null);
      const format = form.format.value;
      const res = await t.job('runBatch', {
        items: files.items.map(({ id, filePath, password }) => ({ id, filePath, password })),
        steps: t.steps.map((s) => ({ action: s.action, options: s.read() })),
        format,
        formatOptions: { dpi: Number(form.dpi.value), numbers: form.numbers.value },
        suffix: form.suffix.value.trim(),
        ...target,
      });
      t.running = null;
      for (const item of files.items) files.setBusy(item, false);
      for (const r of res.results || []) {
        const item = files.items.find((i) => i.id === r.id);
        if (item) files.setResult(item, r.ok ? { ok: true, text: [`Selesai: ${r.outputFileName}`, ...(r.notes || [])].join('. '), outputPath: r.outputPath, password: r.password } : { ok: false, text: r.error });
      }
      if (!res.ok) return res;
      const only = res.results.length === 1 ? res.results[0] : null;
      return {
        ok: true,
        title: res.failed ? `${res.succeeded} dari ${res.results.length} file selesai` : only ? null : `${res.succeeded} file selesai`,
        outputPath: res.outputPath || (only && !isPicture(format) ? only.outputPath : null),
        outputSize: res.outputSize ?? only?.outputSize,
        outputDir: only && isPicture(format) ? only.outputPath : target.outputDir || dirName(files.items[0].filePath),
        openPassword: only?.password || '',
        warnings: [...(res.failed ? [`${res.failed} file gagal. Alasannya ada di baris file itu.`] : []), ...res.results.flatMap((r) => (r.warnings || []).map((w) => `${stem(r.filePath)}: ${w}`))],
      };
    },
    describe: () => '',
  });
})();

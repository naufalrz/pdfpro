// Nomor Bates: nomor unik yang terus bersambung dari satu file ke file berikutnya.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit } = S;
  const { el, iconButton, debounce, dirName } = S.ui;

  const number = (t, n) => `${t.form.prefix.value}${String(n).padStart(t.form.digits.value, '0')}${t.form.suffix.value}`;
  /** Nomor pertama sebuah file = nomor awal ditambah halaman semua file di atasnya. */
  const firstOf = (t, item) => {
    const { items } = t.files;
    const above = items.slice(0, items.indexOf(item));
    return above.some((i) => !i.pageCount) ? null : t.form.start.value + above.reduce((sum, i) => sum + i.pageCount, 0);
  };
  const template = (t) => (t.form.before.value || t.form.after.value ? `${t.form.before.value}{bates}${t.form.after.value}` : '{bates}');

  const payload = (t) => {
    const { form: f, files } = t;
    return {
      filePaths: files.items.map((i) => i.filePath),
      passwords: Object.fromEntries(files.items.filter((i) => i.password).map((i) => [i.filePath, i.password])),
      prefix: f.prefix.value,
      suffix: f.suffix.value,
      startNumber: f.start.value,
      digits: f.digits.value,
      position: f.position.value,
      template: template(t),
      ...f.style.read(),
      units: 'mm',
      marginX: f.side.value,
      marginY: f.edge.value,
      mirror: f.mirror.value,
      visibility: f.visibility.value,
      replaceExisting: f.replace.value,
    };
  };

  // ---------------------------------------------------------------------------
  // Pratinjau: satu halaman dari file yang dipilih di daftar
  // ---------------------------------------------------------------------------
  function buildPreview(t) {
    let drawn = '';
    const image = el('img', { alt: 'Pratinjau halaman bernomor' });
    const caption = el('span');
    const prev = iconButton('left', 'Halaman sebelumnya', () => turn(-1));
    const next = iconButton('right', 'Halaman berikutnya', () => turn(1));
    const wait = el('span.spinner', { hidden: true });
    const view = (t.look = { item: null, page: 0, root: el('aside.bt-look', {}, el('div.bt-page', {}, image, wait), el('div.bt-foot', {}, prev, caption, next)) });
    let turnNo = 0;

    const turn = (step) => {
      view.page += step;
      draw();
    };
    const label = () => {
      const { item } = view;
      const first = item && firstOf(t, item);
      caption.textContent = item ? `${item.fileName}, halaman ${view.page + 1}` : '';
      caption.title = first === null || !item ? '' : number(t, first + view.page);
      prev.disabled = !item || view.page <= 0;
      next.disabled = !item || view.page >= item.pageCount - 1;
    };
    async function draw() {
      const { files } = t;
      if (!files.items.includes(view.item)) Object.assign(view, { item: files.ready[0] || null, page: 0 });
      label();
      view.root.hidden = !view.item;
      for (const row of files.items) row.node?.classList.toggle('now', row === view.item);
      if (!view.item || files.problem()) return;
      const request = { ...payload(t), previewOnly: true, previewFileIndex: files.items.indexOf(view.item), previewPageIndex: view.page };
      const key = JSON.stringify(request);
      if (key === drawn) return;
      drawn = key;
      const mine = ++turnNo;
      wait.hidden = false;
      const box = image.parentElement.getBoundingClientRect();
      const edge = Math.round(Math.max(box.width, box.height, 300) * window.devicePixelRatio);
      const res = await api.applyBatesNumbering({ ...request, previewMaxEdge: edge });
      if (mine !== turnNo) return;
      wait.hidden = true;
      if (res.ok) image.src = res.previewDataUrl;
      t.setPreviewError(res.ok ? res.warnings?.[0] || '' : res.error);
    }
    view.draw = debounce(draw, 220);
    view.show = (item) => {
      if (item.state !== 'ok' || item === view.item) return;
      Object.assign(view, { item, page: 0 });
      draw();
    };
    return view.root;
  }

  S.tool('bates', {
    kind: 'multi',
    startTitle: 'Pilih PDF yang akan dinomori',
    files: { accept: ['pdf'], reorder: true, unique: true },

    stage(t) {
      t.dom.stage.classList.add('bt-stage');
      t.files.list.addEventListener('click', (e) => {
        const row = e.target.closest('.fl-row');
        const item = row && !e.target.closest('button, input') && t.files.items.find((i) => i.node === row);
        if (item) t.look.show(item);
      });
      return buildPreview(t);
    },

    options(t) {
      const prefix = kit.text({ label: 'Awalan', value: 'DOC-', maxLength: 40 });
      const suffix = kit.text({ label: 'Akhiran', maxLength: 40 });
      const start = kit.number({ label: 'Mulai dari', value: 1, min: 0, max: 999999999999 });
      const digits = kit.number({ label: 'Jumlah digit', value: 6, min: 1, max: 15 });
      const sample = el('p.bt-sample', { 'aria-live': 'polite' });
      const position = kit.anchor({ value: 'bottom-right', middle: false });
      const style = kit.textStyle({ font: 'Courier New', size: 10, color: '#0f172a' });
      const side = kit.number({ label: 'Jarak dari samping', value: 10, min: 0, max: 200, unit: 'mm' });
      const edge = kit.number({ label: 'Jarak atas bawah', value: 10, min: 0, max: 200, unit: 'mm' });
      const before = kit.text({ label: 'Teks sebelum nomor', maxLength: 60 });
      const after = kit.text({ label: 'Teks sesudah nomor', maxLength: 60 });
      const mirror = kit.check('Tukar kiri dan kanan di halaman genap', false, 'Untuk dokumen yang dicetak bolak-balik.');
      const visibility = kit.select({ label: 'Tampil', options: kit.VISIBLE });
      const replace = kit.check('Hapus nomor Bates lama dari aplikasi ini', true);
      const output = kit.output({ zipName: () => 'bates.zip' });
      t.form = { prefix, suffix, start, digits, sample, position, style, side, edge, before, after, mirror, visibility, replace, output };
      return [
        kit.section('Nomor', kit.pair(prefix, suffix), kit.pair(start, digits), sample),
        kit.section('Letak', position, kit.pair(side, edge)),
        kit.section('Huruf', style.nodes),
        kit.section('Hasil', output, kit.hint('Daftar nomor setiap file ikut disimpan sebagai bates_index.csv.')),
        kit.more('Opsi lanjutan', kit.pair(before, after), mirror, visibility, replace),
      ];
    },

    fileDetail(t, item) {
      if (!item.pageCount || !t.form) return '';
      const first = firstOf(t, item);
      return first === null ? '' : `${number(t, first)} – ${number(t, first + item.pageCount - 1)}`;
    },

    sync(t) {
      if (!t.form) return;
      const { files, form } = t;
      const pages = files.items.reduce((sum, i) => sum + (i.pageCount || 0), 0);
      form.sample.textContent = pages ? `${number(t, form.start.value)} sampai ${number(t, form.start.value + pages - 1)}` : number(t, form.start.value);
      // Nomor di tiap baris ikut berubah bila awalan, urutan, atau file di atasnya berubah.
      const key = files.items.map((i) => `${i.id}:${i.pageCount}`).join() + number(t, form.start.value);
      if (key !== t.numbered) {
        t.numbered = key;
        for (const item of files.items) files.setResult(item, null);
      }
      t.look.draw();
    },

    runLabel: 'Pasang Nomor',
    problem: ({ form }) => (/[{}]/.test(form.before.value + form.after.value) ? 'Teks sebelum dan sesudah nomor tidak boleh memuat kurung kurawal.' : ''),
    note: ({ files }) => `${files.items.reduce((sum, i) => sum + i.pageCount, 0)} halaman di ${files.items.length} file`,

    async run(t) {
      const target = await t.form.output.resolve();
      if (!target) return null;
      const items = [...t.files.items];
      for (const item of items) t.files.setResult(item, null);
      const { outputMode, outputDir = null, zipPath = null } = target;
      const res = await t.job('applyBatesNumbering', { ...payload(t), outputMode: outputMode === 'zip' ? 'zip' : 'folder', outputDir, zipPath });
      if (!res.ok) {
        for (const bad of res.failedFiles || []) {
          const item = items.find((i) => i.filePath === bad.filePath);
          if (item) t.files.setResult(item, { ok: false, text: bad.error });
        }
        return res;
      }
      res.files.forEach((file, i) => t.files.setResult(items[i], { ok: true, text: `${file.batesStart} sampai ${file.batesEnd}`, outputPath: file.outputPath || null, password: items[i].password }));
      return {
        ...res,
        title: `${res.totalPagesNumbered} halaman dinomori`,
        ...(res.outputMode === 'zip' || res.fileCount === 1 ? {} : { outputPath: null, outputFileName: null }),
        outputDir: outputDir || dirName(res.outputPath),
        openPassword: items[0].password,
      };
    },
    describe: (t, res) => `${res.firstBates} sampai ${res.lastBates}`,
  });
})();

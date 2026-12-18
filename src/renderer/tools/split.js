// Pisah & ekstrak: hasil pemisahan langsung terlihat di kisi halaman sebelum dijalankan.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { kit } = S;
  const { el, parseRange, rangeText, clamp } = S.ui;

  const EDGE = 150;
  const METHODS = [
    ['every', 'Setiap beberapa halaman', 'Misalnya satu file untuk setiap halaman'],
    ['ranges', 'Menurut bagian', 'Tentukan sendiri halaman tiap file'],
    ['extract', 'Ambil halaman tertentu', 'Klik halamannya di sebelah kanan'],
    ['bookmarks', 'Menurut daftar isi', 'Satu file untuk setiap bab'],
    ['size', 'Menurut ukuran file', 'Supaya muat di batas unggahan atau email'],
  ];
  const linesOf = (text) => text.split(/[;\n]+/).map((s) => s.trim()).filter(Boolean);

  /** Judul daftar isi yang menunjuk ke halaman, sampai tingkat tertentu. */
  function chapters(outline, level) {
    const starts = new Map();
    const walk = (nodes, depth) => {
      for (const node of nodes) {
        if (!node.uri && !node.broken && !starts.has(node.pageIndex)) starts.set(node.pageIndex, node.title);
        if (depth < level) walk(node.children || [], depth + 1);
      }
    };
    walk(outline || [], 1);
    return [...starts].sort((a, b) => a[0] - b[0]);
  }
  const depthOf = (nodes) => (nodes?.length ? 1 + Math.max(...nodes.map((n) => depthOf(n.children))) : 0);

  /** Potongan menurut pilihan sekarang: [{ name, pages }], atau null bila belum bisa dihitung. */
  function plan(t) {
    const { form, doc } = t;
    const total = doc.pageCount;
    const all = Array.from({ length: total }, (_, i) => i);
    const method = form.method.value;
    if (method === 'every') {
      const n = form.every.value;
      return Array.from({ length: Math.ceil(total / n) }, (_, k) => ({ name: `File ${k + 1}`, pages: all.slice(k * n, (k + 1) * n) }));
    }
    if (method === 'ranges') {
      const parts = linesOf(form.ranges.value).map((line) => parseRange(line, total));
      return parts.length && parts.every(Boolean) ? parts.map((pages, k) => ({ name: `File ${k + 1}`, pages })) : null;
    }
    if (method === 'extract') {
      const pages = [...t.grid.selection].sort((a, b) => a - b);
      return form.separate.value ? pages.map((p, k) => ({ name: `File ${k + 1}`, pages: [p] })) : pages.length ? [{ name: '', pages }] : [];
    }
    if (method === 'bookmarks') {
      const starts = chapters(doc.outline, Number(form.level.value));
      const groups = starts.map(([start, title], k) => ({ name: title, pages: all.slice(start, starts[k + 1]?.[0] ?? total) }));
      if (starts.length && starts[0][0] > 0) groups.unshift({ name: 'Bagian awal', pages: all.slice(0, starts[0][0]) });
      return groups;
    }
    return null;
  }

  S.tool('split', {
    startTitle: 'Pilih PDF yang akan dipisah',
    viewer: false,

    stage(t) {
      t.grid = new S.PageGrid({
        pages: () => t.doc?.pages || [],
        edge: () => EDGE,
        generation: () => t.gridTurn || 0,
        load: (pageIndexes, maxEdge) => t.call('sessionThumbnails', { pageIndexes, maxEdge }),
        toggle: () => t.form.method.value === 'extract',
        decorate: (i) => t.marks?.get(i),
        onSelect: () => {
          if (t.form.method.value === 'extract') t.form.pick.value = rangeText([...t.grid.selection].sort((a, b) => a - b));
          t.changed();
        },
      });
      return t.grid.root;
    },

    options(t) {
      const method = kit.choice({ label: 'Cara memisah', options: METHODS });
      const every = kit.number({ label: 'Halaman per file', value: 1, min: 1, max: 100000 });
      const ranges = kit.text({ label: 'Halaman tiap file', rows: 5, placeholder: '1-3\n4-6\n7, 9', hint: 'Satu baris menjadi satu file.' });
      const addPart = kit.button('Jadikan Pilihan Satu Bagian', 'plus', () => {
        ranges.value = [...linesOf(ranges.value), rangeText([...t.grid.selection].sort((a, b) => a - b))].join('\n');
        t.grid.select([]);
        t.changed();
      });
      const pick = kit.text({ label: 'Halaman yang diambil', placeholder: 'Contoh: 1-3, 7' });
      pick.input.addEventListener('input', () => {
        const list = parseRange(pick.value, t.doc.pageCount);
        if (!list && pick.value.trim()) return;
        t.grid.selection.clear();
        (list || []).forEach((i) => t.grid.selection.add(i));
        t.grid.mark();
      });
      const separate = kit.check('Satu file untuk setiap halaman');
      const level = kit.select({ label: 'Pisah di', options: [['1', 'Judul utama'], ['2', 'Judul utama dan subjudul'], ['3', 'Sampai tingkat ketiga']] });
      const size = kit.number({ label: 'Ukuran paling besar per file', value: 10, min: 0.1, max: 4000, step: 0.1, unit: 'MB' });
      const output = kit.output({ zipName: () => `${S.ui.stem(t.doc.filePath)}_terpisah.zip` });
      const attachments = kit.check('Sertakan lampiran dokumen di setiap file', true);
      t.form = { method, every, ranges, addPart, pick, separate, level, size, output, attachments };
      return [
        kit.section('Cara memisah', method),
        kit.section(null, every, ranges, addPart, pick, separate, level, size),
        kit.section('Hasil', output),
        (t.more = kit.more('Opsi lanjutan', attachments)),
      ];
    },

    opened(t) {
      t.gridTurn = (t.gridTurn || 0) + 1;
      t.grid.cache.clear();
      t.grid.selection.clear();
      t.grid.root.scrollTop = 0;
      t.form.pick.value = t.form.ranges.value = '';
      const depth = depthOf(t.doc.outline);
      t.form.level.input.replaceChildren(...[['1', 'Judul utama'], ['2', 'Judul utama dan subjudul'], ['3', 'Sampai tingkat ketiga']].slice(0, clamp(depth, 1, 3)).map(([value, label]) => el('option', { value }, label)));
      t.grid.rebuild();
    },
    shown: (t) => t.grid.layout(),

    sync(t) {
      const { form, doc } = t;
      const method = form.method.value;
      form.every.hidden = method !== 'every';
      form.ranges.hidden = form.addPart.hidden = method !== 'ranges';
      form.pick.hidden = form.separate.hidden = method !== 'extract';
      form.level.hidden = method !== 'bookmarks';
      form.size.hidden = method !== 'size';
      form.output.hidden = method === 'extract' && !form.separate.value;
      if (!doc) return;
      t.more.hidden = !doc.attachments?.length;
      form.addPart.disabled = !t.grid.selection.size;
      const groups = (t.groups = plan(t));
      t.marks = new Map();
      for (const [k, group] of (groups || []).entries()) {
        group.pages.forEach((i, n) => !t.marks.has(i) && t.marks.set(i, { className: `part${k % 2}`, tag: n === 0 ? group.name : '' }));
      }
      t.grid.mark();
    },

    runLabel: ({ form }) => (form.method.value === 'extract' ? 'Ambil Halaman' : 'Pisahkan'),
    problem(t) {
      const { form, doc, groups } = t;
      const method = form.method.value;
      const total = doc.pageCount;
      if (method === 'extract') {
        if (form.pick.value.trim() && !parseRange(form.pick.value, total)) return `Isi nomor 1 sampai ${total}, contoh: 1-3, 7.`;
        return t.grid.selection.size ? '' : 'Klik halaman yang akan diambil.';
      }
      if (total < 2) return 'Dokumen ini hanya punya satu halaman.';
      if (method === 'ranges') {
        const lines = linesOf(form.ranges.value);
        if (!lines.length) return 'Isi halaman untuk setiap file.';
        const wrong = lines.findIndex((line) => !parseRange(line, total));
        return wrong >= 0 ? `Baris ${wrong + 1} belum benar. Isi nomor 1 sampai ${total}, contoh: 1-3.` : '';
      }
      if (method === 'bookmarks') return groups.length ? '' : 'Dokumen ini tidak punya daftar isi yang menunjuk ke halaman.';
      if (method === 'every') return groups.length > 1 ? '' : 'Dengan jumlah itu hasilnya tetap satu file.';
      return '';
    },
    note: ({ form, groups }) => (form.method.value === 'size' ? 'Jumlah file baru diketahui setelah diproses' : groups?.length === 1 ? `1 file, ${groups[0].pages.length} halaman` : groups ? `Menjadi ${groups.length} file` : ''),

    async run(t) {
      const { form, source } = t;
      const method = form.method.value;
      if (method === 'extract' && !form.separate.value) {
        const pages = t.groups[0].pages;
        const outputPath = await t.saveAs(`_hal ${rangeText(pages).replace(/\s/g, '')}`.slice(0, 60));
        return outputPath ? t.job('organizePages', { ...source, operations: pages.map((sourceIndex) => ({ sourceIndex })), outputPath }) : null;
      }
      const target = await form.output.resolve();
      if (!target) return null;
      const res = await t.job('splitPdf', {
        ...source,
        mode: method,
        everyN: form.every.value,
        rangeText: method === 'extract' ? form.pick.value : linesOf(form.ranges.value).join('; '),
        separateFiles: form.separate.value,
        bookmarkLevel: Number(form.level.value),
        maxBytes: Math.round(form.size.value * 1024 * 1024),
        includeAttachments: form.attachments.value,
        outputMode: target.zipPath ? 'zip' : 'folder',
        outputDir: target.outputDir,
        zipPath: target.zipPath,
      });
      return res.ok ? { ...res, title: `${res.fileCount} file dibuat`, outputPath: res.zipPath || null, outputSize: res.zipSize } : res;
    },
    describe: (t, res) => (res.files ? '' : `${res.pageCount} halaman`),
  });
})();

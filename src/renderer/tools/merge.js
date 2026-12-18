// Gabungkan PDF, gambar, dan dokumen Office menjadi satu PDF.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { kit } = S;
  const { el, parseRange } = S.ui;

  const badRange = (item) => Boolean(item.range) && !parseRange(item.range, item.pageCount || 1);

  S.tool('merge', {
    kind: 'multi',
    startTitle: 'Pilih file yang akan digabungkan',
    files: { accept: ['pdf', 'image', 'office'], reorder: true },
    minFiles: 2,

    fileExtra(t, item) {
      if (item.kind !== 'pdf' || !(item.pageCount > 1)) return null;
      const input = el('input.input.fl-range', {
        type: 'text',
        value: item.range || '',
        placeholder: 'Semua halaman',
        spellcheck: false,
        title: `Halaman yang diambil, dari 1 sampai ${item.pageCount}. Contoh: 1-3, 7. Kosongkan untuk semua.`,
        'aria-label': `Halaman yang diambil dari ${item.fileName}`,
        oninput: () => {
          item.range = input.value.trim();
          input.classList.toggle('bad', badRange(item));
          t.sync();
        },
      });
      return input;
    },

    options(t) {
      const bookmarks = kit.check('Jadikan nama file judul daftar isi', true, 'Daftar isi asli tiap file tetap ada di bawahnya.');
      const imageSize = kit.select({ label: 'Ukuran halaman untuk gambar', options: [['a4', 'A4, gambar dimuat seluruhnya'], ['auto', 'Seukuran gambarnya']] });
      t.form = { bookmarks, imageSize };
      return [
        kit.section('Hasil gabungan', bookmarks, imageSize),
        kit.hint('Seret nomor di kiri untuk mengubah urutan. Tautan, komentar, dan kolom formulir ikut terbawa.'),
      ];
    },

    runLabel: 'Gabungkan',
    sync: ({ form, files }) => (form.imageSize.hidden = !files.items.some((i) => i.kind === 'image')),
    problem({ files }) {
      const wrong = files.items.find(badRange);
      return wrong ? `Nomor halaman "${wrong.fileName}" belum benar. Isi 1 sampai ${wrong.pageCount}.` : '';
    },
    note({ files }) {
      const pages = files.items.reduce((sum, i) => sum + (i.range ? parseRange(i.range, i.pageCount)?.length || 0 : i.pageCount || (i.kind === 'image' ? 1 : 0)), 0);
      const office = files.items.filter((i) => i.kind === 'office').length;
      return `${files.items.length} file, ${pages} halaman${office ? `, ditambah ${office} dokumen Office` : ''}`;
    },

    async run(t) {
      const { items } = t.files;
      const outputPath = await t.saveAs('', { name: 'gabungan.pdf', from: items[0].filePath });
      if (!outputPath) return null;
      return t.job('mergePdfs', {
        items: items.map(({ filePath, password, range, kind }) => ({ filePath, password, pageRange: kind === 'pdf' ? range || '' : '' })),
        addBookmarks: t.form.bookmarks.value,
        imagePageSize: t.form.imageSize.value,
        outputPath,
      });
    },
    describe: (t, res) => `${res.totalPages} halaman dari ${res.sourceCount} file`,
  });
})();

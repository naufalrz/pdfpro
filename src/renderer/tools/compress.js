// Kompres: perkecil ukuran file, dengan rincian apa saja yang memakai ruang di dalamnya.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { kit, formatBytes } = S;
  const { el, icon, confirm } = S.ui;

  const PARTS = { images: 'Gambar', fonts: 'Font', content: 'Teks dan garis', forms: 'Formulir', attachments: 'Lampiran', metadata: 'Metadata', other: 'Lainnya' };
  const COUNTED = { images: 'gambar', fonts: 'font', attachments: 'file', forms: 'kolom' };
  const decimal = (v, digits = 1) => v.toLocaleString('id-ID', { maximumFractionDigits: digits });

  /** Batang mendatar, terbesar di atas. Satu warna karena yang dibandingkan hanya besarnya. */
  function usageBars(audit) {
    const counts = { ...audit.counts, forms: audit.counts.formFields };
    const rows = Object.keys(PARTS).filter((key) => audit.bytes[key] > 0).sort((a, b) => audit.bytes[b] - audit.bytes[a]);
    const most = audit.bytes[rows[0]];
    return el(
      'ul.cp-bars',
      {},
      rows.map((key) => {
        const bytes = audit.bytes[key];
        const count = COUNTED[key] && counts[key] ? `${decimal(counts[key])} ${COUNTED[key]}` : '';
        return el(
          'li',
          { title: `${PARTS[key]}: ${decimal(bytes)} byte` },
          el('span.cp-name', {}, PARTS[key], count ? el('small', {}, count) : null),
          el('span.cp-track', {}, el('span.cp-bar', { style: { width: `max(2px, calc((100% - 130px) * ${bytes / most}))` } }), el('span.cp-value', {}, formatBytes(bytes), el('small', {}, audit.percent[key] < 0.1 ? 'di bawah 0,1%' : `${decimal(audit.percent[key])}%`)))
        );
      })
    );
  }

  function largestTable(t, audit) {
    const open = (pageNumber) => S.reader.open(t.doc.filePath, { password: t.doc.password, page: pageNumber - 1 });
    return el(
      'table.cp-top',
      {},
      el('thead', { class: 'sr' }, el('tr', {}, el('th', {}, 'Bagian'), el('th', {}, 'Halaman'), el('th', {}, 'Ukuran'))),
      el(
        'tbody',
        {},
        audit.largest.map((item) =>
          el('tr', {}, el('td', {}, item.label), el('td', {}, item.pageNumber ? el('button.link', { type: 'button', title: 'Buka halaman ini di Pembaca PDF', onclick: () => open(item.pageNumber) }, `Halaman ${item.pageNumber}`) : ''), el('td', {}, formatBytes(item.bytes)))
        )
      )
    );
  }

  /** Saran singkat dari isi file: kompresi gambar percuma bila gambarnya hampir tidak ada. */
  function advice({ percent }) {
    if (percent.images >= 50) return 'Sebagian besar isinya gambar, jadi menurunkan resolusi gambar paling terasa.';
    if (percent.images >= 15) return `Gambar memakai ${decimal(percent.images)}% dari file ini. Sisanya hanya bisa dipadatkan ulang.`;
    return 'Hampir tidak ada gambar di file ini, jadi semua tingkat akan memberi hasil yang mirip.';
  }

  /**
   * Ukuran tujuannya tidak tercapai: hasil terkecilnya disimpan hanya bila pengguna mau, selain itu dibuang.
   * Nama filenya disebut karena pertanyaannya bisa muncul saat pengguna sudah membaca dokumen lain.
   */
  async function offerSmallest(t, res, outputPath) {
    t.showProgress({ message: 'Menunggu pilihan Anda' });
    const keep = await confirm('Ukuran itu tidak tercapai', `${t.doc.fileName}: ${res.error} Hasil terkecil ini belum disimpan.`, { ok: 'Simpan yang Terkecil' });
    const kept = await t.job('keepCompressed', { heldPath: res.heldPath, outputPath: keep ? outputPath : null });
    if (!keep) return null;
    return { ...kept, originalSize: res.originalSize, savedPercent: (1 - res.smallestSize / res.originalSize) * 100, warnings: res.warnings };
  }

  S.tool('compress', {
    startTitle: 'Pilih PDF yang akan diperkecil',
    viewer: false,

    stage(t) {
      t.sheet = el('div.vf-sheet');
      return t.sheet;
    },

    options(t) {
      const level = kit.choice({
        label: 'Tingkat kompresi',
        value: 'balanced',
        options: [
          ['lossless', 'Tanpa mengubah mutu', 'Isi file dipadatkan ulang. Tampilannya tetap sama persis.'],
          ['balanced', 'Seimbang', 'Gambar diturunkan ke 144 dpi. Cocok untuk email dan dibaca di layar.'],
          ['maximum', 'Paling kecil', 'Gambar diturunkan ke 96 dpi. Akan terlihat agak buram bila dicetak.'],
          ['target', 'Sampai ukuran tertentu', 'Untuk situs yang membatasi ukuran unggahan. Mutu gambarnya dipilih setinggi mungkin selama masih muat.'],
          ['custom', 'Atur sendiri', ''],
        ],
      });
      const size = kit.fileSize({ label: 'Ukuran paling besar', value: 500 * 1024 });
      const dpi = kit.select({ label: 'Resolusi gambar', value: '150', options: [['0', 'Tidak diubah'], ['300', '300 dpi, siap cetak'], ['200', '200 dpi'], ['150', '150 dpi, dokumen kantor'], ['96', '96 dpi, layar'], ['72', '72 dpi']] });
      const again = kit.check('Kompres ulang gambar', true);
      const quality = kit.slider({ label: 'Mutu gambar', value: 76, min: 20, max: 95, format: (v) => `${v}%` });
      const gray = kit.check('Ubah semua menjadi abu-abu');
      const metadata = kit.check('Hapus metadata', false, 'Judul, penulis, dan data aplikasi pembuat.');
      const thumbnails = kit.check('Hapus gambar mini tersimpan', true);
      const flatten = kit.check('Ratakan formulir', false, 'Isiannya tetap terlihat, tetapi tidak bisa diubah lagi.');
      const custom = kit.section('Atur sendiri', dpi, again, quality, el('div.tl-checks', {}, gray, metadata, thumbnails, flatten));
      const signed = kit.check('Tetap kompres walau tanda tangan digitalnya menjadi tidak berlaku');
      t.form = { level, size, dpi, again, quality, gray, metadata, thumbnails, flatten, custom, signed };
      return [kit.section('Tingkat', level, size), custom, signed];
    },

    async opened(t) {
      const { doc, sheet } = t;
      const size = el('div.cp-head', {}, el('strong', {}, formatBytes(doc.fileSize)), el('span', {}, doc.pageCount === 1 ? '1 halaman' : `${doc.pageCount} halaman, rata-rata ${formatBytes(doc.fileSize / doc.pageCount)} per halaman`));
      sheet.replaceChildren(size, el('div.rd-wait', {}, el('span.spinner'), 'Menghitung pemakaian ruang'));
      const audit = await t.job('auditSpaceUsage', t.source);
      if (t.doc !== doc) return;
      if (!audit.ok) {
        sheet.replaceChildren(size, audit.cancelled ? '' : el('p.tl-hint', {}, `Rincian isinya tidak bisa dihitung: ${audit.error}`));
        return;
      }
      sheet.replaceChildren(
        size,
        el('section.cp-part', {}, el('h2', {}, 'Yang memakai ruang'), usageBars(audit), el('p.tl-hint', {}, advice(audit))),
        audit.largest.length ? el('section.cp-part', {}, el('h2', {}, 'Bagian terbesar'), largestTable(t, audit)) : '',
        ...(audit.warnings || []).map((w) => el('p.tl-warn', {}, icon('warning', 14), w))
      );
    },

    sync(t) {
      const { form, doc } = t;
      form.size.hidden = form.level.value !== 'target';
      form.custom.hidden = form.level.value !== 'custom';
      form.quality.hidden = !form.again.value;
      form.signed.hidden = !doc?.hasSignatures;
    },

    runLabel: 'Kompres',
    problem({ form, doc }) {
      if (doc.hasSignatures && !form.signed.value) return 'Dokumen ini bertanda tangan digital. Centang izinnya dulu untuk mengompres.';
      return form.level.value === 'target' ? form.size.problem() : '';
    },
    note({ form, doc }) {
      const level = form.level.value;
      if (level === 'target' && doc.fileSize <= form.size.value) return `File ini sudah di bawah ${formatBytes(form.size.value)}, jadi hanya akan dirapikan.`;
      if (level === 'custom') return '';
      return level === 'lossless' ? 'Tampilan, teks, dan tautan tetap sama' : 'Hanya gambar yang berubah. Teks dan tautan tetap utuh.';
    },

    async run(t) {
      const outputPath = await t.saveAs('_kecil');
      if (!outputPath) return null;
      const { form: f } = t;
      const custom = { imageDpi: Number(f.dpi.value), jpegQuality: f.again.value ? f.quality.value : 0, grayscale: f.gray.value, removeMetadata: f.metadata.value, removeThumbnails: f.thumbnails.value, flattenForms: f.flatten.value };
      const settings = { custom: { custom }, target: { targetBytes: f.size.value } }[f.level.value];
      const res = await t.job('compressPdf', { ...t.source, level: f.level.value, ...settings, breakSignatures: Boolean(t.doc.hasSignatures && f.signed.value), outputPath });
      return res.heldPath ? offerSmallest(t, res, outputPath) : res;
    },
    describe: (t, res) => (res.unchanged ? '' : `${res.alreadySmall ? `Sudah di bawah ${formatBytes(res.targetBytes)}, hanya dirapikan. ` : ''}Dari ${formatBytes(res.originalSize)} menjadi ${formatBytes(res.outputSize)}${res.savedPercent > 0 ? `, hemat ${decimal(res.savedPercent)}%` : ''}`),
  });
})();

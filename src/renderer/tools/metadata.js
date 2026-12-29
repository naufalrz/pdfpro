// Metadata, tampilan awal, dan data tersembunyi.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit } = S;
  const { el, icon, iconButton } = S.ui;

  /** Tanggal ISO → nilai <input type="datetime-local"> menurut jam setempat. */
  const toLocalInput = (iso) => {
    const d = iso ? new Date(iso) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  };

  // ---------------------------------------------------------------------------
  // Properti dokumen
  // ---------------------------------------------------------------------------
  const FIELDS = ['title', 'author', 'subject', 'keywords', 'creator', 'producer'];

  function customRow(t, key = '', value = '') {
    const name = el('input.input', { type: 'text', value: key, placeholder: 'Nama', 'aria-label': 'Nama properti', spellcheck: false });
    const text = el('input.input', { type: 'text', value, placeholder: 'Isi', 'aria-label': 'Isi properti', spellcheck: false });
    const row = el('div.tl-slot', {}, name, text, iconButton('close', 'Hapus properti ini', () => {
      row.remove();
      t.changed();
    }));
    row.read = () => [name.value.trim(), text.value];
    return row;
  }

  const info = {
    label: 'Properti',
    icon: 'info',
    runLabel: 'Simpan Properti',
    options(t) {
      const f = {
        title: kit.text({ label: 'Judul' }),
        author: kit.text({ label: 'Penulis' }),
        subject: kit.text({ label: 'Subjek', rows: 2 }),
        keywords: kit.text({ label: 'Kata kunci', hint: 'Pisahkan dengan koma.' }),
        creator: kit.text({ label: 'Aplikasi pembuat' }),
        producer: kit.text({ label: 'Pembuat PDF' }),
        created: kit.text({ label: 'Tanggal dibuat', type: 'datetime-local' }),
        language: kit.select({ label: 'Bahasa dokumen', options: kit.DOCUMENT_LANGUAGES, hint: 'Dipakai pembaca layar untuk memilih pelafalan.' }),
      };
      const custom = el('div.tl-sec');
      t.info = { ...f, custom };
      return [
        kit.section('Keterangan', f.title, f.author, f.subject, f.keywords),
        kit.section('Teknis', f.language, f.created, f.creator, f.producer),
        kit.section('Properti khusus', custom, kit.button('Tambah Properti', 'plus', () => {
          const row = custom.appendChild(customRow(t));
          row.firstChild.focus();
        })),
      ];
    },
    problem(t) {
      const names = [...t.info.custom.children].map((row) => row.read()[0]).filter(Boolean);
      return new Set(names).size < names.length ? 'Ada dua properti khusus dengan nama yang sama.' : t.props ? '' : 'Membaca properti';
    },
    note: () => 'Isi halaman tidak berubah.',
    async run(t) {
      const outputPath = await t.saveAs('_metadata');
      if (!outputPath) return null;
      const before = Object.keys(t.props.customProperties || {});
      const custom = Object.fromEntries([...t.info.custom.children].map((row) => row.read()).filter(([key]) => key));
      for (const key of before) if (!(key in custom)) custom[key] = null;
      const metadata = { ...Object.fromEntries(FIELDS.map((key) => [key, t.info[key].value])), custom };
      // Tanggal hanya dikirim bila memang diubah; kolom ini tidak menyimpan detik dan zona waktu aslinya.
      if (t.info.created.value !== toLocalInput(t.props.metadata.creationDate)) metadata.creationDate = t.info.created.value ? new Date(t.info.created.value).toISOString() : null;
      return t.job('editMetadata', { ...t.source, metadata, language: t.info.language.value, outputPath });
    },
    describe: () => 'Properti tersimpan',
  };

  // ---------------------------------------------------------------------------
  // Tampilan saat dibuka
  // ---------------------------------------------------------------------------
  const FLAGS = [
    ['displayDocTitle', 'Tampilkan judul dokumen, bukan nama file'],
    ['fitWindow', 'Sesuaikan jendela dengan halaman pertama'],
    ['centerWindow', 'Letakkan jendela di tengah layar'],
    ['hideToolbar', 'Sembunyikan toolbar'],
    ['hideMenubar', 'Sembunyikan menu'],
  ];
  const PANELS = { UseOutlines: 'bookmarks', UseThumbs: 'thumbnails', UseAttachments: 'attachments', UseOC: 'layers', FullScreen: 'fullscreen' };
  const view = {
    label: 'Saat Dibuka',
    icon: 'eye',
    runLabel: 'Simpan Tampilan Awal',
    options(t) {
      const f = {
        pageMode: kit.select({ label: 'Panel yang terbuka', options: [['none', 'Tidak ada, hanya halaman'], ['bookmarks', 'Daftar isi'], ['thumbnails', 'Gambar mini halaman'], ['attachments', 'Lampiran'], ['layers', 'Layer'], ['fullscreen', 'Layar penuh']] }),
        pageLayout: kit.select({ label: 'Tata letak halaman', options: [['', 'Mengikuti aplikasi pembaca'], ['SinglePage', 'Satu halaman'], ['OneColumn', 'Gulir menerus'], ['TwoPageLeft', 'Dua halaman'], ['TwoPageRight', 'Dua halaman dengan sampul'], ['TwoColumnLeft', 'Dua halaman menerus'], ['TwoColumnRight', 'Dua halaman menerus dengan sampul']] }),
        openPage: kit.number({ label: 'Mulai di halaman', value: 1, min: 1 }),
        zoom: kit.select({ label: 'Perbesaran halaman', options: [['default', 'Mengikuti aplikasi pembaca'], ['fit-page', 'Muat satu halaman'], ['fit-width', 'Muat lebar'], ['50', '50%'], ['75', '75%'], ['100', '100%'], ['125', '125%'], ['150', '150%'], ['200', '200%']] }),
      };
      const flags = Object.fromEntries(FLAGS.map(([key, label]) => [key, kit.check(label)]));
      t.look = { ...f, flags };
      return [kit.section('Halaman pertama', kit.pair(f.openPage, f.zoom), f.pageLayout, f.pageMode), kit.section('Jendela', el('div.tl-checks', {}, Object.values(flags))), kit.hint('Berlaku di Adobe Acrobat dan Reader. Peramban dan aplikasi lain sering mengabaikannya.')];
    },
    problem: (t) => (t.props ? (t.look.openPage.value > t.doc.pageCount ? `Dokumen ini hanya punya ${t.doc.pageCount} halaman.` : '') : 'Membaca properti'),
    async run(t) {
      const outputPath = await t.saveAs('_metadata');
      if (!outputPath) return null;
      const { pageMode, pageLayout, openPage, zoom, flags } = t.look;
      const initialView = { pageMode: pageMode.value, openPage: openPage.value, zoom: zoom.value, pageLayout: pageLayout.value || null, ...Object.fromEntries(Object.entries(flags).map(([key, box]) => [key, box.value])) };
      return t.job('editMetadata', { ...t.source, initialView, outputPath });
    },
    describe: () => 'Tampilan awal tersimpan',
  };

  // ---------------------------------------------------------------------------
  // Data tersembunyi
  // ---------------------------------------------------------------------------
  const hidden = {
    label: 'Data Tersembunyi',
    icon: 'eyeOff',
    runLabel: 'Hapus yang Dipilih',
    options(t) {
      const list = el('div.tl-sec');
      t.hidden = { list, items: [], ready: false };
      return [kit.section('Yang ikut terkirim bersama file ini', list)];
    },
    async enter(t) {
      const { hidden: h, doc } = t;
      if (h.doc === doc) return;
      Object.assign(h, { doc, items: [], ready: false, failed: '' });
      h.list.replaceChildren(el('div.rd-wait', {}, el('span.spinner'), 'Memeriksa isi file'));
      t.sync();
      const res = await api.inspectHiddenData(t.source);
      if (t.doc !== doc) return;
      h.ready = true;
      if (!res.ok) {
        h.failed = res.error;
        h.doc = null;
        h.list.replaceChildren(el('p.field-error', {}, res.error));
        t.sync();
        return;
      }
      const found = res.categories.filter((c) => c.count);
      const clean = res.categories.filter((c) => !c.count);
      h.items = found.map((c) => {
        const box = kit.check(c.label, !c.visible, c.visible ? 'Terlihat di dokumen, jadi tidak dihapus kecuali dipilih.' : '');
        const samples = (c.samples || []).slice(0, 6).map((s) => el('li', {}, String(s.text ?? s)));
        const more = [c.pages ? `Halaman ${c.pages}` : '', c.note || ''].filter(Boolean).join('. ');
        const detail = samples.length || more ? el('details.tl-found', {}, el('summary', {}, icon('right', 12), `${c.count} temuan`), more ? el('p', {}, more) : null, samples.length ? el('ul', {}, samples) : null) : el('span.tl-found', {}, `${c.count} temuan`);
        return { id: c.id, box, node: el('div', {}, box, detail) };
      });
      h.list.replaceChildren(
        ...(found.length ? h.items.map((i) => i.node) : [el('p.tl-hint', {}, 'Tidak ada data tersembunyi di file ini.')]),
        clean.length && found.length ? el('p.tl-hint', {}, `Tidak ditemukan: ${clean.map((c) => c.label.toLowerCase()).join(', ')}.`) : ''
      );
      t.changed();
    },
    problem: ({ hidden: h }) => (!h.ready ? 'Memeriksa isi file' : h.failed || (!h.items.length ? 'File ini sudah bersih.' : h.items.some((i) => i.box.value) ? '' : 'Pilih yang akan dihapus.')),
    note: ({ hidden: h }) => `${h.items.filter((i) => i.box.value).length} jenis data akan dihapus permanen`,
    async run(t) {
      const outputPath = await t.saveAs('_bersih');
      if (!outputPath) return null;
      return t.job('sanitizePdf', { ...t.source, categories: t.hidden.items.filter((i) => i.box.value).map((i) => i.id), outputPath });
    },
    describe: (t, res) => (res.verified ? `${Object.values(res.removed).reduce((a, b) => a + b, 0)} temuan dihapus. Sudah diperiksa ulang.` : 'Sebagian data masih tersisa'),
  };

  S.tool('metadata', {
    startTitle: 'Pilih PDF yang akan diperiksa',
    modes: { info, view, hidden },
    async opened(t) {
      const { doc } = t;
      t.props = null;
      const res = await api.getDocumentProperties(t.source);
      if (t.doc !== doc) return;
      if (!res.ok) {
        S.showToast(res.error, 'error');
        return;
      }
      t.props = res;
      t.fillForms();
      t.sync();
    },
    setup(t) {
      // Setiap formulir diisi sekali per dokumen, supaya ketikan tidak hilang saat berpindah bagian.
      const fresh = (form) => form && form.from !== t.props && Boolean((form.from = t.props));
      t.fillForms = () => {
        const { props } = t;
        if (!props) return;
        if (fresh(t.info)) {
          for (const key of FIELDS) t.info[key].value = props.metadata[key] || '';
          t.info.created.value = toLocalInput(props.metadata.creationDate);
          const { language } = t.info;
          if (props.language && ![...language.input.options].some((o) => o.value === props.language)) language.input.append(el('option', { value: props.language }, props.language));
          language.value = props.language || '';
          t.info.custom.replaceChildren(...Object.entries(props.customProperties || {}).map(([key, value]) => customRow(t, key, value)));
        }
        if (fresh(t.look)) {
          const v = props.initialView;
          t.look.pageMode.value = PANELS[v.pageMode] || 'none';
          t.look.pageLayout.value = v.pageLayout === 'default' ? '' : v.pageLayout;
          t.look.openPage.value = v.openPage || 1;
          const zoom = String(v.zoom ?? 'default');
          if (![...t.look.zoom.input.options].some((o) => o.value === zoom)) t.look.zoom.input.append(el('option', { value: zoom }, /^\d+$/.test(zoom) ? `${zoom}%` : zoom));
          t.look.zoom.value = zoom;
          for (const [key, box] of Object.entries(t.look.flags)) box.value = v[key];
        }
      };
    },
    enter(t) {
      t.fillForms();
    },
  });
})();

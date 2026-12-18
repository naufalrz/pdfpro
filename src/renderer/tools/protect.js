// Proteksi password: password buka, batasan izin, dan jenis enkripsi.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { kit } = S;
  const { el } = S.ui;

  /** Perkiraan kasar kekuatan password: panjang dan ragam hurufnya. */
  function strength(text) {
    if (!text) return ['', ''];
    const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z\d]/].filter((r) => r.test(text)).length;
    const score = text.length * (1 + kinds * 0.5) - (/^(.)\1*$/.test(text) || /^(?:0?1234|qwerty|password|admin)/i.test(text) ? 20 : 0);
    return score < 16 ? ['Lemah. Pakai minimal 10 huruf campur angka.', 'bad'] : score < 26 ? ['Sedang', 'mid'] : ['Kuat', 'good'];
  }

  S.tool('protect', {
    startTitle: 'Pilih PDF yang akan dikunci',
    runLabel: 'Pasang Proteksi',

    options(t) {
      const open = kit.check('Minta password untuk membuka dokumen', true);
      const pass = kit.password({ label: 'Password buka' });
      const again = kit.password({ label: 'Ulangi password buka' });
      const meter = el('div.pw-meter');
      const openBox = el('div.tl-sec', {}, pass, meter, again);

      const limit = kit.check('Batasi yang boleh dilakukan pembaca', false);
      const owner = kit.password({ label: 'Password izin', hint: 'Dipakai untuk mengubah batasan ini nanti. Harus berbeda dari password buka.' });
      const print = kit.select({ label: 'Cetak', options: [['none', 'Tidak boleh'], ['low', 'Resolusi rendah saja'], ['high', 'Boleh']], value: 'none' });
      const allow = {
        copy: kit.check('Salin teks dan gambar'),
        edit: kit.check('Ubah isi dokumen'),
        annotate: kit.check('Tambah komentar'),
        fillForms: kit.check('Isi formulir dan tanda tangan'),
        assemble: kit.check('Susun, putar, dan hapus halaman'),
        accessibility: kit.check('Baca dengan pembaca layar', true),
      };
      const limitBox = el('div.tl-sec', {}, owner, print, el('div.field', {}, el('span.tl-label', {}, 'Yang tetap boleh'), el('div.tl-checks', {}, Object.values(allow))));

      const encryption = kit.select({
        label: 'Enkripsi',
        options: [['aes-256', 'AES-256 (disarankan)'], ['aes-128', 'AES-128, untuk Acrobat 7 sampai 9'], ['rc4-128', 'RC4-128, lama dan mudah dibobol']],
      });
      t.form = { open, pass, again, meter, openBox, limit, owner, print, allow, limitBox, encryption };
      return [kit.section('Password buka', open, openBox), kit.section('Batasan izin', limit, limitBox), kit.more('Opsi lanjutan', encryption)];
    },

    sync({ form }) {
      form.openBox.hidden = !form.open.value;
      form.limitBox.hidden = !form.limit.value;
      const [text, level] = strength(form.pass.value);
      form.meter.textContent = text;
      form.meter.className = `pw-meter ${level}`;
    },

    problem({ form }) {
      const { open, pass, again, limit, owner } = form;
      if (!open.value && !limit.value) return 'Nyalakan password buka atau batasan izin.';
      if (open.value && !pass.value) return 'Isi password buka.';
      if (open.value && pass.value !== again.value) return again.value ? 'Kedua password buka belum sama.' : 'Ulangi password buka.';
      if (limit.value && !owner.value) return 'Isi password izin.';
      if (limit.value && open.value && owner.value === pass.value) return 'Password izin harus berbeda dari password buka.';
      return '';
    },

    note: () => 'Simpan password di tempat aman. Dokumen tidak bisa dibuka tanpa password itu.',

    async run(t) {
      const { open, pass, limit, owner, print, allow, encryption } = t.form;
      const outputPath = await t.saveAs('_terkunci');
      if (!outputPath) return null;
      const userPassword = open.value ? pass.value : '';
      const res = await t.job('protectPdf', {
        filePath: t.source.filePath,
        openPassword: t.doc.password,
        userPassword,
        ownerPassword: limit.value ? owner.value : '',
        encryption: encryption.value,
        permissions: limit.value ? { print: print.value, ...Object.fromEntries(Object.entries(allow).map(([key, box]) => [key, box.value])) } : {},
        outputPath,
      });
      return res.ok ? { ...res, openPassword: userPassword } : res;
    },

    describe: (t, res) => (res.needsOpenPassword ? 'Sudah diuji: hanya terbuka dengan password itu' : 'Sudah diuji: batasan izin terpasang'),

    cleared: ({ form }) => [form.pass, form.again, form.owner].forEach((f) => (f.value = '')),
  });
})();

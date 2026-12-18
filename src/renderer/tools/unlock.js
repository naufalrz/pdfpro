// Buka kunci: lepas password dan batasan izin dari satu atau banyak file.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { kit } = S;
  const { stem } = S.ui;

  const LIMITS = [['print', 'cetak'], ['copy', 'salin'], ['modify', 'ubah'], ['annotate', 'komentar'], ['form', 'isi formulir']];
  const limitsOf = ({ permissions: p }) => LIMITS.filter(([key]) => p[key] === false).map(([, name]) => name);
  const isLocked = (item) => item.info?.encrypted;

  S.tool('unlock', {
    kind: 'multi',
    startTitle: 'Pilih PDF yang akan dibuka kuncinya',
    files: { accept: ['pdf'], reorder: false, unique: true },

    options(t) {
      const shared = kit.password({ label: 'Password untuk semua file', hint: 'Dicoba ke semua file yang masih terkunci. File dengan password berbeda bisa diisi di barisnya.' });
      const attempt = () => {
        if (shared.value) t.files.tryPassword(shared.value);
      };
      shared.input.addEventListener('keydown', (e) => e.key === 'Enter' && attempt());
      const attemptButton = kit.button('Coba Password Ini', 'unlock', attempt);
      const output = kit.output({ zipName: () => 'pdf-terbuka.zip' });
      const suffix = kit.text({ label: 'Akhiran nama file', value: '_unlocked', maxLength: 60, hint: 'File asli tidak pernah diubah.' });
      t.form = { shared, attemptButton, output, suffix };
      return [
        kit.section('Password', shared, attemptButton),
        kit.section('Hasil', output, suffix),
        kit.hint('Password yang lupa tidak bisa ditebak oleh aplikasi ini. File yang hanya dibatasi izinnya bisa dibuka tanpa password.'),
      ];
    },

    sync({ form, files }) {
      form.attemptButton.disabled = !form.shared.value || !files.items.some((i) => i.state === 'locked');
    },

    fileDetail(t, item) {
      if (!item.info) return '';
      if (!isLocked(item)) return 'Tidak terkunci';
      const limits = limitsOf(item.info);
      return limits.length ? `Dibatasi: ${limits.join(', ')}` : 'Terenkripsi';
    },

    runLabel: 'Buka Kunci',
    problem: ({ files }) => (files.ready.some(isLocked) ? '' : 'Semua file di daftar sudah tidak terkunci.'),
    note({ files }) {
      const skipped = files.ready.filter((i) => !isLocked(i)).length;
      return skipped ? `${skipped} file sudah tidak terkunci dan dilewati` : '';
    },

    async run(t) {
      const target = await t.form.output.resolve();
      if (!target) return null;
      const items = t.files.items.filter(isLocked);
      for (const item of t.files.items) t.files.setResult(item, null);
      const res = await t.job('unlockBatch', { items: items.map(({ id, filePath, password }) => ({ id, filePath, password })), suffix: t.form.suffix.value, ...target });
      for (const r of res.results || []) {
        const item = t.files.items.find((i) => i.id === r.id);
        if (item) t.files.setResult(item, r.ok ? { ok: true, text: `Terbuka: ${r.outputFileName}`, outputPath: target.zipPath ? null : r.outputPath } : { ok: false, text: r.error });
      }
      if (!res.ok) return res;
      const only = res.results.length === 1 ? res.results[0] : null;
      const failed = res.failed ? [`${res.failed} file gagal. Alasannya ada di baris file itu.`] : [];
      return {
        ok: true,
        title: res.failed ? `${res.succeeded} dari ${res.results.length} file terbuka` : res.results.length === 1 ? null : `${res.succeeded} file terbuka`,
        outputPath: res.zipPath || only?.outputPath || null,
        outputSize: res.zipPath ? res.zipSize : only?.outputSize,
        outputDir: target.outputDir || items[0].folder,
        openPassword: '',
        warnings: [...failed, ...res.results.flatMap((r) => (r.warnings || []).map((w) => `${stem(r.filePath)}: ${w}`))],
      };
    },
    describe: (t, res) => (res.title ? '' : 'Password dan batasannya sudah dilepas'),
  });
})();

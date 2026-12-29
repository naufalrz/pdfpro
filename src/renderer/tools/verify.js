// Periksa dokumen: kunci, izin, tanda tangan, dan apakah semua halamannya masih utuh.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit } = S;
  const { el, icon, rangeText } = S.ui;

  const PERMISSIONS = [['print', 'Mencetak'], ['printHighQuality', 'Mencetak mutu tinggi'], ['copy', 'Menyalin teks dan gambar'], ['edit', 'Mengubah isi'], ['annotate', 'Menambah komentar'], ['fillForms', 'Mengisi formulir'], ['assemble', 'Menyusun halaman'], ['accessibility', 'Pembaca layar']];
  const card = (state, title, text, ...more) => el(`section.vf.${state}`, {}, icon({ good: 'check', warn: 'warning', bad: 'close', wait: 'refresh' }[state], 18), el('div', {}, el('h3', {}, title), text ? el('p', {}, text) : null, more));

  function verdict(r) {
    if (r.needsUserPassword && !r.authenticatedWithTestPassword) return ['bad', 'Terkunci password', 'Isi dokumen tidak bisa dibaca sebelum password-nya dimasukkan.'];
    if (r.needsUserPassword) return ['warn', 'Password benar', 'Dokumen ini hanya terbuka dengan password itu.'];
    if (r.isEncrypted) return ['warn', 'Terbuka, tetapi dibatasi', 'Siapa pun bisa membacanya, hanya sebagian tindakan yang dibatasi pembuatnya.'];
    return ['good', 'Bebas dari password dan batasan', 'Bisa dibuka, dicetak, disalin, dan diubah siapa saja.'];
  }

  /** Kesimpulan dan warnanya sama dengan yang tampil di panel Tanda Tangan. */
  const SIGNED = { valid: 'Tanda tangan digital sah', 'valid-untrusted': 'Tanda tangan digital utuh, identitasnya belum terpercaya', 'valid-changed': 'Tanda tangan digital sah, ada perubahan sesudahnya', invalid: 'Tanda tangan digital tidak sah' };
  function signatureCard(res) {
    if (!res.ok) return card('warn', 'Tanda tangan digital belum bisa diperiksa', res.error);
    if (!res.signatures.length) return res.detachedSignatures ? card('warn', 'Ada sisa tanda tangan digital', res.statusText) : card('good', 'Tanpa tanda tangan digital', '');
    const notes = (res.warnings || []).map((w) => el('p.tl-warn', {}, icon('warning', 14), w));
    return card(S.signatureTone(res), SIGNED[res.status] || 'Tanda tangan digital tidak bisa diperiksa', res.statusText, ...notes, el('button.btn.btn-sm', { type: 'button', onclick: () => S.reader.open(res.filePath).then(() => S.reader.openPanel('signatures')) }, 'Lihat Rinciannya'));
  }

  S.tool('verify', {
    startTitle: 'Pilih PDF yang akan diperiksa',
    viewer: false,
    changes: false,

    async read(t, filePath, password) {
      const report = await api.verifyPdf(filePath, password);
      const { fileName, fileSize, pageCount } = report;
      return report.code === 'NOT_FOUND' ? report : { ok: true, filePath, fileName, fileSize, pageCount, pages: [], report };
    },

    stage(t) {
      t.sheet = el('div.vf-sheet');
      return t.sheet;
    },

    options(t) {
      const password = kit.password({ label: 'Uji password', hint: 'Periksa apakah password ini membuka dokumen.' });
      const attempt = kit.button('Uji', 'unlock', () => t.open(t.doc.filePath, { password: password.value, force: true }));
      password.input.addEventListener('keydown', (e) => e.key === 'Enter' && password.value && attempt.click());
      const go = (label, iconName, view, options) => kit.button(label, iconName, () => t.handOver(view, options));
      const actions = {
        unlock: kit.button('Buka Kunci', 'unlock', async () => {
          const { tool } = S.tools.unlock;
          tool.build();
          S.switchView('unlock');
          await tool.take([t.doc.filePath], { password: t.doc.password });
        }),
        protect: go('Pasang Proteksi', 'lock', 'protect'),
        read: kit.button('Baca Dokumen', 'book', () => S.reader.open(t.doc.filePath, { password: t.doc.password })),
        hidden: go('Cari Data Tersembunyi', 'eyeOff', 'metadata', { mode: 'hidden' }),
      };
      t.form = { password, attempt, actions, test: kit.section('Password', password, attempt), next: kit.section('Langkah berikutnya', el('div.tl-sec', {}, Object.values(actions))) };
      return [t.form.test, t.form.next];
    },

    async opened(t) {
      const { doc, sheet, form } = t;
      const r = doc.report;
      const locked = r.needsUserPassword && !r.authenticatedWithTestPassword;
      form.test.hidden = !r.needsUserPassword;
      form.next.hidden = !r.ok;
      form.actions.unlock.hidden = !r.isEncrypted;
      form.actions.protect.hidden = r.isEncrypted;
      form.actions.hidden.hidden = locked;
      if (!r.ok) {
        sheet.replaceChildren(r.code === 'OUT_OF_MEMORY' ? card('warn', 'File ini belum bisa diperiksa', r.error) : card('bad', 'File ini rusak atau bukan PDF', r.error));
        return;
      }
      const [state, title, text] = verdict(r);
      const wrong = locked && doc.password;
      const pages = el('div', {}, locked ? card('wait', 'Halaman belum bisa diperiksa', 'Masukkan password dulu.') : card('wait', `Memeriksa ${r.pageCount} halaman`, ''));
      const signatures = el('div', {}, locked ? '' : card('wait', 'Memeriksa tanda tangan digital', ''));
      sheet.replaceChildren(
        el(`div.vf-head.${state}`, {}, r.previewDataUrl ? el('img', { src: r.previewDataUrl, alt: 'Halaman pertama' }) : el('div.vf-blank', {}, icon('lock', 26)), el('div', {}, el('h2', {}, title), el('p', {}, wrong ? 'Password yang diuji salah.' : text))),
        card(r.repaired ? 'warn' : 'good', r.repaired ? 'Struktur file rusak, tetapi bisa diperbaiki' : 'Struktur file utuh', r.repaired ? 'Aplikasi lain mungkin menolak membukanya. Simpan ulang dari Pembaca PDF untuk memperbaikinya.' : `PDF versi ${r.pdfVersion || 'tidak diketahui'}`),
        card(r.isEncrypted ? 'warn' : 'good', r.isEncrypted ? `Terenkripsi: ${r.encryptionMethod}` : 'Tidak dienkripsi', r.needsUserPassword ? 'Membutuhkan password untuk dibuka.' : 'Terbuka tanpa password.'),
        locked
          ? ''
          : card(
              r.isEncrypted && PERMISSIONS.some(([key]) => r.permissions[key] === false) ? 'warn' : 'good',
              r.isEncrypted && PERMISSIONS.some(([key]) => r.permissions[key] === false) ? 'Sebagian tindakan dibatasi' : 'Semua tindakan diizinkan',
              '',
              el('ul.props-perms', {}, PERMISSIONS.filter(([key]) => key in r.permissions).map(([key, label]) => el(`li${r.permissions[key] ? '' : '.off'}`, {}, icon(r.permissions[key] ? 'check' : 'close', 14), label)))
            ),
        pages,
        signatures
      );
      if (locked) return;

      const [signed, thumbs] = [S.verifySignatures(doc), api.getPageThumbnails({ filePath: doc.filePath, password: doc.password, thumbMaxEdge: 48 })];
      signed.then((res) => t.doc === doc && signatures.replaceChildren(signatureCard({ ...res, filePath: doc.filePath })));
      const res = await thumbs;
      if (t.doc !== doc) return;
      const broken = res.ok ? res.pages.filter((p) => p.error).map((p) => p.pageIndex) : [];
      pages.replaceChildren(
        !res.ok ? card('bad', 'Halaman gagal diperiksa', res.error) : broken.length ? card('bad', `${broken.length} dari ${res.pageCount} halaman rusak`, `Halaman ${rangeText(broken)} tidak bisa ditampilkan.`) : card('good', `Semua ${res.pageCount} halaman bisa ditampilkan`, '')
      );
    },

    runLabel: () => '',
  });
})();

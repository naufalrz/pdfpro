// ============================================================================
// Baca Kode QR: di satu halaman atau di area yang ditandai. Isi kode hanya ditampilkan sebagai teks; tidak ada alamat
// yang dibuka, diperiksa, atau dimuat lebih dulu sebelum pengguna memintanya sendiri.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { showToast } = S;
  const { el, icon, dialog } = S.ui;

  let latest = null; // id pencarian yang sedang berjalan

  /** @param {object} [options] { pageIndex, area: { pageIndex, xNorm, yNorm, wNorm, hNorm } }; tanpa keduanya: halaman yang tampil */
  R.readCodes = async (tab = R.current(), { area = null, pageIndex = area?.pageIndex ?? tab?.view.current } = {}) => {
    if (!tab) return;
    if (latest) api.cancelJob(latest); // yang diminta terakhir yang berlaku, misalnya di halaman atau dokumen lain
    const work = R.call(tab, 'readPageCodes', { pageIndex, area });
    const mine = (latest = api.lastJobId());
    const res = await work;
    if (latest !== mine) return;
    latest = null;
    if (res.cancelled || R.current() !== tab || !R.isVisible()) return; // pengguna sudah pindah ke dokumen atau alat lain
    if (!res.ok) {
      showToast(res.error, 'error');
      return;
    }
    const answer = await (res.codes.length ? showCodes(tab, res) : showNothing(pageIndex, area));
    if (answer === 'area') R.setTool('qr');
    else if (answer === 'check') S.openTool('digisign', { mode: 'check' });
  };

  const marquee = R.areaTool({
    onArea(tab, picked) {
      R.setTool('select');
      R.readCodes(tab, { area: picked });
    },
    onClick: () => showToast('Seret kotak mengelilingi kodenya, sedikit lebih besar dari kodenya.', 'info'),
  });
  R.tools.qr = {
    ...marquee,
    on: () => R.hint('Seret kotak mengelilingi kodenya. Esc untuk batal.'),
    off() {
      marquee.off();
      R.hint('');
    },
  };

  R.contextItems.push((tab, at) => (at ? [{ label: 'Baca Kode QR di Halaman Ini', icon: 'qr', action: () => R.readCodes(tab, { pageIndex: at.page }) }] : []));

  const showNothing = (pageIndex, picked) =>
    dialog({
      title: 'Kode QR tidak ditemukan',
      width: 460,
      body: [
        el('p.dlg-text', {}, picked ? 'Tidak ada kode yang terbaca di area itu. Tandai lagi seluruh kodenya, termasuk tepi putih di sekelilingnya.' : `Tidak ada kode yang terbaca di halaman ${pageIndex + 1}. Bila kodenya terlihat, tandai areanya supaya diperiksa lebih teliti.`),
        el('p.dlg-text.dlg-small', {}, 'Kode yang buram, terpotong, atau tertutup cap mungkin memang tidak bisa dibaca lagi. Pindai ulang lembar aslinya dengan resolusi yang lebih tinggi bila ada.'),
      ],
      actions: [{ label: 'Tandai Area', value: 'area' }, { label: 'Tutup', value: null }],
    });

  const ACROSS = ['kiri', 'tengah', 'kanan'];
  const DOWN = ['atas', 'tengah', 'bawah'];
  /** "kanan bawah", menurut tampilan yang sedang dilihat pengguna, juga bila halamannya diputar. */
  function whereIs(tab, { x, y }) {
    const seen = tab.view.turnPoint(x, y);
    const [across, down] = [seen.x, seen.y].map((v) => Math.min(2, Math.max(0, Math.floor(v * 3))));
    return across === 1 && down === 1 ? 'tengah' : `${ACROSS[across]} ${DOWN[down]}`;
  }

  function showCodes(tab, { codes, pageIndex }) {
    const isLink = codes.some((code) => code.link);
    return dialog({
      title: codes.length > 1 ? `${codes.length} kode di halaman ${pageIndex + 1}` : `Isi kode di halaman ${pageIndex + 1}`,
      width: 600,
      body: [
        // Paling atas, supaya terbaca tanpa menggulir juga bila kodenya banyak.
        el(
          'div.qc-notice',
          {},
          icon('info'),
          el(
            'p',
            {},
            isLink ? 'Kode QR hanya mengantar ke sebuah alamat dan bisa dibuat siapa pun, jadi kode ini tidak membuktikan surat ini asli. Pastikan situsnya milik lembaga yang Anda kenal sebelum membukanya.' : 'Kode seperti ini bisa dibuat siapa pun, jadi isinya tidak membuktikan dokumen ini asli.',
            ' Dokumen dengan tanda tangan digital bisa diperiksa lewat Periksa Keaslian.'
          )
        ),
        codes.map((code) => codeCard(tab, code, codes.length > 1)),
      ],
      actions: [{ label: 'Tandai Area', value: 'area' }, { label: 'Periksa Keaslian', value: 'check' }, { label: 'Tutup', value: null }],
    });
  }

  function codeCard(tab, code, isOneOfMany) {
    const { link } = code;
    const places = isOneOfMany || code.places.length > 1 ? [...new Set(code.places.map((place) => whereIs(tab, place)))].join(', ') : '';
    const canCopy = tab.info.permissions.copy;
    const copy = async () => {
      if (!canCopy) {
        showToast('Pembuat dokumen ini melarang penyalinan.', 'warning');
        return;
      }
      await api.copyText(code.text);
      showToast(code.parts.some((part) => part.code) ? 'Isi kode disalin, termasuk karakter yang tidak terlihat.' : 'Isi kode disalin.', 'success');
    };
    const open = async () => {
      const res = await api.openLink(link.url);
      if (!res.ok && !res.cancelled) showToast(res.error, 'error');
    };
    const site = (label, host) => el('div.qc-site', {}, el('span', {}, label), el('bdi', { dir: 'ltr' }, host));
    return el(
      'section.qc',
      {},
      el('h3', {}, [code.name, code.kind, places].filter(Boolean).join(' · ')),
      code.warnings.map((text) => el('p.qc-warning', {}, icon('warning', 15), el('span', {}, text))),
      link && site('Situs', link.host),
      link?.asciiHost && site('Dengan huruf A sampai Z', link.asciiHost),
      // Alamat selalu ditulis dari kiri ke kanan, supaya huruf Arab atau Ibrani di dalamnya tidak mengacak urutannya.
      el(`div.qc-text${link ? '.address' : ''}${canCopy ? '.selectable' : ''}`, {}, code.parts.map((part) => (part.code ? el('span.qc-hidden', { title: part.name }, part.code) : part.text))),
      el('div.qc-actions', {}, el('button.btn.btn-sm', { type: 'button', onclick: copy }, icon('copy', 14), 'Salin'), link?.url ? el('button.btn.btn-sm', { type: 'button', onclick: open }, icon('globe', 14), 'Buka Alamat') : null)
    );
  }
})();

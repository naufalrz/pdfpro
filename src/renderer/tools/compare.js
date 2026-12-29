// Bandingkan dua versi dokumen: berdampingan, gulirannya seiring, dan setiap perbedaan bisa didatangi.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { kit, showToast } = S;
  const { el, icon, iconButton, segments, baseName, stem, dialog } = S.ui;

  const SHOWN = 600; // baris perbedaan yang digambar di daftar
  const KINDS = { added: 'ditambah', removed: 'dihapus', replaced: 'diganti', visual: 'tampilan', comment: 'komentar' };
  const PAGE_NOTES = { added: 'Halaman baru', removed: 'Halaman dihapus', moved: 'Halaman dipindah' };
  const short = (text, n = 90) => (text && text.length > n ? `${text.slice(0, n)}…` : text || '');

  // ---------------------------------------------------------------------------
  // Satu sisi: file, sesi, dan tampilannya
  // ---------------------------------------------------------------------------
  class Side {
    constructor(t, key, title) {
      Object.assign(this, { t, key, title, filePath: null, password: '', info: null });
      this.view = new S.DocView({ render: (request) => this.call('sessionRender', request), retry: (pageIndex) => api.retryPage({ filePath: this.filePath, pageIndex }) });
      this.view.zoomMode = 'width';
      this.marks = new S.PageMarks(this.view, { onPick: (mark) => focusChange(t, mark.change) });
      this.name = el('strong');
      this.pages = el('span');
      this.pickButton = kit.button('Pilih PDF', 'file', () => this.pick());
      this.drop = el('div.cf-empty', {}, icon('file', 24), el('p', {}, `Pilih ${title.toLowerCase()}, atau seret ke sini.`), kit.button('Pilih PDF', null, () => this.pick()));
      this.root = el('div.cf-side', { dataset: { side: key } }, el('div.cf-head', {}, el('div', {}, el('small', {}, title), this.name), this.pages, this.pickButton), el('div.cf-view', {}, this.view.root, this.drop));
      // Satu file yang dijatuhkan di sebuah sisi mengisi sisi itu, bukan sisi yang masih kosong.
      this.root.addEventListener('drop', (e) => {
        const paths = [...e.dataTransfer.files].map((f) => api.getPathForFile(f)).filter((p) => S.kindOf(p) === 'pdf');
        if (paths.length !== 1) return;
        e.preventDefault();
        e.stopPropagation();
        t.panel.classList.remove('dropping');
        this.open(paths[0]);
      });
    }

    async pick() {
      const filePath = await api.pickSinglePdf();
      if (filePath) await this.open(filePath);
    }

    async open(filePath, password = '') {
      const info = await api.sessionOpen({ filePath, password });
      if (info.code === 'PASSWORD_REQUIRED' || info.code === 'PASSWORD_WRONG') {
        const next = await askPassword(filePath, Boolean(password));
        return next ? this.open(filePath, next) : false;
      }
      if (!info.ok) {
        showToast(info.error, 'error');
        return false;
      }
      this.close();
      Object.assign(this, { filePath, password, info, sessionId: info.sessionId });
      this.name.textContent = info.fileName;
      this.name.title = filePath;
      this.pages.textContent = `${info.pageCount} halaman`;
      this.drop.hidden = true;
      this.view.setPages(info.pages, { fresh: true });
      if (this.t.visible) this.view.activate();
      setResult(this.t, null);
      return true;
    }

    close() {
      if (this.sessionId) api.sessionClose({ sessionId: this.sessionId });
      Object.assign(this, { filePath: null, password: '', info: null, sessionId: null });
      this.marks.set([]);
      this.view.setPages([]);
      this.name.textContent = this.pages.textContent = '';
      this.drop.hidden = false;
    }

    /** Dokumen besar dibaca langsung dari filenya. Bila file itu diganti program lain, penanda perbedaannya tidak cocok lagi. */
    async reopen() {
      const { filePath, password } = this;
      this.reopening ||= this.open(filePath, password)
        .then((done) => done && showToast(`"${baseName(filePath)}" diubah program lain, jadi dibuka ulang. Bandingkan lagi.`, 'warning'))
        .finally(() => (this.reopening = null));
      await this.reopening;
      return { ok: false, cancelled: true };
    }

    /** Sesi bisa hilang bila mesin pembaca dimulai ulang; buka lagi lalu ulangi. */
    async call(fn, payload) {
      if (!this.sessionId) return { ok: false, cancelled: true };
      const res = await api[fn]({ ...payload, sessionId: this.sessionId });
      if (res?.code !== 'SESSION_LOST' && res?.code !== 'ENGINE_STOPPED') return res;
      if (res.reason === 'changed' || this.reopening) return this.reopen();
      const info = await api.sessionOpen({ filePath: this.filePath, password: this.password });
      if (!info.ok) return info;
      this.sessionId = info.sessionId;
      return api[fn]({ ...payload, sessionId: this.sessionId });
    }
  }

  async function askPassword(filePath, wrong) {
    const password = kit.password({ label: 'Password' });
    const ok = await dialog({
      title: `${baseName(filePath)} dilindungi password`,
      width: 400,
      body: [password, wrong ? el('p.field-error', { role: 'alert' }, 'Password salah. Periksa huruf besar dan kecilnya.') : null],
      actions: [{ label: 'Batal', value: false }, { label: 'Buka', value: true, primary: true }],
    });
    return ok ? password.value : null;
  }

  // ---------------------------------------------------------------------------
  // Gulir dan perbesaran seiring
  // ---------------------------------------------------------------------------
  function linkViews(t) {
    const { a, b } = t;
    let leader = a;
    const lead = (side) => () => (leader = side);
    for (const side of [a, b]) {
      const other = side === a ? b : a;
      for (const event of ['wheel', 'pointerdown', 'touchstart', 'keydown']) side.view.root.addEventListener(event, lead(side), { capture: true, passive: true });
      const follow = () => {
        if (leader !== side || !t.linked || !a.info || !b.info) return;
        const at = side.view.position();
        const page = counterpart(t, side.key, at.page);
        if (page === null) return;
        const pos = other.view.position();
        if (pos.page !== page || Math.abs(pos.y - at.y) > 0.002) other.view.scrollToAnchor({ page, x: at.x, y: at.y, cx: 0, cy: 0 });
      };
      side.view.on('scroll', follow);
      side.view.on('zoom', () => {
        t.syncZoom();
        if (leader !== side || !t.linked || !other.info) return;
        if (side.view.zoomMode === 'custom') {
          if (Math.abs(other.view.shownZoom - side.view.shownZoom) > 1e-3) other.view.setZoom(side.view.shownZoom);
        } else if (other.view.zoomMode !== side.view.zoomMode) other.view.setZoomMode(side.view.zoomMode);
      });
    }
    t.lead = (side) => (leader = side);
  }

  /** Halaman pasangan di sisi lain. Halaman tanpa pasangan mengikuti pasangan terdekat sebelumnya. */
  function counterpart(t, from, page) {
    const other = from === 'a' ? t.b : t.a;
    if (!t.result) return Math.min(page, other.info.pageCount - 1);
    const [mine, theirs] = from === 'a' ? ['indexA', 'indexB'] : ['indexB', 'indexA'];
    const pairs = t.result.pairs.filter((p) => p[mine] !== null && p[theirs] !== null);
    const exact = pairs.find((p) => p[mine] === page);
    if (exact) return exact[theirs];
    return pairs.filter((p) => p[mine] < page).sort((x, y) => y[mine] - x[mine])[0]?.[theirs] ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Hasil
  // ---------------------------------------------------------------------------
  /** Setiap perbedaan menjadi satu entri datar, sesuai urutan baca. */
  function flatten(pairs) {
    const out = [];
    for (const pair of pairs) {
      if (PAGE_NOTES[pair.status]) out.push({ kind: pair.status === 'moved' ? 'moved' : pair.status, page: true, pair, rectsA: [], rectsB: [] });
      for (const change of pair.changes || []) out.push({ ...change, pair });
    }
    return out;
  }

  function setResult(t, result) {
    t.result = result;
    t.changes = result ? flatten(result.pairs) : [];
    t.focused = null;
    for (const [side, rects, index] of [[t.a, 'rectsA', 'indexA'], [t.b, 'rectsB', 'indexB']]) {
      side.marks.set(
        t.changes
          .filter((c) => c[rects]?.length)
          .map((change) => {
            const mark = { pageIndex: change.pair[index], rects: change[rects], kind: change.kind, title: describeChange(change), change };
            change[rects === 'rectsA' ? 'markA' : 'markB'] = mark;
            return mark;
          })
      );
    }
    renderList(t);
    t.sync();
  }

  /** Perubahan tampilan punya keterangan sendiri, misalnya ukuran halaman sebelum dan sesudahnya. */
  const visualText = (c) => (c.note || 'Gambar atau garis berubah') + (c.textA && c.textB ? `: ${c.textA} menjadi ${c.textB}` : '');
  const wordText = (c) => (c.textA && c.textB ? `"${short(c.textA, 40)}" menjadi "${short(c.textB, 40)}"` : `${c.textB ? 'Ditambah' : 'Dihapus'}: "${short(c.textB || c.textA, 60)}"`);
  const describeChange = (c) => (c.page ? PAGE_NOTES[c.pair.status] : c.kind === 'visual' ? visualText(c) : c.kind === 'comment' ? `Komentar. ${wordText(c)}` : wordText(c));

  const pageLabel = ({ indexA, indexB, status }) =>
    status === 'added' ? `Halaman ${indexB + 1} (baru)` : status === 'removed' ? `Halaman ${indexA + 1} (lama)` : indexA === indexB ? `Halaman ${indexA + 1}` : `Halaman ${indexA + 1} lama, ${indexB + 1} baru`;

  const FILTERS = { all: () => true, text: (c) => !c.page && c.kind !== 'visual', visual: (c) => c.kind === 'visual', pages: (c) => Boolean(c.page) };
  const listed = (t) => t.changes.filter(FILTERS[t.filter.value]);

  function sameText({ form }) {
    const [visual, comments] = [form.visual.value, form.comments.value];
    if (visual && comments) return 'Kedua dokumen sama. Tidak ada perbedaan teks, gambar, komentar, atau halaman.';
    const skipped = comments ? 'Gambar dan garis' : visual ? 'Komentar' : 'Gambar, garis, dan komentar';
    return `Teks${visual ? ', gambar,' : ''} dan susunan halamannya sama. ${skipped} tidak ikut dibandingkan.`;
  }

  function renderList(t) {
    const { found, result, filter } = t;
    filter.hidden = !result || !t.changes.length;
    if (!result) {
      found.replaceChildren();
      return;
    }
    const s = result.summary;
    const total = t.changes.length;
    const summary = result.identical || !total
      ? el('div.cf-sum.same', {}, icon('check', 16), el('span', {}, sameText(t)))
      : el(
          'div.cf-sum',
          {},
          el('strong', {}, `${total.toLocaleString('id-ID')} perbedaan`),
          el('span', {}, [s.textChanges ? `${s.textChanges} di teks` : '', s.visualChanges ? `${s.visualChanges} di tampilan` : '', s.commentChanges ? `${s.commentChanges} di komentar` : '', s.added ? `${s.added} halaman baru` : '', s.removed ? `${s.removed} halaman dihapus` : '', s.moved ? `${s.moved} halaman dipindah` : ''].filter(Boolean).join(', '))
        );
    const rows = [];
    let pair = null;
    for (const change of listed(t).slice(0, SHOWN)) {
      if (change.pair !== pair) {
        pair = change.pair;
        rows.push(el('div.cf-page', {}, pageLabel(pair)));
      }
      change.node = el(
        `button.cf-row.${change.kind}`,
        { type: 'button', onclick: () => focusChange(t, change) },
        el('span.cf-kind', {}, change.page ? '' : KINDS[change.kind]),
        change.page
          ? el('span', {}, PAGE_NOTES[pair.status])
          : change.kind === 'visual'
            ? el('span', {}, visualText(change))
            : el('span', {}, change.textA ? el('del', {}, short(change.textA)) : null, change.textA && change.textB ? ' ' : null, change.textB ? el('ins', {}, short(change.textB)) : null)
      );
      rows.push(change.node);
    }
    const more = listed(t).length - SHOWN;
    found.replaceChildren(summary, ...(rows.length ? [el('div.cf-list', {}, rows)] : []), ...(more > 0 ? [kit.hint(`${SHOWN} perbedaan pertama ditampilkan di daftar. ${more} lainnya tetap ditandai di halaman dan ada di laporan.`)] : []), ...(result.warnings || []).map((w) => el('p.tl-warn', {}, icon('warning', 14), el('span', {}, w))));
  }

  function focusChange(t, change) {
    if (!change) return;
    t.focused?.node?.classList.remove('now');
    t.focused = change;
    change.node?.classList.add('now');
    change.node?.scrollIntoView({ block: 'nearest' });
    const { indexA, indexB } = change.pair;
    // Sisi yang punya tandanya menentukan letaknya; sisi lain mengikuti ke tempat yang sepadan.
    const [main, other] = change.markB ? [t.b, t.a] : change.markA ? [t.a, t.b] : indexB !== null ? [t.b, t.a] : [t.a, t.b];
    t.lead(main);
    const go = (side, mark, index) => (mark ? side.marks.show(mark) : (side.marks.show(null), index !== null && side.view.goTo(index)));
    go(main, main === t.b ? change.markB : change.markA, main === t.b ? indexB : indexA);
    const mark = other === t.b ? change.markB : change.markA;
    if (mark) other.marks.show(mark);
    else {
      other.marks.show(null);
      const at = main.view.position();
      const page = counterpart(t, main.key, at.page);
      if (other.info && page !== null) other.view.scrollToAnchor({ page, x: at.x, y: at.y, cx: 0, cy: 0 });
    }
    t.syncNav();
  }

  function step(t, direction) {
    const list = listed(t);
    if (!list.length) return;
    const at = list.indexOf(t.focused);
    focusChange(t, list[at < 0 ? (direction > 0 ? 0 : list.length - 1) : (at + direction + list.length) % list.length]);
  }

  const request = (t) => ({
    filePathA: t.a.filePath,
    passwordA: t.a.password,
    filePathB: t.b.filePath,
    passwordB: t.b.password,
    options: { ignoreCase: t.form.ignoreCase.value, ignoreWhitespace: true, ignorePunctuation: t.form.ignorePunctuation.value, visual: t.form.visual.value, comments: t.form.comments.value },
  });

  async function exportResult(t, kind) {
    const pdf = kind === 'pdf';
    const path = await t.saveAs('', { ext: pdf ? 'pdf' : 'html', name: `${stem(t.b.filePath)}_perbandingan.${pdf ? 'pdf' : 'html'}`, from: t.b.filePath });
    if (!path) return;
    await t.work(
      async () => {
        const res = await t.job('comparePdfs', { ...request(t), ...(pdf ? { exportAnnotatedPath: path } : { exportReportPath: path }) });
        return res.ok ? { ok: true, outputPath: path, openPassword: pdf ? t.b.password : '' } : res;
      },
      { describe: () => (pdf ? 'Perbedaan ditandai sebagai komentar di dokumen baru' : 'Laporan bisa dibuka di browser dan dicetak') }
    );
  }

  S.tool('compare', {
    kind: 'free',
    takesDocument: true,

    stage(t) {
      t.linked = true;
      t.changes = [];
      t.a = new Side(t, 'a', 'Dokumen lama');
      t.b = new Side(t, 'b', 'Dokumen baru');
      const count = el('span.rd-total');
      const prev = iconButton('up', 'Perbedaan sebelumnya (Shift+F8)', () => step(t, -1));
      const next = iconButton('down', 'Perbedaan berikutnya (F8)', () => step(t, 1));
      const zoom = el('span.rd-zoom');
      const link = iconButton('link', 'Gulir kedua dokumen bersamaan', () => {
        t.linked = !t.linked;
        link.classList.toggle('on', t.linked);
        link.setAttribute('aria-pressed', String(t.linked));
      }, { text: 'Gulir Seiring', 'aria-pressed': 'true' });
      link.classList.add('on');
      const both = (fn) => () => {
        t.lead(t.a);
        fn(t.a.view);
        if (t.linked || !t.a.info) fn(t.b.view);
      };
      t.syncZoom = () => (zoom.textContent = `${Math.round((t.a.info ? t.a : t.b).view.shownZoom * 100)}%`);
      t.syncNav = () => {
        const list = listed(t);
        prev.disabled = next.disabled = !list.length;
        const at = list.indexOf(t.focused);
        count.textContent = list.length ? `${at < 0 ? '' : `${at + 1} dari `}${list.length} perbedaan` : '';
      };
      linkViews(t);
      return [
        el('div.rd-bar.tl-bar', {}, el('div.rd-group', {}, prev, next, count), el('div.rd-group'), el('div.rd-group', {}, link, iconButton('minus', 'Perkecil', both((v) => v.zoomStep(-1))), zoom, iconButton('plus', 'Perbesar', both((v) => v.zoomStep(1))), iconButton('fitWidth', 'Muat lebar', both((v) => v.setZoomMode('width'))), iconButton('fitPage', 'Muat halaman', both((v) => v.setZoomMode('page'))))),
        el('div.cf-stage', {}, t.a.root, t.b.root),
      ];
    },

    setup(t) {
      t.panel.addEventListener('keydown', (e) => {
        if (e.key !== 'F8') return;
        e.preventDefault();
        step(t, e.shiftKey ? -1 : 1);
      });
    },

    options(t) {
      const swap = kit.button('Tukar Lama dan Baru', 'refresh', async () => {
        const [a, b] = [t.a, t.b].map(({ filePath, password }) => ({ filePath, password }));
        t.a.close();
        t.b.close();
        if (b.filePath) await t.a.open(b.filePath, b.password);
        if (a.filePath) await t.b.open(a.filePath, a.password);
      });
      const ignoreCase = kit.check('Abaikan beda huruf besar dan kecil');
      const ignorePunctuation = kit.check('Abaikan beda tanda baca');
      const visual = kit.check('Bandingkan juga gambar dan garis', true);
      const comments = kit.check('Bandingkan juga komentar', true);
      t.form = { swap, ignoreCase, ignorePunctuation, visual, comments };
      for (const control of [ignoreCase, ignorePunctuation, visual, comments]) control.addEventListener('change', () => t.result && setResult(t, null));
      t.filter = segments('Tampilkan', [['all', 'Semua'], ['text', 'Teks'], ['visual', 'Gambar'], ['pages', 'Halaman']], 'all', () => {
        renderList(t);
        t.syncNav();
      });
      t.filter.hidden = true;
      t.found = el('div.tl-sec');
      return [kit.section('Yang dibandingkan', el('div.tl-checks', {}, visual, comments, ignoreCase, ignorePunctuation), swap), kit.section('', t.filter, t.found)];
    },

    actions(t) {
      t.exports = [kit.button('Simpan Laporan', 'save', () => exportResult(t, 'html')), kit.button('Simpan PDF Bertanda', 'comment', () => exportResult(t, 'pdf'))];
      return t.exports;
    },

    /** Dua file sekaligus: lama lalu baru. Satu file: mengisi sisi yang masih kosong. */
    async take(t, paths, options = {}) {
      const pdfs = paths.filter((p) => S.kindOf(p) === 'pdf');
      if (!pdfs.length) {
        showToast('Pilih file PDF untuk dibandingkan.', 'warning');
        return true;
      }
      if (pdfs.length > 1) {
        await t.a.open(pdfs[0]);
        await t.b.open(pdfs[1]);
      } else {
        const side = options.side || (!t.a.info ? t.a : t.b);
        if (![t.a, t.b].some((s) => s.filePath?.toLowerCase() === pdfs[0].toLowerCase())) await side.open(pdfs[0], options.password || '');
      }
      return true;
    },

    shown(t) {
      for (const side of [t.a, t.b]) if (side.info) side.view.activate();
      // Dokumen yang sedang dibaca paling sering menjadi salah satu yang dibandingkan.
      if (!t.a.info && !t.b.info && R.current() && !t.offered) {
        t.offered = true;
        const { filePath, password } = R.current();
        t.b.open(filePath, password);
      }
    },
    hidden(t) {
      for (const side of [t.a, t.b]) side.view.deactivate();
    },

    sync(t) {
      t.syncNav();
      t.syncZoom();
      for (const button of t.exports || []) button.hidden = !t.result || !t.changes.length;
      t.form.swap.disabled = !t.a.info && !t.b.info;
    },

    runLabel: (t) => (t.result ? 'Bandingkan Ulang' : 'Bandingkan'),
    problem: (t) => (!t.a.info ? 'Pilih dokumen lama.' : !t.b.info ? 'Pilih dokumen baru.' : t.a.filePath === t.b.filePath ? 'Kedua sisi berisi file yang sama.' : ''),
    note: (t) => (t.result ? '' : `${t.a.info.pageCount} halaman dibandingkan dengan ${t.b.info.pageCount} halaman`),

    async run(t) {
      const res = await t.job('comparePdfs', request(t));
      if (!res.ok) return res;
      setResult(t, res);
      if (t.changes.length) focusChange(t, t.changes[0]);
      return { ok: true, silent: true };
    },
  });
})();

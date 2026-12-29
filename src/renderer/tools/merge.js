// Gabungkan PDF, gambar, dan dokumen Office menjadi satu PDF. Urutannya disusun per file, atau per halaman antarfile.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit, showToast, fileUrl } = S;
  const { el, icon, iconButton, dialog, confirm, prompt, segments, parseRange, rangeText, clamp } = S.ui;

  const EDGE = 150;
  const FILE_COLORS = 6;
  const A4 = { width: 595, height: 842 };
  const MAX_UNDO = 100;
  const UNFINISHED = 2; // daftar yang lebih pendek disusun ulang dalam sekejap, jadi tidak perlu ditanyakan sebelum menutup

  const badRange = (item) => Boolean(item.range) && !parseRange(item.range, item.pageCount || 1);

  /** Ditanyakan sebelum file hasil dibuat, karena tanda tangan tidak bisa dikembalikan ke file gabungan. false = kembali ke daftarnya. */
  async function acceptSignatureLoss(items) {
    const names = [...new Set(items.filter((i) => i.info?.hasSignatures).map((i) => i.fileName))];
    return (
      !names.length ||
      dialog({
        title: 'Ada file yang bertanda tangan digital',
        width: 500,
        body: [
          el('ul.dlg-list', {}, names.map((name) => el('li', {}, name))),
          el('p.dlg-text', {}, 'Di file gabungan, tanda tangannya tidak berlaku lagi dan hanya tersisa gambarnya. Ini termasuk e-Meterai, BSrE, dan tanda tangan elektronik lain yang sejenis.'),
          el('p.dlg-text', {}, 'File aslinya tidak diubah. Bila tanda tangannya masih diperlukan, kirimkan file asli itu, bukan hasil gabungannya.'),
        ],
        actions: [
          { label: 'Kembali', value: false },
          { label: 'Tetap Gabungkan', value: true, primary: true },
        ],
      })
    );
  }

  /** Halaman yang diambil dari sebuah PDF, menurut urutan yang diketik ("5, 1-2"), sama seperti di mesin penggabung. */
  function pagesOf({ range, pageCount }) {
    if (!range) return Array.from({ length: pageCount }, (_, i) => i);
    const out = new Set();
    for (const part of range.split(/[,;]+/).map((p) => p.trim()).filter(Boolean)) {
      const [from, to = part.length > 1 && /[-–]$/.test(part) ? pageCount : from] = (part.match(/\d+/g) || []).map(Number);
      for (let n = from; from <= to ? n <= to : n >= to; n += from <= to ? 1 : -1) out.add(n - 1);
    }
    return [...out];
  }

  /**
   * Halaman yang akan digabungkan, berurutan. Selama tulisannya sama, PDF-nya juga akan sama: daftar yang sudah digabungkan,
   * diubah, lalu diurungkan tetap terhitung sudah digabungkan.
   */
  function contentOf({ board, files }) {
    const placed = new Set(board.order.map((b) => b.item));
    // Nomor yang salah ketik dicatat apa adanya: menelusuri "1-99999999999" membuat aplikasinya macet dan tidak bisa ditutup.
    const taken = (item) => (item.kind !== 'pdf' || !item.pageCount ? [null] : badRange(item) ? [item.range] : pagesOf(item));
    const rest = files.items.filter((i) => !placed.has(i)).flatMap((item) => taken(item).map((page) => [item.id, page]));
    return [...board.order.map((b) => [b.item.id, b.page]), ...rest].join(';');
  }

  // ---------------------------------------------------------------------------
  // Susunan per halaman
  //   order  daftar kotak { item, page, width, height, node }: page null = seluruh dokumen (gambar dan Office,
  //          yang jumlah halamannya baru diketahui setelah diubah menjadi PDF)
  // Sesi dokumen hanya dibuka untuk menggambar halaman yang terlihat, dan ditutup saat alat ini ditinggalkan.
  // ---------------------------------------------------------------------------
  class PageBoard {
    constructor(tool) {
      this.tool = tool;
      this.on = false;
      this.order = [];
      this.known = new Set(); // file yang halamannya sudah, atau sedang, dimasukkan ke susunan
      this.waiting = new Set(); // di antaranya yang belum masuk; diganti baru setiap kali susunan dikosongkan
      this.sessions = new Map(); // file → janji hasil sessionOpen
      this.past = [];
      this.future = [];
      this.turn = 0;
      this.pending = Promise.resolve();
      this.loading = 0;
      this.summary = el('div.fl-sum');
      this.undoButton = iconButton('undo', 'Urungkan (Ctrl+Z)', () => this.undo());
      this.redoButton = iconButton('redo', 'Ulangi (Ctrl+Y)', () => this.redo());
      this.removeButton = iconButton('trash', 'Keluarkan halaman terpilih (Delete)', () => this.remove(), { text: 'Keluarkan' });
      this.head = el('div.fl-head', {}, this.summary, this.undoButton, this.redoButton, this.removeButton, iconButton('plus', 'Tambah file', () => tool.pick(), { text: 'Tambah File' }));
      this.notes = el('div.mg-notes');
      this.grid = new S.PageGrid({
        pages: () => this.order,
        edge: () => EDGE,
        generation: () => this.turn,
        load: (indexes, maxEdge) => this.draw(indexes, maxEdge),
        decorate: (i) => this.decorate(i),
        onMove: (at) => this.move(at),
        onSelect: () => this.sync(),
        onKey: (e) => this.key(e),
        onDropFiles: (paths, at) => this.drop(paths, at),
      });
      this.root = el('div.mg-board', { hidden: true }, this.head, this.notes, this.grid.root);
    }

    // ---- Isi ----
    box(item, page, size) {
      const whole = page === null;
      const name = whole ? item.fileName : `Halaman ${page + 1} dari ${item.fileName}`;
      return { item, page, ...size, label: whole ? (item.kind === 'office' ? 'Seluruh dokumen' : 'Gambar') : String(page + 1), title: name };
    }

    session(item) {
      if (!this.sessions.has(item)) this.sessions.set(item, api.sessionOpen({ filePath: item.filePath, password: item.password }));
      return this.sessions.get(item);
    }

    /** Sesinya hilang bila mesin pembaca dimulai ulang; filenya dibuka lagi, lalu diulang sekali. */
    async thumbsOf(item, request, again = true) {
      const info = await this.session(item);
      if (!info.ok) return info;
      const res = await api.sessionThumbnails({ ...request, sessionId: info.sessionId });
      if (!again || (res.code !== 'SESSION_LOST' && res.code !== 'ENGINE_STOPPED')) return res;
      this.sessions.delete(item);
      return this.thumbsOf(item, request, false);
    }

    closeSessions() {
      this.turn++; // halaman yang sedang digambar dari sesi ini tidak jadi dipakai
      for (const opening of this.sessions.values()) opening.then((info) => info.ok && api.sessionClose({ sessionId: info.sessionId }));
      this.sessions.clear();
    }

    /** Kotak-kotak untuk sebuah file, atau null bila filenya ternyata tidak bisa dibuka. */
    async boxesOf(item) {
      if (item.kind === 'office') return [{ ...this.box(item, null, A4), node: el('div.mg-doc', {}, icon('file', 26), el('span', {}, item.fileName)) }];
      if (item.kind === 'image') {
        const small = await this.tool.files.preview(item); // hanya ada untuk WebP dan HEIC
        const node = el('img', { src: small?.dataUrl || fileUrl(item.filePath), alt: '', draggable: false });
        const seen = small?.ok !== false && (await node.decode().then(() => true, () => false)); // TIFF tidak bisa digambar Chromium
        const size = seen ? { width: small?.width || node.naturalWidth, height: small?.height || node.naturalHeight } : A4;
        return [{ ...this.box(item, null, size), node: seen ? node : el('div.mg-doc', {}, icon('image', 26), el('span', {}, item.fileName)) }];
      }
      const info = await this.session(item);
      if (!info.ok) {
        this.sessions.delete(item); // supaya Periksa Lagi benar-benar membukanya sekali lagi
        Object.assign(item, { state: 'error', error: info.error, again: ['OUT_OF_MEMORY', 'PAGE_STUCK'].includes(info.code) });
        return null;
      }
      return pagesOf(item).map((page) => this.box(item, page, info.pages[page] || A4));
    }

    /** File yang baru siap dimasukkan satu per satu menurut urutan daftar, supaya urutannya tidak bergantung pada yang selesai lebih dulu. */
    reconcile() {
      const { items } = this.tool.files;
      if (!this.on) return;
      if (this.order.some((b) => !items.includes(b.item))) this.arrange(this.order.filter((b) => items.includes(b.item)), { remember: false });
      if (!items.some((i) => i.state === 'reading')) {
        const { waiting } = this;
        for (const item of items.filter((i) => i.state === 'ok' && !this.known.has(i))) {
          this.known.add(item);
          waiting.add(item);
          this.loading++;
          this.pending = this.pending.then(() => this.bring(item, waiting)).finally(() => {
            waiting.delete(item);
            this.loading--;
            if (!this.loading && !this.tool.visible) this.closeSessions();
            this.tool.sync();
          });
        }
      }
      this.sync();
    }

    async bring(item, waiting) {
      const current = () => waiting === this.waiting && this.tool.files.items.includes(item);
      if (!current()) return;
      const boxes = await this.boxesOf(item);
      if (!current()) return;
      if (!boxes) {
        this.known.delete(item);
        this.tool.files.render();
        return;
      }
      const found = this.order.indexOf(item.before);
      const at = found < 0 ? this.order.length : found;
      this.arrange([...this.order.slice(0, at), ...boxes, ...this.order.slice(at)], { remember: false });
      this.past.length = this.future.length = 0; // catatan lama tidak mengenal file ini
    }

    // ---- Susunan ----
    arrange(order, { remember = true, picked = null } = {}) {
      const { grid } = this;
      if (remember) {
        this.past.push(this.snapshot());
        if (this.past.length > MAX_UNDO) this.past.shift();
        this.future.length = 0;
      }
      const drawn = new Map([...grid.cache].map(([i, node]) => [this.order[i], node]));
      const chosen = new Set(picked || [...grid.selection].map((i) => this.order[i]));
      this.order = order;
      this.turn++;
      grid.cache.clear();
      grid.selection.clear();
      order.forEach((b, i) => {
        const node = b.node || drawn.get(b);
        if (node) grid.cache.set(i, node);
        if (chosen.has(b)) grid.selection.add(i);
      });
      grid.cursor = grid.anchor = clamp(grid.selection.size ? Math.min(...grid.selection) : grid.cursor, 0, Math.max(0, order.length - 1));
      grid.rebuild();
      this.tool.changed();
    }

    snapshot() {
      return { order: this.order, items: [...this.tool.files.items] };
    }

    travel(from, to) {
      if (!from.length) return;
      to.push(this.snapshot());
      const { order, items } = from.pop();
      const { files } = this.tool;
      const placed = new Set(order.map((b) => b.item));
      // File yang belum masuk susunan (terkunci, atau masih disiapkan) tidak ikut diurungkan.
      files.items = [...items.filter((i) => placed.has(i)), ...files.items.filter((i) => !placed.has(i) && (!this.known.has(i) || this.waiting.has(i)))];
      this.arrange(order, { remember: false });
      files.render();
    }

    undo() {
      this.travel(this.past, this.future);
    }

    redo() {
      this.travel(this.future, this.past);
    }

    picked() {
      return [...this.grid.selection].sort((a, b) => a - b).map((i) => this.order[i]);
    }

    move(at) {
      const moving = this.picked();
      const before = this.order.slice(0, at).filter((b) => moving.includes(b)).length;
      const rest = this.order.filter((b) => !moving.includes(b));
      rest.splice(at - before, 0, ...moving);
      if (rest.some((b, i) => b !== this.order[i])) this.arrange(rest, { picked: moving });
    }

    /** Alt+panah: geser halaman terpilih satu tempat. */
    nudge(step) {
      const at = [...this.grid.selection];
      if (!at.length) return;
      this.move(step < 0 ? Math.max(0, Math.min(...at) - 1) : Math.min(this.order.length, Math.max(...at) + 2));
      this.grid.show(Math.min(...this.grid.selection));
    }

    remove() {
      const gone = new Set(this.picked());
      if (!gone.size) return;
      const order = this.order.filter((b) => !gone.has(b));
      if (!order.length) {
        showToast('Sisakan minimal satu halaman.', 'warning');
        return;
      }
      this.arrange(order, { picked: [] });
      // File yang semua halamannya dikeluarkan ikut keluar dari daftar; Urungkan mengembalikannya.
      const { files } = this.tool;
      files.items = files.items.filter((i) => !this.known.has(i) || order.some((b) => b.item === i));
      files.render();
      showToast(`${gone.size} halaman dikeluarkan. Urungkan dengan Ctrl+Z.`, 'info');
    }

    /** Keluarkan satu file lewat catatan di atas halaman. Yang halamannya sudah tersusun bisa dikembalikan dengan Urungkan. */
    discard(item) {
      const order = this.order.filter((b) => b.item !== item);
      if (order.length < this.order.length) this.arrange(order, { picked: [] });
      this.tool.files.remove(item);
    }

    async drop(paths, at) {
      const { files } = this.tool;
      const had = new Set(files.items);
      const before = this.order[at];
      await files.add(paths);
      for (const item of files.items) if (!had.has(item)) item.before = before;
    }

    key(e) {
      if (e.key === 'Delete') this.remove();
      else if (e.altKey && ['ArrowLeft', 'ArrowUp'].includes(e.key)) this.nudge(-1);
      else if (e.altKey && ['ArrowRight', 'ArrowDown'].includes(e.key)) this.nudge(1);
      else return false;
      return true;
    }

    // ---- Tampilan ----
    decorate(i) {
      const { item } = this.order[i];
      const starts = this.order[i - 1]?.item !== item;
      return { className: `file file${this.tool.files.items.indexOf(item) % FILE_COLORS}`, tag: starts ? item.fileName : '' };
    }

    async draw(indexes, maxEdge) {
      const { order } = this;
      if (!this.tool.visible) return { ok: false }; // dilanjutkan saat alat ini dibuka lagi
      const ready = indexes.filter((i) => order[i].node); // gambar dan Office: gambarnya sudah ada, hanya tergusur dari simpanan
      if (ready.length) return { ok: true, items: ready.map((pageIndex) => ({ pageIndex, node: order[pageIndex].node })) };
      const { item } = order[indexes[0]];
      const mine = indexes.filter((i) => order[i].item === item);
      const res = await this.thumbsOf(item, { pageIndexes: mine.map((i) => order[i].page), maxEdge });
      if (!res.ok) return { ok: true, items: mine.map((pageIndex) => ({ pageIndex, error: res.error })) };
      return { ok: true, items: mine.map((pageIndex) => ({ ...(res.items.find((t) => t.pageIndex === order[pageIndex].page) || { error: true }), pageIndex })) };
    }

    /** File yang belum bisa dipakai, atau ditolak saat digabungkan: di tampilan ini barisnya tidak terlihat, jadi dilayani di sini. */
    renderNotes() {
      const { files } = this.tool;
      const reading = files.items.filter((i) => i.state === 'reading').length;
      const unlock = (item) =>
        prompt(`Password untuk ${item.fileName}`, {
          label: 'Password',
          type: 'password',
          ok: 'Buka',
          validate: async (password) => {
            const res = await api.probePdf({ filePath: item.filePath, password });
            if (!res.ok) return res.code === 'PASSWORD_WRONG' || res.code === 'PASSWORD_REQUIRED' ? 'Password salah. Periksa huruf besar dan kecilnya.' : res.error;
            item.password = password;
            files.check(item);
            return '';
          },
        });
      this.notes.replaceChildren(
        ...files.items
          .filter((i) => i.state === 'locked' || i.state === 'error' || i.result)
          .map((item) =>
            el(
              `div.mg-note.${item.state === 'locked' ? 'locked' : 'error'}`,
              {},
              icon(item.state === 'locked' ? 'lock' : 'warning', 15),
              el('span', { title: item.filePath }, item.state === 'locked' ? `${item.fileName} dilindungi password.` : `${item.fileName}: ${item.result?.text || item.error}`),
              item.state === 'locked' && item.kind === 'pdf' ? el('button.btn.btn-sm', { type: 'button', onclick: () => unlock(item) }, 'Isi Password') : null,
              item.again ? el('button.btn.btn-sm', { type: 'button', onclick: () => files.recheck(item) }, 'Periksa Lagi') : null,
              el('button.btn.btn-sm', { type: 'button', onclick: () => this.discard(item) }, 'Keluarkan')
            )
          ),
        ...(reading || this.loading ? [el('div.mg-note', {}, el('span.spinner'), el('span', {}, 'Menyiapkan halaman'))] : [])
      );
    }

    sync() {
      if (!this.on) return;
      const picked = this.grid.selection.size;
      const files = new Set(this.order.map((b) => b.item)).size;
      this.summary.textContent = picked ? `${picked} dari ${this.order.length} halaman dipilih` : `${files} file · ${this.order.length} halaman`;
      this.undoButton.disabled = !this.past.length;
      this.redoButton.disabled = !this.future.length;
      this.removeButton.disabled = !picked;
      this.renderNotes();
    }

    // ---- Berpindah tampilan ----
    enter() {
      const { files } = this.tool;
      const wrong = files.items.find(badRange);
      if (wrong) {
        showToast(`Perbaiki dulu nomor halaman "${wrong.fileName}".`, 'warning');
        return false;
      }
      this.reset();
      files.forget(); // selama tampilan ini terbuka, yang diurungkan susunan halamannya
      this.on = true;
      this.show();
      this.reconcile();
      return true;
    }

    /** Kembali ke daftar file. Susunan yang berselang-seling tidak bisa ditulis sebagai daftar file, jadi ditanyakan dulu. */
    async leave() {
      const { files } = this.tool;
      const inRuns = () => this.order.filter((b, i) => b.item !== this.order[i - 1]?.item).map((b) => b.item);
      const mixed = new Set(inRuns()).size !== inRuns().length;
      if (mixed && !(await confirm('Kembali ke susunan per file?', 'Halaman dari beberapa file sedang berselang-seling. Di susunan per file, halaman satu file selalu berurutan, jadi susunan itu akan dirapikan.', { ok: 'Rapikan per File' }))) return false;
      if (!this.on) return true; // selagi ditanya, daftarnya diganti kiriman dari File Explorer
      const order = [...new Set(inRuns())];
      for (const item of order.filter((i) => i.kind === 'pdf')) {
        const pages = this.order.filter((b) => b.item === item).map((b) => b.page);
        item.range = pages.length === item.pageCount && pages.every((p, i) => p === i) ? '' : rangeText(pages);
      }
      files.items = [...order, ...files.items.filter((i) => !order.includes(i))];
      files.forget(); // catatan daftar dari sebelum susunan halamannya diubah sudah tidak cocok
      this.reset();
      files.render();
      return true;
    }

    show() {
      this.root.hidden = !this.on;
      this.tool.files.root.hidden = this.on;
      (this.on ? this.head : this.tool.files.root.querySelector('.fl-head')).prepend(this.tool.arrangeBy);
      this.tool.arrangeBy.set(this.on ? 'pages' : 'files');
      if (this.on) this.grid.layout();
    }

    /** Kosongkan, dan tampilkan daftar file. */
    reset() {
      this.on = false;
      this.order = [];
      this.known.clear();
      this.waiting = new Set();
      this.past.length = this.future.length = 0;
      this.turn++;
      this.grid.cache.clear();
      this.grid.selection.clear();
      this.grid.rebuild();
      this.grid.root.scrollTop = 0;
      for (const item of this.tool.files.items) delete item.before;
      this.closeSessions();
      this.show();
    }

    payload() {
      const items = [...new Set(this.order.map((b) => b.item))];
      return { items, pageOrder: this.order.map((b) => [items.indexOf(b.item), b.page]) };
    }
  }

  S.tool('merge', {
    kind: 'multi',
    startTitle: 'Pilih file yang akan digabungkan',
    files: { accept: ['pdf', 'image', 'office'], reorder: true },
    minFiles: 2,

    stage(t) {
      t.board = new PageBoard(t);
      let done = null; // isi yang terakhir digabungkan
      Object.defineProperty(t, 'merged', { get: () => done !== null && done === contentOf(t), set: (on) => (done = on ? contentOf(t) : null) });
      t.arrangeBy = segments('Susun urutan', [['files', 'Per File'], ['pages', 'Per Halaman']], 'files', async (key) => {
        if ((key === 'pages') === t.board.on) return;
        if (!(key === 'pages' ? t.board.enter() : await t.board.leave())) t.arrangeBy.set(t.board.on ? 'pages' : 'files');
        t.sync();
      });
      t.board.show();
      return t.board.root;
    },

    fileDetail: (t, item) => (item.info?.hasSignatures ? 'Bertanda tangan digital' : ''),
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
      input.classList.toggle('bad', badRange(item));
      return input;
    },

    options(t) {
      const bookmarks = kit.check('Jadikan nama file judul daftar isi', true, 'Daftar isi asli tiap file tetap ada di bawahnya.');
      const imageSize = kit.select({ label: 'Ukuran halaman untuk gambar', options: [['a4', 'A4, gambar dimuat seluruhnya'], ['auto', 'Seukuran gambarnya']] });
      t.form = { bookmarks, imageSize };
      t.hint = kit.hint('');
      return [kit.section('Hasil gabungan', bookmarks, imageSize), t.hint];
    },

    filesChanged(t) {
      if (t.board.on && !t.files.items.length) t.board.reset();
      t.board.reconcile();
    },
    shown: (t) => t.board.on && t.board.grid.layout(),
    hidden: (t) => t.board.closeSessions(),
    undo: (t) => (t.board.on ? t.board : t.files).undo(),
    redo: (t) => (t.board.on ? t.board : t.files).redo(),
    selectAll: (t) => t.board.on && t.board.grid.selectAll(),

    runLabel: 'Gabungkan',
    sync(t) {
      const { form, files, board } = t;
      form.imageSize.hidden = !files.items.some((i) => i.kind === 'image');
      t.hint.textContent = board.on
        ? 'Seret halaman ke tempat yang diinginkan, juga ke antara halaman file lain. Ctrl+klik memilih beberapa, Delete mengeluarkan.'
        : 'Seret baris untuk mengubah urutan: file teratas menjadi halaman pertama. Tautan, komentar, dan kolom formulir ikut terbawa.';
      board.sync();
    },
    problem({ files, board }) {
      if (board.on) return board.loading ? 'Menyiapkan halaman' : '';
      const wrong = files.items.find(badRange);
      return wrong ? `Nomor halaman "${wrong.fileName}" belum benar. Isi 1 sampai ${wrong.pageCount}.` : '';
    },
    note({ files, board }) {
      const pages = board.on
        ? board.order.filter((b) => b.item.kind !== 'office').length
        : files.items.reduce((sum, i) => sum + (i.range ? parseRange(i.range, i.pageCount)?.length || 0 : i.pageCount || (i.kind === 'image' ? 1 : 0)), 0);
      const office = files.items.filter((i) => i.kind === 'office').length;
      return `${files.items.length} file, ${pages} halaman${office ? `, ditambah ${office} dokumen Office` : ''}`;
    },

    unfinished: (t) => (t.files.items.length >= UNFINISHED && !t.merged ? `${t.files.items.length} file belum digabungkan` : ''),

    async run(t) {
      const { items, pageOrder } = t.board.on ? t.board.payload() : { items: t.files.items };
      if (!(await acceptSignatureLoss(items))) return null;
      const outputPath = await t.saveAs('', { name: 'gabungan.pdf', from: items[0].filePath });
      if (!outputPath) return null;
      // Janji "file aslinya tidak diubah" berlaku juga bila pengguna memilih nama file itu: tanda tangannya tidak bisa dibuat ulang.
      const original = items.find((i) => i.info?.hasSignatures && i.filePath.toLowerCase() === outputPath.toLowerCase());
      if (original) return { ok: false, error: `"${original.fileName}" adalah file asli yang bertanda tangan digital, jadi tidak ditimpa. Simpan hasil gabungannya dengan nama lain.` };
      for (const item of items) if (item.result) t.files.setResult(item, null);
      t.merged = true; // diubah selagi menggabung berarti daftar yang sekarang belum digabungkan
      let res = null;
      try {
        res = await t.job('mergePdfs', {
          items: items.map(({ filePath, password, range, kind }) => ({ filePath, password, pageRange: kind === 'pdf' && !pageOrder ? range || '' : '' })),
          ...(pageOrder ? { pageOrder } : {}),
          addBookmarks: t.form.bookmarks.value,
          imagePageSize: t.form.imageSize.value,
          outputPath,
        });
      } finally {
        if (!res?.ok) t.merged = false;
      }
      const refused = res.failed || (res.filePath && !res.ok ? [res] : []);
      for (const item of items) {
        const why = refused.find((f) => f.filePath === item.filePath);
        if (why) t.files.reject(item, why);
      }
      return res;
    },
    describe: (t, res) => `${res.totalPages} halaman dari ${res.sourceCount} file`,
  });

  // ---------------------------------------------------------------------------
  // Klik kanan di File Explorer → Gabungkan di PDF Studio Pro
  // ---------------------------------------------------------------------------
  let incoming = null; // file yang menunggu jawaban atau menunggu pekerjaan selesai
  S.combineFiles = async (paths) => {
    if (incoming) {
      incoming.push(...paths);
      return;
    }
    incoming = [...paths];
    S.switchView('merge');
    const { tool: t } = S.tools.merge;
    let choice = 'new';
    let unread = false; // hasil pekerjaan yang baru selesai ditunggu, berikut peringatannya, belum sempat dibaca
    try {
      if (t.busy) {
        showToast('Gabungkan File masih bekerja. File yang baru dipilih masuk setelah selesai.', 'info');
        while (t.busy) await new Promise((done) => setTimeout(done, 200));
        unread = !t.dom.result.hidden;
      }
      const { length } = t.files.items;
      if (length && !t.merged) {
        choice = await dialog({
          title: 'Daftar gabungan sebelumnya belum digabungkan',
          width: 460,
          body: el('p.dlg-text', {}, `Masih ada ${length} file di daftar. Mulai daftar baru dengan file yang baru dipilih, atau tambahkan ke daftar itu?`),
          actions: [
            { label: 'Batal', value: null },
            { label: 'Tambahkan', value: 'add' },
            { label: 'Daftar Baru', value: 'new', primary: true },
          ],
        });
      }
    } finally {
      paths = incoming;
      incoming = null;
    }
    if (!choice) return;
    if (choice === 'new') {
      const { merged } = t;
      t.files.clear();
      if (merged) t.files.forget(); // yang sudah menjadi PDF tidak muncul lagi di daftar baru lewat Ctrl+Z
      t.dom.result.hidden = !unread;
    }
    await t.take(paths);
  };
})();

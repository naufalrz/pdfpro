// ============================================================================
// DOC VIEW — area gulir yang menampilkan halaman PDF.
//
// Hanya halaman di sekitar layar yang ada di DOM. Setiap halaman digambar penuh selama
// ukurannya wajar; pada zoom tinggi gambar dasar dibatasi dan bagian yang terlihat digambar
// terpisah (petak detail) supaya tetap tajam tanpa menghabiskan memori.
//
// Koordinat lapisan atas (`page.overlay`) selalu koordinat halaman TANPA rotasi tampilan:
// lapisannya yang diputar dengan CSS, jadi komentar, tautan, dan kolom formulir tidak perlu
// tahu soal rotasi.
// ============================================================================
(() => {
  'use strict';
  const { el, clamp, paintCanvas } = window.pdfStudio.ui;

  /** Piksel untuk satu titik PDF pada 100%. Ukuran tampilan sudah memperbesar seluruh jendela, jadi dibagi lagi: 100% tetap seukuran kertasnya. */
  const pxPerPoint = () => 96 / 72 / window.pdfApi.getUiScale();
  const GAP = 14;
  const PAD = 20;
  const FULL_PIXELS = 5e6; // sampai sebesar ini halaman digambar utuh
  const BASE_PIXELS = 2.5e6; // gambar dasar untuk halaman yang lebih besar
  const DETAIL_PIXELS = 9e6;
  const DETAIL_MARGIN = 180;
  const MAX_STAGE = 3e7; // batas tinggi elemen Chromium
  const MIN_ZOOM = 0.1;
  const MAX_ZOOM = 16;
  const ZOOM_STEPS = [0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6.4, 8, 12, 16];
  const MAX_IN_FLIGHT = 2;

  class DocView {
    /**
     * @param render (request) => Promise<{ok, width, height, data, …}>
     * @param retry (pageIndex) => Promise: lepaskan halaman yang ditahan karena membuat pembacanya macet, sebelum diminta lagi
     */
    constructor({ render, retry = () => {} }) {
      this.render = render;
      this.retry = retry;
      this.listeners = {};
      this.pages = [];
      this.rows = [];
      this.mounted = new Map();
      this.columns = 1;
      this.scrolling = true;
      this.cover = true;
      this.zoom = 1;
      this.zoomMode = 'width'; // 'width' | 'page' | 'custom'
      this.rotation = 0;
      this.annotations = true;
      this.current = 0;
      this.epoch = 0; // naik setiap isi halaman berubah
      this.pageEpoch = new Map();
      this.inFlight = 0;
      this.holdUntil = 0;
      this.active = false;
      this.peers = () => [this]; // tampilan yang berdampingan dengan ini; bersama-sama mereka memakai satu jatah gambar
      this.noDetail = false; // gambar yang tidak bisa diminta sepotong-sepotong (pratinjau hasil alat); boleh fungsi(halaman)
      this.dpr = window.devicePixelRatio || 1;
      this.unit = pxPerPoint();

      this.stage = el('div.dv-stage');
      this.root = el('div.dv', { tabIndex: 0, role: 'document', 'aria-label': 'Isi dokumen' }, this.stage);
      this.root.addEventListener('scroll', () => this.onScroll(), { passive: true });
      this.root.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
      this.resizer = new ResizeObserver(() => requestAnimationFrame(() => this.active && this.relayout()));
      this.resizer.observe(this.root);
      this.fingerRules = [];
      window.pdfStudio.fingers(this.root, {
        tools: true,
        rule: (f) => {
          for (const fn of this.fingerRules) {
            const rule = fn(f);
            if (rule) return rule;
          }
          return null;
        },
        pinch: (p) => this.onPinch(p),
        double: (x, y) => this.onDoubleTap(x, y),
        edge: () => this.edges(),
        swipe: (dx, dy, edge) => this.onSwipe(dx, dy, edge),
      });
    }

    on(name, fn) {
      (this.listeners[name] ||= []).push(fn);
      return this;
    }

    /** Apa yang dilakukan jari di titik ini (lihat `rule` di touch.js). Yang mendaftar belakangan ditanya lebih dulu; null = tanya yang berikutnya. */
    finger(fn) {
      this.fingerRules.unshift(fn);
      return this;
    }

    emit(name, ...args) {
      for (const fn of this.listeners[name] || []) fn(...args);
    }

    // -------------------------------------------------------------------------
    // Dokumen & aktif/tidaknya tab
    // -------------------------------------------------------------------------
    /** @param fresh dokumen lain: mulai dari halaman pertama. Tanpa itu, tempat membaca dipertahankan. */
    setPages(pages, { fresh = false } = {}) {
      const keep = this.pages.length && !fresh ? this.position() : null;
      this.unmountAll();
      this.pages = pages;
      if (fresh) {
        this.current = 0;
        this.sleeping = null;
      }
      this.current = clamp(this.current, 0, Math.max(0, pages.length - 1));
      this.buildRows();
      if (keep) this.restore({ ...keep, page: Math.min(keep.page, pages.length - 1) });
      else this.relayout(null);
    }

    activate() {
      if (this.active) return;
      this.active = true;
      const saved = this.sleeping;
      this.sleeping = null;
      if (saved) this.restore(saved);
      else this.relayout(null);
    }

    /** Lepas gambar halaman saat tab tidak terlihat supaya memori tidak menumpuk. */
    deactivate() {
      if (!this.active) return;
      this.sleeping = this.position();
      this.active = false;
      this.unmountAll();
    }

    destroy() {
      this.active = false;
      this.resizer.disconnect();
      this.unmountAll();
      this.root.remove();
    }

    position() {
      const i = this.current;
      if (this.sleeping) return this.sleeping;
      if (this.restored?.waiting) {
        const { page, y, x } = this.restored.anchor;
        return { page, y, x };
      }
      if (!this.by || !this.bh[i]) return { page: i, y: 0, x: 0 };
      const { scrollTop, scrollLeft } = this.root.clientWidth || !this.seen ? this.root : this.seen;
      return { page: i, y: (scrollTop - this.by[i]) / this.bh[i], x: (scrollLeft - this.bx[i]) / this.bw[i] };
    }

    /** Gulirannya terbaca 0 begitu areanya disembunyikan, misalnya karena berpindah ke alat lain; yang terakhir terlihat inilah yang berlaku. */
    see() {
      if (this.root.clientWidth) this.seen = { scrollTop: this.root.scrollTop, scrollLeft: this.root.scrollLeft };
    }

    restore({ page, y = 0, x = 0 }) {
      if (!this.active) {
        this.current = page;
        this.sleeping = { page, y, x };
        return;
      }
      this.current = clamp(page, 0, this.pages.length - 1);
      this.restored = { anchor: { page: this.current, x, y, cx: 0, cy: 0 }, waiting: true };
      this.relayout();
    }

    /**
     * Titik yang tetap di tempat saat ukuran areanya berubah. Panel dan bilah alat sering baru muncul sesudah tempat membacanya
     * dipulihkan; selama belum digulir, tempat yang dipulihkan itulah yang dipegang supaya tidak bergeser sedikit demi sedikit.
     */
    held() {
      const { restored, root } = this;
      if (restored && (restored.waiting || (restored.top === root.scrollTop && restored.left === root.scrollLeft))) return restored.anchor;
      return this.middle();
    }

    middle() {
      return this.anchorAt(this.root.clientWidth / 2, this.root.clientHeight * 0.3);
    }

    /** Gambar ulang halaman yang isinya berubah. `affected` = 'all' atau daftar indeks. */
    refresh(affected, revision = 0) {
      this.epoch++;
      this.minRevision = Math.max(this.minRevision || 0, revision);
      if (affected === 'all') this.pageEpoch = new Map(this.pages.map((_, i) => [i, this.epoch]));
      else affected.forEach((i) => this.pageEpoch.set(i, this.epoch));
      this.pump();
    }

    // -------------------------------------------------------------------------
    // Tata letak
    // -------------------------------------------------------------------------
    buildRows() {
      const n = this.pages.length;
      const rows = [];
      let i = 0;
      if (this.columns === 2 && this.cover && n > 1) rows.push([i++]);
      for (; i < n; i += this.columns) rows.push(this.columns === 2 && i + 1 < n ? [i, i + 1] : [i]);
      this.rows = rows;
      this.fits = null;
      this.rowOf = new Int32Array(n);
      rows.forEach((row, r) => row.forEach((p) => (this.rowOf[p] = r)));
    }

    get turned() {
      return this.rotation % 180 !== 0;
    }

    pointSize(i) {
      const p = this.pages[i];
      return this.turned ? { w: p.height, h: p.width } : { w: p.width, h: p.height };
    }

    /** Ukuran layar halaman, dibulatkan ke piksel perangkat supaya hasil render tidak kabur. */
    screenSize(i) {
      const s = this.zoomOf(i) * this.unit * this.dpr;
      const { w, h } = this.pointSize(i);
      return { w: Math.max(1, Math.round(w * s)) / this.dpr, h: Math.max(1, Math.round(h * s)) / this.dpr };
    }

    /**
     * Skala sebuah halaman. Pada mode "muat", halaman yang lebih lebar atau tinggi dari kebanyakan
     * (misalnya lampiran mendatar) diperkecil sendiri supaya tetap terlihat utuh.
     */
    zoomOf(i) {
      return this.zoomMode === 'custom' || !this.fits ? this.zoom : Math.min(this.zoom, this.fits[this.rowOf[i]]);
    }

    /** Skala muat yang paling sering muncul di dokumen. */
    commonFit() {
      const count = new Map();
      let best = this.fits[0];
      for (const z of this.fits) {
        count.set(z, (count.get(z) || 0) + 1);
        if (count.get(z) > count.get(best)) best = z;
      }
      return best;
    }

    /** Ruang untuk halaman, dibulatkan ke bawah: clientWidth membulatkan 357,6 menjadi 358 sehingga muncul bilah gulir untuk sisa setengah piksel. */
    innerSize() {
      const { root } = this;
      const box = root.getBoundingClientRect();
      return { w: Math.floor(box.width) - (root.offsetWidth - root.clientWidth), h: Math.floor(box.height) - (root.offsetHeight - root.clientHeight) };
    }

    fitRow(row, mode) {
      const sizes = row.map((i) => this.pointSize(i));
      const columns = this.columns;
      const w = Math.max(...sizes.map((s) => s.w)) * columns;
      const h = Math.max(...sizes.map((s) => s.h));
      const availW = this.inner.w - 2 * PAD - (columns - 1) * 4;
      const availH = this.inner.h - 2 * Math.min(PAD, 12);
      const byWidth = availW / (w * this.unit);
      const zoom = mode === 'page' ? Math.min(byWidth, availH / (h * this.unit)) : byWidth;
      return clamp(Math.floor(zoom * 1000) / 1000, MIN_ZOOM, MAX_ZOOM);
    }

    /** @param anchor titik dokumen yang harus tetap di tempat: { page, x, y, cx, cy }; null = halaman sekarang dari atas */
    relayout(anchor) {
      if (!this.active || !this.pages.length || !this.root.clientWidth) return;
      const hold = anchor === undefined ? this.held() : anchor;
      this.dpr = window.devicePixelRatio || 1;
      this.unit = pxPerPoint();
      this.inner = this.innerSize();
      const before = this.shownZoom;
      const fitting = this.zoomMode !== 'custom';
      if (fitting) {
        this.fits = this.rows.map((row) => this.fitRow(row, this.zoomMode));
        this.zoom = this.commonFit();
      }

      const n = this.pages.length;
      this.bx = new Float64Array(n);
      this.by = new Float64Array(n);
      this.bw = new Float64Array(n);
      this.bh = new Float64Array(n);
      this.rowY = new Float64Array(this.rows.length);
      this.rowH = new Float64Array(this.rows.length);
      const { w: vw, h: vh } = this.inner;
      const pairGap = 4;

      let height = 0;
      this.pages.forEach((p, i) => (height += (this.turned ? p.width : p.height) * this.zoomOf(i) * this.unit + GAP));
      this.flowing = this.scrolling && height / this.columns < MAX_STAGE;
      if (fitting && !this.flowing) this.zoom = this.fits[this.rowOf[this.current]];

      const shown = this.flowing ? this.rows.map((_, r) => r) : [this.rowOf[this.current]];
      let widest = 0;
      for (const r of shown) {
        const sizes = this.rows[r].map((i) => this.screenSize(i));
        this.rows[r].forEach((i, k) => ([this.bw[i], this.bh[i]] = [sizes[k].w, sizes[k].h]));
        widest = Math.max(widest, this.columns === 2 ? 2 * Math.max(...sizes.map((s) => s.w)) + pairGap : sizes[0].w);
      }
      const stageW = Math.max(vw, Math.ceil(widest + 2 * PAD));
      const snap = (v) => Math.round(v * this.dpr) / this.dpr;
      let y = this.flowing ? PAD : 0;
      for (const r of shown) {
        const row = this.rows[r];
        const rowH = Math.max(...row.map((i) => this.bh[i]));
        if (!this.flowing) y = rowH + 2 * 12 < vh ? (vh - rowH) / 2 : 12;
        this.rowY[r] = y;
        this.rowH[r] = rowH;
        row.forEach((i, k) => {
          const spine = stageW / 2;
          const rightHalf = k === 1 || (row.length === 1 && r === 0 && this.cover);
          this.bx[i] = snap(this.columns === 1 ? (stageW - this.bw[i]) / 2 : rightHalf ? spine + pairGap / 2 : spine - pairGap / 2 - this.bw[i]);
          this.by[i] = snap(y + (rowH - this.bh[i]) / 2);
        });
        y += rowH + GAP;
      }
      this.stageH = this.flowing ? y - GAP + PAD : Math.max(vh, y - GAP + 12);
      this.stage.style.width = `${stageW}px`;
      this.stage.style.height = `${Math.ceil(this.stageH)}px`;
      for (const page of this.mounted.values()) {
        if (this.bw[page.index]) this.place(page);
      }
      if (hold) this.scrollToAnchor(hold);
      else this.goTo(this.current, { silent: true });
      this.restored = hold && hold === this.restored?.anchor ? { anchor: hold, top: this.root.scrollTop, left: this.root.scrollLeft } : null;
      this.update();
      if (before !== this.shownZoom) this.emit('zoom');
    }

    /** Piksel layar untuk 1 titik PDF di sebuah halaman. */
    pxPerPt(i) {
      return this.zoomOf(i) * this.unit;
    }

    /** Skala halaman yang sedang dilihat. */
    get shownZoom() {
      return this.pages.length ? this.zoomOf(this.current) : this.zoom;
    }

    anchorAt(cx, cy) {
      if (!this.by || !this.pages.length) return null;
      const i = this.nearestPage(cx + this.root.scrollLeft, cy + this.root.scrollTop);
      return { page: i, x: (cx + this.root.scrollLeft - this.bx[i]) / this.bw[i], y: (cy + this.root.scrollTop - this.by[i]) / this.bh[i], cx, cy };
    }

    scrollToAnchor({ page, x, y, cx, cy }) {
      if (!this.bw[page]) return;
      this.root.scrollLeft = this.bx[page] + x * this.bw[page] - cx;
      this.root.scrollTop = this.by[page] + y * this.bh[page] - cy;
    }

    rowAt(y) {
      if (!this.flowing) return this.rowOf[this.current];
      let lo = 0;
      let hi = this.rows.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (this.rowY[mid] <= y) lo = mid;
        else hi = mid - 1;
      }
      // Di sela dua baris: pilih yang terdekat.
      if (lo < this.rows.length - 1 && y - (this.rowY[lo] + this.rowH[lo]) > this.rowY[lo + 1] - y) return lo + 1;
      return lo;
    }

    nearestPage(x, y) {
      const row = this.rows[this.rowAt(y)];
      return row.length === 2 && x > this.bx[row[1]] - 2 ? row[1] : row[0];
    }

    // -------------------------------------------------------------------------
    // Halaman di DOM
    // -------------------------------------------------------------------------
    place(page) {
      const i = page.index;
      const [w, h] = [this.bw[i], this.bh[i]];
      Object.assign(page.root.style, { left: `${this.bx[i]}px`, top: `${this.by[i]}px`, width: `${w}px`, height: `${h}px` });
      const r = this.rotation;
      Object.assign(page.overlay.style, {
        width: `${this.turned ? h : w}px`,
        height: `${this.turned ? w : h}px`,
        transform: r === 90 ? `translate(${w}px,0) rotate(90deg)` : r === 180 ? `translate(${w}px,${h}px) rotate(180deg)` : r === 270 ? `translate(0,${h}px) rotate(270deg)` : 'none',
      });
      page.overlay.style.setProperty('--pt', `${this.pxPerPt(i)}px`);
      page.width = this.turned ? h : w;
      page.height = this.turned ? w : h;
      if (page.detailKey && page.detailKey !== this.detailKey(i)) {
        page.detail.hidden = true;
        page.detailKey = null;
      }
      this.emit('place', page);
    }

    mount(index) {
      const base = el('canvas.dv-base', { 'aria-hidden': 'true' });
      const detail = el('canvas.dv-detail', { hidden: true, 'aria-hidden': 'true' });
      const overlay = el('div.dv-overlay');
      const root = el('div.dv-page', { dataset: { page: index } }, base, detail, overlay);
      const page = { index, root, base, detail, overlay, baseKey: null, detailKey: null, box: null, busy: null };
      // Pembaca layar dan tombol Tab mengikuti urutan elemen, jadi halamannya selalu berurutan walau digulir ke atas.
      const later = [...this.mounted.values()].filter((p) => p.index > index).sort((a, b) => a.index - b.index)[0];
      this.mounted.set(index, page);
      this.place(page);
      this.stage.insertBefore(root, later?.root || null);
      this.emit('mount', page);
    }

    unmount(page) {
      this.mounted.delete(page.index);
      this.emit('unmount', page);
      page.base.width = page.detail.width = 0;
      page.root.remove();
    }

    unmountAll() {
      for (const page of [...this.mounted.values()]) this.unmount(page);
    }

    update() {
      if (!this.active || !this.by) return;
      this.see();
      const top = this.root.scrollTop;
      const vh = this.root.clientHeight;
      const want = new Set();
      if (this.flowing) {
        const over = vh * 0.8;
        for (let r = this.rowAt(top - over); r < this.rows.length && this.rowY[r] < top + vh + over; r++) this.rows[r].forEach((i) => want.add(i));
        if (!this.pin || Math.abs(this.pin.top - top) > 2 || Math.abs(this.pin.left - this.root.scrollLeft) > 2) {
          this.pin = null;
          this.setCurrent(this.rows[this.rowAt(top + vh * 0.4)][0]);
        }
      } else {
        this.rows[this.rowOf[this.current]].forEach((i) => want.add(i));
      }
      for (const page of [...this.mounted.values()]) if (!want.has(page.index)) this.unmount(page);
      for (const i of want) if (!this.mounted.has(i)) this.mount(i);
      this.pump();
    }

    setCurrent(i) {
      // Pada tampilan dua halaman, halaman kanan tetap "sekarang" bila dipilih langsung.
      if (i === this.current || (this.rowOf[i] === this.rowOf[this.current] && this.columns === 2)) return;
      this.current = i;
      this.emit('page', i);
    }

    // -------------------------------------------------------------------------
    // Antrean render: yang terlihat dulu, lalu petak detail, lalu cadangan di luar layar
    // -------------------------------------------------------------------------
    isFlat(i) {
      return typeof this.noDetail === 'function' ? this.noDetail(i) : this.noDetail;
    }

    baseJob(i) {
      const s = this.pxPerPt(i) * this.dpr;
      const pixels = this.bw[i] * this.bh[i] * this.dpr * this.dpr * this.peers().length;
      const large = pixels > FULL_PIXELS;
      // Tanpa petak detail, gambar dasarnya sendiri yang harus setajam mungkin.
      const scale = large ? s * Math.sqrt((this.isFlat(i) ? FULL_PIXELS : BASE_PIXELS) / pixels) : s;
      return { large, scale, key: `${scale.toFixed(4)}|${this.rotation}|${this.annotations ? 1 : 0}|${this.pageEpoch.get(i) || 0}` };
    }

    detailKey(i) {
      return `${(this.pxPerPt(i) * this.dpr).toFixed(4)}|${this.rotation}|${this.annotations ? 1 : 0}|${this.pageEpoch.get(i) || 0}`;
    }

    /** Bagian halaman yang terlihat, dalam piksel CSS relatif halaman; null bila di luar layar. */
    visibleBox(i) {
      const l = this.root.scrollLeft - this.bx[i];
      const t = this.root.scrollTop - this.by[i];
      const box = { x0: Math.max(0, l), y0: Math.max(0, t), x1: Math.min(this.bw[i], l + this.root.clientWidth), y1: Math.min(this.bh[i], t + this.root.clientHeight) };
      return box.x1 > box.x0 && box.y1 > box.y0 ? box : null;
    }

    /** Beberapa perubahan sekaligus; halaman baru digambar sesudah semuanya selesai. */
    together(change) {
      this.quiet = true;
      try {
        change();
      } finally {
        this.quiet = false;
      }
      this.pump();
    }

    /** Boleh menggambar sekarang? Sesudah memperbesar ditunggu sebentar, lalu dicoba lagi sendiri. */
    ready() {
      if (!this.active || !this.by || this.quiet) return false;
      const wait = this.holdUntil - performance.now();
      if (wait <= 0) return true;
      clearTimeout(this.holdTimer);
      this.holdTimer = setTimeout(() => this.pump(), wait + 1);
      return false;
    }

    /** Juga dijalankan bila tampilan ini sendiri sudah tidak tampil: jatah gambar yang baru dilepasnya bisa ditunggu sisi sebelahnya. */
    pump() {
      const peers = this.peers();
      const views = peers.filter((v) => v.ready());
      while (peers.reduce((n, v) => n + v.inFlight, 0) < MAX_IN_FLIGHT) {
        let next = null;
        for (const view of views) {
          const job = view.nextJob();
          if (job && (!next || job.rank < next.job.rank)) next = { view, job };
        }
        if (!next) return;
        next.view.run(next.job);
      }
    }

    nextJob() {
      let best = null;
      const offer = (rank, job) => {
        if (!best || rank < best.rank) best = { rank, ...job };
      };
      const middle = this.root.scrollTop + this.root.clientHeight / 2;
      for (const page of this.mounted.values()) {
        const i = page.index;
        if (page.busy || page.failedKey === this.detailKey(i)) continue; // yang gagal baru diminta lagi bila tampilannya berubah
        const base = this.baseJob(i);
        const seen = this.visibleBox(i);
        const distance = Math.min(1, Math.abs(this.by[i] + this.bh[i] / 2 - middle) / 1e5);
        if (page.baseKey !== base.key) {
          offer((seen ? 0 : 4) + distance, { page, kind: 'base', key: base.key, request: { pageIndex: i, scale: base.scale } });
        } else if (seen && base.large && !this.isFlat(i)) {
          const key = this.detailKey(i);
          const b = page.box;
          const covered = page.detailKey === key && b && b.x0 <= seen.x0 + 1 && b.y0 <= seen.y0 + 1 && b.x1 >= seen.x1 - 1 && b.y1 >= seen.y1 - 1;
          if (!covered) offer(2 + distance, { page, kind: 'detail', key, ...this.detailRequest(i, seen) });
        }
      }
      return best;
    }

    detailRequest(i, seen) {
      const area = (m) => (Math.min(this.bw[i], seen.x1 + m) - Math.max(0, seen.x0 - m)) * (Math.min(this.bh[i], seen.y1 + m) - Math.max(0, seen.y0 - m)) * this.dpr * this.dpr;
      const m = area(DETAIL_MARGIN) <= DETAIL_PIXELS ? DETAIL_MARGIN : 0;
      const d = this.dpr;
      const x = Math.floor(Math.max(0, seen.x0 - m) * d);
      const y = Math.floor(Math.max(0, seen.y0 - m) * d);
      const clip = { x, y, w: Math.ceil(Math.min(this.bw[i], seen.x1 + m) * d) - x, h: Math.ceil(Math.min(this.bh[i], seen.y1 + m) * d) - y };
      return { request: { pageIndex: i, scale: this.pxPerPt(i) * d, clip }, box: { x0: x / d, y0: y / d, x1: (x + clip.w) / d, y1: (y + clip.h) / d } };
    }

    async run({ page, kind, key, request, box }) {
      this.inFlight++;
      page.busy = kind;
      const look = this.detailKey(page.index);
      let res;
      try {
        res = await this.render({ ...request, rotation: this.rotation, annotations: this.annotations });
      } catch (err) {
        window.pdfStudio.logError(err, 'halaman');
        res = { ok: false, error: err?.message || 'Halaman gagal ditampilkan.' };
      }
      this.inFlight--;
      page.busy = null;
      if (this.mounted.get(page.index) === page) {
        if (!res.ok) this.showFailure(page, look, res);
        else if (res.revision >= (this.minRevision || 0)) this.paint(page, kind, key, res, box);
      }
      this.pump();
    }

    paint(page, kind, key, res, box) {
      const current = kind === 'base' ? this.baseJob(page.index).key : this.detailKey(page.index);
      // Hasil yang sudah basi tetap lebih baik daripada halaman kosong. Pratinjau alat selalu ditampilkan: selama
      // pengguna menggeser sebuah pilihan, gambar yang tertinggal satu langkah lebih berguna daripada gambar diam.
      const stale = key !== current;
      if (stale && (kind === 'detail' || (page.baseKey && !this.isFlat(page.index)))) return;
      paintCanvas(page[kind], res);
      page.failure?.remove();
      page.failure = null;
      if (kind === 'base') {
        page.baseKey = key;
        page.revision = res.revision;
        page.root.classList.add('ready');
        // Pratinjau tidak punya petak detail, jadi petak lama akan menutupi hasil yang baru.
        if (this.isFlat(page.index) && page.detailKey) {
          page.detail.hidden = true;
          page.detailKey = null;
        }
        this.emit('painted', page, !stale);
      } else {
        page.detailKey = key;
        page.box = box;
        Object.assign(page.detail.style, { left: `${box.x0}px`, top: `${box.y0}px`, width: `${res.width / this.dpr}px`, height: `${res.height / this.dpr}px` });
        page.detail.hidden = false;
      }
    }

    showFailure(page, look, res) {
      page.failedKey = look;
      if (res.cancelled) return;
      const stuck = res.code === 'PAGE_STUCK';
      page.failure?.remove();
      page.failure = el(
        'div.dv-failure',
        {},
        el('strong', {}, stuck ? 'Halaman ini belum ditampilkan' : 'Halaman ini gagal ditampilkan'),
        el('span', {}, res.error || ''),
        el('button.btn.btn-sm', {
          type: 'button',
          onclick: async () => {
            if (stuck) await this.retry(page.index);
            page.failedKey = null;
            page.failure?.remove();
            this.pump();
          },
        }, 'Coba lagi')
      );
      page.root.append(page.failure);
    }

    // -------------------------------------------------------------------------
    // Navigasi & zoom
    // -------------------------------------------------------------------------
    /** Lompat ke halaman. y = posisi ternormalisasi (tanpa rotasi tampilan); center menaruhnya di tengah layar. */
    goTo(index, { y = 0, x = null, center = false, silent = false } = {}) {
      const i = clamp(Math.trunc(index) || 0, 0, this.pages.length - 1);
      if (!this.active || !this.by) {
        this.current = i;
        this.sleeping = { page: i, y: 0, x: 0 };
        return;
      }
      const changed = i !== this.current;
      this.current = i;
      this.restored = null;
      if (!this.flowing && changed) {
        this.unmountAll();
        this.relayout({ page: i, x: 0.5, y: 0, cx: this.root.clientWidth / 2, cy: 12 });
      }
      const at = this.turnPoint(x ?? 0, y);
      const py = this.by[i] + at.y * this.bh[i];
      this.root.scrollTop = center ? py - this.root.clientHeight / 2 : py - (y > 0.001 ? 40 : Math.min(PAD, 10));
      if (x !== null) {
        const px = this.bx[i] + at.x * this.bw[i] - this.root.scrollLeft;
        if (px < 40 || px > this.root.clientWidth - 40) this.root.scrollLeft += px - this.root.clientWidth / 2;
      } else this.centerRow(i);
      this.pin = { top: this.root.scrollTop, left: this.root.scrollLeft };
      if (changed && !silent) this.emit('page', i);
      this.update();
    }

    /** Dokumen bisa memuat halaman yang jauh lebih lebar: halaman tujuan tetap terlihat, di tengah bila muat. */
    centerRow(i) {
      const row = this.rows[this.rowOf[i]];
      const x0 = Math.min(...row.map((k) => this.bx[k]));
      const x1 = Math.max(...row.map((k) => this.bx[k] + this.bw[k]));
      const { scrollLeft, clientWidth } = this.root;
      if (x1 - x0 <= clientWidth) {
        if (x0 < scrollLeft || x1 > scrollLeft + clientWidth) this.root.scrollLeft = (x0 + x1 - clientWidth) / 2;
      } else this.root.scrollLeft = clamp(scrollLeft, x0 - PAD, x1 + PAD - clientWidth);
    }

    /** Geser secukupnya agar kotak terlihat. */
    reveal(index, rect) {
      const a = this.toClient(index, rect.xNorm, rect.yNorm);
      const b = this.toClient(index, rect.xNorm + rect.wNorm, rect.yNorm + rect.hNorm);
      const host = this.root.getBoundingClientRect();
      const seen = this.mounted.has(index) && Math.min(a.y, b.y) > host.top + 30 && Math.max(a.y, b.y) < host.bottom - 30 && Math.min(a.x, b.x) > host.left && Math.max(a.x, b.x) < host.right;
      if (!seen || (!this.flowing && this.rowOf[index] !== this.rowOf[this.current])) this.goTo(index, { x: rect.xNorm + rect.wNorm / 2, y: rect.yNorm + rect.hNorm / 2, center: true });
    }

    step(direction) {
      const row = this.rowOf[this.current] + direction;
      if (row < 0 || row >= this.rows.length) return false;
      this.goTo(this.rows[row][0]);
      return true;
    }

    /** Gulir hampir satu layar; pada tampilan satu halaman berpindah halaman di ujungnya. */
    scrollScreen(direction) {
      const { scrollTop, clientHeight, scrollHeight } = this.root;
      const atEnd = direction > 0 ? scrollTop + clientHeight >= scrollHeight - 2 : scrollTop <= 1;
      if (atEnd && !this.flowing) {
        if (this.step(direction) && direction < 0) this.root.scrollTop = this.root.scrollHeight;
        return;
      }
      this.root.scrollBy({ top: direction * clientHeight * 0.9, behavior: 'instant' });
    }

    onScroll() {
      if (this.frame) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.update();
        this.emit('scroll');
      });
    }

    onWheel(e) {
      if (e.ctrlKey) {
        e.preventDefault();
        const speed = Math.abs(e.deltaY) < 50 ? 0.01 : 0.0018;
        const host = this.root.getBoundingClientRect();
        this.setZoom(this.shownZoom * Math.exp(-e.deltaY * speed), { cx: e.clientX - host.left, cy: e.clientY - host.top });
        return;
      }
      if (this.flowing || !e.deltaY || e.shiftKey) return;
      const { scrollTop, clientHeight, scrollHeight } = this.root;
      const atEnd = e.deltaY > 0 ? scrollTop + clientHeight >= scrollHeight - 2 : scrollTop <= 1;
      const now = performance.now();
      if (!atEnd) {
        this.wheelRest = now;
        return;
      }
      e.preventDefault();
      if (now - (this.wheelRest || 0) < 220) return;
      this.wheelRest = now;
      const direction = Math.sign(e.deltaY);
      if (this.step(direction) && direction < 0) this.root.scrollTop = this.root.scrollHeight;
    }

    /** Dua jari: halaman ikut bergeser dengan titik tengahnya dan membesar di titik itu. */
    onPinch({ x, y, dx, dy, start, scale }) {
      if (dx || dy) this.root.scrollBy({ left: -dx, top: -dy, behavior: 'instant' });
      if (start) this.pinchFrom = this.shownZoom;
      if (!scale) return;
      const host = this.root.getBoundingClientRect();
      this.setZoom(this.pinchFrom * scale, { cx: x - host.left, cy: y - host.top });
    }

    /** Ketuk dua kali: ukuran sebenarnya di titik itu, lalu kembali selebar layar. */
    onDoubleTap(x, y) {
      if (!this.pages.length) return;
      const host = this.root.getBoundingClientRect();
      if (this.zoomMode === 'custom') this.setZoomMode('width');
      else this.setZoom(1, { cx: x - host.left, cy: y - host.top });
    }

    /** Pada tampilan satu halaman tidak ada yang bisa digulir ke halaman berikutnya; usapan di ujungnya berpindah halaman. */
    edges() {
      const { scrollTop, scrollLeft, clientHeight, clientWidth, scrollHeight, scrollWidth } = this.root;
      return { top: scrollTop <= 1, bottom: scrollTop + clientHeight >= scrollHeight - 2, left: scrollLeft <= 1, right: scrollLeft + clientWidth >= scrollWidth - 2 };
    }

    onSwipe(dx, dy, edge) {
      if (this.flowing || Math.max(Math.abs(dx), Math.abs(dy)) < 60) return;
      const upright = Math.abs(dy) > Math.abs(dx);
      const direction = -Math.sign(upright ? dy : dx);
      if (!(upright ? (direction > 0 ? edge.bottom : edge.top) : direction > 0 ? edge.right : edge.left)) return;
      if (this.step(direction) && upright && direction < 0) this.root.scrollTop = this.root.scrollHeight;
    }

    setZoom(zoom, at = null) {
      const next = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
      // Dari tombol: tengahnya yang tetap, bukan sudut kiri atas dari tempat yang dipulihkan. Yang belum sempat dipasang tetap ditunggu.
      const anchor = at ? this.anchorAt(at.cx, at.cy) : this.restored?.waiting ? undefined : this.middle();
      const changed = Math.abs(next - this.shownZoom) > 1e-4 || this.fits;
      this.zoomMode = 'custom';
      this.fits = null;
      if (changed) {
        this.zoom = next;
        this.holdUntil = performance.now() + 90;
        this.relayout(anchor);
      }
      this.emit('zoom');
    }

    setZoomMode(mode) {
      this.zoomMode = mode;
      this.relayout(mode === 'page' ? null : undefined);
      this.emit('zoom');
    }

    zoomStep(direction) {
      const steps = direction > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
      const now = this.shownZoom;
      const next = steps.find((s) => (direction > 0 ? s > now * 1.01 : s < now * 0.99));
      if (next) this.setZoom(next);
    }

    setLayout({ columns = this.columns, scrolling = this.scrolling, cover = this.cover }) {
      const keep = this.current;
      Object.assign(this, { columns, scrolling, cover });
      this.buildRows();
      this.unmountAll();
      this.current = keep;
      this.relayout(null);
      this.emit('layout');
    }

    setRotation(degrees) {
      const keep = this.current;
      this.rotation = ((degrees % 360) + 360) % 360;
      this.unmountAll();
      this.current = keep;
      this.relayout(null);
      this.emit('layout');
    }

    // -------------------------------------------------------------------------
    // Koordinat
    // -------------------------------------------------------------------------
    /** Titik halaman tanpa rotasi → titik pada kotak yang terlihat (0..1). */
    turnPoint(x, y) {
      const r = this.rotation;
      return r === 90 ? { x: 1 - y, y: x } : r === 180 ? { x: 1 - x, y: 1 - y } : r === 270 ? { x: y, y: 1 - x } : { x, y };
    }

    /** Titik layar → { page, x, y, inside }; di luar halaman memakai halaman terdekat. */
    locate(clientX, clientY) {
      if (!this.by || !this.pages.length) return null;
      const stage = this.stage.getBoundingClientRect();
      const px = clientX - stage.left;
      const py = clientY - stage.top;
      return this.locateOn(this.nearestPage(px, py), clientX, clientY);
    }

    /** Titik layar relatif ke halaman tertentu, walaupun penunjuk berada di luar halaman itu. */
    locateOn(i, clientX, clientY) {
      const stage = this.stage.getBoundingClientRect();
      const u = (clientX - stage.left - this.bx[i]) / this.bw[i];
      const v = (clientY - stage.top - this.by[i]) / this.bh[i];
      const r = this.rotation;
      const p = r === 90 ? { x: v, y: 1 - u } : r === 180 ? { x: 1 - u, y: 1 - v } : r === 270 ? { x: 1 - v, y: u } : { x: u, y: v };
      return { page: i, ...p, inside: u >= 0 && u <= 1 && v >= 0 && v <= 1 };
    }

    toClient(i, x, y) {
      const stage = this.stage.getBoundingClientRect();
      const t = this.turnPoint(x, y);
      return { x: stage.left + this.bx[i] + t.x * this.bw[i], y: stage.top + this.by[i] + t.y * this.bh[i] };
    }
  }

  window.pdfStudio.DocView = DocView;
})();

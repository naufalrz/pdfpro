// ============================================================================
// PAGE GRID — kisi gambar mini halaman: dipakai panel Halaman, Atur Halaman, dan Pisah PDF.
// Hanya halaman yang terlihat yang punya elemen dan gambar, jadi ribuan halaman tetap ringan.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { el, icon, paintCanvas, clamp } = S.ui;

  const MAX_THUMBS = 260;
  const LOAD_AT_ONCE = 4;
  let nextGrid = 1;

  class PageGrid {
    /**
     * @param options
     *   pages()                    daftar { width, height, label?, title? }
     *   edge()                     sisi panjang gambar mini dalam piksel
     *   load(indexes, maxEdge)     → { ok, items: [{ pageIndex, width, height, data } | { pageIndex, error }] }
     *   cache, selection           Map dan Set milik pemanggil (boleh bertahan antarbangun)
     *   generation()               berubah saat gambar mini lama tidak berlaku lagi
     *   current()                  halaman yang sedang ditampilkan, atau -1
     *   summary(), nameOf(list)    teks kaki dan teks saat menyeret
     *   toggle()                   true = klik biasa menambah/mengurangi pilihan
     *   decorate(i)                → { className, tag } hiasan halaman (misalnya batas potongan)
     *   onSelect(), onJump(i), onMove(at, copy), onMenu(point, i), onKey(event), onDropFiles(paths, at), onOpen(i)
     */
    constructor(options) {
      this.options = options;
      this.name = `kisi-${nextGrid++}`;
      this.cells = new Map();
      this.cache = options.cache || new Map();
      this.selection = options.selection || new Set();
      this.grid = { cols: 1, w: 0, h: 0, left: 0, top: 8 };
      this.anchor = this.cursor = Math.max(0, options.current?.() ?? 0);
      this.marker = el('div.th-marker', { hidden: true });
      this.stage = el('div.th-stage', {}, this.marker);
      this.root = el('div.th-list', { tabIndex: 0, role: 'listbox', 'aria-multiselectable': 'true', 'aria-label': 'Halaman dokumen' }, this.stage);
      this.bind();
      this.watcher = new ResizeObserver(() => this.layout());
      this.watcher.observe(this.root);
    }

    get pages() {
      return this.options.pages();
    }

    labelOf(i) {
      return this.pages[i]?.label ?? String(i + 1);
    }

    /** Halaman terpilih berurutan; tanpa pilihan dipakai halaman yang sedang ditampilkan. */
    picked() {
      if (this.selection.size) return [...this.selection].sort((a, b) => a - b);
      const now = this.options.current?.() ?? -1;
      return now >= 0 ? [now] : [];
    }

    titleOf(i) {
      return this.pages[i]?.title ?? `Halaman ${this.labelOf(i)}`;
    }

    nameOf(list) {
      return list.length === 1 ? this.titleOf(list[0]) : `${list.length} halaman`;
    }

    // -------------------------------------------------------------------------
    // Tata letak
    // -------------------------------------------------------------------------
    layout() {
      const { root, grid } = this;
      const width = root.clientWidth;
      if (!width || this.dead) return;
      const edge = this.options.edge();
      // Simpanan gambarnya bertahan antarbangun, jadi kerapatan layarnya dicatat di sana. Gambar lama tetap tampil sampai gantinya datang.
      const { cache } = this;
      if (cache.density && cache.density !== devicePixelRatio) cache.clear();
      cache.density = devicePixelRatio;
      grid.w = edge + 20;
      grid.h = edge + 34;
      grid.cols = Math.max(1, Math.floor((width - 8) / grid.w));
      grid.left = Math.max(0, (width - grid.cols * grid.w) / 2);
      this.stage.style.height = `${Math.ceil(this.pages.length / grid.cols) * grid.h + grid.top * 2}px`;
      for (const [i, node] of this.cells) this.place(i, node);
      this.draw();
    }

    place(i, node) {
      const { cols, w, h, left, top } = this.grid;
      Object.assign(node.style, { left: `${left + (i % cols) * w}px`, top: `${top + Math.floor(i / cols) * h}px`, width: `${w}px`, height: `${h}px` });
    }

    addCell(i) {
      const p = this.pages[i];
      const edge = this.options.edge();
      const scale = edge / Math.max(p.width, p.height);
      const box = el('div.th-box', { style: { width: `${Math.max(8, p.width * scale)}px`, height: `${Math.max(8, p.height * scale)}px` } });
      // Hanya sebagian halaman yang punya elemen, jadi nomor urutnya disebutkan sendiri untuk pembaca layar.
      const place = { id: `${this.name}-${i}`, 'aria-posinset': i + 1, 'aria-setsize': this.pages.length };
      const node = el('div.th', { role: 'option', ...place, dataset: { i }, title: this.titleOf(i) }, el('div.th-frame', { style: { height: `${edge}px` } }, box), el('span.th-label', {}, this.labelOf(i)));
      node.box = box;
      this.place(i, node);
      this.fill(i, node);
      const later = Math.min(...[...this.cells.keys()].filter((k) => k > i)); // urutan elemennya tetap urutan halaman walau digulir ke atas
      this.stage.insertBefore(node, this.cells.get(later) || null);
      this.cells.set(i, node);
    }

    fill(i, node = this.cells.get(i)) {
      const canvas = this.cache.get(i);
      if (node && canvas && node.box.firstChild !== canvas) node.box.replaceChildren(canvas);
    }

    draw() {
      const { root, grid, cells } = this;
      if (this.dead || !grid.w) return;
      const first = Math.max(0, Math.floor((root.scrollTop - grid.h) / grid.h)) * grid.cols;
      const last = Math.min(this.pages.length, (Math.ceil((root.scrollTop + root.clientHeight) / grid.h) + 1) * grid.cols);
      for (const [i, node] of [...cells]) {
        if (i >= first && i < last) continue;
        node.remove();
        cells.delete(i);
      }
      for (let i = first; i < last; i++) if (!cells.has(i)) this.addCell(i);
      this.mark();
      this.loadMissing();
    }

    /** Segarkan tanda pilihan, halaman sekarang, kursor papan ketik, dan hiasan. */
    mark() {
      const now = this.options.current?.() ?? -1;
      const cursor = clamp(this.cursor, 0, Math.max(0, this.pages.length - 1));
      for (const [i, node] of this.cells) {
        const extra = this.options.decorate?.(i);
        node.className = `th${this.selection.has(i) ? ' picked' : ''}${i === now ? ' now' : ''}${i === cursor ? ' cursor' : ''}${extra?.className ? ` ${extra.className}` : ''}`;
        node.setAttribute('aria-selected', String(this.selection.has(i)));
        node.setAttribute('aria-label', extra?.tag ? `${this.titleOf(i)}, ${extra.tag}` : this.titleOf(i));
        if (i === now) node.setAttribute('aria-current', 'page');
        else node.removeAttribute('aria-current');
        node.querySelector('.th-tag')?.remove();
        if (extra?.tag) node.append(el('span.th-tag', { title: extra.tag }, extra.tag));
      }
      // Fokusnya tetap di daftar; pembaca layar diberi tahu halaman mana yang sedang ditunjuk.
      const active = this.cells.get(cursor);
      if (active) this.root.setAttribute('aria-activedescendant', active.id);
      else this.root.removeAttribute('aria-activedescendant');
      this.options.onMark?.();
    }

    async loadMissing() {
      if (this.loading || this.dead) return;
      const want = [...this.cells.keys()].filter((i) => !this.cache.has(i)).slice(0, LOAD_AT_ONCE);
      if (!want.length) return;
      this.loading = true;
      const generation = this.options.generation?.() || 0;
      const { density } = this.cache;
      let res = null;
      try {
        res = await this.options.load(want, Math.round(this.options.edge() * devicePixelRatio));
      } finally {
        this.loading = false; // pemuatan yang gagal tidak boleh menghentikan pemuatan berikutnya
      }
      if (this.dead) return;
      if (generation === (this.options.generation?.() || 0) && density === this.cache.density) {
        if (!res?.ok) return;
        for (const item of res.items) {
          this.cache.set(item.pageIndex, item.node || (item.error ? el('span.th-bad', {}, icon('warning', 18)) : paintCanvas(el('canvas'), item)));
          this.fill(item.pageIndex);
        }
        for (const key of this.cache.keys()) {
          if (this.cache.size <= MAX_THUMBS) break;
          if (!this.cells.has(key)) this.cache.delete(key);
        }
      }
      this.loadMissing();
    }

    /** Susunan halaman atau ukuran gambar mini berubah. */
    rebuild() {
      for (const node of this.cells.values()) node.remove();
      this.cells.clear();
      this.layout();
    }

    show(i) {
      const { root, grid } = this;
      const top = grid.top + Math.floor(i / grid.cols) * grid.h;
      if (top < root.scrollTop) root.scrollTop = top - 6;
      else if (top + grid.h > root.scrollTop + root.clientHeight) root.scrollTop = top + grid.h - root.clientHeight + 6;
    }

    // -------------------------------------------------------------------------
    // Pilihan
    // -------------------------------------------------------------------------
    pick(i, { toggle = false, range = false } = {}) {
      const sel = this.selection;
      if (range) {
        if (!toggle) sel.clear();
        for (let k = Math.min(this.anchor, i); k <= Math.max(this.anchor, i); k++) sel.add(k);
      } else if (toggle) {
        if (!sel.delete(i)) sel.add(i);
        this.anchor = i;
      } else {
        sel.clear();
        sel.add(i);
        this.anchor = i;
      }
      this.cursor = i;
      this.mark();
      this.options.onSelect?.();
    }

    select(indexes) {
      this.selection.clear();
      for (const i of indexes) this.selection.add(i);
      if (indexes.length) this.anchor = this.cursor = indexes[0];
      this.mark();
      this.options.onSelect?.();
    }

    selectAll() {
      this.select(this.pages.map((_, i) => i));
    }

    /** offset 0 = halaman ganjil, 1 = halaman genap. */
    selectEvery(offset) {
      this.select(this.pages.map((_, i) => i).filter((i) => i % 2 === offset));
    }

    // -------------------------------------------------------------------------
    // Seret, klik, papan ketik
    // -------------------------------------------------------------------------
    slotAt(x, y) {
      const { grid } = this;
      const box = this.stage.getBoundingClientRect();
      const n = this.pages.length;
      const v = (y - box.top - grid.top) / grid.h;
      if (grid.cols === 1) {
        const at = clamp(Math.round(v), 0, n);
        return { at, row: at, col: 0 };
      }
      const row = clamp(Math.floor(v), 0, Math.max(1, Math.ceil(n / grid.cols)) - 1);
      const inRow = Math.min(grid.cols, n - row * grid.cols);
      const col = clamp(Math.round((x - box.left - grid.left) / grid.w), 0, inRow);
      return { at: row * grid.cols + col, row, col };
    }

    showMarker(slot) {
      const { marker, grid } = this;
      marker.hidden = !slot;
      if (!slot) return;
      Object.assign(
        marker.style,
        grid.cols === 1
          ? { left: `${grid.left + 6}px`, top: `${grid.top + slot.row * grid.h - 3}px`, width: `${grid.w - 12}px`, height: '3px' }
          : { left: `${grid.left + slot.col * grid.w - 2}px`, top: `${grid.top + slot.row * grid.h + 4}px`, width: '3px', height: `${this.options.edge()}px` }
      );
    }

    scrollEdges(y) {
      const box = this.root.getBoundingClientRect();
      if (y < box.top + 30) this.root.scrollTop -= 14;
      else if (y > box.bottom - 30) this.root.scrollTop += 14;
    }

    endDrag() {
      this.drag?.ghost?.remove();
      cancelAnimationFrame(this.drag?.frame);
      this.drag = null;
      this.showMarker(null);
    }

    bind() {
      const { root, options } = this;
      // Jari menggulir kisi ini; sesudah ditekan lama, halamannya bisa diseret.
      S.fingers(root, { rule: ({ target }) => ({ use: 'page', lift: options.onMove && target.closest('.th') }) });
      root.addEventListener('pointerdown', (e) => {
        const node = e.target.closest('.th');
        if (e.button !== 0 || !node) return;
        this.drag = { i: Number(node.dataset.i), x: e.clientX, y: e.clientY };
      });
      root.addEventListener('pointermove', (e) => {
        const d = this.drag;
        if (!d || !options.onMove) return;
        if (!d.ghost) {
          if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) return;
          root.setPointerCapture(e.pointerId);
          if (!this.selection.has(d.i)) this.pick(d.i);
          d.ghost = document.body.appendChild(el('div.th-ghost', {}, this.nameOf(this.picked())));
          const glide = () => {
            if (!this.drag?.ghost) return;
            this.scrollEdges(d.y);
            this.showMarker(this.slotAt(d.x, d.y));
            d.frame = requestAnimationFrame(glide);
          };
          glide();
        }
        Object.assign(d, { x: e.clientX, y: e.clientY });
        Object.assign(d.ghost.style, { left: `${e.clientX + 14}px`, top: `${e.clientY + 10}px` });
      });
      root.addEventListener('pointerup', (e) => {
        const d = this.drag;
        if (!d) return;
        this.endDrag();
        if (d.ghost) {
          options.onMove(this.slotAt(e.clientX, e.clientY).at, e.ctrlKey); // penandanya bisa tertinggal dari gerakan yang cepat
          return;
        }
        this.pick(d.i, { toggle: e.ctrlKey || Boolean(options.toggle?.()), range: e.shiftKey });
        if (!e.ctrlKey && !e.shiftKey) options.onJump?.(d.i);
      });
      root.addEventListener('pointercancel', () => this.endDrag());
      root.addEventListener('dblclick', (e) => {
        const node = e.target.closest('.th');
        if (node) options.onOpen?.(Number(node.dataset.i));
      });
      root.addEventListener('contextmenu', (e) => {
        if (!options.onMenu) return;
        e.preventDefault();
        const node = e.target.closest('.th');
        const i = node ? Number(node.dataset.i) : -1;
        if (node && !this.selection.has(i)) this.pick(i);
        options.onMenu({ x: e.clientX, y: e.clientY }, i);
      });
      root.addEventListener('keydown', (e) => {
        if (options.onKey?.(e)) {
          // ditangani pemanggil
        } else if (e.key === 'Escape' && this.drag) this.endDrag();
        else if (e.key === 'Escape') {
          if (!this.selection.size) return;
          this.select([]);
        } else if (e.key === 'a' && e.ctrlKey) this.selectAll();
        else if (e.key === ' ' && options.toggle?.()) this.pick(this.cursor, { toggle: true });
        else {
          const { cols } = this.grid;
          const last = this.pages.length - 1;
          const to = { ArrowLeft: this.cursor - 1, ArrowRight: this.cursor + 1, ArrowUp: this.cursor - cols, ArrowDown: this.cursor + cols, Home: 0, End: last }[e.key];
          if (to === undefined || e.altKey || e.ctrlKey) return;
          const i = clamp(to, 0, last);
          if (options.toggle?.() && !e.shiftKey) {
            this.cursor = this.anchor = i;
            this.mark();
          } else this.pick(i, { range: e.shiftKey });
          this.show(i);
          if (!e.shiftKey) options.onJump?.(i, { keyboard: true });
        }
        e.preventDefault();
        e.stopPropagation();
      });
      root.addEventListener('scroll', () => this.draw(), { passive: true });
      // Kursornya tertinggal di luar layar selagi pengguna membaca: mulai lagi dari halaman yang sedang dibaca.
      root.addEventListener('focus', () => {
        if (this.cells.has(this.cursor) || !this.cells.size) return;
        const now = options.current?.() ?? -1;
        this.cursor = this.cells.has(now) ? now : Math.min(...this.cells.keys());
        // Shift+panah memilih dari sini, bukan dari halaman jauh yang terakhir dipilih. Shift+klik tetap memakai pangkal yang lama.
        if (root.matches(':focus-visible')) this.anchor = this.cursor;
        this.mark();
      });

      // File dari Explorer bisa dijatuhkan di antara dua halaman.
      if (!options.onDropFiles) return;
      const carriesFiles = (e) => e.dataTransfer?.types.includes('Files');
      root.addEventListener('dragover', (e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        this.scrollEdges(e.clientY);
        this.showMarker(this.slotAt(e.clientX, e.clientY));
      });
      root.addEventListener('dragleave', () => this.showMarker(null));
      root.addEventListener('drop', (e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const { at } = this.slotAt(e.clientX, e.clientY);
        this.showMarker(null);
        options.onDropFiles([...e.dataTransfer.files].map((f) => api.getPathForFile(f)).filter(Boolean), at);
      });
    }

    destroy() {
      this.dead = true;
      this.endDrag();
      this.watcher.disconnect();
      this.root.remove();
    }
  }

  S.PageGrid = PageGrid;
})();

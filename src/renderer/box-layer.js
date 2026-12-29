// ============================================================================
// BOX LAYER — kotak di atas halaman yang bisa dipilih, digeser, diputar, dan diubah ukurannya.
// Dipakai tanda tangan, formulir, sensor, stempel digital, potong halaman, dan editor.
//
// Kotak adalah objek biasa milik alat: { id, pageIndex, xNorm, yNorm, wNorm, hNorm, rotation?, … }.
// `rotation` memutar kotak tegak itu searah jarum jam pada titik tengahnya.
// Semua perubahan dari pengguna bisa diurungkan; `onChange` dipanggil setelah setiap perubahan.
//
// Editor bekerja dengan ratusan objek yang sudah ada di halaman. Selama belum diubah, objek itu
// "terpendam": terlihat dan bisa dipilih lewat `latent`, tetapi tidak disimpan di `boxes`.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { el, clamp } = S.ui;

  const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const SNAP_PX = 5;
  const TINY_PX = 26;
  const MAX_SNAP = 14; // hanya benda terdekat yang menarik kotak, supaya gerakannya tidak tersendat
  const MAX_HISTORY = 100;
  const EDITS = new Set(['move', 'resize', 'turn', 'handle']);

  const spin = (x, y, degrees) => {
    const r = (degrees * Math.PI) / 180;
    return [x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r)];
  };
  let nextId = 1;

  class BoxLayer {
    /**
     * @param view DocView
     * @param options
     *   content(box, node)      isi kotak; dipanggil saat kotak dibuat dan saat refresh(id)
     *   className(box)          kelas CSS tambahan
     *   label(box)              nama untuk pembaca layar
     *   resizable(box), movable(box), keepAspect(box, pegangan)
     *   rotatable(box)          tampilkan kenop putar
     *   handles(box)            pegangan selain delapan yang biasa: ['e', 'w'] atau titik bebas [['p1', u, v]]
     *   onHandle(box, start, kunci, at, event)   titik bebas diseret
     *   multi                   boleh memilih banyak kotak (Shift/Ctrl+klik, seret area kosong)
     *   crossPage               kotak boleh diseret ke halaman lain; boleh berupa fungsi(box)
     *   loose                   kotak boleh sebagian keluar halaman
     *   latent                  { get(id), on(pageIndex) } objek yang sudah ada di halaman
     *   keeps(box)              kotak yang dihapus tetap dicatat dengan `gone: true` (menghapus objek asli)
     *   order(list)             urutan menumpuk di layar
     *   minPt                   ukuran terkecil dalam titik PDF
     *   clone(box, made)        ubah salinan sebelum dipasang (misalnya memberi nama baru); `made` = salinan lain yang ikut ditempel
     *   onSelect(boxes), onChange(kind), onDragStart(boxes, kind), onDrag(box), onDragEnd(), onOpen(box), onEmptyClick(at)
     *   onClick(box, event, wasSelected)   klik tanpa menyeret
     *   onKey(event) → true bila sudah ditangani
     *   systemPaste             Ctrl+V ditangani alat lewat event 'paste', supaya isi papan klip aplikasi lain ikut diterima
     */
    constructor(view, options = {}) {
      this.view = view;
      this.options = { minPt: 6, multi: false, crossPage: true, resizable: () => true, movable: () => true, keepAspect: () => false, ...options };
      this.boxes = [];
      this.selection = new Set();
      this.nodes = new Map();
      this.past = [];
      this.future = [];
      this.maker = null;
      this.disabled = false;
      const { root } = view;
      view.on('mount', (page) => this.drawPage(page)).on('zoom', () => this.selected().forEach((b) => this.nodes.has(b.id) && this.dress(b.id, this.nodes.get(b.id)))).on('scroll', () => this.drag?.last && this.move(this.drag.last));
      view.finger((f) => this.finger(f));
      root.addEventListener('pointerdown', (e) => this.down(e));
      root.addEventListener('pointermove', (e) => this.move(e));
      root.addEventListener('pointerup', (e) => this.up(e));
      root.addEventListener('pointercancel', () => this.cancel());
      root.addEventListener('dblclick', (e) => {
        const box = this.boxOf(e.target);
        if (box) this.options.onOpen?.(box);
      });
      root.addEventListener('keydown', (e) => this.key(e));
    }

    // -------------------------------------------------------------------------
    // Data
    // -------------------------------------------------------------------------
    get(id) {
      return this.boxes.find((b) => b.id === id) || this.options.latent?.get(id) || null;
    }

    selected() {
      const own = this.boxes.filter((b) => this.selection.has(b.id) && !b.gone);
      if (!this.options.latent || own.length === this.selection.size) return own;
      const taken = new Set(this.boxes.map((b) => b.id));
      return [...own, ...[...this.selection].filter((id) => !taken.has(id)).map((id) => this.options.latent.get(id)).filter(Boolean)];
    }

    /** Semua kotak yang tampak di sebuah halaman, yang sudah diubah maupun yang masih terpendam. */
    onPage(pageIndex) {
      const { latent, order } = this.options;
      const list = this.boxes.filter((b) => b.pageIndex === pageIndex && !b.gone);
      if (latent) {
        const taken = new Set(this.boxes.map((b) => b.id));
        list.unshift(...latent.on(pageIndex).filter((b) => !taken.has(b.id)));
      }
      return order ? order(list) : list;
    }

    /** Objek terpendam disalin ke daftar sesaat sebelum diubah. Mengurungkan membuang salinannya, jadi objeknya kembali seperti asli. */
    claim(ids) {
      const { latent } = this.options;
      if (!latent) return;
      const taken = new Set(this.boxes.map((b) => b.id));
      for (const id of ids) {
        const source = !taken.has(id) && latent.get(id);
        if (source) this.boxes.push({ ...source });
      }
    }

    /** Ganti seluruh isi (dokumen baru). Riwayat dikosongkan. */
    set(boxes = []) {
      this.boxes = boxes.map((b) => ({ ...b, id: b.id ?? `b${nextId++}` }));
      this.past = [];
      this.future = [];
      this.selection.clear();
      this.redraw();
      this.options.onSelect?.([]);
    }

    /** Pasang isi draf sebagai satu langkah yang bisa diurungkan. Nomor kotak baru dilanjutkan dari sana, supaya tidak ada dua kotak bernama sama. */
    restore(boxes) {
      for (const { id } of boxes) nextId = Math.max(nextId, Number(/^b(\d+)$/.exec(id)?.[1] || 0) + 1);
      this.checkpoint();
      this.boxes = boxes.map((b) => ({ ...b, id: b.id ?? `b${nextId++}` }));
      this.redraw();
      this.select([]);
      this.changed('restore');
    }

    add(input, { select = true } = {}) {
      const list = (Array.isArray(input) ? input : [input]).map((b) => ({ ...b, id: `b${nextId++}` }));
      this.checkpoint();
      this.boxes.push(...list);
      this.redraw();
      if (select) this.select(list.map((b) => b.id));
      this.changed('add');
      return list;
    }

    remove(ids = [...this.selection]) {
      const gone = new Set((Array.isArray(ids) ? ids : [ids]).filter((id) => this.get(id)));
      if (!gone.size) return;
      this.checkpoint();
      this.claim(gone);
      this.boxes = this.boxes.flatMap((b) => (!gone.has(b.id) ? [b] : this.options.keeps?.(b) ? [{ ...b, gone: true }] : []));
      this.redraw();
      this.select([...this.selection].filter((id) => !gone.has(id)));
      this.changed('remove');
    }

    /** Lupakan perubahan pada kotak: objek asli kembali seperti semula, kotak buatan sendiri hilang. */
    forget(match) {
      if (!this.boxes.some(match)) return;
      this.checkpoint();
      this.boxes = this.boxes.filter((b) => !match(b));
      this.redraw();
      this.select([...this.selection].filter((id) => this.get(id)));
      this.changed('remove');
    }

    /** Pindahkan kotak dalam tumpukan: 1 ke paling depan, -1 ke paling belakang. */
    restack(ids, direction) {
      const chosen = new Set(ids);
      const picked = this.boxes.filter((b) => chosen.has(b.id));
      if (!picked.length) return;
      const rest = this.boxes.filter((b) => !chosen.has(b.id));
      this.checkpoint();
      this.boxes = direction > 0 ? [...rest, ...picked] : [...picked, ...rest];
      this.redraw();
      this.changed('order');
    }

    /** Ubah sifat kotak. `merge` menyatukan ketikan beruntun pada kolom yang sama menjadi satu langkah urungkan. */
    update(ids, patch, { merge = null } = {}) {
      const keys = (Array.isArray(ids) ? ids : [ids]).filter((id) => this.get(id));
      if (!keys.length) return;
      if (!merge || this.mergeKey !== merge) this.checkpoint();
      this.mergeKey = merge;
      this.claim(keys);
      for (const id of keys) {
        const box = this.get(id);
        Object.assign(box, typeof patch === 'function' ? patch(box) : patch);
        this.refresh(id);
      }
      this.changed('update');
    }

    changed(kind) {
      this.options.onChange?.(kind);
    }

    checkpoint() {
      this.past.push(this.boxes.map((b) => ({ ...b })));
      if (this.past.length > MAX_HISTORY) this.past.shift();
      this.future = [];
      this.mergeKey = null;
    }

    travel(from, to) {
      if (!from.length) return false;
      to.push(this.boxes.map((b) => ({ ...b })));
      this.boxes = from.pop();
      this.mergeKey = null;
      this.redraw();
      this.select([...this.selection].filter((id) => this.get(id) && !this.get(id).gone));
      this.changed('undo');
      return true;
    }

    undo() {
      return this.travel(this.past, this.future);
    }

    redo() {
      return this.travel(this.future, this.past);
    }

    select(ids = []) {
      const next = new Set(ids);
      const same = next.size === this.selection.size && [...next].every((id) => this.selection.has(id));
      this.selection = next;
      for (const [id, node] of this.nodes) this.dress(id, node);
      if (!same) this.mergeKey = null;
      this.options.onSelect?.(this.selected());
    }

    /** Mode gambar: menyeret area kosong memanggil `maker(area)`; hasilnya menjadi kotak baru. null = berhenti. */
    draw(maker) {
      this.maker = maker;
      this.view.root.style.cursor = maker ? 'crosshair' : '';
      if (maker) this.select([]);
    }

    // -------------------------------------------------------------------------
    // Salin, tempel, gandakan
    // -------------------------------------------------------------------------
    copy() {
      const list = this.selected();
      if (list.length) this.clipboard = list.map((b) => ({ ...b }));
      return list.length > 0;
    }

    /** Tempel di halaman yang sedang dilihat; di halaman yang sama digeser sedikit supaya kelihatan. */
    paste(pageIndex = this.view.current) {
      if (!this.clipboard?.length) return false;
      const { W, H } = this.size({ pageIndex });
      const here = this.onPage(pageIndex);
      const taken = (b) => here.some((o) => Math.abs(o.xNorm - b.xNorm) * W < 2 && Math.abs(o.yNorm - b.yNorm) * H < 2);
      const made = [];
      for (const source of this.clipboard) {
        const from = this.size(source);
        const box = { ...source, pageIndex, wNorm: Math.min(1, (source.wNorm * from.W) / W), hNorm: Math.min(1, (source.hNorm * from.H) / H) };
        while (taken(box) && box.xNorm < 1 && box.yNorm < 1) {
          box.xNorm += 12 / W;
          box.yNorm += 12 / H;
        }
        box.xNorm = clamp(box.xNorm, 0, Math.max(0, 1 - box.wNorm));
        box.yNorm = clamp(box.yNorm, 0, Math.max(0, 1 - box.hNorm));
        made.push(this.options.clone ? this.options.clone(box, made) : box);
      }
      this.add(made);
      return true;
    }

    duplicate() {
      const keep = this.clipboard;
      const page = this.selected()[0]?.pageIndex;
      const done = this.copy() && this.paste(page);
      this.clipboard = keep;
      return done;
    }

    // -------------------------------------------------------------------------
    // Gambar
    // -------------------------------------------------------------------------
    redraw() {
      for (const page of this.view.mounted.values()) this.drawPage(page);
    }

    drawPage(page) {
      page.overlay.querySelectorAll(':scope > .bx').forEach((node) => node.remove());
      for (const [id, node] of this.nodes) if (!node.isConnected) this.nodes.delete(id);
      for (const box of this.onPage(page.index)) this.drawBox(box, page);
    }

    drawBox(box, page) {
      const node = el('div.bx', { dataset: { id: box.id }, tabIndex: -1, role: 'group' });
      this.nodes.set(box.id, node);
      page.overlay.append(node);
      this.fill(box, node);
    }

    fill(box, node) {
      node.replaceChildren();
      node.className = `bx ${this.options.className?.(box) || ''}`;
      node.setAttribute('aria-label', this.options.label?.(box) || 'Kotak');
      this.options.content?.(box, node);
      this.place(box, node);
      this.dress(box.id, node);
    }

    place(box, node = this.nodes.get(box.id)) {
      if (node) Object.assign(node.style, { left: `${box.xNorm * 100}%`, top: `${box.yNorm * 100}%`, width: `${box.wNorm * 100}%`, height: `${box.hNorm * 100}%`, transform: box.rotation ? `rotate(${box.rotation}deg)` : '' });
    }

    dress(id, node) {
      const on = this.selection.has(id);
      node.classList.toggle('on', on);
      node.querySelectorAll(':scope > .bx-h').forEach((h) => h.remove());
      const box = this.get(id);
      node.classList.remove('tiny');
      if (!on || !box || this.selection.size !== 1 || !this.options.resizable(box)) return;
      const { rotatable, handles } = this.options;
      if (rotatable?.(box)) node.append(el('i.bx-h.turn', { dataset: { h: 'turn' }, title: 'Putar (Shift: per 15 derajat)' }));
      const own = handles?.(box);
      if (own) {
        node.append(...own.map((h) => (Array.isArray(h) ? el('i.bx-h.dot', { dataset: { h: h[0] }, style: { left: `${h[1] * 100}%`, top: `${h[2] * 100}%` } }) : el(`i.bx-h.${h}`, { dataset: { h }, style: { cursor: this.cursorOf(h, box) } }))));
        return;
      }
      // Kotak kecil hanya mendapat satu pegangan di luar tepinya, supaya masih bisa digeser.
      const px = this.view.pxPerPt(box.pageIndex);
      const { W, H } = this.size(box);
      const tiny = Math.min(box.wNorm * W, box.hNorm * H) * px < TINY_PX;
      node.classList.toggle('tiny', tiny);
      const shown = tiny ? ['se'] : this.options.keepAspect(box) ? HANDLES.filter((h) => h.length === 2) : HANDLES;
      node.append(...shown.map((h) => el(`i.bx-h.${h}`, { dataset: { h }, style: { cursor: this.cursorOf(h, box) } })));
    }

    /** Arah panah penunjuk ikut berputar bersama kotaknya. */
    cursorOf(handle, box) {
      if (!box.rotation) return '';
      const at = (HANDLES.indexOf(handle) + Math.round(box.rotation / 45)) % 8;
      return ['nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize'][at % 4];
    }

    refresh(id) {
      const box = this.get(id);
      const node = this.nodes.get(id);
      if (!box || box.gone) return;
      if (node?.isConnected && Number(node.parentElement.parentElement.dataset.page) === box.pageIndex) this.fill(box, node);
      else {
        node?.remove();
        this.nodes.delete(id);
        const page = this.view.mounted.get(box.pageIndex);
        if (page) this.drawBox(box, page);
      }
    }

    // -------------------------------------------------------------------------
    // Penunjuk
    // -------------------------------------------------------------------------
    boxOf(target) {
      return this.get(target.closest?.('.bx')?.dataset.id);
    }

    /**
     * Jari di atas kotak menggesernya, di dekat pegangan menariknya, dan di tempat kosong menggambar bila alatnya sedang menggambar.
     * Selain itu jari menggulir. Objek asli halaman memenuhi seluruh kertas, jadi baru bisa digeser setelah dipilih.
     */
    finger({ target, x, y }) {
      if (this.disabled) return null;
      const box = this.boxOf(target);
      if (this.selection.size === 1) {
        const [id] = this.selection;
        const node = this.nodes.get(id);
        const handle = node?.isConnected && S.nearHandle(node.querySelectorAll(':scope > .bx-h'), { x, y }, node, box && box.id !== id);
        if (handle) return handle;
      }
      if (box) {
        const original = this.options.latent?.get(box.id) && !this.selection.has(box.id);
        return this.options.movable(box) && !original ? { use: 'tool', menu: true } : { use: 'page', zoom: false };
      }
      return this.maker ? { use: 'tool' } : null;
    }

    size(box) {
      const p = this.view.pages[box.pageIndex];
      return { W: p.width, H: p.height };
    }

    /** Kotak tegak yang membungkus kotak berputar. */
    outer(box) {
      if (!box.rotation) return box;
      const { W, H } = this.size(box);
      const [w, h] = [box.wNorm * W, box.hNorm * H];
      const [a, b] = [spin(w, h, box.rotation), spin(w, -h, box.rotation)];
      const [ow, oh] = [Math.max(Math.abs(a[0]), Math.abs(b[0])) / W, Math.max(Math.abs(a[1]), Math.abs(b[1])) / H];
      return { ...box, xNorm: box.xNorm + (box.wNorm - ow) / 2, yNorm: box.yNorm + (box.hNorm - oh) / 2, wNorm: ow, hNorm: oh };
    }

    /** Sejauh mana kotak boleh digeser: utuh di dalam halaman, atau cukup titik tengahnya bila `loose`. */
    room(box) {
      const span = (at, length) => (this.options.loose ? [Math.min(0, -at - length / 2), Math.max(0, 1 - at - length / 2)] : [-at, Math.max(-at, 1 - length - at)]);
      return { x: span(box.xNorm, box.wNorm), y: span(box.yNorm, box.hNorm) };
    }

    down(e) {
      const { root } = this.view;
      if (this.disabled || e.button !== 0 || !this.view.pages.length) return;
      const r = root.getBoundingClientRect();
      if (e.target === root && (e.clientX - r.left > root.clientWidth || e.clientY - r.top > root.clientHeight)) return; // bilah gulir
      if (e.target.closest('input, textarea, select, button, a, [contenteditable="true"]')) return;
      e.preventDefault();
      root.focus({ preventScroll: true });
      root.setPointerCapture(e.pointerId);
      const at = this.view.locate(e.clientX, e.clientY);
      const base = { x: e.clientX, y: e.clientY, moved: false, at };
      const box = this.boxOf(e.target);
      const handle = e.target.closest('.bx-h')?.dataset.h;
      if (handle) this.drag = { ...base, kind: HANDLES.includes(handle) ? 'resize' : handle === 'turn' ? 'turn' : 'handle', handle, box, start: { ...box } };
      else if (box) {
        const before = this.selection.has(box.id) && this.selection.size === 1;
        if (this.options.multi && (e.shiftKey || e.ctrlKey)) {
          const next = new Set(this.selection);
          if (!next.delete(box.id)) next.add(box.id);
          this.select([...next]);
          if (!next.has(box.id)) return;
        } else if (!this.selection.has(box.id)) this.select([box.id]);
        const here = this.view.locateOn(box.pageIndex, e.clientX, e.clientY);
        const { W, H } = this.size(box);
        const starts = this.options.movable(box) ? this.selected().filter((b) => this.options.movable(b)).map((b) => ({ ...b })) : [];
        this.drag = { ...base, kind: starts.length ? 'move' : 'still', box, before, grab: { x: (here.x - box.xNorm) * W, y: (here.y - box.yNorm) * H }, starts };
      } else if (this.maker) this.drag = at?.inside ? { ...base, kind: 'draw' } : null;
      else this.drag = { ...base, kind: this.options.multi ? 'pick' : 'none', keep: e.shiftKey || e.ctrlKey ? [...this.selection] : [] };
    }

    move(e) {
      const d = this.drag;
      if (!d) return;
      d.last = e;
      if (!d.moved) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 3) return;
        d.moved = true;
        if (EDITS.has(d.kind)) {
          this.checkpoint();
          this.claim(d.kind === 'move' ? d.starts.map((s) => s.id) : [d.box.id]);
          d.box = this.get(d.box.id);
          this.options.onDragStart?.(d.kind === 'move' ? d.starts.map((s) => this.get(s.id)) : [d.box], d.kind);
        }
      }
      if (d.kind === 'move') this.moveBoxes(d, e);
      else if (d.kind === 'resize') this.resizeBox(d, e);
      else if (d.kind === 'turn') this.turnBox(d, e);
      else if (d.kind === 'handle') {
        this.options.onHandle?.(d.box, d.start, d.handle, this.view.locateOn(d.box.pageIndex, e.clientX, e.clientY), e);
        this.fill(d.box, this.nodes.get(d.box.id));
        this.options.onDrag?.(d.box);
      }
      else if (d.kind === 'draw' || d.kind === 'pick') this.stretch(d, e);
    }

    moveBoxes(d, e) {
      let at = this.view.locateOn(d.box.pageIndex, e.clientX, e.clientY);
      const { crossPage } = this.options;
      if ((typeof crossPage === 'function' ? crossPage(d.box) : crossPage) && d.starts.length === 1 && !at.inside) {
        const over = this.view.locate(e.clientX, e.clientY);
        if (over.inside && over.page !== d.box.pageIndex) {
          // Ukuran di kertas tetap sama walaupun halaman tujuan lebih besar atau lebih kecil.
          const from = this.size(d.box);
          const to = this.size({ pageIndex: over.page });
          Object.assign(d.box, { pageIndex: over.page, wNorm: Math.min(1, (d.box.wNorm * from.W) / to.W), hNorm: Math.min(1, (d.box.hNorm * from.H) / to.H) });
          d.starts = [{ ...d.box }];
          this.refresh(d.box.id);
          at = over;
        }
      }
      const { W, H } = this.size(d.box);
      const start = d.starts.find((s) => s.id === d.box.id) || d.starts[0];
      let dx = (at.x * W - d.grab.x) / W - start.xNorm;
      let dy = (at.y * H - d.grab.y) / H - start.yNorm;
      if (e.shiftKey && d.starts.length) Math.abs(dx * W) > Math.abs(dy * H) ? (dy = 0) : (dx = 0);
      if (!e.altKey && !e.ctrlKey) {
        const snap = this.snap({ ...start, xNorm: start.xNorm + dx, yNorm: start.yNorm + dy });
        dx += snap.dx;
        dy += snap.dy;
      } else this.guides(null);
      for (const s of d.starts) {
        const { x, y } = this.room(s);
        dx = clamp(dx, ...x);
        dy = clamp(dy, ...y);
      }
      for (const s of d.starts) {
        const box = this.get(s.id);
        Object.assign(box, { xNorm: s.xNorm + dx, yNorm: s.yNorm + dy });
        this.place(box);
      }
      this.options.onDrag?.(d.box);
    }

    resizeBox(d, e) {
      const { box, start, handle } = d;
      const { W, H } = this.size(box);
      const at = this.view.locateOn(box.pageIndex, e.clientX, e.clientY);
      if (box.rotation) {
        this.resizeTurned(d, at, e);
        return;
      }
      const min = { w: this.options.minPt / W, h: this.options.minPt / H };
      let x0 = start.xNorm;
      let y0 = start.yNorm;
      let x1 = x0 + start.wNorm;
      let y1 = y0 + start.hNorm;
      const { loose } = this.options;
      const x = loose ? at.x : clamp(at.x, 0, 1);
      const y = loose ? at.y : clamp(at.y, 0, 1);
      const west = handle.includes('w');
      const north = handle.includes('n');
      if (west) x0 = Math.min(x, x1 - min.w);
      if (handle.includes('e')) x1 = Math.max(x, x0 + min.w);
      if (north) y0 = Math.min(y, y1 - min.h);
      if (handle.includes('s')) y1 = Math.max(y, y0 + min.h);
      if (this.options.keepAspect(box, handle) || (e.shiftKey && handle.length === 2)) {
        // Skala terbesar dari dua arah, dibatasi supaya kotak tidak keluar halaman.
        const room = loose ? { x: Infinity, y: Infinity } : { x: west ? start.xNorm + start.wNorm : 1 - start.xNorm, y: north ? start.yNorm + start.hNorm : 1 - start.yNorm };
        const k = Math.min(Math.max((x1 - x0) / start.wNorm, (y1 - y0) / start.hNorm), room.x / start.wNorm, room.y / start.hNorm);
        const w = start.wNorm * k;
        const h = start.hNorm * k;
        if (west) x0 = x1 - w;
        else x1 = x0 + w;
        if (north) y0 = y1 - h;
        else y1 = y0 + h;
        this.guides(null);
      } else if (!e.altKey && !e.ctrlKey) {
        const rect = { ...box, xNorm: x0, yNorm: y0, wNorm: x1 - x0, hNorm: y1 - y0 };
        const snap = this.snap(rect, west ? ['l'] : handle.includes('e') ? ['r'] : [], north ? ['t'] : handle.includes('s') ? ['b'] : []);
        if (west) x0 += snap.dx;
        else if (handle.includes('e')) x1 += snap.dx;
        if (north) y0 += snap.dy;
        else if (handle.includes('s')) y1 += snap.dy;
      } else this.guides(null);
      Object.assign(box, { xNorm: x0, yNorm: y0, wNorm: x1 - x0, hNorm: y1 - y0 });
      this.place(box);
      this.options.onDrag?.(box);
    }

    /** Ubah ukuran kotak yang miring: penunjuk dibaca dalam kerangka kotak, dan sisi seberangnya tetap di tempat. */
    resizeTurned({ box, start, handle }, at, e) {
      const { W, H } = this.size(box);
      const [w, h] = [start.wNorm * W, start.hNorm * H];
      const [cx, cy] = [start.xNorm * W + w / 2, start.yNorm * H + h / 2];
      const [x, y] = spin(at.x * W - cx, at.y * H - cy, -start.rotation);
      const min = this.options.minPt;
      let [x0, y0, x1, y1] = [-w / 2, -h / 2, w / 2, h / 2];
      if (handle.includes('w')) x0 = Math.min(x, x1 - min);
      if (handle.includes('e')) x1 = Math.max(x, x0 + min);
      if (handle.includes('n')) y0 = Math.min(y, y1 - min);
      if (handle.includes('s')) y1 = Math.max(y, y0 + min);
      if (this.options.keepAspect(box, handle) || (e.shiftKey && handle.length === 2)) {
        const k = Math.max((x1 - x0) / w, (y1 - y0) / h);
        if (handle.includes('w')) x0 = x1 - w * k;
        else x1 = x0 + w * k;
        if (handle.includes('n')) y0 = y1 - h * k;
        else y1 = y0 + h * k;
      }
      const [dx, dy] = spin((x0 + x1) / 2, (y0 + y1) / 2, start.rotation);
      const [nw, nh] = [x1 - x0, y1 - y0];
      Object.assign(box, { xNorm: (cx + dx - nw / 2) / W, yNorm: (cy + dy - nh / 2) / H, wNorm: nw / W, hNorm: nh / H });
      this.place(box);
      this.options.onDrag?.(box);
    }

    /** Putar mengikuti penunjuk; dekat kelipatan 45 derajat kotaknya menempel (Alt: bebas). */
    turnBox({ box }, e) {
      const { W, H } = this.size(box);
      const at = this.view.locateOn(box.pageIndex, e.clientX, e.clientY);
      const raw = (Math.atan2((at.y - box.yNorm - box.hNorm / 2) * H, (at.x - box.xNorm - box.wNorm / 2) * W) * 180) / Math.PI + 90;
      const near = Math.round(raw / 45) * 45;
      const angle = e.shiftKey ? Math.round(raw / 15) * 15 : !e.altKey && Math.abs(raw - near) < 4 ? near : Math.round(raw * 10) / 10;
      box.rotation = ((angle % 360) + 360) % 360;
      this.place(box);
      this.options.onDrag?.(box);
    }

    /** Geser kecil supaya tepi kotak sejajar dengan kotak lain atau tengah halaman; garis bantunya ditampilkan. */
    snap(area, xs = ['l', 'c', 'r'], ys = ['t', 'm', 'b']) {
      const rect = this.outer(area);
      const { W, H } = this.size(rect);
      const px = this.view.pxPerPt(rect.pageIndex);
      const apart = (b) => Math.hypot((b.xNorm + b.wNorm / 2 - rect.xNorm - rect.wNorm / 2) * W, (b.yNorm + b.hNorm / 2 - rect.yNorm - rect.hNorm / 2) * H);
      let still = this.onPage(rect.pageIndex).filter((b) => b.id !== rect.id && !(rect.id && this.selection.has(b.id))).map((b) => this.outer(b));
      if (still.length > MAX_SNAP) still = still.map((b) => [apart(b), b]).sort((a, b) => a[0] - b[0]).slice(0, MAX_SNAP).map(([, b]) => b);
      const find = (edges, lines, limit) => {
        let best = null;
        for (const edge of edges) {
          for (const line of lines) {
            const gap = line - edge;
            if (Math.abs(gap) < limit && (!best || Math.abs(gap) < Math.abs(best.gap))) best = { gap, line };
          }
        }
        return best;
      };
      const edgeX = { l: rect.xNorm, c: rect.xNorm + rect.wNorm / 2, r: rect.xNorm + rect.wNorm };
      const edgeY = { t: rect.yNorm, m: rect.yNorm + rect.hNorm / 2, b: rect.yNorm + rect.hNorm };
      const x = find(xs.map((k) => edgeX[k]), [0.5, ...still.flatMap((b) => [b.xNorm, b.xNorm + b.wNorm / 2, b.xNorm + b.wNorm])], SNAP_PX / (W * px));
      const y = find(ys.map((k) => edgeY[k]), [0.5, ...still.flatMap((b) => [b.yNorm, b.yNorm + b.hNorm / 2, b.yNorm + b.hNorm])], SNAP_PX / (H * px));
      this.guides(this.view.mounted.get(rect.pageIndex), x?.line, y?.line);
      return { dx: x?.gap || 0, dy: y?.gap || 0 };
    }

    guides(page, x, y) {
      this.lines?.forEach((n) => n.remove());
      this.lines = [];
      if (!page) return;
      if (x !== undefined) this.lines.push(page.overlay.appendChild(el('i.bx-guide.v', { style: { left: `${x * 100}%` } })));
      if (y !== undefined) this.lines.push(page.overlay.appendChild(el('i.bx-guide.h', { style: { top: `${y * 100}%` } })));
    }

    stretch(d, e) {
      const at = this.view.locateOn(d.at.page, e.clientX, e.clientY);
      const x = clamp(at.x, 0, 1);
      const y = clamp(at.y, 0, 1);
      const [sx, sy] = [clamp(d.at.x, 0, 1), clamp(d.at.y, 0, 1)];
      d.area = { pageIndex: d.at.page, xNorm: Math.min(sx, x), yNorm: Math.min(sy, y), wNorm: Math.abs(x - sx), hNorm: Math.abs(y - sy) };
      const page = this.view.mounted.get(d.at.page);
      if (!page) return;
      d.ghost ||= page.overlay.appendChild(el(`div.bx-new${d.kind === 'pick' ? '.pick' : ''}`));
      this.place(d.area, d.ghost);
      if (d.kind !== 'pick') return;
      const a = d.area;
      const inside = this.onPage(a.pageIndex).map((b) => this.outer(b)).filter((b) => b.xNorm < a.xNorm + a.wNorm && b.xNorm + b.wNorm > a.xNorm && b.yNorm < a.yNorm + a.hNorm && b.yNorm + b.hNorm > a.yNorm);
      this.select([...new Set([...d.keep, ...inside.map((b) => b.id)])]);
    }

    up(e) {
      const d = this.drag;
      if (!d) return;
      this.drag = null;
      d.ghost?.remove();
      this.guides(null);
      if (!d.moved) {
        if (d.kind === 'move' || d.kind === 'still') {
          if (e.shiftKey || e.ctrlKey) return;
          if (this.selection.size > 1) this.select([d.box.id]);
          else this.options.onClick?.(d.box, e, d.before);
        } else if (d.kind === 'draw') this.options.onEmptyClick?.(d.at);
        else if (d.kind === 'pick' || d.kind === 'none') {
          this.select(d.keep);
          if (d.at?.inside) this.options.onEmptyClick?.(d.at);
        }
        return;
      }
      if (d.kind === 'draw' && d.area) {
        const { W, H } = this.size(d.area);
        if (d.area.wNorm * W < this.options.minPt || d.area.hNorm * H < this.options.minPt) return;
        const made = this.maker?.(d.area);
        if (made) this.add(made);
      } else if (EDITS.has(d.kind)) {
        this.refresh(d.box.id);
        this.options.onDragEnd?.();
        this.options.onSelect?.(this.selected());
        this.changed(d.kind);
      }
    }

    /** Batalkan seretan yang sedang berjalan. */
    cancel() {
      const d = this.drag;
      if (!d) return false;
      this.drag = null;
      d.ghost?.remove();
      this.guides(null);
      if (d.moved && EDITS.has(d.kind)) {
        this.boxes = this.past.pop();
        this.redraw();
        this.options.onDragEnd?.();
        this.options.onSelect?.(this.selected());
      }
      return true;
    }

    // -------------------------------------------------------------------------
    // Papan ketik
    // -------------------------------------------------------------------------
    key(e) {
      if (this.disabled || e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (this.options.onKey?.(e)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const chosen = this.selected();
      const letter = e.ctrlKey && !e.shiftKey && !e.altKey ? e.key.toLowerCase() : '';
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (e.key === 'Escape') {
        if (!this.cancel()) {
          if (!chosen.length) return;
          this.select([]);
        }
      } else if (letter === 'v') {
        if (this.options.systemPaste || !this.paste()) return;
      } else if (!chosen.length || e.altKey) return;
      else if (letter === 'c') this.copy();
      else if (letter === 'x') {
        this.copy();
        this.remove();
      } else if (letter === 'd') this.duplicate();
      else if (step) this.nudge(chosen, step, e);
      else if (e.key === 'Delete' || e.key === 'Backspace') this.remove(chosen.filter((b) => b.removable !== false).map((b) => b.id));
      else if (e.key === 'Enter') this.options.onOpen?.(chosen[0]);
      else return;
      e.preventDefault();
      e.stopPropagation();
    }

    /** Tombol panah menggeser 1 titik (Shift: 10); Ctrl+panah mengubah ukuran. */
    nudge(chosen, [dx, dy], e) {
      const by = e.shiftKey ? 10 : 1;
      const grow = e.ctrlKey;
      const list = chosen.filter((b) => (grow ? this.options.resizable(b) && !this.options.keepAspect(b) : this.options.movable(b)));
      if (!list.length) return;
      this.update(
        list.map((b) => b.id),
        (b) => {
          const { W, H } = this.size(b);
          const [x, y] = [(dx * by) / W, (dy * by) / H];
          const room = this.room(b);
          return grow
            ? { wNorm: clamp(b.wNorm + x, this.options.minPt / W, Math.max(b.wNorm, 1 - b.xNorm)), hNorm: clamp(b.hNorm + y, this.options.minPt / H, Math.max(b.hNorm, 1 - b.yNorm)) }
            : { xNorm: b.xNorm + clamp(x, ...room.x), yNorm: b.yNorm + clamp(y, ...room.y) };
        },
        { merge: `nudge-${grow}-${list.map((b) => b.id).join()}` }
      );
      this.options.onSelect?.(this.selected());
    }

    // -------------------------------------------------------------------------
    // Rapikan beberapa kotak sekaligus; kotak yang pertama dipilih menjadi acuan.
    // -------------------------------------------------------------------------
    arrange(kind) {
      const ids = [...this.selection];
      const list = ids.map((id) => this.get(id)).filter((b) => b && this.options.movable(b));
      const lead = list[0];
      if (list.length < 2) return;
      const same = list.filter((b) => b.pageIndex === lead.pageIndex);
      const patch = {
        left: () => ({ xNorm: lead.xNorm }),
        right: (b) => ({ xNorm: lead.xNorm + lead.wNorm - b.wNorm }),
        center: (b) => ({ xNorm: lead.xNorm + (lead.wNorm - b.wNorm) / 2 }),
        top: () => ({ yNorm: lead.yNorm }),
        bottom: (b) => ({ yNorm: lead.yNorm + lead.hNorm - b.hNorm }),
        middle: (b) => ({ yNorm: lead.yNorm + (lead.hNorm - b.hNorm) / 2 }),
        width: () => ({ wNorm: lead.wNorm }),
        height: () => ({ hNorm: lead.hNorm }),
        size: () => ({ wNorm: lead.wNorm, hNorm: lead.hNorm }),
      }[kind];
      if (patch) {
        this.update(
          same.map((b) => b.id),
          (b) => {
            const next = { ...b, ...patch(b) };
            return { ...next, xNorm: clamp(next.xNorm, 0, Math.max(0, 1 - next.wNorm)), yNorm: clamp(next.yNorm, 0, Math.max(0, 1 - next.hNorm)) };
          }
        );
        return;
      }
      // Jarak antarkotak disamakan; kotak paling ujung tetap di tempat.
      const [at, len] = kind === 'spreadX' ? ['xNorm', 'wNorm'] : ['yNorm', 'hNorm'];
      const row = [...same].sort((a, b) => a[at] - b[at]);
      if (row.length < 3) return;
      const last = row[row.length - 1];
      const used = row.reduce((sum, b) => sum + b[len], 0);
      const gap = (last[at] + last[len] - row[0][at] - used) / (row.length - 1);
      const spot = new Map();
      let cursor = row[0][at];
      for (const b of row) {
        spot.set(b.id, cursor);
        cursor += b[len] + gap;
      }
      this.update(
        row.map((b) => b.id),
        (b) => ({ [at]: spot.get(b.id) })
      );
    }
  }

  S.BoxLayer = BoxLayer;
})();

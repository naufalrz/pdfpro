// ============================================================================
// JARI — sentuhan di halaman dan di daftar yang bisa disusun ulang.
//
// Alat-alat ditulis untuk penunjuk yang menekan, menyeret, lalu melepas. Jari juga dipakai untuk menggulir, dan
// baru sesudah bergerak ketahuan maksudnya. Jadi kejadian jari ditahan dulu di sini, sebelum sampai ke alat:
//   geser        → Chromium yang menggulir, lengkap dengan momentumnya; alat tidak mendengar apa pun
//   ketuk        → alat menerima tekan dan lepas seperti klik
//   tekan lama   → menu klik kanan saat dilepas, atau menyeret seperti mouse bila jarinya lalu digeser
//   dua jari     → memperbesar dan menggeser; yang sedang diseret alat dibatalkan
// Alat gambar dan benda yang dipegang menerima jarinya langsung, lihat `rule`. Mouse tidak ditahan sama sekali.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;

  const SLOP = 10; // sejauh ini jari masih dianggap diam
  const HOLD_MS = 500;
  const DOUBLE_MS = 320;
  const DOUBLE_PX = 32;
  const PINCH_PX = 12; // jarak dua jari yang hanya menggeser selalu berubah sedikit; itu belum memperbesar
  const PEN_MS = 700; // telapak tangan menyentuh layar tepat sebelum atau sesudah pena
  const GLIDE_MS = 80; // sentuhan selagi halaman meluncur menghentikannya, bukan mengeklik
  const REACH = 24;
  const CONTROLS = 'input, textarea, select, button, a, [contenteditable]'; // selalu menerima ketukannya sendiri, walau dekat pegangan
  const TOUCH_EVENTS = ['touchmove', 'touchend', 'touchcancel'];

  const copies = new WeakSet(); // kejadian yang dikirim dari sini, tidak ditahan lagi

  class Fingers {
    /**
     * @param root elemen yang menggulir
     * @param options
     *   rule({ target, x, y })   → { use, node?, dx?, dy?, menu?, freehand?, hold?, lift?, clicks?, zoom? } atau null
     *       use 'page'  jari menggulir; ketukannya diteruskan (bawaan)
     *       use 'tool'  alat menerima jari sejak menyentuh: menggambar, atau menyeret benda di bawahnya
     *       node, dx, dy  kirim ke elemen lain dengan titik yang digeser (pegangan kecil di dekat ujung jari)
     *       menu        pada 'tool': jari yang diam membuka menu, bukan mengeklik
     *       freehand    pada 'tool': setiap gerakan berarti (pena). Tanpa ini getaran ujung jari yang sedang mengetuk ditahan
     *       hold(x, y)  jari diam cukup lama
     *       lift        elemen yang tampak terangkat sejak itu, tanda bahwa menggeser jari sekarang memindahkannya
     *       clicks      klik keberapa seretan sesudah tekan lama (2 = per kata)
     *       zoom        false = ketukan kedua di sini tetap ketukan biasa
     *   pinch({ x, y, dx, dy, start, scale })   dua jari; tanpa ini jari kedua hanya membatalkan
     *   double(x, y), swipe(dx, dy, edge), edge()
     *   tools       isinya dikerjakan alat: pena tidak menggulir melainkan memilih dan menggambar seperti mouse,
     *               telapak tangan di dekat pena diabaikan, dan fokusnya diatur alat sendiri
     */
    constructor(root, options = {}) {
      Object.assign(this, { root, options, now: null, tap: null, penAt: -Infinity, scrolledAt: -Infinity, by: '', quietUntil: 0 });
      const listen = (name, fn) => root.addEventListener(name, (e) => !copies.has(e) && fn.call(this, e), { capture: true, passive: false });
      listen('pointerdown', this.down);
      for (const name of ['pointermove', 'pointerup', 'pointercancel']) listen(name, this.later);
      listen('touchstart', this.touched);
      listen('contextmenu', this.menu);
      root.addEventListener('scroll', () => (this.scrolledAt = performance.now()), { passive: true });
      this.follow = (e) => (e.type === 'touchmove' ? this.dragged(e) : this.lifted(e));
    }

    // -------------------------------------------------------------------------
    // Kejadian penunjuk
    // -------------------------------------------------------------------------
    down(e) {
      const { tools } = this.options;
      this.by = e.pointerType;
      if (e.pointerType === 'pen' && tools) {
        this.penAt = e.timeStamp;
        this.drop(); // telapak tangannya sering mendarat lebih dulu
      }
      if (e.pointerType !== 'touch') return;
      if (tools && e.timeStamp - this.penAt < PEN_MS) {
        this.by = 'palm';
        e.stopImmediatePropagation();
        return;
      }
      if (!e.isPrimary && this.now) {
        e.stopImmediatePropagation(); // jari kedua ditangani di touchstart, karena selama halaman bergulir kejadian penunjuk tidak datang
        return;
      }
      clearTimeout(this.now?.timer);
      const { clientX: x, clientY: y, target } = e;
      const rule = this.options.rule?.({ target, x, y }) || { use: 'page' };
      const g = (this.now = { id: e.pointerId, first: e, target, x0: x, y0: y, x, y, state: 'wait', moved: false, sent: false, rule, edge: this.options.edge?.() });
      if (target.closest(CONTROLS) || (target.closest('.keep') && !rule.node)) {
        g.state = 'free';
        return;
      }
      if (rule.use === 'tool') {
        g.state = 'tool';
        g.sent = true;
        if (rule.menu) g.timer = setTimeout(() => this.held(), HOLD_MS);
        if (!rule.node) return;
        e.stopImmediatePropagation();
        this.send('pointerdown', e);
        return;
      }
      e.stopImmediatePropagation();
      if (tools) e.preventDefault(); // tanpa ini mousedown menyusul dan memindahkan fokus yang baru dipasang alat
      if (performance.now() - this.scrolledAt < GLIDE_MS) g.moved = true;
      else g.timer = setTimeout(() => this.held(), HOLD_MS);
    }

    /** Lanjutan sebuah sentuhan: digeser, diangkat, atau dibatalkan Chromium karena halamannya mulai bergulir. */
    later(e) {
      if (e.pointerType === 'pen') this.penAt = e.timeStamp;
      if (e.pointerType !== 'touch') return;
      const g = this.now;
      if (g?.state === 'free' && e.pointerId === g.id) return;
      const mine = g?.state === 'tool' && e.pointerId === g.id;
      if (mine && e.type === 'pointermove') g.moved ||= g.rule.freehand || Math.hypot(e.clientX - g.x0, e.clientY - g.y0) > SLOP;
      // Yang memegang alat tanpa perantara menerima kejadian aslinya, supaya titik di antara dua bingkai layar tidak hilang.
      const direct = mine && !g.rule.node && (g.moved || e.type !== 'pointermove');
      if (e.type === 'pointercancel' || !direct) e.stopImmediatePropagation();
      if (!g || e.pointerId !== g.id) return;
      if (e.type === 'pointercancel') this.taken(g);
      else {
        Object.assign(g, { x: e.clientX, y: e.clientY });
        if (e.type === 'pointermove') this.moved(g, e);
        else this.released(g, e);
      }
    }

    taken(g) {
      clearTimeout(g.timer);
      if (g.state === 'tool') this.abort();
      else if (g.state === 'wait' || g.state === 'held') g.state = 'scroll';
    }

    moved(g, e) {
      const far = Math.hypot(g.x - g.x0, g.y - g.y0);
      if (g.state === 'tool') {
        if (g.rule.node && g.moved) this.send('pointermove', e);
      } else if (g.state === 'wait' && far > SLOP) {
        g.moved = true;
        clearTimeout(g.timer);
      } else if (g.state === 'held' && far > SLOP) {
        g.state = 'tool';
        g.moved = true;
        this.send('pointerdown', g.first, { x: g.x0, y: g.y0, detail: g.rule.clicks });
        this.send('pointermove', e);
      }
    }

    released(g, e) {
      clearTimeout(g.timer);
      if (g.state === 'tool') {
        if (g.rule.node) this.send('pointerup', e);
        return;
      }
      if (g.state === 'held') this.openMenu(g);
      if (g.state !== 'wait' || g.moved) {
        this.tap = null;
        return;
      }
      const { tap } = this;
      const twice = this.options.double && g.rule.zoom !== false && tap && e.timeStamp - tap.t < DOUBLE_MS && Math.hypot(g.x - tap.x, g.y - tap.y) < DOUBLE_PX;
      this.tap = twice ? null : { t: e.timeStamp, x: g.x, y: g.y };
      if (twice) {
        g.state = 'spent';
        this.options.double(g.x, g.y);
      } else {
        this.send('pointerdown', g.first, { x: g.x0, y: g.y0 });
        this.send('pointerup', e);
      }
    }

    // -------------------------------------------------------------------------
    // Kejadian sentuh: satu-satunya tempat gulir bisa ditahan, dan tetap datang selama halaman bergulir
    // -------------------------------------------------------------------------
    /** Jari di dalam elemen ini. Tangan yang memegang tablet bisa ikut menyentuh bagian lain layar, dan itu bukan jari kedua. */
    inside({ touches }) {
      return [...touches].filter(({ target }) => this.root.contains(target) || !target.isConnected);
    }

    touched(e) {
      // Elemen yang disentuh bisa dilepas dari halaman sebelum jarinya diangkat, dan kejadiannya hanya datang ke elemen itu.
      for (const name of TOUCH_EVENTS) e.target.addEventListener(name, this.follow, { passive: false });
      if (this.by === 'palm') {
        if (e.cancelable) e.preventDefault();
        return;
      }
      const g = this.now;
      const touches = this.inside(e);
      if (touches.length < 2 || !g || (g.state === 'pinch' && this.span(e.touches))) return;
      if (e.cancelable) e.preventDefault();
      this.drop();
      if (!this.options.pinch) return;
      g.state = 'pinch';
      g.pair = touches.slice(0, 2).map((t) => t.identifier);
      Object.assign(g, this.span(e.touches), { scale: 0 });
    }

    /** Jarak dan titik tengah dua jari; null bila salah satunya sudah diangkat. */
    span(touches) {
      const [a, b] = this.now.pair.map((id) => [...touches].find((t) => t.identifier === id));
      return a && b ? { gap: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), mid: { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 } } : null;
    }

    dragged(e) {
      const g = this.now;
      const held = this.by === 'pen' ? this.options.tools : this.by === 'palm' || ['tool', 'held', 'pinch', 'spent'].includes(g?.state);
      if (held && e.cancelable) e.preventDefault();
      const now = g?.state === 'pinch' && this.span(e.touches);
      if (!now) return;
      const start = !g.scale && Math.abs(now.gap - g.gap) > PINCH_PX;
      if (start) Object.assign(g, { gap: now.gap, scale: 1 });
      // Gulir yang dimulai satu jari diteruskan Chromium mengikuti titik tengahnya; selain itu halamannya digeser di sini.
      const own = e.cancelable;
      this.options.pinch({ x: now.mid.x, y: now.mid.y, dx: own ? now.mid.x - g.mid.x : 0, dy: own ? now.mid.y - g.mid.y : 0, start, scale: g.scale ? now.gap / g.gap : 0 });
      g.mid = now.mid;
    }

    lifted(e) {
      const g = this.now;
      if ((this.by === 'palm' || ['held', 'pinch', 'spent'].includes(g?.state)) && e.cancelable) e.preventDefault(); // jari yang diangkat ini bukan klik
      if (this.inside(e).length) return;
      for (const name of TOUCH_EVENTS) e.target.removeEventListener(name, this.follow);
      if (!g) return;
      clearTimeout(g.timer);
      if (e.type === 'touchcancel') this.abort();
      g.rule.lift?.classList.remove('lifted');
      this.now = null;
      if (g.state !== 'free') this.quietUntil = e.timeStamp + 700;
      const last = e.changedTouches[0];
      if (last && e.type === 'touchend' && (g.state === 'scroll' || (g.state === 'wait' && g.moved))) this.options.swipe?.(last.clientX - g.x0, last.clientY - g.y0, g.edge);
    }

    // -------------------------------------------------------------------------
    // Tekan lama dan menu
    // -------------------------------------------------------------------------
    held() {
      const g = this.now;
      if (!g || g.moved) return;
      this.abort();
      Object.assign(g, { state: 'held', x0: g.x, y0: g.y });
      g.rule.lift?.classList.add('lifted');
      g.rule.hold?.(g.x, g.y);
    }

    openMenu({ x, y, target }) {
      const at = document.elementFromPoint(x, y);
      const e = new PointerEvent('contextmenu', { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 2, pointerType: 'touch' });
      copies.add(e);
      (this.root.contains(at) ? at : target).dispatchEvent(e);
    }

    /** Windows mengirim menu klik kanan sendiri saat jari yang ditekan lama diangkat; menu dari sini sudah lebih dulu terbuka. */
    menu(e) {
      const busy = this.now ? this.now.state !== 'free' : e.timeStamp < this.quietUntil;
      if (e.pointerType !== 'touch' || !busy) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }

    // -------------------------------------------------------------------------
    // Meneruskan ke alat
    // -------------------------------------------------------------------------
    send(type, e, { x = e.clientX, y = e.clientY, detail = 0 } = {}) {
      const g = this.now;
      const { node = g.target, dx = 0, dy = 0 } = g.rule;
      const copy = new PointerEvent(type, {
        ...{ bubbles: true, cancelable: true, composed: true, view: window, detail },
        ...{ pointerId: e.pointerId, pointerType: 'touch', isPrimary: true, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1 },
        ...{ clientX: x + dx, clientY: y + dy, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey },
      });
      copies.add(copy);
      if (type === 'pointerdown') g.sent = true;
      (node.isConnected ? node : this.root).dispatchEvent(copy);
    }

    /** Batalkan yang sedang dikerjakan alat dengan jari ini, seolah penunjuknya dibatalkan. */
    abort() {
      const g = this.now;
      if (g?.state !== 'tool') return;
      if (g.sent) this.send('pointercancel', g.first, { x: g.x, y: g.y });
      Object.assign(g, { sent: false, state: 'spent' });
    }

    /** Jari ini tidak lagi mengerjakan apa pun, dan mengangkatnya bukan klik. Gulir yang sudah berjalan dibiarkan. */
    drop() {
      const g = this.now;
      if (!g) return;
      clearTimeout(g.timer);
      this.abort();
      if (g.state === 'wait' || g.state === 'held') g.state = 'spent';
    }
  }

  S.fingers = (root, options) => new Fingers(root, options);

  /**
   * Pegangan terdekat dari ujung jari, untuk `rule`. Di dalam bendanya sendiri jangkauannya lebih sempit,
   * supaya benda kecil tetap bisa digeser dan bukan selalu tertarik sudutnya. Di atas benda lain (`other`) juga sempit,
   * supaya tetangganya yang berdempetan tetap bisa diketuk.
   */
  S.nearHandle = (nodes, { x, y }, body, other = false) => {
    const r = body?.getBoundingClientRect();
    const inside = r && x > r.left && x < r.right && y > r.top && y < r.bottom;
    const reach = inside ? Math.min(REACH, Math.max(8, Math.min(r.width, r.height) / 4)) : other ? REACH / 2 : REACH;
    let best = null;
    for (const node of nodes) {
      const h = node.getBoundingClientRect();
      const [dx, dy] = [h.left + h.width / 2 - x, h.top + h.height / 2 - y];
      const far = Math.hypot(dx, dy);
      if (far <= reach && (!best || far < best.far)) best = { far, node, dx, dy };
    }
    return best && { use: 'tool', node: best.node, dx: best.dx, dy: best.dy };
  };
})();

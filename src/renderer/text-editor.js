// ============================================================================
// TEXT EDITOR — mengetik langsung di atas halaman PDF, dengan huruf, ukuran, dan warna campuran.
//
// Isi disimpan sebagai `runs` ([{ text, fontFamily, fontSize, bold, italic, underline, color }]) dan tidak
// pernah dibaca balik dari DOM: setiap ketikan diterapkan ke `runs`, lalu layar digambar ulang. Dengan begitu
// tidak ada markup buatan Chromium yang ikut masuk ke PDF, dan urungkan bekerja per kata.
// Ukuran mengikuti halaman lewat variabel CSS --pt (piksel layar untuk satu titik PDF).
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { el, clamp } = S.ui;

  // ---------------------------------------------------------------------------
  // Potongan teks bergaya. Daftarnya selalu diganti, tidak pernah diubah di tempat, jadi aman disimpan di riwayat.
  // ---------------------------------------------------------------------------
  const STYLE = ['fontFamily', 'fontSize', 'bold', 'italic', 'underline', 'color'];
  const alike = (a, b) => STYLE.every((k) => a[k] === b[k]);
  const textOf = (runs) => runs.map((r) => r.text).join('');

  /** Gabungkan tetangga yang gayanya sama dan buang yang kosong; gaya potongan pertama dipertahankan bila teksnya habis. */
  function tidy(runs) {
    const out = [];
    for (const r of runs) {
      if (!r.text) continue;
      const last = out[out.length - 1];
      if (last && alike(last, r)) out[out.length - 1] = { ...last, text: last.text + r.text };
      else out.push(r);
    }
    return out.length ? out : [{ ...runs[0], text: '' }];
  }

  /** Bagian [a, b) dari daftar. */
  function slice(runs, a, b = Infinity) {
    const out = [];
    let at = 0;
    for (const r of runs) {
      const [from, to] = [Math.max(a - at, 0), Math.min(b - at, r.text.length)];
      if (to > from) out.push({ ...r, text: r.text.slice(from, to) });
      at += r.text.length;
    }
    return out;
  }

  /** Gaya yang dipakai ketikan baru: huruf pertama yang ditimpa, atau huruf sebelum kursor di baris yang sama. */
  function styleAt(runs, a, b = a) {
    const text = textOf(runs);
    const at = b > a || a === 0 || text[a - 1] === '\n' ? a : a - 1;
    const [hit] = slice(runs, Math.min(at, Math.max(0, text.length - 1)), Math.min(at, Math.max(0, text.length - 1)) + 1);
    return hit || runs[0];
  }

  const splice = (runs, a, b, text, style = styleAt(runs, a, b)) => tidy([...slice(runs, 0, a), { ...style, text }, ...slice(runs, b)]);
  const paint = (runs, a, b, patch) => tidy([...slice(runs, 0, a), ...slice(runs, a, b).map((r) => ({ ...r, ...patch })), ...slice(runs, b)]);

  /** Nilai yang sama di semua potongan; undefined berarti beragam. */
  const common = (runs, key) => (runs.every((r) => r[key] === runs[0][key]) ? runs[0][key] : undefined);

  S.runs = { STYLE, textOf, tidy, slice, splice, paint, styleAt, common };

  // ---------------------------------------------------------------------------
  // Gaya di layar
  // ---------------------------------------------------------------------------
  const STAND_IN = { Helvetica: 'Arial', Times: 'Times New Roman', 'Times Roman': 'Times New Roman', 'Times-Roman': 'Times New Roman', Courier: 'Courier New', ZapfDingbats: 'Wingdings' };
  const cssOf = (r) => ({
    fontFamily: `"${String(STAND_IN[r.fontFamily] || r.fontFamily || 'Arial').replace(/["\\]/g, '')}", Arial, sans-serif`,
    fontSize: `calc(var(--pt) * ${r.fontSize})`,
    fontWeight: r.bold ? '700' : '400',
    fontStyle: r.italic ? 'italic' : 'normal',
    textDecoration: r.underline ? 'underline' : 'none',
    color: r.color || '#000',
  });

  const ASCENT = 0.88; // jarak tepi atas kotak ke garis dasar baris pertama, sama dengan hitungan mesin
  const PAUSE_MS = 1200;
  const clean = (text) => String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\t\u00a0]/g, ' ').replace(/[\u0000-\u0009\u000b-\u001f\u200b\ufeff]/g, '');

  class TextEditor {
    /**
     * @param options
     *   runs, align, lineHeight   isi dan bentuk paragraf
     *   wrap                      teks turun baris di lebar kotak; false = kotak melebar mengikuti ketikan
     *   marker                    nomor atau bulatan daftar, hanya diperlihatkan
     *   scan                      tulisan hasil pindai: lebar kotaknya persis selebar tintanya
     *   onChange()                isi atau bentuk berubah
     *   onStyle()                 sorotan berpindah, jadi gaya yang berlaku mungkin berbeda
     *   onExit(alasan)            'escape' | 'next' | 'previous'
     */
    constructor({ runs, align = 'left', lineHeight = 1.2, wrap = true, marker = '', scan = false, ...events }) {
      Object.assign(this, { runs, align, lineHeight, events, marker, past: [], future: [], pending: null, changed: false });
      this.sel = [0, 0];
      this.root = el(`div.te${scan ? '.scan' : ''}${wrap ? '' : '.free'}`, { role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Teks di halaman', spellcheck: false, contentEditable: 'true' });
      this.root.textEditor = this;
      this.root.addEventListener('beforeinput', (e) => this.input(e));
      this.root.addEventListener('compositionend', () => this.adopt());
      this.root.addEventListener('keydown', (e) => this.key(e));
      this.root.addEventListener('dragstart', (e) => e.preventDefault());
      this.root.addEventListener('drop', (e) => e.preventDefault());
      this.root.addEventListener('focus', () => {
        this.showRange(false);
        this.select(...this.sel);
      });
      this.root.addEventListener('blur', () => this.showRange(true));
      this.watch = () => this.follow();
      document.addEventListener('selectionchange', this.watch);
      this.render();
    }

    /** Berhenti menerima ketikan; tampilannya masih bisa dipakai sebagai gambar sementara. */
    destroy() {
      document.removeEventListener('selectionchange', this.watch);
      this.showRange(false);
      this.root.contentEditable = 'false';
    }

    get text() {
      return textOf(this.runs);
    }

    // -------------------------------------------------------------------------
    // Gambar
    // -------------------------------------------------------------------------
    render() {
      const { root, runs, text } = this;
      const focused = document.activeElement === root;
      // Font kotaknya ikut menentukan tinggi baris: bila berbeda dari font tulisannya, barisnya lebih renggang daripada hasil mesin.
      const { fontFamily, fontSize } = cssOf(runs.reduce((a, r) => (r.fontSize < a.fontSize ? r : a)));
      Object.assign(root.style, { textAlign: this.align, lineHeight: String(this.lineHeight), fontFamily, fontSize });
      root.dataset.align = this.align;
      root.replaceChildren(...runs.map((r) => el('span', { style: cssOf(r) }, r.text)));
      // Baris kosong di ujung hanya terlihat bila ada pemutus baris sesudahnya.
      if (!text || text.endsWith('\n')) root.append(el('br'));
      if (this.marker) root.append(el('i.te-marker', { contentEditable: 'false', style: cssOf(runs[0]) }, this.marker));
      this.settle();
      if (focused) this.select(...this.sel);
      else this.showRange(true);
    }

    /** Letakkan baris pertama di garis dasar yang dipakai mesin, supaya huruf tidak melompat saat mulai mengetik. */
    settle() {
      const { root } = this;
      if (!root.isConnected) return;
      const probe = el('i.te-probe');
      root.style.marginTop = '0';
      root.prepend(probe);
      const base = probe.offsetTop + probe.offsetHeight;
      probe.remove();
      const pt = parseFloat(getComputedStyle(root).getPropertyValue('--pt')) || 1;
      const first = slice(this.runs, 0, clamp(this.text.split('\n')[0].length, 1, 80));
      const size = Math.max(...(first.length ? first : this.runs).map((r) => r.fontSize));
      root.style.marginTop = `calc(var(--pt) * ${(ASCENT * size - base / pt).toFixed(3)})`;
    }

    /** Ukuran isi dalam titik PDF. */
    measure() {
      const pt = parseFloat(getComputedStyle(this.root).getPropertyValue('--pt')) || 1;
      return { width: this.root.offsetWidth / pt, height: this.root.offsetHeight / pt };
    }

    // -------------------------------------------------------------------------
    // Sorotan: nomor huruf dalam teks, bukan simpul DOM
    // -------------------------------------------------------------------------
    offset(node, at) {
      const range = document.createRange();
      range.selectNodeContents(this.root);
      range.setEnd(node, at);
      return Math.min(range.toString().length, this.text.length);
    }

    point(at) {
      let left = at;
      const spans = [...this.root.querySelectorAll(':scope > span')];
      for (const [i, span] of spans.entries()) {
        const node = span.firstChild;
        if (node && (left <= node.length || i === spans.length - 1)) return [node, Math.min(left, node.length)];
        left -= node?.length || 0;
      }
      return [this.root, 0];
    }

    range(a, b) {
      const range = document.createRange();
      range.setStart(...this.point(a));
      range.setEnd(...this.point(b));
      return range;
    }

    select(a, b = a) {
      this.sel = [a, b];
      const s = document.getSelection();
      s.removeAllRanges();
      s.addRange(this.range(a, b));
    }

    follow() {
      const s = document.getSelection();
      if (!s.rangeCount || !this.root.contains(s.anchorNode) || this.composing) return;
      const r = s.getRangeAt(0);
      const next = [this.offset(r.startContainer, r.startOffset), this.offset(r.endContainer, r.endOffset)];
      if (next[0] === this.sel[0] && next[1] === this.sel[1]) return;
      this.sel = next;
      this.pending = null;
      this.lastKind = null;
      this.events.onStyle?.();
    }

    /** Saat fokus pindah ke kolom sifat, sorotannya tetap diperlihatkan supaya jelas bagian mana yang akan berubah. */
    showRange(on) {
      const { highlights } = CSS;
      if (!highlights) return;
      if (on && this.root.isConnected && this.sel[0] !== this.sel[1]) highlights.set('te-sel', new Highlight(this.range(...this.sel)));
      else highlights.delete('te-sel');
    }

    /** @param at { x, y } titik layar tempat kursor diletakkan; tanpa itu di ujung teks */
    focus(at = null) {
      this.settle();
      this.root.focus({ preventScroll: true });
      const hit = at && document.caretPositionFromPoint?.(at.x, at.y);
      if (hit && this.root.contains(hit.offsetNode)) this.select(this.offset(hit.offsetNode, hit.offset));
      else this.select(this.text.length);
      this.events.onStyle?.();
    }

    /** Dipasang ulang ke halaman (misalnya setelah kotaknya digambar ulang): fokus dan sorotan dikembalikan. */
    refocus() {
      this.settle();
      this.root.focus({ preventScroll: true });
      this.select(...this.sel);
    }

    selectAll() {
      this.select(0, this.text.length);
      this.events.onStyle?.();
    }

    // -------------------------------------------------------------------------
    // Mengubah isi
    // -------------------------------------------------------------------------
    /** Langkah urungkan: ketikan beruntun disatukan per kata. */
    record(kind, at = -1, typed = '') {
      const now = performance.now();
      const joined = kind === 'type' && this.lastKind === 'type' && at === this.lastEnd && now - this.lastTime < PAUSE_MS && !/\s$/.test(this.lastTyped);
      if (!joined) {
        this.past.push(this.snapshot());
        this.future = [];
      }
      Object.assign(this, { lastKind: kind, lastTime: now, lastEnd: at + typed.length, lastTyped: typed });
    }

    snapshot() {
      return { runs: this.runs, align: this.align, lineHeight: this.lineHeight, sel: this.sel };
    }

    travel(from, to) {
      if (!from.length) return false;
      to.push(this.snapshot());
      const { sel, ...state } = from.pop();
      Object.assign(this, state, { pending: null, lastKind: null });
      this.sel = sel;
      this.render();
      this.emit();
      return true;
    }

    undo() {
      return this.travel(this.past, this.future);
    }

    redo() {
      return this.travel(this.future, this.past);
    }

    emit() {
      this.changed = this.past.length > 0;
      this.events.onChange?.();
      this.events.onStyle?.();
    }

    replace(a, b, text, kind = 'edit') {
      if (a === b && !text) return;
      this.record(kind === 'type' && a === b ? 'type' : 'edit', a, text);
      this.runs = splice(this.runs, a, b, text, { ...styleAt(this.runs, a, b), ...this.pending });
      if (text) this.pending = null;
      this.sel = [a + text.length, a + text.length];
      this.render();
      this.emit();
    }

    input(e) {
      const type = e.inputType;
      // Ketikan bertahap (papan ketik Asia, aksen) diselesaikan Chromium dulu; hasilnya diambil di adopt().
      if (type === 'insertCompositionText' || e.isComposing) {
        this.composing = true;
        return;
      }
      e.preventDefault();
      let [a, b] = this.sel;
      const [target] = e.getTargetRanges();
      if (target && (type.startsWith('delete') || type === 'insertReplacementText')) [a, b] = [this.offset(target.startContainer, target.startOffset), this.offset(target.endContainer, target.endOffset)];
      if (type.startsWith('delete')) this.replace(a, b, '');
      else if (type === 'insertLineBreak' || type === 'insertParagraph') this.replace(a, b, '\n');
      else if (type.startsWith('insert')) {
        const pasted = type === 'insertFromPaste';
        const text = clean(e.data ?? e.dataTransfer?.getData('text/plain'));
        this.replace(a, b, pasted ? text.replace(/\n$/, '') : text, pasted ? 'edit' : 'type');
      }
    }

    /** Ambil hasil ketikan bertahap: bandingkan isi layar dengan isi tersimpan dan terapkan bedanya. */
    adopt() {
      this.composing = false;
      const before = this.text;
      const after = clean([...this.root.childNodes].filter((n) => !n.classList?.contains('te-marker')).map((n) => n.textContent).join(''));
      let a = 0;
      while (a < before.length && a < after.length && before[a] === after[a]) a++;
      let tail = 0;
      while (tail < before.length - a && tail < after.length - a && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
      if (before === after) this.render();
      else this.replace(a, before.length - tail, after.slice(a, after.length - tail), 'type');
    }

    // -------------------------------------------------------------------------
    // Gaya
    // -------------------------------------------------------------------------
    /** Gaya pada sorotan, atau pada tempat kursor. Kunci yang bernilai undefined berarti beragam. */
    style() {
      const [a, b] = this.sel;
      const runs = b > a ? slice(this.runs, a, b) : [{ ...styleAt(this.runs, a), ...this.pending }];
      return Object.fromEntries(STYLE.map((k) => [k, common(runs, k)]));
    }

    /** Ubah gaya sorotan. Tanpa sorotan, seluruh teks yang berubah. */
    format(patch, { merge = null } = {}) {
      const [a, b] = this.sel[1] > this.sel[0] ? this.sel : [0, Infinity];
      if (!merge || this.lastKind !== merge) this.record(merge || 'edit');
      this.runs = this.text ? paint(this.runs, a, b, patch) : [{ ...this.runs[0], ...patch }];
      this.render();
      this.emit();
    }

    /** Tombol tebal/miring/garis bawah di papan ketik. Tanpa sorotan, berlaku untuk huruf yang diketik berikutnya. */
    toggle(key) {
      const on = this.style()[key] !== true;
      if (this.sel[1] > this.sel[0]) this.format({ [key]: on });
      else {
        this.pending = { ...this.pending, [key]: on };
        this.events.onStyle?.();
      }
    }

    /** Bentuk paragraf: { align, lineHeight }. */
    shape(patch, { merge = null } = {}) {
      if (!merge || this.lastKind !== merge) this.record(merge || 'edit');
      Object.assign(this, patch);
      this.render();
      this.emit();
    }

    key(e) {
      const ctrl = (e.ctrlKey || e.metaKey) && !e.altKey;
      const letter = ctrl ? e.key.toLowerCase() : '';
      const styles = { b: 'bold', i: 'italic', u: 'underline' };
      if (e.key === 'Escape' || (ctrl && e.key === 'Enter')) this.events.onExit?.('escape');
      else if (e.key === 'Tab') this.events.onExit?.(e.shiftKey ? 'previous' : 'next');
      else if (letter === 'z') e.shiftKey ? this.redo() : this.undo();
      else if (letter === 'y') this.redo();
      else if (letter === 'a') this.selectAll();
      else if (styles[letter] && !e.shiftKey) this.toggle(styles[letter]);
      else return;
      e.preventDefault();
      e.stopPropagation();
    }
  }

  S.TextEditor = TextEditor;
})();

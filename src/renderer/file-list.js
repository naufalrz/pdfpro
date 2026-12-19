// ============================================================================
// FILE LIST — daftar file untuk alat yang bekerja dengan banyak file.
// Setiap file diperiksa di latar belakang: jumlah halaman, password, dan gambar mini.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { showToast, formatBytes } = S;
  const { el, icon, iconButton, menu, paintCanvas, clamp, baseName, dirName } = S.ui;

  const extOf = (filePath) => (/\.([^.\\/]+)$/.exec(filePath)?.[1] || '').toLowerCase();
  const IMAGES = new Set(['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff', 'webp']);
  const OFFICE = new Set(['doc', 'docx', 'rtf', 'odt', 'txt', 'md', 'html', 'htm', 'xls', 'xlsx', 'csv', 'ods', 'ppt', 'pptx', 'odp']);
  /** Jenis file menurut ekstensinya: 'pdf' | 'image' | 'office' | null. */
  const kindOf = (filePath) => {
    const ext = extOf(filePath);
    return ext === 'pdf' ? 'pdf' : IMAGES.has(ext) ? 'image' : OFFICE.has(ext) ? 'office' : null;
  };
  /** Isi yang tidak punya folder asal: dari scanner, papan klip, atau alamat web. Teksnya ditampilkan sebagai pengganti nama folder. */
  const originOf = (filePath) => ({ pindai: 'Dari scanner', klip: 'Dari papan klip', web: 'Dari internet' })[/[\\/]pdfpro-(pindai|klip|web)-[^\\/]+[\\/]/i.exec(filePath)?.[1]] || '';
  /** Alamat file lokal yang aman dipakai sebagai src gambar. */
  const fileUrl = (filePath) => `file:///${filePath.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:')}`;

  const CHECKS_AT_ONCE = 2;
  let nextItem = 1;

  class FileList {
    /**
     * @param options
     *   accept       ['pdf','image','office']
     *   reorder      urutan penting dan bisa diubah
     *   unique       file yang sama tidak dimasukkan dua kali
     *   adders       cara lain menambah file: [[ikon, keterangan, jalankan]]
     *   extra(item)  isian tambahan di baris (misalnya rentang halaman)
     *   detail(item) teks tambahan di bawah nama file
     *   onChange()   dipanggil setiap kali isi atau keadaan file berubah
     */
    constructor(options) {
      this.options = { accept: ['pdf'], reorder: true, unique: false, onChange() {}, ...options };
      this.items = [];
      this.queue = [];
      this.checking = 0;
      this.summary = el('div.fl-sum');
      this.list = el(`div.fl${this.options.reorder ? '.sortable' : ''}`, { role: 'list' });
      const sort = iconButton('settings', 'Urutkan', () => this.sortMenu(sort), { text: 'Urutkan', hidden: !this.options.reorder });
      this.root = el(
        'div.fl-wrap',
        {},
        el(
          'div.fl-head',
          {},
          this.summary,
          sort,
          (this.options.adders || []).map(([name, title, run]) => iconButton(name, title, run)),
          iconButton('folder', 'Tambah semua file di sebuah folder', () => this.pickFolder(), { text: 'Tambah Folder', hidden: !this.options.accept.includes('pdf') }),
          iconButton('plus', 'Tambah file', () => this.pick(), { text: 'Tambah File' }),
          iconButton('trash', 'Kosongkan daftar', () => this.clear())
        ),
        this.list
      );
      this.bindDrag();
    }

    // -------------------------------------------------------------------------
    // Isi daftar
    // -------------------------------------------------------------------------
    filters() {
      const { accept } = this.options;
      const groups = { pdf: ['pdf'], image: [...IMAGES].filter((e) => e !== 'webp'), office: [...OFFICE] };
      const all = accept.flatMap((kind) => groups[kind]);
      const named = { pdf: 'Dokumen PDF', image: 'Gambar', office: 'Word, Excel, PowerPoint, teks' };
      return accept.length === 1 ? [{ name: named[accept[0]], extensions: all }] : [{ name: 'Semua yang didukung', extensions: all }, ...accept.map((kind) => ({ name: named[kind], extensions: groups[kind] }))];
    }

    async pick() {
      await this.add(await api.pickFiles({ title: 'Pilih File', filters: this.filters(), multi: true }));
    }

    async pickFolder() {
      const files = await api.pickPdfFolder();
      if (files.length) await this.add(files);
    }

    /** Tambahkan path; folder dibuka isinya. Mengembalikan jumlah yang masuk. */
    async add(paths, { at = this.items.length } = {}) {
      const files = [];
      for (const p of paths || []) {
        if (kindOf(p)) files.push(p);
        else if ((await api.statFile(p)).isDirectory) files.push(...(await api.collectPdfsFromPaths([p])));
        else files.push(p);
      }
      const known = new Set(this.items.map((i) => i.filePath.toLowerCase()));
      const fits = files.filter((p) => this.options.accept.includes(kindOf(p)) || originOf(p)); // halaman web yang baru diambil berupa PDF
      const fresh = fits.filter((p) => !this.options.unique || (!known.has(p.toLowerCase()) && known.add(p.toLowerCase())));
      const skipped = files.length - fits.length;
      if (skipped) showToast(skipped === 1 ? `"${baseName(files.find((p) => !fits.includes(p)))}" bukan jenis file yang didukung di sini.` : `${skipped} file dilewati karena jenisnya tidak didukung di sini.`, 'warning');
      else if (fits.length && !fresh.length) showToast('File itu sudah ada di daftar.', 'info');
      const added = fresh.map((filePath) => ({ id: nextItem++, filePath, fileName: baseName(filePath), folder: dirName(filePath), origin: originOf(filePath), kind: kindOf(filePath), password: '', state: 'reading', pageCount: null, size: null }));
      this.items.splice(at, 0, ...added);
      this.render();
      for (const item of added) this.check(item);
      return added.length;
    }

    remove(item) {
      const at = this.items.indexOf(item);
      if (at < 0) return;
      this.items.splice(at, 1);
      this.render();
    }

    clear() {
      this.items = [];
      this.queue = [];
      this.render();
    }

    move(from, to) {
      const at = to > from ? to - 1 : to;
      if (at === from || at < 0 || at >= this.items.length) return;
      this.items.splice(at, 0, this.items.splice(from, 1)[0]);
      this.render();
    }

    sortMenu(anchor) {
      const by = (compare) => () => {
        this.items.sort(compare);
        this.render();
      };
      const name = (a, b) => a.fileName.localeCompare(b.fileName, 'id', { numeric: true });
      menu(anchor, [
        { label: 'Nama, A ke Z', action: by(name) },
        { label: 'Nama, Z ke A', action: by((a, b) => name(b, a)) },
        { label: 'Tanggal, terlama dulu', action: by((a, b) => (a.mtimeMs || 0) - (b.mtimeMs || 0)) },
        { label: 'Tanggal, terbaru dulu', action: by((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0)) },
        '-',
        { label: 'Balik Urutan', action: () => { this.items.reverse(); this.render(); } },
      ]);
    }

    // -------------------------------------------------------------------------
    // Pemeriksaan file
    // -------------------------------------------------------------------------
    check(item) {
      this.queue.push(item);
      this.pump();
    }

    async pump() {
      while (this.checking < CHECKS_AT_ONCE && this.queue.length) {
        const item = this.queue.shift();
        if (!this.items.includes(item)) continue;
        this.checking++;
        this.inspect(item).finally(() => {
          this.checking--;
          this.pump();
        });
      }
    }

    async inspect(item) {
      const stat = await api.statFile(item.filePath);
      Object.assign(item, { size: stat.size ?? null, mtimeMs: stat.mtimeMs });
      if (!stat.ok) Object.assign(item, { state: 'error', error: 'File tidak ditemukan.' });
      else if (item.kind !== 'pdf') item.state = 'ok';
      else {
        const res = await api.probePdf({ filePath: item.filePath, password: item.password, thumbEdge: 88 });
        const { thumb, ...info } = res;
        if (res.ok) Object.assign(item, { state: 'ok', pageCount: res.pageCount, info, error: '' });
        else if (res.code === 'PASSWORD_REQUIRED' || res.code === 'PASSWORD_WRONG') Object.assign(item, { state: 'locked', error: item.password ? 'Password salah.' : '' });
        else Object.assign(item, { state: 'error', error: res.error });
        if (thumb) item.thumb = paintCanvas(el('canvas'), thumb);
      }
      if (this.items.includes(item)) {
        this.renderRow(item);
        this.renderSummary();
        this.options.onChange();
      }
    }

    /** Coba satu password untuk semua file yang masih terkunci. */
    tryPassword(password) {
      for (const item of this.items.filter((i) => i.state === 'locked')) {
        item.password = password;
        this.check(item);
      }
    }

    /** Tampilkan hasil kerja di baris file: { ok, text, outputPath }. */
    setResult(item, result) {
      item.result = result;
      this.renderRow(item);
    }

    /** Tandai file yang sedang dikerjakan. */
    setBusy(item, on) {
      if (Boolean(item.busy) === on) return;
      item.busy = on;
      this.renderRow(item);
      if (on) item.node.scrollIntoView({ block: 'nearest' });
    }

    /** File ternyata minta password (dokumen Office baru ketahuan saat diubah). */
    lock(item, error) {
      Object.assign(item, { state: 'locked', error, result: null });
      this.renderRow(item);
      this.options.onChange();
    }

    get ready() {
      return this.items.filter((i) => i.state === 'ok');
    }

    /** Alasan daftar belum bisa diproses, atau ''. */
    problem({ min = 1 } = {}) {
      const count = (state) => this.items.filter((i) => i.state === state).length;
      if (this.items.length < min) return min > 1 ? `Tambahkan minimal ${min} file.` : 'Tambahkan file dulu.';
      if (count('reading')) return 'Memeriksa file';
      if (count('locked')) return `${count('locked')} file masih terkunci. Isi password di barisnya atau hapus dari daftar.`;
      if (count('error')) return `${count('error')} file bermasalah. Hapus dari daftar untuk melanjutkan.`;
      return '';
    }

    // -------------------------------------------------------------------------
    // Tampilan
    // -------------------------------------------------------------------------
    render() {
      this.list.replaceChildren(...this.items.map((item) => this.renderRow(item)));
      this.renderSummary();
      this.options.onChange();
    }

    renderSummary() {
      const pages = this.items.reduce((sum, i) => sum + (i.pageCount || 0), 0);
      const size = this.items.reduce((sum, i) => sum + (i.size || 0), 0);
      this.summary.textContent = [`${this.items.length} file`, pages ? `${pages} halaman` : '', size ? formatBytes(size) : ''].filter(Boolean).join(' · ');
    }

    renderRow(item) {
      const old = item.node;
      const at = this.items.indexOf(item);
      const parts = [];
      if (item.pageCount) parts.push(`${item.pageCount} halaman`);
      if (item.size !== null) parts.push(formatBytes(item.size));
      const more = this.options.detail?.(item);
      if (more) parts.push(more);
      parts.push(item.origin || item.folder);
      const picture =
        (item.busy && el('span.spinner')) ||
        item.thumb ||
        (item.kind === 'image' ? el('img', { src: fileUrl(item.filePath), loading: 'lazy', alt: '', draggable: false, onerror: (e) => e.target.replaceWith(icon('image', 18)) }) : item.state === 'reading' ? el('span.spinner') : icon(item.state === 'locked' ? 'lock' : item.state === 'error' ? 'warning' : 'file', 18));
      const node = el(
        `div.fl-row.${item.state}`,
        { role: 'listitem', dataset: { id: item.id } },
        this.options.reorder
          ? el('button.fl-grip', {
              type: 'button',
              title: 'Seret baris ini untuk mengubah urutan, atau tekan Alt+Panah',
              'aria-label': `Urutan ${at + 1}: ${item.fileName}`,
              onkeydown: (e) => {
                const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
                if (!step) return;
                e.preventDefault();
                const now = this.items.indexOf(item);
                this.move(now, step > 0 ? now + 2 : now - 1);
                item.node.querySelector('.fl-grip').focus();
              },
            }, el('span.fl-no', {}, String(at + 1)), icon('grip', 14))
          : null,
        el('div.fl-thumb', {}, picture),
        el(
          'div.fl-main',
          {},
          el('div.fl-name', { title: item.filePath }, item.fileName),
          el('div.fl-info', { title: item.origin ? '' : item.folder }, parts.join(' · ')),
          item.state === 'locked' ? this.passwordRow(item) : null,
          item.state === 'error' ? el('div.fl-bad', {}, item.error) : null,
          item.result ? el(item.result.ok ? 'div.fl-good' : 'div.fl-bad', {}, item.result.text) : null
        ),
        item.result?.outputPath
          ? el(
              'div.fl-out',
              {},
              el('button.btn.btn-sm', { type: 'button', onclick: () => (kindOf(item.result.outputPath) === 'pdf' ? S.reader.open(item.result.outputPath, { password: item.result.password || '' }) : api.openPath(item.result.outputPath)) }, 'Buka'),
              iconButton('folder', 'Tampilkan di folder', () => api.showInFolder(item.result.outputPath))
            )
          : null,
        item.state === 'ok' && !item.result ? this.options.extra?.(item) : null,
        iconButton('close', 'Hapus dari daftar', () => this.remove(item))
      );
      item.node = node;
      if (old?.isConnected) old.replaceWith(node);
      return node;
    }

    passwordRow(item) {
      const input = el('input.input', { type: 'password', placeholder: 'Password file ini', 'aria-label': `Password ${item.fileName}`, value: item.password, autocomplete: 'off' });
      const submit = () => {
        if (!input.value) return;
        item.password = input.value;
        item.state = 'reading';
        this.renderRow(item);
        this.check(item);
      };
      input.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
      return el('div.fl-pass', {}, input, el('button.btn.btn-sm', { type: 'button', onclick: submit }, 'Buka'), item.error ? el('span.fl-bad', {}, item.error) : null);
    }

    // -------------------------------------------------------------------------
    // Seret untuk mengurutkan
    // -------------------------------------------------------------------------
    bindDrag() {
      let drag = null;
      const marker = el('div.fl-marker', { hidden: true });
      const slotAt = (y) => {
        const rows = this.items.map((i) => i.node.getBoundingClientRect());
        const at = rows.findIndex((r) => y < r.top + r.height / 2);
        return at < 0 ? rows.length : at;
      };
      const end = () => {
        if (!drag) return;
        drag.item.node.classList.remove('dragging');
        cancelAnimationFrame(drag.frame);
        marker.hidden = true;
        marker.remove();
        drag = null;
      };
      // Seluruh baris bisa diseret, kecuali isian dan tombol di dalamnya.
      this.list.addEventListener('pointerdown', (e) => {
        const row = this.options.reorder && e.target.closest('.fl-row');
        if (!row || e.button !== 0 || e.target.closest('input, button:not(.fl-grip)')) return;
        drag = { item: this.items.find((i) => i.node === row), y: e.clientY, startY: e.clientY, slot: null };
      });
      this.list.addEventListener('pointermove', (e) => {
        if (!drag) return;
        drag.y = e.clientY;
        if (drag.slot === null) {
          if (Math.abs(e.clientY - drag.startY) < 5) return;
          this.list.setPointerCapture(e.pointerId);
          drag.item.node.classList.add('dragging');
          this.list.append(marker);
          marker.hidden = false;
          const glide = () => {
            if (!drag) return;
            const box = this.list.getBoundingClientRect();
            if (drag.y < box.top + 30) this.list.scrollTop -= 12;
            else if (drag.y > box.bottom - 30) this.list.scrollTop += 12;
            drag.slot = slotAt(drag.y);
            const rows = this.items.map((i) => i.node);
            const edge = drag.slot < rows.length ? rows[drag.slot].offsetTop : rows[rows.length - 1].offsetTop + rows[rows.length - 1].offsetHeight;
            marker.style.top = `${edge - 2}px`;
            drag.frame = requestAnimationFrame(glide);
          };
          glide();
        }
      });
      this.list.addEventListener('pointerup', () => {
        if (!drag) return;
        const { item, slot } = drag;
        end();
        if (slot !== null) this.move(this.items.indexOf(item), clamp(slot, 0, this.items.length));
      });
      this.list.addEventListener('pointercancel', end);
    }
  }

  Object.assign(S, { FileList, kindOf, fileUrl });
})();

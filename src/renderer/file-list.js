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
  const IMAGES = new Set(['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff', 'webp', 'heic', 'heif']);
  // Tidak bisa digambar Chromium dengan benar: HEIC sama sekali tidak, WebP tanpa memperhatikan arah fotonya.
  const CONVERTED = new Set(['webp', 'heic', 'heif']);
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

  /** Lokasi gambar yang bisa dibaca mesin PDF; WebP dan HEIC diubah dulu. null = tidak bisa, dan sebabnya sudah disampaikan. */
  async function pictureFile(filePath) {
    const slow = setTimeout(() => showToast(`Membuka ${baseName(filePath)}`, 'info'), 700);
    const res = await api.preparePicture({ filePath });
    clearTimeout(slow);
    if (!res.ok) showToast(`${baseName(filePath)}: ${res.error}`, 'error');
    return res.ok ? res.filePath : null;
  }

  /** Semua PDF di folder dan file ini, urut menurut nama. null = dibatalkan atau tidak bisa, dan sebabnya sudah disampaikan. */
  async function findPdfs(places) {
    const res = await api.collectPdfsFromPaths(places);
    if (!res.ok) {
      if (!res.cancelled) showToast(res.error, 'error');
      return null;
    }
    if (res.away.length) {
      showToast(`${baseName(res.away[0]) || res.away[0]} sedang tidak terjangkau. Periksa jaringan atau drive-nya, lalu coba lagi.`, 'warning');
      if (!res.files.length) return null;
    }
    if (res.tooMany) showToast(`Folder itu berisi lebih dari ${res.files.length.toLocaleString('id')} PDF. Hanya sejumlah itu yang diambil, urut menurut nama. Untuk sisanya, pilih folder di dalamnya satu per satu.`, 'warning');
    return res.files;
  }

  /**
   * Alat membaca isi yang ada di disk, jadi file yang sedang dibuka di pembaca dan perubahannya belum disimpan ditanyakan dulu.
   * Mengembalikan file yang jadi dipakai.
   */
  async function askUnsaved(paths) {
    const R = S.reader;
    const kept = [];
    for (const p of paths) {
      const tab = R.tabs.find((t) => t.state === 'open' && t.filePath.toLowerCase() === p.toLowerCase());
      if (!tab || (await R.withSavedFile(tab))) kept.push(p);
    }
    return kept;
  }

  const CHECKS_AT_ONCE = 2;
  const MAX_UNDO = 100;
  let nextItem = 1;
  const newItem = (filePath, password = '') => ({ id: nextItem++, filePath, fileName: baseName(filePath), folder: dirName(filePath), origin: originOf(filePath), kind: kindOf(filePath), password, state: 'reading', pageCount: null, size: null });
  let previews = Promise.resolve(); // gambar kecil dibuat satu per satu, supaya tidak menahan pekerjaan yang baru dijalankan

  class FileList {
    /**
     * @param options
     *   accept       ['pdf','image','office']
     *   reorder      urutan penting dan bisa diubah
     *   unique       file yang sama tidak dimasukkan dua kali
     *   keepsAll     file yang terkunci atau bermasalah tidak menahan pekerjaannya, karena alatnya menyebut file itu di hasilnya
     *   adders       cara lain menambah file: [[ikon, keterangan, jalankan]]
     *   extra(item)  isian tambahan di baris (misalnya rentang halaman)
     *   detail(item) teks tambahan di bawah nama file
     *   onChange()   dipanggil setiap kali isi atau keadaan file berubah
     */
    constructor(options) {
      this.options = { accept: ['pdf'], reorder: true, unique: false, onChange() {}, ...options };
      this.items = []; // selalu diganti utuh, tidak pernah diubah isinya: catatan Urungkan dan pekerjaan yang berjalan memegang daftar lama
      this.queue = [];
      this.checking = 0;
      this.searching = 0; // folder yang isinya masih dicari
      this.past = []; // langkah yang bisa diurungkan: { before, after }
      this.future = [];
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
          iconButton('trash', 'Kosongkan daftar', () => this.empty())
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
      const groups = { pdf: ['pdf'], image: [...IMAGES], office: [...OFFICE] };
      const all = accept.flatMap((kind) => groups[kind]);
      const named = { pdf: 'Dokumen PDF', image: 'Gambar', office: 'Word, Excel, PowerPoint, teks' };
      return accept.length === 1 ? [{ name: named[accept[0]], extensions: all }] : [{ name: 'Semua yang didukung', extensions: all }, ...accept.map((kind) => ({ name: named[kind], extensions: groups[kind] }))];
    }

    async pick() {
      await this.add(await askUnsaved(await api.pickFiles({ title: 'Pilih File', filters: this.filters(), multi: true })));
    }

    async pickFolder() {
      const picked = await api.pickFiles({ title: 'Pilih Folder Berisi PDF', folder: true });
      const files = picked.length ? await this.whileSearching(() => findPdfs(picked)) : null;
      if (files?.length) await this.add(await askUnsaved(files));
      else if (files) showToast('Tidak ada file PDF yang bisa diambil dari folder itu.', 'info');
    }

    /** Selama folder masih dibaca, daftarnya belum lengkap dan belum boleh diproses (lihat problem). */
    async whileSearching(task) {
      this.searching++;
      this.options.onChange();
      try {
        return await task();
      } finally {
        this.searching--;
        this.options.onChange();
      }
    }

    /** File apa adanya, folder diganti isinya. null = dibatalkan. */
    async gather(paths) {
      const files = [];
      for (const p of paths) {
        const stat = kindOf(p) ? null : await api.statFile(p);
        if (stat?.away) showToast(`${baseName(p) || p}: ${stat.error}`, 'warning');
        else if (!stat?.isDirectory) files.push(p);
        else {
          const found = await findPdfs([p]);
          if (!found) return null;
          files.push(...(await askUnsaved(found)));
        }
      }
      return files;
    }

    /** Tambahkan path; folder dibuka isinya. `passwords`: Map path → password yang sudah diketahui. Mengembalikan jumlah yang masuk. */
    async add(paths = [], { at = this.items.length, passwords = null } = {}) {
      const files = paths.every(kindOf) ? paths : await this.whileSearching(() => this.gather(paths));
      if (!files) return 0;
      const known = new Set(this.items.map((i) => i.filePath.toLowerCase()));
      const fits = files.filter((p) => this.options.accept.includes(kindOf(p)) || originOf(p)); // halaman web yang baru diambil berupa PDF
      const fresh = fits.filter((p) => !this.options.unique || (!known.has(p.toLowerCase()) && known.add(p.toLowerCase())));
      const skipped = files.length - fits.length;
      if (skipped) showToast(skipped === 1 ? `"${baseName(files.find((p) => !fits.includes(p)))}" bukan jenis file yang didukung di sini.` : `${skipped} file dilewati karena jenisnya tidak didukung di sini.`, 'warning');
      else if (fits.length && !fresh.length) showToast('File itu sudah ada di daftar.', 'info');
      const added = fresh.map((filePath) => newItem(filePath, passwords?.get(filePath)));
      this.items = [...this.items.slice(0, at), ...added, ...this.items.slice(at)];
      this.render();
      for (const item of added) this.check(item);
      return added.length;
    }

    /** Ganti susunan daftar dan catat yang lama untuk Urungkan. Mengembalikan catatannya, atau null bila tidak ada yang berubah. */
    change(after) {
      const before = this.items;
      if (after.length === before.length && after.every((item, i) => item === before[i])) return null;
      const step = { before, after };
      this.past = [...this.past, step].slice(-MAX_UNDO);
      this.future = [];
      this.items = after;
      this.render();
      return step;
    }

    /** Ganti file dengan file lain di tempat yang sama. `find(item)` memberi { filePath, password } penggantinya. Mengembalikan jumlahnya. */
    swap(find) {
      const known = new Set(this.items.map((i) => i.filePath.toLowerCase()));
      const added = [];
      let count = 0;
      const after = this.items.flatMap((item) => {
        const next = find(item);
        if (!next) return [item];
        count++;
        if (known.has(next.filePath.toLowerCase())) return []; // penggantinya sudah ditambahkan sendiri
        added.push(newItem(next.filePath, next.password));
        return added.slice(-1);
      });
      this.change(after);
      for (const item of added) this.check(item);
      return count;
    }

    remove(item) {
      const at = this.items.indexOf(item);
      const focused = item.node?.contains(document.activeElement);
      this.change(this.items.filter((i) => i !== item));
      // Dengan papan ketik, beberapa file bisa dihapus berturut-turut tanpa mencari barisnya lagi.
      if (focused) (this.items[at] || this.items.at(-1))?.node.lastElementChild.focus();
    }

    clear() {
      this.queue = [];
      return this.change([]);
    }

    /** Tombol Kosongkan: sekali tekan bisa menghapus daftar panjang yang sudah disusun, jadi jalan kembalinya langsung ditawarkan. */
    empty() {
      const { length } = this.items;
      const step = this.clear();
      if (!step) return;
      const back = () => {
        if (!this.past.includes(step)) showToast('Daftar itu sudah tidak bisa dikembalikan.', 'info');
        while (this.past.includes(step)) this.undo();
      };
      showToast(`${length} file dikeluarkan dari daftar. File aslinya tidak dihapus.`, 'info', { action: ['Urungkan', back] });
    }

    move(from, to) {
      const at = to > from ? to - 1 : to;
      if (from < 0 || at < 0 || at >= this.items.length) return; // from < 0: barisnya keburu diurungkan selagi diseret
      const rest = this.items.filter((_, i) => i !== from);
      this.change([...rest.slice(0, at), this.items[from], ...rest.slice(at)]);
    }

    /** File yang ditambahkan sesudah langkah itu tetap ada, di urutan paling belakang. */
    travel(from, to, side) {
      const step = from.pop();
      if (!step) return;
      to.push(step);
      const list = step[side];
      const known = new Set([...step.before, ...step.after]);
      const paths = new Set(this.options.unique ? list.map((i) => i.filePath.toLowerCase()) : []);
      const later = this.items.filter((i) => !known.has(i) && !paths.has(i.filePath.toLowerCase()));
      const back = list.filter((i) => !this.items.includes(i));
      this.items = [...list, ...later];
      for (const item of back) item.busy = false;
      this.render();
      for (const item of back) {
        if (item.state === 'reading') this.check(item); // dihapus sebelum sempat diperiksa
        else this.showPicture(item);
      }
    }

    undo() {
      this.travel(this.past, this.future, 'before');
    }

    redo() {
      this.travel(this.future, this.past, 'after');
    }

    /** Lupakan langkah-langkah ini (bawaannya semua): sesudah pekerjaan selesai, daftar sebelum itu tidak perlu muncul lagi. */
    forget(steps = [...this.past, ...this.future]) {
      const kept = (list) => list.filter((step) => !steps.includes(step));
      this.past = kept(this.past);
      this.future = kept(this.future);
    }

    sortMenu(anchor) {
      const by = (compare) => () => this.change([...this.items].sort(compare));
      const name = (a, b) => a.fileName.localeCompare(b.fileName, 'id', { numeric: true });
      menu(anchor, [
        { label: 'Nama, A ke Z', action: by(name) },
        { label: 'Nama, Z ke A', action: by((a, b) => name(b, a)) },
        { label: 'Tanggal, terlama dulu', action: by((a, b) => (a.mtimeMs || 0) - (b.mtimeMs || 0)) },
        { label: 'Tanggal, terbaru dulu', action: by((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0)) },
        '-',
        { label: 'Balik Urutan', action: () => this.change([...this.items].reverse()) },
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
      if (!stat.ok) Object.assign(item, { state: 'error', error: stat.error });
      else if (item.kind !== 'pdf') item.state = 'ok';
      else {
        const res = await api.probePdf({ filePath: item.filePath, password: item.password, thumbEdge: 88 });
        const { thumb, ...info } = res;
        if (res.ok) Object.assign(item, { state: 'ok', pageCount: res.pageCount, info, error: '' });
        else if (res.code === 'PASSWORD_REQUIRED' || res.code === 'PASSWORD_WRONG') Object.assign(item, { state: 'locked', error: item.password ? 'Password salah.' : '' });
        else Object.assign(item, { state: 'error', error: res.error, again: ['OUT_OF_MEMORY', 'PAGE_STUCK'].includes(res.code) });
        if (thumb) item.thumb = paintCanvas(el('canvas'), thumb);
      }
      if (this.items.includes(item)) {
        this.renderRow(item);
        this.renderSummary();
        this.options.onChange();
        this.showPicture(item);
      }
    }

    /** Gambar kecil WebP atau HEIC dari proses utama: { ok, dataUrl, width, height } atau { ok: false, error }. null = tidak perlu, atau filenya keburu dihapus. */
    async preview(item) {
      if (!CONVERTED.has(extOf(item.filePath))) return null;
      const make = () => (this.items.includes(item) ? api.previewPicture({ filePath: item.filePath }) : null);
      item.preview ||= previews = previews.then(make, make);
      const res = await item.preview;
      if (!res) item.preview = null; // diminta lagi bila filenya dikembalikan
      return res;
    }

    async showPicture(item) {
      if (item.state !== 'ok' || item.thumb) return;
      const res = await this.preview(item);
      if (!res || !this.items.includes(item)) return;
      if (!res.ok) this.reject(item, res);
      else {
        item.thumb = el('img', { src: res.dataUrl, alt: '', draggable: false });
        this.renderRow(item);
      }
    }

    /** Periksa sekali lagi file yang gagal diperiksa karena memori habis. */
    recheck(item) {
      Object.assign(item, { state: 'reading', again: false });
      this.renderRow(item);
      this.options.onChange();
      this.check(item);
    }

    /** Coba satu password untuk semua file yang masih terkunci. */
    tryPassword(password) {
      for (const item of this.items.filter((i) => i.state === 'locked')) {
        item.password = password;
        this.check(item);
      }
    }

    /** Tampilkan hasil kerja di baris file: { ok, text, outputPath, skipped }; `skipped` = sengaja tidak dikerjakan, jadi bukan kesalahan. */
    setResult(item, result) {
      item.result = result;
      this.renderRow(item);
    }

    /** File ini ditolak mesin: jelaskan di barisnya, atau minta passwordnya. */
    reject(item, { error, code }) {
      if (code === 'PASSWORD_REQUIRED' || code === 'PASSWORD_WRONG') this.lock(item, item.password ? 'Password salah.' : 'Dokumen ini berpassword.');
      else this.setResult(item, { ok: false, text: error });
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
      if (this.searching) return 'Mencari PDF di folder';
      if (this.items.length < min) return min > 1 ? `Tambahkan minimal ${min} file.` : 'Tambahkan file dulu.';
      if (count('reading')) return 'Memeriksa file';
      if (this.options.keepsAll) return '';
      if (count('locked')) return `${count('locked')} file masih terkunci. Isi password di barisnya atau hapus dari daftar.`;
      const again = this.items.filter((i) => i.state === 'error' && i.again).length;
      if (again) return `${again} file belum bisa diperiksa karena memori tidak cukup. Tutup dokumen lain, lalu pilih Periksa Lagi di barisnya.`;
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
        (item.kind === 'image' && !CONVERTED.has(extOf(item.filePath)) ? el('img', { src: fileUrl(item.filePath), loading: 'lazy', alt: '', draggable: false, onerror: (e) => e.target.replaceWith(icon('image', 18)) }) : item.state === 'reading' ? el('span.spinner') : icon(item.state === 'locked' ? 'lock' : item.state === 'error' ? 'warning' : item.kind === 'image' ? 'image' : 'file', 18));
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
          el('div.fl-info', { title: parts.join(' · ') }, parts.join(' · ')),
          item.state === 'locked' ? this.passwordRow(item) : null,
          item.state === 'error' ? this.errorRow(item) : null,
          item.result ? el(item.result.ok ? 'div.fl-good' : item.result.skipped ? 'div.fl-info.fl-why' : 'div.fl-bad', {}, item.result.text) : null
        ),
        item.result?.outputPath
          ? el(
              'div.fl-out',
              {},
              el('button.btn.btn-sm', { type: 'button', onclick: () => (kindOf(item.result.outputPath) === 'pdf' ? S.reader.open(item.result.outputPath, { password: item.result.password || '' }) : api.openPath(item.result.outputPath)) }, 'Buka'),
              iconButton('folder', 'Tampilkan di folder', () => api.showInFolder(item.result.outputPath))
            )
          : null,
        item.state === 'ok' && !item.result?.ok ? this.options.extra?.(item) : null,
        iconButton('close', 'Hapus dari daftar', () => this.remove(item))
      );
      item.node = node;
      if (old?.isConnected) old.replaceWith(node);
      return node;
    }

    /** File yang gagal diperiksa karena memori habis tidak bermasalah; pemeriksaannya cukup diulang. */
    errorRow(item) {
      const text = el('div.fl-bad', {}, item.error);
      if (!item.again) return text;
      return el('div.fl-pass', {}, text, el('button.btn.btn-sm', { type: 'button', onclick: () => this.recheck(item) }, 'Periksa Lagi'));
    }

    passwordRow(item) {
      const input = el('input.input', { type: 'password', placeholder: 'Password file ini', 'aria-label': `Password ${item.fileName}`, value: item.typed ?? item.password, autocomplete: 'off', oninput: () => (item.typed = input.value) }); // ketikannya tetap ada bila barisnya digambar ulang atau dikembalikan
      const submit = () => {
        if (!input.value) return;
        item.password = input.value;
        item.typed = undefined;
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
      // Jari menggulir daftarnya; barisnya diseret lewat pegangan nomor, atau di mana saja sesudah ditekan lama.
      S.fingers(this.list, { rule: ({ target }) => ({ use: 'page', lift: this.options.reorder && target.closest('.fl-row') }) });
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
      this.list.addEventListener('pointerup', (e) => {
        if (!drag) return;
        const { item } = drag;
        // Tempat jatuhnya dihitung dari titik dilepas: penandanya digambar per bingkai, jadi bisa tertinggal dari gerakan yang cepat.
        const slot = drag.slot === null ? null : slotAt(e.clientY);
        end();
        if (slot !== null) this.move(this.items.indexOf(item), clamp(slot, 0, this.items.length));
      });
      this.list.addEventListener('pointercancel', end);
    }
  }

  Object.assign(S, { FileList, kindOf, fileUrl, findPdfs, pictureFile, askUnsaved });
})();

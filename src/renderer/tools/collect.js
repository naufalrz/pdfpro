// Kumpulkan Data ke Excel: nilai dari banyak PDF menjadi satu tabel, satu baris per file. Nilainya berasal dari isian
// formulir, atau dari tulisan di halaman yang ditunjuk pada satu dokumen contoh. Cara mencarinya ada di collect-values.js;
// di sini aturannya disusun, dicoba, dan hasilnya dibandingkan dengan gambar halamannya.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { kit, showToast } = S;
  const { el, icon, iconButton, menu, dialog, prompt, confirm, field, segments, debounce, baseName } = S.ui;

  const TRIED = 5; // file yang dibaca saat mencoba aturannya
  const SHOWN_ROWS = 300;
  const MAX_UNDO = 100;
  const KINDS = [['text', 'Teks'], ['number', 'Angka'], ['date', 'Tanggal']];
  const WHERE = [['auto', 'Kenali sendiri'], ['right', 'Di kanan labelnya'], ['below', 'Di bawah labelnya']];
  const TAKE = [['only', 'Kosongkan dan tandai'], ['first', 'Ambil yang pertama'], ['last', 'Ambil yang terakhir']];
  const LINES = [['auto', 'Kenali sendiri'], ['one', 'Satu baris saja'], ['more', 'Boleh beberapa baris']];
  const PAGES = [['all', 'Semua halaman'], ['first', 'Halaman pertama saja'], ['last', 'Halaman terakhir saja']];
  const FACES = [['files', 'File'], ['sample', 'Contoh'], ['table', 'Hasil']];
  const STATE_ICONS = { ok: 'check', ocr: 'scanner', unsure: 'warning', empty: 'warning', blank: 'minus' };

  const short = (text, n) => (text.length > n ? `${text.slice(0, n)}…` : text);
  const number = (n) => n.toLocaleString('id');
  const longDate = new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  /** Nilai seperti yang akan masuk ke Excel, supaya salah arti ketahuan sebelum tabelnya dibuat; '' untuk teks. */
  function asExcel({ number: value, numFmt = '', date }) {
    if (date) return `tanggal ${longDate.format(new Date(`${date}T00:00:00Z`))}`;
    if (value === undefined) return '';
    const percent = numFmt.endsWith('%');
    return `angka ${(percent ? value * 100 : value).toLocaleString('id', { maximumFractionDigits: 10 })}${percent ? '%' : ''}`;
  }

  /** File untuk mesin. Yang terkunci atau rusak tidak dibuka lagi: alasannya langsung masuk ke barisnya di tabel. */
  function itemOf({ id, filePath, password, state, error, again }) {
    const problem =
      state === 'locked' ? { error: error || 'Dokumen ini berpassword. Isi password-nya di daftar file, lalu kumpulkan lagi.', code: 'PASSWORD_REQUIRED' } : state === 'error' && !again ? { error, code: 'UNREADABLE' } : null;
    return { id, filePath, password, ...(problem ? { problem } : {}) };
  }

  // ---------------------------------------------------------------------------
  // Dokumen contoh: halamannya, kotak yang digambar di atasnya, dan tanda di nilai yang ditemukan
  // ---------------------------------------------------------------------------
  class Sample {
    constructor(t) {
      Object.assign(this, { t, item: null, info: null, sessionId: null, turn: 0 });
      this.view = new S.DocView({ render: (request) => this.call('sessionRender', request) });
      this.layer = new S.BoxLayer(this.view, {
        minPt: 5,
        className: (box) => `cl-box ${box.state || ''}`,
        label: (box) => `Kotak ${box.name}`,
        content: (box, node) => node.append(el('span.cl-tag', {}, box.name)),
        onSelect: ([box]) => !t.drawing && box && select(t, box.id, { reveal: false }),
        onChange: (kind) => layerChanged(t, kind),
      });
      this.layer.draw((area) => {
        addBox(t, area);
        return null; // kotaknya baru menjadi kolom sesudah isinya dibaca
      });
      this.marks = new S.PageMarks(this.view, { onPick: (mark) => select(t, mark.id, { reveal: false, focus: true }) });

      this.files = S.ui.select([], '', () => this.open(t.files.items.find((i) => String(i.id) === this.files.value)));
      this.files.setAttribute('aria-label', 'Dokumen contoh');
      const total = el('span.rd-total');
      const prev = iconButton('up', 'Halaman sebelumnya', () => this.view.step(-1));
      const next = iconButton('down', 'Halaman berikutnya', () => this.view.step(1));
      const sync = () => {
        const { current, pages } = this.view;
        total.textContent = pages.length ? `${current + 1} dari ${pages.length}` : '';
        prev.disabled = current <= 0;
        next.disabled = current >= pages.length - 1;
      };
      this.view.on('page', sync).on('layout', sync);
      this.sync = sync;
      this.tip = el('div.cl-tip', { role: 'status' });
      this.root = el(
        'div.cl-face',
        { hidden: true },
        el('div.rd-bar.tl-bar.cl-bar', {}, this.files, el('div.rd-group', {}, prev, next, total), el('div.rd-group', {}, iconButton('minus', 'Perkecil', () => this.view.zoomStep(-1)), iconButton('plus', 'Perbesar', () => this.view.zoomStep(1)), iconButton('fitWidth', 'Muat lebar', () => this.view.setZoomMode('width')), iconButton('fitPage', 'Muat halaman', () => this.view.setZoomMode('page')))),
        this.tip,
        el('div.tl-view', {}, this.view.root)
      );
    }

    /** Daftar file yang bisa dijadikan contoh. Contoh yang dikeluarkan dari daftar diganti. */
    fill() {
      const { ready } = this.t.files;
      this.files.replaceChildren(...ready.map((i) => el('option', { value: String(i.id), title: i.filePath }, i.fileName)));
      if (this.item && !ready.includes(this.item)) this.close();
      if (this.item) this.files.value = String(this.item.id);
      this.files.disabled = ready.length < 2;
    }

    async open(item) {
      if (!item || item === this.item) return;
      this.close();
      const turn = this.turn;
      this.item = item;
      this.files.value = String(item.id);
      drawTip(this.t);
      const info = await api.sessionOpen({ filePath: item.filePath, password: item.password });
      if (turn !== this.turn) {
        if (info.sessionId) api.sessionClose({ sessionId: info.sessionId });
        return;
      }
      if (!info.ok) {
        this.item = null;
        showToast(`${item.fileName}: ${info.error}`, 'error');
        drawTip(this.t);
        return;
      }
      Object.assign(this, { info, sessionId: info.sessionId });
      this.view.setPages(info.pages, { fresh: true });
      this.show();
      this.sync();
      drawColumns(this.t);
      probe(this.t);
    }

    close() {
      this.turn++;
      this.rest();
      Object.assign(this, { item: null, info: null, scan: false, waking: null });
      this.t.spots.clear();
      this.t.found.clear();
      this.t.moved.clear();
      this.view.setPages([]);
      this.layer.set([]);
      this.marks.set([]);
    }

    /** Sesinya hanya untuk menggambar halaman; ditutup selagi tidak dilihat dan dibuka lagi saat diperlukan. */
    rest() {
      if (this.sessionId) api.sessionClose({ sessionId: this.sessionId });
      this.sessionId = null;
      this.view.deactivate();
    }

    show() {
      if (this.info && this.t.visible && this.t.face === 'sample') this.view.activate();
    }

    /** Buka sesinya lagi; beberapa halaman yang meminta bersamaan memakai sesi yang sama. */
    wake() {
      const { turn } = this;
      const { filePath, password } = this.item;
      this.waking ||= (async () => {
        const info = await api.sessionOpen({ filePath, password });
        if (turn !== this.turn) {
          if (info.sessionId) api.sessionClose({ sessionId: info.sessionId });
          return { ok: false, cancelled: true };
        }
        this.waking = null;
        if (info.ok) this.sessionId = info.sessionId;
        return info;
      })();
      return this.waking;
    }

    async call(fn, payload) {
      if (!this.item) return { ok: false, cancelled: true };
      if (!this.sessionId) {
        const info = await this.wake();
        if (!info.ok) return info;
      }
      const res = await api[fn]({ ...payload, sessionId: this.sessionId });
      if (!this.item || (res?.code !== 'SESSION_LOST' && res?.code !== 'ENGINE_STOPPED')) return res;
      const info = await this.wake();
      return info.ok ? api[fn]({ ...payload, sessionId: this.sessionId }) : info;
    }
  }

  /** Contoh dibuka begitu diperlukan: saat dilihat, atau saat sudah ada aturan yang bisa dicoba di sana. */
  function ensureSample(t) {
    if (t.mode !== 'text' || t.sample.item || (t.face !== 'sample' && !t.columns.length)) return;
    t.sample.open(t.files.ready[0]);
  }

  function drawTip(t) {
    const { sample } = t;
    const say = (iconName, text, ...more) => {
      sample.tip.className = `cl-tip${iconName === 'warning' ? ' warn' : ''}`;
      sample.tip.replaceChildren(icon(iconName, 15), el('div', {}, el('p', {}, text), more));
    };
    if (!sample.item) say('info', t.files.items.some((i) => i.state === 'reading') ? 'Memeriksa file' : 'Belum ada file yang bisa dibuka sebagai contoh. Isi password file yang terkunci di tab File.');
    else if (sample.scan && !t.form.ocr.value) say('warning', 'Halaman ini hasil scan yang belum punya teks, jadi isinya tidak bisa dibaca.', scanChoices(t, () => [sample.item]));
    else if (t.pending) say('info', t.form.ocr.value ? 'Mengenali tulisan di dalam kotak' : 'Membaca isi kotak');
    else say('pen', 'Seret kotak di sekitar sebuah nilai, tanpa labelnya, untuk menjadikannya kolom tabel.');
  }

  /** Dua jalan keluar untuk hasil scan: cukup bagian yang perlu dibaca di sini, atau seluruh teksnya dikenali lebih dulu. */
  const scanChoices = (t, items) =>
    el(
      'div.tl-chips',
      {},
      kit.button('Baca dengan OCR', 'scanner', () => {
        t.form.ocr.value = true;
        rulesChanged(t);
        if (t.face === 'table' && t.report?.tried) tryOut(t);
      }),
      kit.button('Kenali Teks Dulu', 'play', async () => {
        const { tool } = S.tools.batch;
        const files = items().map(({ filePath, password }) => ({ filePath, password }));
        S.switchView('batch');
        tool.build();
        await tool.hook('receive', { files, actions: ['ocr'], back: { label: 'Pakai di Kumpulkan Data', use: (made) => useCopies(t, made) } });
      }, { title: 'Buat salinan yang teksnya bisa dicari lewat Proses Banyak File' })
    );

  /** Salinan yang teksnya sudah dikenali menggantikan aslinya di daftar; aturannya tetap. */
  function useCopies(t, made) {
    S.switchView('collect');
    if (t.refuseWhileBusy()) return;
    const copies = new Map(made.map((r) => [r.filePath.toLowerCase(), { filePath: r.outputPath, password: r.password }]));
    const count = t.files.swap((item) => copies.get(item.filePath.toLowerCase()));
    if (!count) return showToast('File aslinya sudah tidak ada di daftar ini. Tambahkan salinannya lewat Tambah File.', 'info');
    t.hideResult();
    showFace(t, t.mode === 'text' ? 'sample' : 'files');
    showToast(`${number(count)} file diganti dengan salinan yang teksnya sudah dikenali.`, 'success');
  }

  // ---------------------------------------------------------------------------
  // Kolom dari tulisan di halaman. Kolom yang diubah selalu objek baru, jadi riwayatnya cukup memegang daftar lama.
  //   { id, name, kind, from, named }   named = nama kolomnya sudah diketik sendiri, tidak lagi mengikuti labelnya
  // ---------------------------------------------------------------------------
  let nextColumn = 1;
  const newColumn = (values) => ({ id: `k${nextColumn++}`, kind: 'text', named: false, ...values });
  const labelRule = (values) => ({ type: 'label', text: '', where: 'auto', take: 'only', lines: 'auto', pages: 'all', ...values });
  const isComplete = ({ from }) => from.type !== 'label' || /[\p{L}\p{N}]/u.test(from.text);
  const tidyLabel = (text) => text.replace(/\s*[:=]\s*$/, '').trim();

  function setColumns(t, columns, { merge = null, redraw = true } = {}) {
    if (!merge || t.mergeKey !== merge) {
      t.past = [...t.past, t.columns].slice(-MAX_UNDO);
      t.future = [];
    }
    t.mergeKey = merge;
    t.columns = columns;
    if (redraw) drawColumns(t);
    rulesChanged(t);
  }
  const patch = (t, id, change, options) => setColumns(t, t.columns.map((c) => (c.id === id ? { ...c, ...change } : c)), { redraw: false, ...options });

  function travel(t, from, to) {
    const columns = t[from].at(-1);
    if (!columns) return;
    t[from] = t[from].slice(0, -1);
    t[to] = [...t[to], t.columns];
    t.mergeKey = null;
    t.columns = columns;
    drawColumns(t);
    rulesChanged(t);
  }

  function freeName(t, wanted) {
    const taken = new Set(t.columns.map((c) => c.name.trim().toLowerCase()));
    let name = wanted;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${wanted} ${n}`;
    return name;
  }

  function addLabel(t) {
    const column = newColumn({ name: '', from: labelRule() });
    setColumns(t, [...t.columns, column]);
    if (t.face === 'files') showFace(t, 'sample'); // tempat nilainya langsung terlihat begitu labelnya diketik
    select(t, column.id);
    t.cards.get(column.id).label.focus();
  }

  const areaOf = ({ pageIndex, xNorm, yNorm, wNorm, hNorm }) => ({ pageIndex, xNorm, yNorm, wNorm, hNorm });
  const sameArea = (a, b) => a.pageIndex === b.pageIndex && ['xNorm', 'yNorm', 'wNorm', 'hNorm'].every((k) => Math.abs(a[k] - b[k]) < 1e-5);

  /** Jadikan sebuah kotak di dokumen contoh aturan. null bila gagal, atau contohnya keburu diganti. */
  async function describeBox(t, { pageIndex, ...area }, from = 'front') {
    const { item } = t.sample;
    const { ocr, language } = t.form;
    const res = await api.describeCollectBox({ filePath: item.filePath, password: item.password, pageIndex, area, from, ocr: ocr.value, language: language.value });
    if (t.sample.item !== item) return null;
    if (!res.ok) {
      if (!res.cancelled) showToast(res.error, 'error');
      return null;
    }
    if (res.scan) t.sample.scan = true;
    return res;
  }

  async function addBox(t, area) {
    t.pending = area;
    drawMarks(t);
    drawTip(t);
    const res = await describeBox(t, area);
    if (t.pending === area) t.pending = null;
    drawTip(t);
    if (!res) {
      drawMarks(t);
      return;
    }
    const column = newColumn({ name: freeName(t, res.name || `Kolom ${t.columns.length + 1}`), kind: res.kind, from: res.rule });
    t.spots.set(column.id, areaOf(area));
    setColumns(t, [...t.columns, column]);
    select(t, column.id, { focus: true });
  }

  /** Kotak yang sudah digeser atau diubah ukurannya dibaca lagi menjadi aturan. */
  async function readMoved(t) {
    for (const id of [...t.moved]) {
      const area = t.spots.get(id);
      const column = t.columns.find((c) => c.id === id);
      const res = area && column ? await describeBox(t, area, column.from.page.from) : null;
      if (t.spots.get(id) !== area) continue; // digeser lagi selagi dibaca
      t.moved.delete(id);
      if (res && t.columns.some((c) => c.id === id)) patch(t, id, { from: res.rule }, { redraw: true });
    }
  }

  function layerChanged(t, kind) {
    if (t.drawing) return;
    const { boxes } = t.sample.layer;
    if (kind === 'remove') {
      const left = new Set(boxes.map((b) => b.id));
      setColumns(t, t.columns.filter((c) => c.from.type !== 'box' || !t.spots.has(c.id) || left.has(c.id)));
    } else if (kind === 'add') {
      const known = new Set([...t.columns.map((c) => c.id), 'baru']);
      for (const box of boxes) if (!known.has(box.id)) addBox(t, areaOf(box)); // salinan dari Ctrl+V atau Ctrl+D
    } else {
      for (const box of boxes) {
        if (box.id === 'baru' || sameArea(box, t.spots.get(box.id))) continue;
        t.spots.set(box.id, areaOf(box));
        t.moved.add(box.id);
      }
      t.moveSoon();
    }
  }

  function drawMarks(t) {
    const { layer, marks } = t.sample;
    if (layer.drag) return; // digambar lagi sesudah dilepas
    const boxes = t.columns.filter((c) => c.from.type === 'box' && t.spots.has(c.id)).map((c) => ({ ...t.spots.get(c.id), id: c.id, name: c.name || 'Tanpa nama', state: t.found.get(c.id)?.state }));
    t.drawing = true;
    layer.set([...boxes, ...(t.pending ? [{ ...t.pending, id: 'baru', name: '…' }] : [])]);
    if (boxes.some((b) => b.id === t.selected)) layer.select([t.selected]);
    t.drawing = false;
    marks.set(
      t.columns
        .filter((c) => c.from.type === 'label' && t.found.has(c.id))
        .flatMap((c) => {
          const cell = t.found.get(c.id);
          return cell.places.map((place) => ({ id: c.id, pageIndex: place.pageIndex, rects: [place], kind: cell.state === 'ok' || cell.state === 'ocr' ? 'added' : 'replaced', title: `${c.name}: ${cell.text || cell.reason}` }));
        })
    );
    marks.show(marks.items.find((m) => m.id === t.selected) || null, { scroll: false });
  }

  /** Pilih sebuah kolom: kartunya dan tempatnya di dokumen contoh disorot bersama. */
  function select(t, id, { reveal = true, focus = false } = {}) {
    const again = t.selected === id;
    t.selected = id;
    for (const [key, { node }] of t.cards) node.classList.toggle('on', key === id);
    const card = t.cards.get(id);
    if (focus && card) {
      card.node.scrollIntoView({ block: 'nearest' });
      card.name.focus({ preventScroll: true });
      card.name.select();
    }
    if (again) return;
    drawMarks(t);
    const place = t.spots.get(id) || t.found.get(id)?.places[0];
    if (reveal && place && t.face === 'sample' && t.sample.view.active) t.sample.view.reveal(place.pageIndex, place);
  }

  // ---------------------------------------------------------------------------
  // Kartu kolom di kolom pilihan
  // ---------------------------------------------------------------------------
  function makeCard(t, column, at) {
    const { id } = column;
    const now = () => t.columns.find((c) => c.id === id);
    const name = el('input.input', { value: column.name, placeholder: 'Nama kolom', 'aria-label': `Nama kolom ${at + 1}`, maxLength: 100, spellcheck: false, autocomplete: 'off' });
    name.addEventListener('input', () => {
      patch(t, id, { name: name.value, named: true }, { merge: `nama-${id}` });
      if (column.from.type === 'box') drawMarks(t);
    });
    const kind = S.ui.select(KINDS, column.kind, (value) => {
      if (rule.lines) rule.lines.hidden = value !== 'text';
      patch(t, id, { kind: value });
    });
    kind.setAttribute('aria-label', 'Jenis nilai');
    const move = (step) => {
      const list = t.columns.filter((c) => c.id !== id);
      list.splice(at + step, 0, now());
      setColumns(t, list);
    };
    const more = iconButton('more', 'Pilihan kolom ini', () =>
      menu(more, [
        { label: 'Naikkan', icon: 'up', disabled: at === 0, action: () => move(-1) },
        { label: 'Turunkan', icon: 'down', disabled: at === t.columns.length - 1, action: () => move(1) },
        '-',
        { label: 'Hapus Kolom', icon: 'trash', danger: true, action: () => setColumns(t, t.columns.filter((c) => c.id !== id)) },
      ])
    );
    const value = el('div.cl-value');
    const rule = column.from.type === 'label' ? labelFields(t, column, now, name) : boxFields(t, column, now);
    const node = el('div.cl-col', { onfocusin: () => select(t, id) }, el('div.cl-col-head', {}, name, kind, more), rule.nodes, value);
    return { node, name, label: rule.label, value };
  }

  function labelFields(t, column, now, name) {
    const { id, from } = column;
    const change = (part, options) => patch(t, id, { from: { ...now().from, ...part }, ...(options?.name === undefined ? {} : { name: options.name }) }, options);
    const label = el('input.input', { value: from.text, placeholder: 'Contoh: Nomor:', maxLength: 200, spellcheck: false, autocomplete: 'off' });
    label.addEventListener('input', () => {
      // Nama kolomnya mengikuti labelnya sampai pengguna mengetik namanya sendiri.
      const named = now().named ? undefined : tidyLabel(label.value);
      if (named !== undefined) name.value = named;
      change({ text: label.value }, { merge: `label-${id}`, name: named });
    });
    const pick = (title, options, key) => field(title, S.ui.select(options, from[key] || options[0][0], (value) => change({ [key]: value })));
    const lines = pick('Panjang nilainya', LINES, 'lines');
    lines.hidden = column.kind !== 'text'; // angka dan tanggal selalu satu baris
    const more = kit.more('Letak dan pilihan lain', pick('Letak nilainya', WHERE, 'where'), lines, pick('Bila ada beberapa calon', TAKE, 'take'), pick('Cari di', PAGES, 'pages'));
    more.open = [WHERE, LINES, TAKE, PAGES].some((options, i) => (from[['where', 'lines', 'take', 'pages'][i]] || options[0][0]) !== options[0][0]);
    return { label, lines, nodes: [field('Tulisan di depan atau di atas nilainya', label), more] };
  }

  function boxFields(t, column, now) {
    const { id } = column;
    const { page, anchor } = column.from;
    const total = t.sample.info?.pageCount || 0;
    const index = page.from === 'back' ? (total ? total - page.n : -1) : page.n - 1;
    const known = total > 0 && index >= 0 && index < total;
    const back = known ? total - index : page.n;
    const places = [
      (known || page.from !== 'back') && ['front', `Kotak di halaman ${index + 1}`],
      (known || page.from === 'back') && ['back', back === 1 ? 'Kotak di halaman terakhir' : `Kotak di halaman ke-${back} dari belakang`],
    ].filter(Boolean);
    const where = S.ui.select(places, page.from, (from) => patch(t, id, { from: { ...now().from, page: { n: from === 'back' ? back : index + 1, from } } }));
    where.setAttribute('aria-label', 'Halaman kotaknya');
    const nodes = [where];
    if (anchor) {
      const useLabel = kit.button('Pakai Labelnya Saja', null, () => patch(t, id, { from: labelRule({ text: `${anchor.text}:`, where: 'right' }) }, { redraw: true }), { title: 'Untuk dokumen yang letak isinya jauh berbeda' });
      nodes.push(el('div.cl-anchor', {}, kit.hint(`Kotaknya mengikuti label "${anchor.text}" bila isinya bergeser.`), useLabel));
    }
    return { nodes };
  }

  function drawColumns(t) {
    if (!t.pane.text) return;
    t.cards = new Map(t.columns.map((c, i) => [c.id, makeCard(t, c, i)]));
    t.pane.text.list.replaceChildren(...[...t.cards.values()].map((c) => c.node));
    if (!t.cards.has(t.selected)) t.selected = null;
    t.cards.get(t.selected)?.node.classList.add('on');
    drawValues(t);
    drawMarks(t);
  }

  /** Nilai yang ditemukan di dokumen contoh, di bawah aturannya. */
  function drawValues(t) {
    for (const [id, { value }] of t.cards) {
      const cell = t.found.get(id);
      const column = t.columns.find((c) => c.id === id);
      value.className = `cl-value ${cell?.state || ''}`;
      if (!cell) {
        value.replaceChildren(t.reading && isComplete(column) ? 'Membaca dokumen contoh' : '');
        continue;
      }
      const typed = asExcel(cell);
      const suggest = { number: 'Jadikan Angka', date: 'Jadikan Tanggal' }[cell.looks];
      value.replaceChildren(
        icon(STATE_ICONS[cell.state], 14),
        el('div', {}, cell.text ? el('strong', {}, short(cell.text, 160)) : null, typed ? el('span', {}, `Masuk sebagai ${typed}`) : null, cell.reason ? el('span', {}, `${cell.reason}.`) : null),
        suggest
          ? kit.button(suggest, null, () => patch(t, id, { kind: cell.looks }, { redraw: true }))
          : ''
      );
    }
  }

  /** Coba semua aturan pada dokumen contoh setiap kali ada yang berubah. */
  async function probe(t) {
    const turn = ++t.probing;
    const { sample } = t;
    const columns = t.columns.filter(isComplete);
    if (t.mode !== 'text' || !sample.info) return;
    if (!columns.length) {
      t.reading = false;
      t.found.clear();
      drawValues(t);
      drawMarks(t);
      return;
    }
    t.reading = true;
    drawValues(t);
    // Di sini namanya boleh masih kosong atau kembar, jadi dipakai nomornya.
    const res = await api.collectData({ previewOnly: true, source: 'text', items: [itemOf(sample.item)], columns: columns.map((c, i) => ({ name: String(i + 1), kind: c.kind, from: c.from })), ocr: t.form.ocr.value, language: t.form.language.value });
    if (turn !== t.probing) return;
    t.reading = false;
    const row = res.rows?.[0];
    if (!row || row.error) {
      if (!res.cancelled) showToast(row?.error || res.error, 'error');
      drawValues(t);
      return;
    }
    t.found = new Map(columns.map((c, i) => [c.id, row.cells[i]]));
    for (const [id, cell] of t.found) if (cell.area && !t.moved.has(id)) t.spots.set(id, cell.area);
    sample.scan = row.cells.some((c) => c.scan);
    drawValues(t);
    drawMarks(t);
    drawTip(t);
  }

  function rulesChanged(t) {
    t.kept = false;
    t.stale = true;
    t.edition++;
    t.probeSoon();
    if (t.report) drawHead(t);
    S.reportUnsaved?.();
    t.sync();
  }

  // ---------------------------------------------------------------------------
  // Isian formulir
  // ---------------------------------------------------------------------------
  const findFields = (t) =>
    t.work(
      async () => {
        const ids = new Set(t.files.items.map((i) => i.id));
        const res = await t.job('collectFields', { items: t.files.items.map(itemOf) });
        for (const item of t.files.items) t.files.setBusy(item, false);
        if (!res.ok) return res;
        const known = new Map(t.fields.map((f) => [f.name, f]));
        const found = res.fields.map((f) => ({ title: f.name, on: true, ...f, ...(known.has(f.name) ? { title: known.get(f.name).title, kind: known.get(f.name).kind, on: known.get(f.name).on } : {}) }));
        const names = new Set(found.map((f) => f.name));
        t.fields = [...found, ...t.fields.filter((f) => f.on && !names.has(f.name)).map((f) => ({ ...f, count: 0 }))];
        t.searched = { ...res, ids };
        drawFields(t);
        return { ok: true, silent: true };
      },
      { describe: () => '' }
    );

  function drawFields(t) {
    const { pane, fields, searched } = t;
    if (!pane.form) return;
    const { list, all, found } = pane.form;
    list.replaceChildren(
      ...fields.map((f) => {
        const title = el('input.input', { value: f.title, placeholder: 'Nama kolom', 'aria-label': `Nama kolom tabel untuk ${f.name}`, maxLength: 100, spellcheck: false, autocomplete: 'off', oninput: () => ((f.title = title.value), rulesChanged(t)) });
        const kind = S.ui.select(KINDS, f.kind, (value) => ((f.kind = value), rulesChanged(t)));
        kind.setAttribute('aria-label', `Jenis nilai ${f.name}`);
        const own = el('div.cl-field-own', { hidden: !f.on }, title, kind);
        const tick = S.ui.checkbox(f.name, f.on, (on) => {
          f.on = on;
          own.hidden = !on;
          rulesChanged(t);
        });
        const count = f.count === undefined ? '' : f.count ? `Ada di ${number(f.count)} dari ${number(searched.files)} file` : 'Tidak ada di file-file ini';
        tick.lastElementChild.append(el('small', {}, [f.label && f.label !== f.name ? f.label : '', count].filter(Boolean).join('. ')));
        return el('div.cl-field', {}, tick, own);
      })
    );
    all.hidden = fields.length < 4;
    const lines = [];
    if (searched) {
      const { files, withForm, failed, unfinished } = searched;
      if (!withForm) lines.push(`Tidak ada kolom isian di ${files === 1 ? 'file ini' : 'file-file ini'}. Nilainya bisa diambil dari tulisan di halamannya.`);
      else if (withForm < files) lines.push(`${number(withForm)} dari ${number(files)} file punya kolom isian.`);
      if (failed) lines.push(`${number(failed)} file tidak bisa dibaca.`);
      if (unfinished) lines.push(`${number(unfinished)} file belum diperiksa karena dihentikan.`);
    }
    found.replaceChildren(...lines.map(kit.hint), ...(searched && !searched.withForm ? [kit.button('Ambil dari Teks di Halaman', 'text', () => t.setMode('text'))] : []));
  }

  // ---------------------------------------------------------------------------
  // Aturan yang sedang berlaku
  // ---------------------------------------------------------------------------
  const rulesOf = (t) => (t.mode === 'form' ? t.fields.filter((f) => f.on).map((f) => ({ name: f.title.trim(), kind: f.kind, from: { type: 'field', name: f.name } })) : t.columns.map(({ id, name, kind, from }) => ({ id, name: name.trim(), kind, from })));

  function ruleProblem(t) {
    const rules = rulesOf(t);
    if (!rules.length) {
      if (t.mode === 'text') return 'Tandai sebuah nilai di dokumen contoh, atau tambah kolom dengan labelnya.';
      return t.fields.length ? 'Centang kolom yang ingin diambil.' : t.searched ? 'Tidak ada kolom isian yang bisa diambil.' : 'Tekan Cari Kolom Isian untuk melihat isian yang ada.';
    }
    const incomplete = rules.find((r) => !isComplete(r));
    if (incomplete) return incomplete.name ? `Isi label untuk kolom "${incomplete.name}".` : 'Ada kolom yang labelnya belum diisi.';
    const names = new Set();
    for (const { name } of rules) {
      if (!name) return 'Ada kolom yang belum diberi nama.';
      if (names.has(name.toLowerCase())) return `Ada dua kolom bernama "${name}". Beri nama yang berbeda.`;
      names.add(name.toLowerCase());
    }
    return '';
  }

  // ---------------------------------------------------------------------------
  // Templat: aturannya saja, tidak pernah nilai dari dokumen
  // ---------------------------------------------------------------------------
  const isTemplate = (x) => typeof x?.name === 'string' && ['form', 'text'].includes(x.source) && Array.isArray(x.columns) && x.columns.every((c) => typeof c?.name === 'string' && c.from?.type);
  const sameName = (a, b) => a.name.toLowerCase() === b.toLowerCase();

  function drawTemplates(t) {
    for (const [source, { chips, saved }] of Object.entries(t.pane)) {
      const list = t.templates.filter((x) => x.source === source);
      saved.hidden = !list.length;
      chips.replaceChildren(
        ...list.map((template) => {
          const more = iconButton('more', `Pilihan templat ${template.name}`, () =>
            menu(more, [
              { label: 'Ganti Nama', icon: 'edit', action: () => rename(t, template) },
              { label: 'Hapus', icon: 'trash', danger: true, action: () => forget(t, template) },
            ])
          );
          return el('span.bt-saved', {}, kit.button(template.name, null, () => apply(t, template)), more);
        })
      );
    }
  }
  async function store(t, templates) {
    t.templates = templates;
    drawTemplates(t);
    await api.setSettings({ collectTemplates: templates });
  }

  function apply(t, template) {
    const { ocr, language } = t.form;
    if (template.source === 'form') {
      const known = new Map(t.fields.map((f) => [f.name, f]));
      const rules = new Map(template.columns.map((c) => [c.from.name, c]));
      t.fields = [
        ...template.columns.map(({ name, kind, from }) => ({ label: '', ...known.get(from.name), name: from.name, title: name, kind, on: true })),
        ...t.fields.filter((f) => !rules.has(f.name)).map((f) => ({ ...f, on: false })),
      ];
      drawFields(t);
      rulesChanged(t);
    } else {
      ocr.value = Boolean(template.ocr);
      if (template.language) language.value = template.language;
      t.spots.clear();
      t.found.clear();
      setColumns(t, template.columns.map(({ name, kind, from }) => newColumn({ name, kind, from, named: true })));
      ensureSample(t);
    }
    t.pattern = template.pattern || '';
    t.kept = true;
    S.reportUnsaved?.();
  }

  async function remember(t) {
    const problem = ruleProblem(t);
    if (problem) {
      showToast(problem, 'info');
      return;
    }
    const source = t.mode;
    const name = (await prompt('Simpan sebagai templat', { label: 'Nama templat', ok: 'Simpan', hint: 'Hanya aturan kolomnya yang disimpan, bukan isi dokumen.', validate: (v) => (v.trim() ? '' : 'Isi nama templatnya.') }))?.trim();
    if (!name) return;
    const old = t.templates.find((x) => x.source === source && sameName(x, name));
    if (old && !(await confirm('Ganti templat lama?', `Sudah ada templat bernama "${old.name}".`, { ok: 'Ganti' }))) return;
    const columns = rulesOf(t).map((r) => ({ name: r.name, kind: r.kind, from: r.from }));
    await store(t, [...t.templates.filter((x) => x !== old), { name, source, columns, ...(source === 'text' ? { ocr: t.form.ocr.value, language: t.form.language.value } : {}), ...(t.pattern ? { pattern: t.pattern } : {}) }]);
    t.kept = true;
    S.reportUnsaved?.();
    showToast(`Templat "${name}" tersimpan.`, 'success');
  }

  async function rename(t, template) {
    const taken = (name) => t.templates.some((x) => x !== template && x.source === template.source && sameName(x, name));
    const name = (await prompt('Ganti nama templat', { label: 'Nama templat', value: template.name, ok: 'Ganti', validate: (v) => (!v.trim() ? 'Isi nama templatnya.' : taken(v.trim()) ? 'Nama itu sudah dipakai templat lain.' : '') }))?.trim();
    if (name && name !== template.name) await store(t, t.templates.map((x) => (x === template ? { ...template, name } : x)));
  }
  async function forget(t, template) {
    if (await confirm('Hapus templat ini?', `Templat "${template.name}" dihapus dari daftar. Tabel yang sudah dibuat tidak berubah.`, { ok: 'Hapus', danger: true })) await store(t, t.templates.filter((x) => x !== template));
  }

  // ---------------------------------------------------------------------------
  // Tabel hasil
  // ---------------------------------------------------------------------------
  const cellKey = (row, i) => `${row.id}-${i}`;

  function setReport(t, res, { items, rules, tried, source, edition }) {
    t.report = { ...res, rules, tried, source, items: new Map(items.map((i) => [i.id, i])), limit: SHOWN_ROWS };
    t.stale = t.edition !== edition; // aturannya bisa diubah selagi file-filenya dibaca
    t.table.filter.set('all');
    drawTable(t);
    showFace(t, 'table');
    // Yang meragukan langsung diperlihatkan bersama gambar tempatnya, supaya bisa dibandingkan.
    const cells = t.report.rows.flatMap((row) => row.cells.map((cell, i) => ({ row, i, cell })));
    const first = cells.find(({ cell }) => cell.state === 'empty' || cell.state === 'unsure') || cells.find(({ cell }) => cell.places.length);
    if (first) look(t, first.row, first.i);
    else t.table.look.hidden = true;
  }

  function drawHead(t) {
    const { report, table } = t;
    const { counts, tried, stopped } = report;
    const files = `${number(counts.files)} file`;
    const title = tried ? `Percobaan pada ${files}` : stopped ? `Dihentikan. ${number(counts.files - report.unfinished)} dari ${files} sudah dibaca` : files;
    const summary = [counts.clean ? `${number(counts.clean)} lengkap` : '', counts.review ? `${number(counts.review)} perlu diperiksa` : ''].filter(Boolean).join(', ');
    const key = (state, n, text) => (n ? el(`span.cl-key.${state}`, {}, `${number(n)} ${text}`) : null);
    table.head.replaceChildren(
      el('div', { role: 'status' }, el('h2', {}, title), el('p', {}, `${summary}.${tried ? ' Belum ada yang disimpan.' : ''}`)),
      el('div.cl-keys', {}, key('empty', counts.empty, 'sel dikosongkan'), key('unsure', counts.unsure, 'sel perlu dibandingkan'), key('ocr', counts.ocr, 'sel dibaca dari gambar'))
    );
    table.filter.hidden = !counts.review || counts.files < 2;
    table.copy.hidden = tried || counts.files === counts.failed;
    const notes = [];
    if (t.stale) notes.push(el('div.cl-tip', {}, icon('info', 15), el('div', {}, el('p', {}, 'Aturannya sudah diubah sesudah tabel ini dibuat.'))));
    if (counts.scans && !t.form.ocr.value) {
      const items = () => report.rows.filter((r) => r.cells.some((c) => c.scan)).map((r) => report.items.get(r.id));
      notes.push(el('div.cl-tip.warn', {}, icon('warning', 15), el('div', {}, el('p', {}, `${number(counts.scans)} file hasil scan yang belum punya teks, jadi isinya tidak terbaca.`), scanChoices(t, items))));
    }
    table.notes.replaceChildren(...notes);
  }

  function drawTable(t) {
    const { report, table } = t;
    drawHead(t);
    const { rules, rows } = report;
    const chosen = table.filter.value === 'review' ? rows.filter((r) => r.review) : rows;
    table.cells = new Map();
    const cellNode = (row, i) => {
      const cell = row.cells[i];
      if (!cell) return el('td', {});
      const name = [rules[i].name, cell.text || 'kosong', cell.reason].filter(Boolean).join('. ');
      const button = el('button.cl-cell', { type: 'button', title: [cell.text, cell.reason].filter(Boolean).join('\n'), 'aria-label': name, }, cell.text ? short(cell.text.replace(/\s+/g, ' '), 80) : el('i', {}, 'kosong'));
      const node = el(`td.${cell.state}`, { onclick: () => look(t, row, i) }, button);
      table.cells.set(cellKey(row, i), node);
      return node;
    };
    table.grid.replaceChildren(
      el(
        'table.cl-table',
        {},
        el('thead', {}, el('tr', {}, ['File', ...rules.map((r) => r.name), 'Perlu diperiksa'].map((title) => el('th', { scope: 'col' }, title)))),
        el(
          'tbody',
          {},
          chosen.slice(0, report.limit).map((row) =>
            el(
              `tr${row.error ? '.bad' : ''}`,
              {},
              el('th', { scope: 'row', onclick: () => openRow(t, row, null) }, el('button.cl-cell', { type: 'button', title: `Buka ${row.filePath}` }, baseName(row.filePath))),
              rules.map((_, i) => cellNode(row, i)),
              el('td.cl-why', {}, row.review)
            )
          )
        )
      )
    );
    const rest = chosen.length - report.limit;
    if (rest > 0) table.grid.append(kit.button(`Tampilkan ${number(rest)} baris lainnya`, null, () => ((report.limit = Infinity), drawTable(t))));
    mark(t);
  }

  function mark(t) {
    const { now } = t.report;
    for (const node of t.table.cells.values()) node.classList.remove('now');
    if (now) t.table.cells.get(cellKey(now.row, now.i))?.classList.add('now');
  }

  const openRow = (t, row, page) => R.open(row.filePath, { password: t.report.items.get(row.id)?.password || '', page });

  /** Tunjukkan sebuah nilai beserta gambar tempatnya di halaman. */
  async function look(t, row, i) {
    const { report, table } = t;
    const cell = row.cells[i];
    const rule = report.rules[i];
    const places = cell.places.length ? cell.places : cell.area ? [cell.area] : [];
    const picture = el('div.cl-picture', {}, places.length ? el('span.spinner') : kit.hint('Tempat nilainya di halaman tidak ditemukan.'));
    const typed = asExcel(cell);
    report.now = { row, i };
    mark(t);
    const item = t.files.ready.find((f) => f.id === row.id);
    const editable = item && report.source === 'text' && t.mode === 'text' && t.columns.some((c) => c.id === rule.id);
    const fix = async () => {
      showFace(t, 'sample');
      await t.sample.open(item);
      select(t, rule.id);
      t.cards.get(rule.id)?.node.scrollIntoView({ block: 'nearest' });
    };
    table.look.hidden = false;
    table.look.replaceChildren(
      el(
        'div.cl-facts',
        {},
        el('h3', {}, rule.name),
        el('p.cl-from', { title: row.filePath }, `${baseName(row.filePath)}${places.length ? `, halaman ${places[0].pageIndex + 1}` : ''}`),
        cell.text ? el('p.cl-text', {}, short(cell.text, 400)) : null,
        typed ? el('p', {}, `Masuk ke Excel sebagai ${typed}.`) : null,
        cell.reason ? el(`p.cl-reason.${cell.state}`, {}, `${cell.reason}.`) : null,
        cell.choices ? el('ul', {}, cell.choices.slice(0, 8).map((c) => el('li', {}, short(c, 80)))) : null,
        el('div.tl-chips', {}, kit.button('Buka Dokumennya', 'book', () => openRow(t, row, places[0]?.pageIndex ?? null)), editable ? kit.button('Ubah Aturannya', 'edit', fix) : null)
      ),
      picture
    );
    if (!places.length) return;
    const turn = ++t.looking;
    const res = await api.collectPicture({ filePath: row.filePath, password: report.items.get(row.id)?.password || '', places });
    if (turn !== t.looking) return;
    picture.replaceChildren(res.ok ? el('img', { src: res.dataUrl, alt: `Potongan halaman ${res.pageIndex + 1} di sekitar nilainya`, style: { width: `${Math.round(res.width / 1.5)}px` } }) : kit.hint(res.error));
  }

  // ---------------------------------------------------------------------------
  // Salinan yang namanya dari kolom tabel
  // ---------------------------------------------------------------------------
  /** Bentuk nama yang terakhir dipakai, selama kolomnya masih ada; selain itu tanggal lebih dulu supaya filenya berurutan, lalu kolom teks pertama. */
  function usualPattern({ pattern }, rules) {
    const names = new Set(['file', ...rules.map((r) => r.name.toLowerCase())]);
    if (pattern && [...pattern.matchAll(/\{([^{}]*)\}/g)].every((m) => names.has(m[1].trim().toLowerCase()))) return pattern;
    const chosen = [rules.find((r) => r.kind === 'date'), rules.find((r) => r.kind === 'text')].filter(Boolean);
    return (chosen.length ? chosen : rules.slice(0, 1)).map((r) => `{${r.name}}`).join('_');
  }

  async function copyNamed(t) {
    const { rules, rows } = t.report;
    const request = {
      columns: rules.map((r) => r.name),
      rows: rows.map(({ id, filePath, error, cells }) => ({ id, filePath, error: Boolean(error), cells: cells.map(({ text, state, date }) => ({ text, state, date })) })),
    };
    const pattern = el('input.input', { value: usualPattern(t, rules), spellcheck: false, autocomplete: 'off', maxLength: 200 });
    const error = el('div.field-error', { role: 'alert' });
    const shown = el('ul.cl-names');
    const count = el('div.field-hint', { role: 'status' });
    const insert = (name) => () => {
      pattern.setRangeText(`{${name}}`, pattern.selectionStart, pattern.selectionEnd, 'end');
      pattern.focus();
      preview();
    };
    let turn = 0;
    let ready = 0;
    async function preview() {
      const now = ++turn;
      const res = await api.copyNamed({ ...request, pattern: pattern.value, previewOnly: true });
      if (now !== turn) return;
      error.textContent = res.ok ? '' : res.error;
      const names = res.ok ? res.names.filter((n) => n.name) : [];
      ready = names.length;
      const pictured = rows.filter((r) => r.cells.some((c, i) => c.state === 'ocr' && pattern.value.toLowerCase().includes(`{${rules[i].name.toLowerCase()}}`))).length;
      shown.replaceChildren(...names.slice(0, 4).map((n) => el('li', { title: n.filePath }, el('span', {}, baseName(n.filePath)), el('strong', {}, n.name))));
      count.textContent = !res.ok
        ? ''
        : [`${number(ready)} file akan disalin.`, res.skipped ? `${number(res.skipped)} dilewati karena kolomnya kosong atau perlu diperiksa.` : '', pictured ? 'Sebagian namanya dibaca dari gambar hasil scan; periksa dulu di tabel.' : '', 'File aslinya tidak berubah.'].filter(Boolean).join(' ');
    }
    pattern.addEventListener('input', debounce(preview, 200));
    const chosen = await dialog({
      title: 'Salin dengan nama dari kolom',
      width: 520,
      body: [field('Bentuk namanya', pattern), el('div.tl-chips', {}, [...request.columns, 'File'].map((name) => kit.button(name, null, insert(name), { title: name === 'File' ? 'Nama asli filenya' : `Sisipkan isi kolom ${name}` }))), error, shown, count],
      onOpen: () => {
        preview();
        setTimeout(() => pattern.focus(), 0);
      },
      actions: [
        { label: 'Batal', value: null },
        {
          label: 'Pilih Folder dan Salin',
          primary: true,
          value: true,
          run: async () => {
            await preview();
            return ready > 0;
          },
        },
      ],
    });
    if (!chosen) return;
    t.pattern = pattern.value;
    const outputDir = await api.pickOutputFolder();
    if (!outputDir) return;
    await t.work(() => t.job('copyNamed', { ...request, pattern: t.pattern, outputDir }), {
      keepDirty: true,
      describe: (res) => (res.stopped ? `Dihentikan. ${number(res.copied)} dari ${number(res.total)} file sudah disalin` : `${number(res.copied)} file disalin`),
    });
  }

  // ---------------------------------------------------------------------------
  // Membaca file
  // ---------------------------------------------------------------------------
  const triedItems = (t) => t.files.ready.slice(0, TRIED);

  async function readFiles(t, items, target = {}) {
    const rules = rulesOf(t);
    const { mode: source, edition } = t;
    const { ocr, language } = t.form;
    const res = await t.job('collectData', { source, items: items.map(itemOf), columns: rules, ocr: source === 'text' && ocr.value, language: language.value, ...target });
    for (const item of items) t.files.setBusy(item, false);
    if (res.rows) setReport(t, res, { items, rules, tried: !target.outputPath, source, edition });
    return res;
  }

  const tryOut = (t) =>
    t.work(
      async () => {
        const res = await readFiles(t, triedItems(t));
        return res.ok ? { ok: true, silent: true } : res;
      },
      { describe: () => '' }
    );

  /** Hasil sebuah file untuk barisnya di daftar. */
  const rowResult = ({ error, review }) => (error ? { ok: false, text: error } : review ? { ok: false, skipped: true, text: `Perlu diperiksa. ${short(review, 200)}` } : { ok: true, text: 'Semua kolom terisi' });

  async function run(t) {
    const { files } = t;
    const format = t.pane[t.mode].format.value;
    const [rules, source] = [rulesOf(t), t.mode];
    const choose = (from) => t.saveAs('', { ext: format, name: `Data dari PDF.${format}`, from });
    const outputPath = await choose(files.items[0].filePath);
    if (!outputPath) return null;
    for (const item of files.items) files.setResult(item, null);
    let res = await readFiles(t, files.items, { outputPath, format });
    // Ratusan file yang sudah dibaca tidak perlu dibaca ulang hanya karena drive-nya dilepas atau penuh.
    while (res.code === 'WRITE_FAILED') {
      const again = await confirm('Tabelnya belum tersimpan', `${res.error} File-filenya tidak perlu dibaca lagi.`, { ok: 'Pilih Tempat Lain' });
      const other = again && (await choose(files.items[0]?.filePath));
      if (!other) break;
      res = { ...res, code: null, ...(await t.job('writeCollected', { rows: res.rows, columns: rules, source, outputPath: other, format })) };
    }
    for (const row of res.rows || []) {
      const item = files.items.find((i) => i.id === row.id);
      if (item) files.setResult(item, rowResult(row));
    }
    if (!res.ok) return res;
    t.kept ||= !t.stale;
    const { counts, stopped, unfinished } = res;
    const warnings = [
      ...(res.warnings || []),
      counts.failed - (unfinished || 0) > 0 && `${number(counts.failed - (unfinished || 0))} file tidak bisa dibaca. Alasannya ada di barisnya.`,
      counts.empty && `${number(counts.empty)} sel dikosongkan karena nilainya tidak ditemukan atau ada beberapa calon.`,
      counts.unsure && `${number(counts.unsure)} sel terisi, tetapi perlu dibandingkan dengan dokumennya.`,
      counts.ocr && `${number(counts.ocr)} sel dibaca dari gambar hasil scan.`,
    ].filter(Boolean);
    const showReview = () => {
      t.table.filter.set('review');
      drawTable(t);
      showFace(t, 'table');
    };
    return {
      ok: true,
      title: stopped ? `Dihentikan. ${number(counts.files - unfinished)} dari ${number(counts.files)} file sudah masuk tabel` : null,
      outputPath: res.outputPath,
      outputFileName: res.outputFileName,
      outputSize: res.outputSize,
      warnings,
      detail: `${number(counts.files)} file${counts.review ? `, ${number(counts.review)} perlu diperiksa` : ', semuanya lengkap'}`,
      actions: counts.review && counts.files > 1 ? [['Lihat yang Perlu Diperiksa', showReview]] : [],
    };
  }

  // ---------------------------------------------------------------------------
  // Tampilan di panggung: daftar file, dokumen contoh, atau tabel hasil
  // ---------------------------------------------------------------------------
  function faceNodes(t) {
    return { files: t.files.root, sample: t.sample.root, table: t.table.root };
  }
  const canShow = (t, face) => face === 'files' || (face === 'sample' ? t.mode === 'text' : t.report?.source === t.mode);

  function showFace(t, face) {
    t.face = canShow(t, face) ? face : 'files';
    t.faces.set(t.face);
    for (const button of t.faces.children) button.hidden = !canShow(t, button.dataset.key);
    t.faces.parentNode.hidden = !canShow(t, 'sample') && !canShow(t, 'table'); // hanya daftar file: tidak ada yang bisa dipilih
    for (const [key, node] of Object.entries(faceNodes(t))) node.hidden = key !== t.face;
    if (t.face === 'sample') {
      t.sample.fill();
      ensureSample(t);
      t.sample.show();
      drawTip(t);
    } else t.sample.view.deactivate();
  }

  // ---------------------------------------------------------------------------
  // Panel pilihan
  // ---------------------------------------------------------------------------
  /** Bagian yang sama di kedua sumber: templat, dan bentuk filenya. */
  function commonParts(t, source) {
    const chips = el('div.tl-chips');
    const saved = kit.section('Templat', chips);
    saved.classList.add('cl-saved');
    const save = kit.button('Simpan Templat', 'save', () => remember(t));
    const format = kit.segments({ label: 'Simpan sebagai', options: [['xlsx', 'Excel'], ['csv', 'CSV']] });
    t.pane[source] = { chips, saved, save, format };
    return t.pane[source];
  }

  const tryButton = (t) => {
    const button = kit.button('Coba Dulu', 'eye', () => tryOut(t));
    t.tryButtons.push(button);
    return button;
  };

  S.tool('collect', {
    kind: 'multi',
    startTitle: 'Pilih PDF yang datanya akan dikumpulkan',
    files: { accept: ['pdf'], reorder: false, unique: true, keepsAll: true },

    setup(t) {
      Object.assign(t, { columns: [], past: [], future: [], cards: new Map(), spots: new Map(), moved: new Set(), found: new Map(), fields: [], templates: [], pane: {}, tryButtons: [], face: 'files', selected: null, probing: 0, looking: 0, edition: 0, kept: true, pattern: '' });
      t.probeSoon = debounce(() => probe(t), 350);
      t.moveSoon = debounce(() => readMoved(t), 250);
      const ocr = kit.check('Baca hasil scan dengan OCR', false, 'Hanya halaman yang belum punya teks. Hasilnya selalu ditandai untuk dibandingkan.');
      const language = kit.select({ label: 'Bahasa tulisannya', options: kit.LANGUAGES });
      for (const control of [ocr, language]) control.input.addEventListener('change', () => rulesChanged(t));
      t.form = { ocr, language };
    },

    stage(t) {
      t.sample = new Sample(t);
      const head = el('div.sf-sum.cl-head');
      const notes = el('div');
      const filter = segments('Baris yang ditampilkan', [['all', 'Semua'], ['review', 'Perlu diperiksa']], 'all', () => drawTable(t));
      const copy = kit.button('Salin dengan Nama dari Kolom', 'copy', () => copyNamed(t), { title: 'Buat salinan PDF-nya yang namanya diisi dari tabel ini' });
      const grid = el('div.cl-grid');
      const lookNode = el('div.cl-look', { hidden: true });
      t.table = { head, notes, filter, copy, grid, look: lookNode, cells: new Map(), root: el('div.cl-face', { hidden: true }, el('div.cl-top', {}, head, filter, copy), notes, grid, lookNode) };
      t.faces = segments('Yang ditampilkan', FACES, 'files', (face) => showFace(t, face));
      t.dom.stage.prepend(el('div.cl-faces', {}, t.faces));
      return [t.sample.root, t.table.root];
    },

    modes: {
      form: {
        label: 'Isian Formulir',
        icon: 'form',
        options(t) {
          const { saved, save, format } = commonParts(t, 'form');
          const list = el('div.cl-fields');
          const found = el('div.cl-found');
          const setAll = (on) => () => {
            for (const f of t.fields) f.on = on;
            drawFields(t);
            rulesChanged(t);
          };
          const all = el('div.tl-chips', { hidden: true }, kit.button('Pilih Semua', null, setAll(true)), kit.button('Kosongkan Pilihan', null, setAll(false)));
          const search = kit.button('Cari Kolom Isian', 'search', () => findFields(t));
          Object.assign(t.pane.form, { list, found, all, search });
          drawTemplates(t);
          return [saved, kit.section('Kolom tabel', search, found, all, list, el('div.tl-chips', {}, save)), kit.section('Hasil', format)];
        },
        actions: (t) => tryButton(t),
      },

      text: {
        label: 'Teks di Halaman',
        icon: 'text',
        options(t) {
          const { saved, save, format } = commonParts(t, 'text');
          const list = el('div.cl-cols');
          const box = kit.button('Tandai di Halaman', 'crop', () => showFace(t, 'sample'));
          const label = kit.button('Tambah dengan Label', 'plus', () => addLabel(t), { title: 'Sebutkan tulisan di depan nilainya, misalnya "Nomor:" atau "Total"' });
          Object.assign(t.pane.text, { list });
          drawTemplates(t);
          drawColumns(t);
          return [saved, kit.section('Kolom tabel', list, el('div.tl-chips', {}, box, label, save)), kit.section('Halaman hasil scan', t.form.ocr, t.form.language), kit.section('Hasil', format)];
        },
        actions: (t) => tryButton(t),
      },
    },

    /** Kolom ditandai di dokumen contoh, jadi itu yang langsung terlihat. */
    enter: (t) => showFace(t, t.face === 'table' && canShow(t, 'table') ? 'table' : t.mode === 'text' ? 'sample' : 'files'),

    shown(t) {
      api.getSettings().then((settings) => {
        t.templates = (Array.isArray(settings.collectTemplates) ? settings.collectTemplates : []).filter(isTemplate);
        drawTemplates(t);
      });
      t.sample.show();
    },
    hidden: (t) => t.sample.rest(),

    filesChanged(t) {
      if (!t.files.items.length) {
        // Jumlah filenya milik daftar yang lama. Kolom yang sudah dipilih tetap, untuk kumpulan file berikutnya.
        const fields = t.fields.filter((f) => f.on).map((f) => ({ ...f, count: undefined }));
        Object.assign(t, { fields, report: null, searched: null, face: 'files' });
        drawFields(t);
      }
      t.sample.fill();
      ensureSample(t);
      showFace(t, t.face);
    },

    undo: (t) => (t.mode === 'text' && t.face === 'sample' ? travel(t, 'past', 'future') : t.files.undo()),
    redo: (t) => (t.mode === 'text' && t.face === 'sample' ? travel(t, 'future', 'past') : t.files.redo()),

    sync(t) {
      const { form, files, pane } = t;
      form.language.hidden = !form.ocr.value;
      const { save, search } = pane[t.mode] || {};
      if (save) save.hidden = !rulesOf(t).length;
      if (search) {
        const fresh = t.searched && files.items.every((i) => t.searched.ids.has(i.id));
        search.lastChild.textContent = !t.searched ? 'Cari Kolom Isian' : fresh ? 'Cari Lagi' : 'Cari Lagi, Daftar File Berubah';
        search.disabled = Boolean(files.problem());
      }
      const problem = files.problem() || ruleProblem(t);
      for (const button of t.tryButtons) {
        button.disabled = Boolean(problem) || !files.ready.length;
        button.lastChild.textContent = files.ready.length > TRIED ? `Coba ${TRIED} File Pertama` : 'Coba Dulu';
      }
    },

    runLabel: (t) => (t.pane[t.mode]?.format.value === 'csv' ? 'Simpan ke CSV' : 'Simpan ke Excel'),
    problem: ruleProblem,
    note(t) {
      const closed = t.files.items.filter((i) => i.state === 'locked' || i.state === 'error').length;
      return `${number(t.files.items.length)} file, ${number(rulesOf(t).length)} kolom${closed ? `. ${number(closed)} file yang tidak bisa dibuka masuk tabel dengan alasannya` : ''}`;
    },
    unfinished: (t) => (!t.kept && rulesOf(t).length > 1 ? `${rulesOf(t).length} aturan kolom belum disimpan` : ''),

    progress(t, { running = [] }) {
      for (const item of t.files.items) t.files.setBusy(item, running.includes(item.id));
    },
    run,
    describe: (_t, res) => res.detail,
  });

  // Perbesaran dan pindah halaman dari menu berlaku untuk dokumen contohnya.
  S.tools.collect.viewer = () => {
    const { tool } = S.tools.collect;
    return tool.state === 'ready' && tool.face === 'sample' && tool.sample.info ? tool.sample.view : null;
  };
})();

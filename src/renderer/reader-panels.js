// ============================================================================
// Panel samping pembaca: halaman, daftar isi, komentar, hasil pencarian, lampiran, layer,
// dan tanda tangan digital.
//
// Setiap panel: { label, icon, available(tab), build(tab, { body, actions }) } dan build()
// mengembalikan penangan peristiwa yang dipakainya: change, page, find, pick, focus, destroy.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { showToast, formatBytes } = S;
  const { el, icon, iconButton, press, menu, dialog, prompt, confirm, field, select, checkbox, debounce, clamp, stem, formatDate, formatWhen } = S.ui;

  const PANELS = {};
  const WIDTH = { min: 190, max: 560, normal: 240 };

  // ---------------------------------------------------------------------------
  // Kerangka: jalur ikon, panel, dan pegangan lebar
  // ---------------------------------------------------------------------------
  const rail = el('div.rd-rail', { role: 'toolbar', 'aria-label': 'Panel samping', 'aria-orientation': 'vertical' });
  const title = el('h2.rd-panel-title');
  const actions = el('div.rd-panel-actions');
  const body = el('div.rd-panel-body');
  const panel = el('div.rd-panel', { hidden: true }, el('div.rd-panel-head', {}, title, actions), body);
  const grip = el('div.rd-resize', { hidden: true, role: 'separator', 'aria-orientation': 'vertical', title: 'Geser untuk mengubah lebar panel. Klik ganda untuk ukuran awal.' });
  R.dom.side.append(rail, panel, grip);
  R.dom.organize = el('div.rd-organize');
  R.dom.bar.append(R.dom.organize);

  let shown = null; // { name, tab, handle }
  const railButtons = new Map();

  function dispose() {
    shown?.handle.destroy?.();
    shown = null;
  }

  function render(force = false) {
    const tab = R.current();
    R.dom.side.hidden = !tab;
    R.dom.side.closest('.rd').classList.toggle('organizing', R.organizing && Boolean(tab));
    if (!tab) {
      dispose();
      return;
    }
    const usable = (name) => PANELS[name] && (PANELS[name].available?.(tab) ?? true);
    const name = R.organizing ? 'pages' : usable(R.prefs.panel) ? R.prefs.panel : 'pages';
    const open = R.organizing || R.prefs.panelOpen;
    for (const [key, button] of railButtons) {
      button.hidden = !usable(key);
      press(button, open && key === name);
    }
    panel.hidden = grip.hidden = !open;
    if (!open) {
      dispose();
      return;
    }
    panel.style.width = R.organizing ? '' : `${clamp(R.prefs.panelWidth || WIDTH.normal, WIDTH.min, WIDTH.max)}px`;
    if (!force && shown && shown.tab === tab && shown.name === name) return;
    dispose();
    title.textContent = PANELS[name].label;
    actions.replaceChildren();
    body.replaceChildren();
    body.className = `rd-panel-body p-${name}`;
    const next = { name, tab, handle: {} };
    shown = next;
    next.handle = PANELS[name].build(tab, { body, actions }) || {};
  }

  R.openPanel = (name, options) => {
    if (!R.current() || !PANELS[name]) return;
    R.organize(false);
    R.setPref({ panel: name, panelOpen: true });
    render();
    shown?.handle.focus?.(options);
  };
  R.togglePanel = (open = !R.prefs.panelOpen) => {
    if (R.organizing) return;
    R.setPref({ panelOpen: open });
    render();
  };
  /** Atur Halaman: panel Halaman memenuhi layar, dengan urungkan dan simpan yang sama seperti saat membaca. */
  R.organizing = false;
  R.organize = (on = true) => {
    if (R.organizing === on) return;
    R.organizing = on;
    for (const tab of R.tabs) forgetThumbs(tab, 'all'); // ukuran gambar mininya berbeda
    S.markNav(on ? 'organize' : 'reader');
    render(true);
    if (!on) R.current()?.view.root.focus({ preventScroll: true });
  };
  /** Komentar, Daftar Isi & Ukur: alat komentar dan daftar komentar di samping halaman. */
  R.review = () => {
    R.toggleCommentBar(true);
    R.openPanel('comments');
  };
  // Alat ini bekerja langsung di pembaca bila ada dokumen yang terbuka; tanpa dokumen, tampilan alatnya menawarkan pilihan file.
  S.viewAlias = {
    reader: () => {
      R.organize(false);
      return false;
    },
    organize: () => {
      if (!R.tabs.length) return false;
      if (!R.isVisible()) S.switchView('reader');
      R.organize(true);
      return true;
    },
    review: () => {
      if (!R.tabs.length) return false;
      S.switchView('reader');
      R.review();
      return true;
    },
  };
  /** Menu Ctrl+A: pilih semua halaman bila fokus sedang di panel Halaman. */
  R.panelSelectAll = () => {
    if (!panel.contains(document.activeElement) || !shown?.handle.selectAll) return false;
    shown.handle.selectAll();
    return true;
  };

  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const start = { x: e.clientX, width: panel.offsetWidth };
    const move = (ev) => {
      panel.style.width = `${clamp(start.width + ev.clientX - start.x, WIDTH.min, Math.min(WIDTH.max, innerWidth * 0.5))}px`;
      shown?.handle.resize?.();
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      R.setPref({ panelWidth: panel.offsetWidth });
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up, { once: true });
    grip.addEventListener('pointercancel', up, { once: true });
  });
  grip.addEventListener('dblclick', () => {
    R.setPref({ panelWidth: WIDTH.normal });
    render();
    shown?.handle.resize?.();
  });

  const tell = (name) => (tab, ...args) => {
    if (shown && shown.tab === tab) shown.handle[name]?.(...args);
  };
  R.on('host', () => render());
  R.on('tab', () => render());
  // Gambar mini & pilihan halaman disimpan di tab, jadi harus dibuang walau panelnya sedang tertutup.
  function forgetThumbs(tab, affected, structure) {
    tab.thumbGeneration = (tab.thumbGeneration || 0) + 1;
    if (affected === 'all') tab.thumbs?.clear();
    else affected.forEach((i) => tab.thumbs?.delete(i));
    if (structure) tab.pageSel?.clear();
  }
  R.on('document', (tab) => {
    forgetThumbs(tab, 'all', true);
    if (shown?.tab === tab) render(true);
  });
  R.on('change', (tab, info) => {
    forgetThumbs(tab, info.affected, info.structure);
    tell('change')(tab, info);
    if (shown?.tab === tab) render();
  });
  R.on('page', tell('page'));
  R.on('found', (tab) => {
    tell('find')(tab, 'all');
    render();
  });
  R.on('found-step', (tab) => tell('find')(tab, 'step'));
  R.on('annot-selected', tell('pick'));
  R.on('closed', (tab) => {
    if (shown?.tab === tab) dispose();
    if (!R.tabs.length) R.organize(false);
  });

  const empty = (text, ...nodes) => el('div.rd-panel-empty', {}, el('p', {}, text), nodes);

  function mayEditPages(tab) {
    if (tab.info.permissions.assemble || tab.info.permissions.modify) return true;
    showToast('Pembuat dokumen ini melarang perubahan halaman. Buka kuncinya lewat alat Buka Kunci bila Anda berhak.', 'warning');
    return false;
  }

  // ---------------------------------------------------------------------------
  // HALAMAN
  // ---------------------------------------------------------------------------
  const THUMB = { s: 92, m: 132, l: 196 };
  const THUMB_WIDE = { s: 132, m: 190, l: 280 };
  const PAPER_SIZES = { A4: [595.28, 841.89], F4: [609.45, 935.43], Letter: [612, 792], Legal: [612, 1008], A3: [841.89, 1190.55], A5: [419.53, 595.28] };

  /** Pastikan file sumber bisa dibaca; minta password bila perlu. null = dibatalkan atau rusak. */
  async function readSource(filePath) {
    const info = await api.inspectPdf(filePath);
    if (!info.ok) {
      showToast(info.error || 'File ini tidak bisa dibaca.', 'error');
      return null;
    }
    if (!info.needsUserPassword) return { password: '', pageCount: info.pageCount };
    let source = null;
    await prompt(`Password untuk ${S.ui.baseName(filePath)}`, {
      label: 'Password',
      type: 'password',
      ok: 'Buka',
      validate: async (value) => {
        const report = await api.verifyPdf(filePath, value);
        if (report.code === 'OUT_OF_MEMORY') return report.error;
        if (!report.ok || !report.authenticatedWithTestPassword) return 'Password salah. Periksa huruf besar dan kecilnya.';
        source = { password: value, pageCount: report.pageCount };
        return '';
      },
    });
    return source;
  }

  PANELS.pages = {
    label: 'Halaman',
    icon: 'grid',
    build(tab, { body: host, actions: bar }) {
      const wide = R.organizing;
      const sizes = wide ? THUMB_WIDE : THUMB;
      const sizePref = wide ? 'organizeSize' : 'thumbSize';
      const sel = (tab.pageSel ||= new Set());
      const count = el('span');
      const foot = el('div.rd-panel-foot', {}, count, wide ? null : iconButton('fitPage', 'Atur halaman di layar penuh', () => R.organize(true)));
      const pages = () => tab.info.pages;
      const grid = new S.PageGrid({
        pages,
        edge: () => sizes[R.prefs[sizePref]] || sizes.m,
        cache: (tab.thumbs ||= new Map()),
        selection: sel,
        generation: () => tab.thumbGeneration || 0,
        current: () => tab.view.current,
        load: (pageIndexes, maxEdge) => R.call(tab, 'sessionThumbnails', { pageIndexes, maxEdge }),
        onMark: () => {
          count.textContent = sel.size > 1 || (wide && sel.size) ? `${sel.size} dari ${pages().length} halaman dipilih` : `${pages().length} halaman`;
        },
        onJump: (i, { keyboard = false } = {}) => (keyboard ? tab.view.goTo(i) : R.jump(tab, i)),
        onMove: moveTo,
        onMenu: (point) => menu(point, pageMenu()),
        onOpen: (i) => {
          if (!wide) return;
          R.organize(false);
          tab.view.goTo(i);
        },
        onKey: (e) => {
          if (e.key === 'Delete') remove();
          else if (e.key === 'Escape' && !wide && !grid.drag) {
            sel.clear();
            grid.mark();
            tab.view.root.focus({ preventScroll: true });
          } else return false;
          return true;
        },
        onDropFiles: async (paths, at) => {
          const files = await S.findPdfs(paths);
          if (!files) return;
          if (!files.length) showToast('Hanya file PDF yang bisa disisipkan di sini.', 'warning');
          for (const file of files.reverse()) await insertFile(file, at);
        },
      });
      host.append(grid.root, foot);

      const labelOf = (i) => grid.labelOf(i);
      const picked = () => grid.picked();
      const nameOf = (list_) => grid.nameOf(list_);
      const mark = () => grid.mark();

      // ---- Perubahan halaman ----
      async function run(payload, choose = null) {
        if (!mayEditPages(tab)) return false;
        await R.settle(tab);
        const res = await R.change(tab, 'sessionPages', payload);
        if (!res.ok) return false;
        grid.select(choose || []);
        return true;
      }
      /** Di Atur Halaman tidak ada halaman "sekarang" yang terlihat, jadi pilihannya harus jelas. */
      const needPick = () => {
        if (!wide || sel.size) return true;
        showToast('Pilih halamannya dulu. Ctrl+klik untuk memilih beberapa.', 'info');
        return false;
      };
      const rotate = (delta) => {
        if (!needPick()) return null;
        const list_ = picked();
        return run({ op: 'rotate', pages: list_, delta }, list_);
      };
      async function remove() {
        if (!needPick()) return;
        const list_ = picked();
        if (list_.length >= pages().length) {
          showToast('Dokumen harus menyisakan minimal satu halaman.', 'warning');
          return;
        }
        if (await run({ op: 'delete', pages: list_ })) showToast(`${list_.length} halaman dihapus. Urungkan dengan Ctrl+Z.`, 'info');
      }
      async function moveTo(at, copy = false) {
        const moving = picked();
        const before = moving.filter((i) => i < at).length;
        if (copy) {
          const sequence = pages().map((_, i) => i);
          sequence.splice(at, 0, ...moving);
          await run({ op: 'arrange', sequence, label: 'Duplikat halaman' }, moving.map((_, k) => at + k));
          return;
        }
        const chosen = new Set(moving);
        const order = pages().map((_, i) => i).filter((i) => !chosen.has(i));
        order.splice(at - before, 0, ...moving);
        if (order.every((v, i) => v === i)) return;
        await run({ op: 'reorder', order }, moving.map((_, k) => at - before + k));
      }
      const duplicate = () => needPick() && moveTo(Math.max(...picked()) + 1, true);

      function positionField() {
        const list_ = picked();
        const first = labelOf(list_[0]);
        const last = labelOf(list_[list_.length - 1]);
        const node = select([['after', `Sesudah halaman ${last}`], ['before', `Sebelum halaman ${first}`], ['start', 'Di awal dokumen'], ['end', 'Di akhir dokumen']], 'after');
        return { node, at: () => ({ after: list_[list_.length - 1] + 1, before: list_[0], start: 0, end: pages().length })[node.value] };
      }

      async function insertBlank() {
        if (!mayEditPages(tab)) return;
        const position = positionField();
        const amount = el('input.input', { type: 'number', min: '1', max: '100', value: '1' });
        const ref = pages()[picked()[0]];
        const size = select([['same', `Sama dengan halaman ini (${(ref.width * 0.3528).toFixed(0)} × ${(ref.height * 0.3528).toFixed(0)} mm)`], ...Object.keys(PAPER_SIZES).map((k) => [k, k])], 'same');
        const landscape = checkbox('Mendatar (landscape)', false);
        const ok = await dialog({
          title: 'Sisipkan halaman kosong',
          width: 420,
          body: [field('Posisi', position.node), el('div.field-row', {}, field('Jumlah', amount), field('Ukuran', size)), landscape],
          actions: [{ label: 'Batal', value: false }, { label: 'Sisipkan', value: true, primary: true }],
        });
        if (!ok) return;
        const n = clamp(Math.trunc(Number(amount.value)) || 1, 1, 100);
        let [width, height] = size.value === 'same' ? [ref.width, ref.height] : PAPER_SIZES[size.value];
        if (landscape.input.checked && height > width) [width, height] = [height, width];
        const at = position.at();
        await run({ op: 'insertBlank', at, count: n, width, height }, Array.from({ length: n }, (_, k) => at + k));
      }

      async function insertFile(filePath = null, at = null) {
        if (!mayEditPages(tab)) return;
        const file = filePath || (await api.pickSinglePdf());
        const source = file && (await readSource(file));
        if (!source) return;
        const position = positionField();
        const range = el('input.input', { type: 'text', placeholder: `Semua (1–${source.pageCount})`, spellcheck: false });
        const bookmark = checkbox('Tambahkan nama file ke daftar isi', false);
        const ok = await dialog({
          title: 'Sisipkan halaman dari file',
          width: 440,
          body: [el('p.dlg-text', {}, `${S.ui.baseName(file)} berisi ${source.pageCount} halaman.`), field('Halaman yang diambil', range, 'Kosongkan untuk semua. Contoh: 1-3, 7'), at === null ? field('Posisi', position.node) : null, bookmark],
          actions: [{ label: 'Batal', value: false }, { label: 'Sisipkan', value: true, primary: true }],
        });
        if (!ok) return;
        const before = pages().length;
        const target = at ?? position.at();
        const done = await run({ op: 'insertFile', at: target, filePath: file, password: source.password, pageRange: range.value.trim(), bookmarkTitle: bookmark.input.checked ? stem(file) : null });
        if (!done) return;
        const added = pages().length - before;
        grid.select(Array.from({ length: added }, (_, k) => target + k));
        grid.show(target);
        showToast(`${added} halaman disisipkan.`, 'success');
      }

      async function replacePages() {
        if (!mayEditPages(tab) || !needPick()) return;
        const list_ = picked();
        const file = await api.pickSinglePdf();
        const source = file && (await readSource(file));
        if (!source) return;
        const from = el('input.input', { type: 'number', min: '1', max: String(source.pageCount), value: '1' });
        const ok = await dialog({
          title: 'Ganti isi halaman',
          width: 440,
          body: [
            el('p.dlg-text', {}, `Isi ${nameOf(list_).toLowerCase()} diganti halaman dari ${S.ui.baseName(file)}. Komentar, tautan, dan judul daftar isi di halaman lama tetap ada.`),
            field(`Mulai dari halaman (1–${source.pageCount})`, from),
          ],
          actions: [{ label: 'Batal', value: false }, { label: 'Ganti', value: true, primary: true }],
        });
        if (!ok) return;
        const start = clamp(Math.trunc(Number(from.value)) || 1, 1, source.pageCount) - 1;
        await run({ op: 'replaceFile', pages: list_, filePath: file, password: source.password, sourceStart: start }, list_);
      }

      async function extract() {
        if (!tab.info.permissions.assemble && !tab.info.permissions.copy) {
          showToast('Pembuat dokumen ini melarang pengambilan halaman.', 'warning');
          return;
        }
        const range = el('input.input', { type: 'text', value: rangeText(picked()), spellcheck: false });
        const separate = checkbox('Satu file untuk setiap halaman', false);
        const drop = checkbox('Hapus halaman itu dari dokumen ini', false);
        const error = el('div.field-error', { role: 'alert' });
        let list_ = null;
        const ok = await dialog({
          title: 'Ekstrak halaman',
          width: 430,
          body: [field('Halaman', range, `Nomor urut 1–${pages().length}. Contoh: 1-3, 7`), separate, drop, error],
          actions: [
            { label: 'Batal', value: false },
            {
              label: 'Ekstrak',
              value: true,
              primary: true,
              run: () => {
                list_ = parseRange(range.value, pages().length);
                const problem = !list_ ? `Isi nomor 1 sampai ${pages().length}, contoh: 1-3, 7.` : drop.input.checked && list_.length >= pages().length ? 'Tidak bisa menghapus semua halaman.' : '';
                error.textContent = problem;
                return !problem;
              },
            },
          ],
        });
        if (!ok) return;
        const payload = { pages: list_, separate: separate.input.checked };
        if (payload.separate) payload.outputDir = await api.pickOutputFolder();
        else payload.outputPath = await api.pickSave({ title: 'Simpan Halaman', defaultName: `${stem(tab.filePath)}_halaman ${rangeText(list_).replace(/\s/g, '')}.pdf`, filters: [{ name: 'Dokumen PDF', extensions: ['pdf'] }] });
        if (!payload.outputDir && !payload.outputPath) return;
        const res = await R.call(tab, 'sessionExtract', payload);
        if (!res.ok) {
          showToast(res.error, 'error');
          return;
        }
        S.pushHistory({ kind: 'pdf', badgeText: 'Ekstrak', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
        showToast(payload.separate ? `${res.fileCount} file tersimpan.` : `"${res.outputFileName}" tersimpan.`, 'success');
        if (drop.input.checked) await run({ op: 'delete', pages: list_ });
      }

      async function labels() {
        if (!mayEditPages(tab)) return;
        const list_ = picked();
        const from = el('input.input', { type: 'number', min: '1', max: String(pages().length), value: String(list_[0] + 1) });
        const to = el('input.input', { type: 'number', min: '1', max: String(pages().length), value: String(list_.length > 1 ? list_[list_.length - 1] + 1 : pages().length) });
        const style = select([['D', '1, 2, 3'], ['r', 'i, ii, iii'], ['R', 'I, II, III'], ['a', 'a, b, c'], ['A', 'A, B, C'], ['', 'Tanpa nomor']], 'D');
        const prefix = el('input.input', { type: 'text', maxLength: 30, placeholder: 'Misalnya A-' });
        const first = el('input.input', { type: 'number', min: '1', value: '1' });
        const ok = await dialog({
          title: 'Penomoran halaman',
          width: 440,
          body: [
            el('p.dlg-text', {}, 'Nomor ini tampil di toolbar, gambar mini, dan aplikasi PDF lain. Isi halaman tidak berubah.'),
            el('div.field-row', {}, field('Dari halaman ke-', from), field('Sampai halaman ke-', to)),
            el('div.field-row', {}, field('Gaya', style), field('Mulai dari', first)),
            field('Awalan', prefix),
          ],
          actions: [{ label: 'Batal', value: false }, { label: 'Terapkan', value: true, primary: true }],
        });
        if (!ok) return;
        const n = pages().length;
        const a = clamp(Number(from.value) || 1, 1, n) - 1;
        const b = clamp(Number(to.value) || n, 1, n) - 1;
        await run({ op: 'labels', from: Math.min(a, b), to: Math.max(a, b), style: style.value, prefix: prefix.value, first: Math.max(1, Number(first.value) || 1) }, list_);
      }

      const printPicked = () => R.print({ pageRange: rangeText(picked()) });

      const pageMenu = () => [
        { label: 'Putar ke Kanan', icon: 'rotateCw', action: () => rotate(90) },
        { label: 'Putar ke Kiri', icon: 'rotateCcw', action: () => rotate(-90) },
        '-',
        { label: 'Sisipkan Halaman Kosong', icon: 'plus', action: insertBlank },
        { label: 'Sisipkan dari File', icon: 'file', action: () => insertFile() },
        { label: 'Ganti Isi Halaman dari File', icon: 'refresh', action: replacePages },
        { label: 'Duplikat', icon: 'copy', action: duplicate },
        { label: 'Ekstrak', icon: 'download', action: extract },
        '-',
        { label: 'Penomoran Halaman', icon: 'edit', action: labels },
        { label: `Cetak ${nameOf(picked())}`, icon: 'print', action: printPicked },
        '-',
        { label: 'Hapus', icon: 'trash', shortcut: 'Delete', danger: true, action: remove },
      ];

      const insertMenu = (anchor) =>
        menu(anchor, [
          { label: 'Halaman Kosong', icon: 'file', action: insertBlank },
          { label: 'Dari File PDF', icon: 'folder', action: () => insertFile() },
        ]);
      const selectItems = [
        { label: 'Pilih Semua', shortcut: 'Ctrl+A', action: () => grid.selectAll() },
        { label: 'Pilih Halaman Ganjil', action: () => grid.selectEvery(0) },
        { label: 'Pilih Halaman Genap', action: () => grid.selectEvery(1) },
        { label: 'Pilih Halaman Mendatar', action: () => grid.select(pages().flatMap((p, i) => (p.width > p.height ? [i] : []))) },
      ];
      const sizeItems = () =>
        [['s', 'Gambar Mini Kecil'], ['m', 'Gambar Mini Sedang'], ['l', 'Gambar Mini Besar']].map(([key, label]) => ({
          label,
          checked: (R.prefs[sizePref] || 'm') === key,
          action: () => {
            R.setPref({ [sizePref]: key });
            forgetThumbs(tab, 'all');
            grid.rebuild();
            grid.show(tab.view.current);
          },
        }));
      const button = (name, label, onclick, text = label) => iconButton(name, label, onclick, wide ? { text } : {});
      const insertButton = button('plus', 'Sisipkan halaman', () => insertMenu(insertButton), 'Sisipkan');
      const moreButton = iconButton('more', 'Tindakan halaman lain', () => menu(moreButton, [...pageMenu(), '-', ...selectItems, '-', ...sizeItems()]));
      const turn = [button('rotateCcw', 'Putar ke kiri', () => rotate(-90), 'Kiri'), button('rotateCw', 'Putar ke kanan', () => rotate(90), 'Kanan')];
      const bin = button('trash', 'Hapus halaman', remove, 'Hapus');
      if (wide) {
        const pickButton = button('check', 'Pilih beberapa halaman sekaligus', () => menu(pickButton, selectItems), 'Pilih');
        const sizeButton = iconButton('grid', 'Ukuran gambar mini', () => menu(sizeButton, sizeItems()));
        R.dom.organize.replaceChildren(
          el('div.rd-group', {}, turn, el('span.rd-sep'), insertButton, button('refresh', 'Ganti isi halaman dari file lain', replacePages, 'Ganti'), button('copy', 'Duplikat halaman', duplicate, 'Duplikat'), button('download', 'Ekstrak halaman ke file baru', extract, 'Ekstrak'), button('edit', 'Penomoran halaman', labels, 'Penomoran'), bin),
          el('div.rd-group', {}, pickButton, sizeButton, el('button.btn.btn-sm.btn-primary', { type: 'button', onclick: () => R.organize(false) }, 'Selesai'))
        );
      } else bar.append(...turn, insertButton, bin, moreButton);

      requestAnimationFrame(() => {
        grid.layout();
        grid.show(tab.view.current);
        if (wide) grid.root.focus({ preventScroll: true });
      });

      return {
        selectAll: () => grid.selectAll(),
        change({ affected, structure }) {
          if (affected !== 'all' && !affected.length) return;
          if (structure) grid.rebuild();
          else grid.draw();
        },
        page() {
          grid.mark();
          if (!grid.root.matches(':hover')) grid.show(tab.view.current);
        },
        focus: () => grid.root.focus(),
        destroy: () => grid.destroy(),
      };
    },
  };

  /** [0,1,2,6] → "1-3, 7" */
  function rangeText(list) {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      let j = i;
      while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
      out.push(j > i ? `${list[i] + 1}-${list[j] + 1}` : String(list[i] + 1));
      i = j;
    }
    return out.join(', ');
  }
  /** "1-3, 7" → [0,1,2,6]; null bila tidak sah. */
  function parseRange(text, total) {
    const out = new Set();
    const parts = String(text).split(/[,;]+/).map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return null;
    for (const part of parts) {
      const m = /^(\d+)(?:\s*[-–]\s*(\d+)?)?$/.exec(part);
      if (!m) return null;
      const a = Number(m[1]);
      const b = /[-–]/.test(part) ? Number(m[2] || total) : a;
      if (a < 1 || b < 1 || a > total || b > total) return null;
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.add(i - 1);
    }
    return [...out].sort((x, y) => x - y);
  }
  Object.assign(S.ui, { rangeText, parseRange });

  // ---------------------------------------------------------------------------
  // DAFTAR ISI
  // ---------------------------------------------------------------------------
  PANELS.outline = {
    label: 'Daftar Isi',
    icon: 'bookmark',
    build(tab, { body: host, actions: bar }) {
      const openState = (tab.outlineOpen ||= new Map());
      const tree = el('div.ol', { role: 'tree', tabIndex: 0, 'aria-label': 'Daftar isi' });
      host.append(tree);
      let picked = null; // jalur, mis. '0.2'
      let drag = null;
      let editing = null; // isian nama yang sedang terbuka

      const nodeAt = (root, key) => key.split('.').reduce((node, k) => (node.children || node)[Number(k)], root);
      const listAt = (root, key) => {
        const parts = key.split('.');
        return parts.length === 1 ? root : nodeAt(root, parts.slice(0, -1).join('.')).children;
      };
      const idOf = (node, key) => node.id ?? key;
      const isOpen = (node, key) => openState.get(idOf(node, key)) ?? node.open;
      /** Salinan pohon untuk diubah, sekaligus membawa keadaan buka/tutup yang sedang terlihat. */
      const draft = () => {
        const copy = structuredClone(tab.info.outline);
        const walk = (nodes, prefix) =>
          nodes.forEach((node, k) => {
            node.open = isOpen(node, prefix + k);
            walk(node.children, `${prefix}${k}.`);
          });
        walk(copy, '');
        return copy;
      };
      const keyOf = (root, target, prefix = '') => {
        for (const [k, node] of root.entries()) {
          if (node === target) return prefix + k;
          const found = keyOf(node.children, target, `${prefix}${k}.`);
          if (found) return found;
        }
        return null;
      };
      async function commit(next, target = null) {
        if (!tab.info.permissions.modify) {
          showToast('Pembuat dokumen ini melarang perubahan daftar isi.', 'warning');
          return false;
        }
        const key = target && keyOf(next, target);
        openState.clear();
        const res = await R.change(tab, 'sessionOutline', { tree: next });
        if (!res.ok) return false;
        picked = key;
        draw();
        return true;
      }

      function draw() {
        // Panel bisa digambar ulang selagi pengguna mengetik nama; ketikannya dilanjutkan sesudahnya.
        const typed = editing?.suspend();
        const rows = [];
        const walk = (nodes, prefix, depth) =>
          nodes.forEach((node, k) => {
            const key = prefix + k;
            const open = isOpen(node, key);
            rows.push(row(node, key, depth, open));
            if (node.children.length && open) walk(node.children, `${key}.`, depth + 1);
          });
        walk(tab.info.outline, '', 0);
        tree.replaceChildren(...rows);
        if (!rows.length) {
          tree.append(empty('Dokumen ini belum punya daftar isi.', el('button.btn.btn-sm', { type: 'button', onclick: add }, 'Tandai Halaman Ini'), el('button.btn.btn-sm', { type: 'button', onclick: generate }, 'Susun Otomatis')));
        }
        markCurrent();
        if (typed) rename(typed);
      }
      const goalOf = (node) => (node.uri ? 'alamat web' : tab.info.pages[node.pageIndex] ? `halaman ${tab.info.pages[node.pageIndex].label}` : 'tanpa halaman tujuan');
      function row(node, key, depth, open) {
        return el(
          `div.ol-row${key === picked ? '.picked' : ''}${node.broken ? '.broken' : ''}`,
          { role: 'treeitem', id: `isi-${key}`, 'aria-label': `${node.title}, ${goalOf(node)}`, dataset: { key, page: node.uri ? '' : node.pageIndex }, 'aria-level': depth + 1, 'aria-expanded': node.children.length ? String(open) : null, 'aria-selected': String(key === picked), title: node.uri || `${node.title}\nHalaman ${tab.info.pages[node.pageIndex]?.label ?? '-'}`, style: { paddingLeft: `${6 + depth * 14}px` } },
          node.children.length
            ? el('button.ol-twist', { type: 'button', tabIndex: -1, 'aria-label': open ? 'Tutup cabang' : 'Buka cabang', onclick: (e) => { e.stopPropagation(); toggle(key, !open); } }, icon(open ? 'down' : 'right', 13))
            : el('span.ol-twist'),
          el('span.ol-title', { style: { fontWeight: node.bold ? 700 : null, fontStyle: node.italic ? 'italic' : null, color: node.color || null } }, node.title),
          node.uri ? icon('link', 12) : el('span.ol-page', {}, tab.info.pages[node.pageIndex]?.label ?? '')
        );
      }
      function toggle(key, open) {
        openState.set(idOf(nodeAt(tab.info.outline, key), key), open);
        draw();
      }
      function toggleAll(open) {
        const walk = (nodes, prefix) =>
          nodes.forEach((node, k) => {
            openState.set(idOf(node, prefix + k), open);
            walk(node.children, `${prefix}${k}.`);
          });
        walk(tab.info.outline, '');
        draw();
      }
      function markCurrent() {
        let best = null;
        for (const node of tree.querySelectorAll('.ol-row')) {
          node.classList.remove('now');
          node.removeAttribute('aria-current');
          if (node.dataset.page !== '' && Number(node.dataset.page) <= tab.view.current) best = node;
        }
        best?.classList.add('now');
        best?.setAttribute('aria-current', 'true');
        markActive();
      }
      /** Fokusnya tetap di pohon; pembaca layar diberi tahu judul mana yang sedang ditunjuk. */
      function markActive() {
        const active = tree.querySelector('.ol-row.picked');
        if (active) tree.setAttribute('aria-activedescendant', active.id);
        else tree.removeAttribute('aria-activedescendant');
      }

      async function go(node) {
        if (node.uri) {
          const res = await api.openLink(node.uri);
          if (!res.ok && !res.cancelled) showToast(res.error, 'error');
        } else if (node.broken) showToast('Judul ini tidak punya halaman tujuan.', 'warning');
        else R.jump(tab, node.pageIndex, { y: node.y || 0 });
      }
      function choose(key) {
        picked = key;
        for (const node of tree.querySelectorAll('.ol-row')) {
          node.classList.toggle('picked', node.dataset.key === key);
          node.setAttribute('aria-selected', String(node.dataset.key === key));
        }
        markActive();
        tree.querySelector('.ol-row.picked')?.scrollIntoView({ block: 'nearest' });
      }

      /** Posisi yang sedang dibaca: awal pilihan teks, atau tepi atas layar. */
      async function here() {
        const from = tab.selection?.from;
        if (from) {
          const lines = await R.text(tab, from.page);
          const top = Math.min(...(lines[from.li]?.words || []).map((w) => w.y), 1);
          return { pageIndex: from.page, y: clamp(top - 0.01, 0, 1) };
        }
        const at = tab.view.position();
        return { pageIndex: at.page, y: clamp(at.y, 0, 0.98) };
      }
      async function add(asChild = false) {
        const text = (await R.selectionText(tab)).replace(/\s+/g, ' ').trim().slice(0, 80);
        const at = await here();
        const node = { title: text || `Halaman ${tab.info.pages[at.pageIndex].label}`, ...at, open: true, children: [] };
        const next = draft();
        if (picked === null) next.push(node);
        else if (asChild === true) {
          const parent = nodeAt(next, picked);
          parent.open = true;
          parent.children.push(node);
        } else listAt(next, picked).splice(Number(picked.split('.').pop()) + 1, 0, node);
        if ((await commit(next, node)) && !text) rename();
      }
      function rename(typed = null) {
        const node = picked !== null && tree.querySelector('.ol-row.picked .ol-title');
        if (!node) return;
        const key = picked;
        const before = nodeAt(tab.info.outline, key).title;
        const input = el('input.ol-input', { type: 'text', value: before, spellcheck: false });
        node.replaceWith(input);
        if (typed) {
          input.value = typed.value;
          input.setSelectionRange(typed.start, typed.end);
        } else input.select();
        let closed = false;
        editing = {
          suspend() {
            closed = true;
            editing = null;
            return { value: input.value, start: input.selectionStart, end: input.selectionEnd };
          },
        };
        const done = async (keep) => {
          if (closed) return;
          closed = true;
          editing = null;
          const value = input.value.trim();
          if (!keep || !value || value === before) {
            draw();
            return;
          }
          const next = draft();
          const target = nodeAt(next, key);
          target.title = value;
          await commit(next, target);
          tree.focus();
        };
        input.addEventListener('blur', () => done(true));
        input.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') done(true);
          else if (e.key === 'Escape') done(false);
        });
        input.focus();
      }
      async function remove() {
        if (picked === null) {
          showToast('Pilih dulu judul yang akan dihapus.', 'info');
          return;
        }
        const next = draft();
        const [gone] = listAt(next, picked).splice(Number(picked.split('.').pop()), 1);
        if (await commit(next)) showToast(gone.children.length ? `"${gone.title}" dan isinya dihapus. Urungkan dengan Ctrl+Z.` : `"${gone.title}" dihapus. Urungkan dengan Ctrl+Z.`, 'info');
      }
      async function patch(change) {
        const next = draft();
        const target = nodeAt(next, picked);
        Object.assign(target, typeof change === 'function' ? change(target) : change);
        await commit(next, target);
      }
      async function retarget() {
        const at = await here();
        await patch({ ...at, uri: undefined, broken: undefined, retarget: true });
        showToast('Tujuan judul ini sudah diganti ke tampilan sekarang.', 'success');
      }
      async function generate() {
        const res = await R.call(tab, 'sessionSuggestOutline');
        if (!res.ok) return showToast(res.error, 'error');
        const count = (nodes) => nodes.reduce((sum, node) => sum + 1 + count(node.children), 0);
        const total = count(res.tree);
        if (!total) return showToast('Tidak ada judul bab yang bisa dikenali di dokumen ini.', 'info');
        const old = count(tab.info.outline);
        if (old && !(await confirm('Ganti daftar isi yang ada?', `${total} judul ditemukan di isi dokumen. Daftar isi sekarang, ${old} judul, akan diganti. Langkah ini bisa diurungkan.`, { ok: 'Ganti' }))) return undefined;
        picked = null;
        if (await commit(res.tree)) showToast(`${total} judul disusun dari isi dokumen. Urungkan dengan Ctrl+Z.`, 'success');
        return undefined;
      }

      function rowMenu(e) {
        const node = nodeAt(tab.info.outline, picked);
        menu({ x: e.clientX, y: e.clientY }, [
          { label: 'Buka', icon: 'right', shortcut: 'Enter', action: () => go(node) },
          { label: 'Ganti Nama', icon: 'edit', shortcut: 'F2', action: rename },
          { label: 'Arahkan ke Tampilan Sekarang', icon: 'bookmark', action: retarget },
          { label: 'Tambah Subjudul', icon: 'plus', action: () => add(true) },
          '-',
          { label: 'Tebal', checked: Boolean(node.bold), action: () => patch((n) => ({ bold: !n.bold })) },
          { label: 'Miring', checked: Boolean(node.italic), action: () => patch((n) => ({ italic: !n.italic })) },
          '-',
          { label: 'Hapus', icon: 'trash', shortcut: 'Delete', danger: true, action: remove },
        ]);
      }

      // ---- Klik, seret, papan ketik ----
      const rowAt = (target) => target.closest?.('.ol-row');
      // Jari menggulir daftar isi; sesudah ditekan lama, judulnya bisa diseret atau dibuka menunya.
      S.fingers(tree, { rule: ({ target }) => ({ use: 'page', lift: rowAt(target) }) });
      tree.addEventListener('click', (e) => {
        const node = rowAt(e.target);
        if (!node || e.target.closest('.ol-twist svg, input')) return;
        choose(node.dataset.key);
        if (e.detail < 2) go(nodeAt(tab.info.outline, node.dataset.key));
      });
      tree.addEventListener('dblclick', (e) => rowAt(e.target) && !e.target.closest('.ol-twist') && rename());
      tree.addEventListener('contextmenu', (e) => {
        const node = rowAt(e.target);
        e.preventDefault();
        if (!node) return;
        choose(node.dataset.key);
        rowMenu(e);
      });
      const clearDrop = () => tree.querySelectorAll('.drop-before, .drop-after, .drop-in').forEach((n) => n.classList.remove('drop-before', 'drop-after', 'drop-in'));
      tree.addEventListener('pointerdown', (e) => {
        const node = rowAt(e.target);
        if (e.button === 0 && node && !e.target.closest('button, input')) drag = { key: node.dataset.key, y: e.clientY };
      });
      tree.addEventListener('pointermove', (e) => {
        if (!drag) return;
        if (!drag.ghost) {
          if (Math.abs(e.clientY - drag.y) < 6) return;
          drag.ghost = document.body.appendChild(el('div.th-ghost', {}, nodeAt(tab.info.outline, drag.key).title));
          tree.setPointerCapture(e.pointerId);
        }
        Object.assign(drag.ghost.style, { left: `${e.clientX + 14}px`, top: `${e.clientY + 10}px` });
        clearDrop();
        const over = document.elementsFromPoint(e.clientX, e.clientY).map(rowAt).find(Boolean);
        drag.over = null;
        if (!over || over.dataset.key === drag.key || over.dataset.key.startsWith(`${drag.key}.`)) return;
        const box = over.getBoundingClientRect();
        const at = (e.clientY - box.top) / box.height;
        const where = at < 0.28 ? 'before' : at > 0.72 ? 'after' : 'in';
        over.classList.add(`drop-${where}`);
        drag.over = { key: over.dataset.key, where };
      });
      const endDrag = async (drop) => {
        const done = drag;
        drag = null;
        done?.ghost?.remove();
        clearDrop();
        if (!drop || !done?.ghost || !done.over) return;
        const next = draft();
        const moving = nodeAt(next, done.key);
        const target = nodeAt(next, done.over.key);
        const source = listAt(next, done.key);
        source.splice(source.indexOf(moving), 1);
        if (done.over.where === 'in') {
          target.children.push(moving);
          target.open = true;
        } else {
          const siblings = listAt(next, keyOf(next, target));
          siblings.splice(siblings.indexOf(target) + (done.over.where === 'after' ? 1 : 0), 0, moving);
        }
        await commit(next, moving);
      };
      tree.addEventListener('pointerup', () => endDrag(true));
      tree.addEventListener('pointercancel', () => endDrag(false));
      tree.addEventListener('keydown', (e) => {
        const rows = [...tree.querySelectorAll('.ol-row')];
        const at = rows.findIndex((n) => n.dataset.key === picked);
        const node = picked !== null && at >= 0 ? nodeAt(tab.info.outline, picked) : null;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          // Belum ada yang dipilih: mulai dari judul yang sedang dibaca.
          const next = at < 0 ? tree.querySelector('.ol-row.now') || rows[0] : rows[clamp(at + (e.key === 'ArrowDown' ? 1 : -1), 0, rows.length - 1)];
          if (next) choose(next.dataset.key);
        } else if (e.key === 'ArrowRight' && node) {
          if (node.children.length && !isOpen(node, picked)) toggle(picked, true);
        } else if (e.key === 'ArrowLeft' && node) {
          if (node.children.length && isOpen(node, picked)) toggle(picked, false);
          else if (picked.includes('.')) choose(picked.split('.').slice(0, -1).join('.'));
        } else if (e.key === 'Enter' && node) go(node);
        else if (e.key === 'F2') rename();
        else if (e.key === 'Delete') remove();
        else return;
        e.preventDefault();
        e.stopPropagation();
      });

      const moreButton = iconButton('more', 'Tindakan daftar isi', () =>
        menu(moreButton, [
          { label: 'Buka Semua Cabang', icon: 'down', action: () => toggleAll(true) },
          { label: 'Tutup Semua Cabang', icon: 'right', action: () => toggleAll(false) },
          '-',
          { label: 'Arahkan ke Tampilan Sekarang', icon: 'bookmark', disabled: picked === null, action: retarget },
          { label: 'Susun Otomatis dari Judul Bab', icon: 'tools', action: generate },
        ])
      );
      bar.append(iconButton('plus', 'Tandai posisi ini (Ctrl+B)', () => add()), iconButton('trash', 'Hapus judul', remove), moreButton);
      draw();
      return {
        add,
        page: markCurrent,
        change({ structure, outline }) {
          if (!structure && !outline) return;
          if (structure) picked = null;
          draw();
        },
        focus: (options) => {
          tree.focus();
          if (options?.add) add();
        },
        destroy: () => endDrag(false),
      };
    },
  };
  R.addBookmark = () => R.openPanel('outline', { add: true });

  // ---------------------------------------------------------------------------
  // KOMENTAR
  // ---------------------------------------------------------------------------
  const statusLabel = (status) => R.annotStatus.find(([key]) => key === status)?.[1] || '';

  PANELS.comments = {
    label: 'Komentar',
    icon: 'comment',
    build(tab, { body: host, actions: bar }) {
      const filter = (tab.commentFilter ||= { text: '', type: '', author: '', status: '', sort: 'page' });
      const search = el('input.input', { type: 'search', placeholder: 'Cari di komentar', value: filter.text, spellcheck: false, 'aria-label': 'Cari di komentar' });
      const list = el('div.cm-list');
      const count = el('div.rd-panel-foot');
      host.append(el('div.rd-panel-tools', {}, search), list, count);
      let items = null;
      let dead = false;

      search.addEventListener('input', () => {
        filter.text = search.value;
        draw();
      });

      async function load() {
        const res = await R.call(tab, 'sessionComments', {});
        if (dead) return;
        if (!res.ok) {
          list.replaceChildren(empty(res.error || 'Komentar gagal dibaca.'));
          return;
        }
        items = res.items.filter((a) => !a.inReplyTo);
        draw();
      }
      const reload = debounce(load, 160);

      const matches = (a) => {
        const text = filter.text.trim().toLowerCase();
        const everything = [a.contents, a.author, a.subject, ...(a.replies || []).flatMap((r) => [r.contents, r.author])].join(' ').toLowerCase();
        return (!text || everything.includes(text)) && (!filter.type || a.type === filter.type) && (!filter.author || (a.author || '') === filter.author) && (!filter.status || (a.status || 'none') === filter.status);
      };
      function draw() {
        if (!items) return;
        const visible = items.filter(matches);
        if (filter.sort === 'date') visible.sort((a, b) => String(b.modifiedAt || '').localeCompare(String(a.modifiedAt || '')));
        else if (filter.sort === 'author') visible.sort((a, b) => String(a.author || '').localeCompare(String(b.author || '')) || a.pageIndex - b.pageIndex);
        else visible.sort((a, b) => a.pageIndex - b.pageIndex || a.yNorm - b.yNorm || a.xNorm - b.xNorm);
        const rows = [];
        let lastPage = -1;
        for (const a of visible.slice(0, 600)) {
          if (filter.sort === 'page' && a.pageIndex !== lastPage) {
            lastPage = a.pageIndex;
            rows.push(el('div.cm-group', {}, `Halaman ${tab.info.pages[a.pageIndex]?.label ?? a.pageIndex + 1}`));
          }
          rows.push(card(a));
        }
        if (visible.length > 600) rows.push(empty(`${visible.length - 600} komentar lain tidak ditampilkan. Persempit dengan kotak cari.`));
        if (!visible.length) rows.push(items.length ? empty('Tidak ada komentar yang cocok dengan saringan.') : empty('Belum ada komentar. Pilih teks lalu beri stabilo, atau pakai alat Komentar di atas.'));
        list.replaceChildren(...rows);
        const filtered = filter.type || filter.author || filter.status || filter.text;
        count.textContent = filtered ? `${visible.length} dari ${items.length} komentar` : `${items.length} komentar`;
        press(filterButton, Boolean(filter.type || filter.author || filter.status));
      }
      function card(a) {
        const chosen = R.annot.selected()?.id === a.id;
        const node = el(
          `div.cm${chosen ? '.picked' : ''}`,
          { tabIndex: 0, role: 'button', dataset: { id: a.id } },
          el('div.cm-head', {}, el('span.cm-icon', { style: { color: a.color || 'currentColor' } }, icon(R.annotIcon(a.type), 14)), el('strong', { title: a.author || null }, a.author || 'Tanpa nama'), el('span', { title: formatDate(a.modifiedAt || a.createdAt) }, formatWhen(a.modifiedAt || a.createdAt, { short: true }))),
          el(`p${a.contents ? '' : '.faint'}`, {}, a.contents || R.annotLabel(a.type)),
          a.status && a.status !== 'none' ? el(`span.cm-status.${a.status}`, {}, statusLabel(a.status)) : null,
          (a.replies || []).filter((r) => r.contents).map((r) => el('div.cm-reply', {}, el('strong', {}, r.author || 'Tanpa nama'), ` ${r.contents}`))
        );
        node.addEventListener('click', () => R.annot.focus(tab, a));
        node.addEventListener('dblclick', () => R.annot.focus(tab, a, { open: true }));
        node.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') R.annot.focus(tab, a, { open: true });
          else if (e.key === 'Delete') R.annot.remove(tab, a);
          else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const all = [...list.querySelectorAll('.cm')];
            all[all.indexOf(node) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
          } else return;
          e.preventDefault();
          e.stopPropagation();
        });
        node.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          menu({ x: e.clientX, y: e.clientY }, [
            { label: 'Buka dan Balas', icon: 'reply', action: () => R.annot.focus(tab, a, { open: true }) },
            ...R.annotStatus.map(([key, label]) => ({ label, checked: (a.status || 'none') === key, action: () => R.annot.setStatus(tab, a, key) })),
            '-',
            { label: 'Hapus', icon: 'trash', danger: true, disabled: a.locked, action: () => R.annot.remove(tab, a) },
          ]);
        });
        return node;
      }

      const option = (key, value, label) => ({
        label,
        checked: filter[key] === value,
        action: () => {
          filter[key] = value;
          draw();
        },
      });
      const filterButton = iconButton('filter', 'Saring dan urutkan', () => {
        const types = [...new Set((items || []).map((a) => a.type))];
        const authors = [...new Set((items || []).map((a) => a.author || ''))].slice(0, 12);
        menu(filterButton, [
          { heading: 'Urutkan' },
          option('sort', 'page', 'Menurut Halaman'),
          option('sort', 'date', 'Terbaru Dulu'),
          option('sort', 'author', 'Menurut Penulis'),
          { heading: 'Jenis' },
          option('type', '', 'Semua Jenis'),
          ...types.map((t) => option('type', t, R.annotLabel(t))),
          authors.length > 1 && { heading: 'Penulis' },
          ...(authors.length > 1 ? [option('author', '', 'Semua Penulis'), ...authors.filter(Boolean).map((name) => option('author', name, name))] : []),
          { heading: 'Status' },
          option('status', '', 'Semua Status'),
          ...R.annotStatus.map(([key, label]) => option('status', key, label)),
        ]);
      });
      async function exportTo(title, suffix, types) {
        const outputPath = await api.pickSave({ title, defaultName: `${S.ui.dirName(tab.filePath)}\\${S.ui.stem(tab.filePath)}${suffix}.${types[0][1]}`, filters: types.map(([name, ext]) => ({ name, extensions: [ext] })) });
        if (!outputPath) return;
        const res = await R.call(tab, 'sessionExportComments', { outputPath });
        showToast(res.ok ? `Tersimpan sebagai ${res.outputFileName}.` : res.error, res.ok ? 'success' : 'error', res.ok ? { action: ['Buka', () => (/\.pdf$/i.test(outputPath) ? R.open(outputPath) : api.openPath(outputPath))] } : undefined);
      }
      async function importFrom() {
        const [filePath] = await api.pickFiles({ title: 'Impor Komentar', filters: [{ name: 'Komentar XFDF atau FDF', extensions: ['xfdf', 'fdf', 'xml'] }] });
        if (!filePath) return;
        const res = await R.change(tab, 'sessionImportComments', { filePath });
        if (!res.ok) return;
        const parts = [res.imported && `${res.imported} komentar`, res.replies && `${res.replies} balasan`].filter(Boolean).join(' dan ');
        showToast(`${parts} diimpor${res.duplicates ? `, ${res.duplicates} sudah ada` : ''}. Urungkan dengan Ctrl+Z.`, 'success');
        if (res.notes.length) await dialog({ title: 'Yang perlu diperiksa', body: el('ul.dlg-list', {}, res.notes.map((note) => el('li', {}, note))), actions: [{ label: 'Tutup', value: true, primary: true }] });
      }

      const moreButton = iconButton('more', 'Tindakan komentar', () =>
        menu(moreButton, [
          { label: `Nama Penulis: ${R.author || 'belum diisi'}`, icon: 'edit', action: () => R.askAuthor() },
          '-',
          { label: 'Simpan Ringkasan', icon: 'paragraph', disabled: !items?.length, action: () => exportTo('Simpan Ringkasan Komentar', '_komentar', [['Dokumen PDF', 'pdf'], ['Halaman Web', 'html'], ['Tabel CSV', 'csv'], ['File Teks', 'txt']]) },
          { label: 'Ekspor Komentar', icon: 'upload', disabled: !items?.length, action: () => exportTo('Ekspor Komentar', '', [['Komentar Adobe XFDF', 'xfdf'], ['Komentar Adobe FDF', 'fdf']]) },
          { label: 'Impor Komentar', icon: 'download', action: importFrom },
          '-',
          {
            label: 'Hapus Semua Komentar',
            icon: 'trash',
            danger: true,
            disabled: !items?.length,
            action: async () => {
              if (await confirm('Hapus semua komentar?', `${items.length} komentar di "${tab.fileName}" akan dihapus. Langkah ini masih bisa diurungkan sebelum dokumen disimpan.`, { ok: 'Hapus Semua', danger: true })) await R.annot.remove(tab, items);
            },
          },
        ])
      );
      bar.append(filterButton, moreButton);
      list.append(el('div.rd-panel-empty', {}, el('span.spinner')));
      load();
      return {
        change: reload,
        pick(ann) {
          for (const node of list.querySelectorAll('.cm')) {
            const on = node.dataset.id === ann?.id;
            node.classList.toggle('picked', on);
            if (on) node.scrollIntoView({ block: 'nearest' });
          }
        },
        focus: () => search.focus(),
        destroy() {
          dead = true;
          reload.cancel();
        },
      };
    },
  };

  // ---------------------------------------------------------------------------
  // HASIL PENCARIAN
  // ---------------------------------------------------------------------------
  PANELS.results = {
    label: 'Hasil Pencarian',
    icon: 'search',
    available: (tab) => Boolean(tab.find),
    build(tab, { body: host }) {
      const list = el('div.fr-list');
      const count = el('div.rd-panel-foot');
      host.append(list, count);
      let drawn = 0;
      let lastPage = -1;

      function more() {
        const matches = tab.find?.matches || [];
        const until = Math.min(matches.length, drawn + 200);
        for (; drawn < until; drawn++) {
          const m = matches[drawn];
          const k = drawn;
          if (m.pageIndex !== lastPage) {
            lastPage = m.pageIndex;
            list.append(el('div.cm-group', {}, `Halaman ${tab.info.pages[m.pageIndex]?.label ?? m.pageIndex + 1} (${tab.find.byPage.get(m.pageIndex).length})`));
          }
          list.append(el('button.fr', { type: 'button', dataset: { k }, onclick: () => R.goToMatch(tab, k) }, m.before, el('mark', {}, m.text), m.after));
        }
      }
      function draw() {
        drawn = 0;
        lastPage = -1;
        list.replaceChildren();
        const find = tab.find;
        if (find && !find.matches.length) list.append(empty(`"${find.query}" tidak ditemukan.`));
        more();
        count.textContent = find?.matches.length ? `${find.matches.length}${find.truncated ? '+' : ''} hasil di ${find.byPage.size} halaman` : '';
        mark();
      }
      function mark() {
        const at = tab.find?.at ?? -1;
        while (drawn <= at && drawn < (tab.find?.matches.length || 0)) more();
        list.querySelector('.fr.picked')?.classList.remove('picked');
        const node = list.querySelector(`.fr[data-k="${at}"]`);
        node?.classList.add('picked');
        if (!list.matches(':hover')) node?.scrollIntoView({ block: 'nearest' });
      }
      list.addEventListener('scroll', () => list.scrollTop + list.clientHeight > list.scrollHeight - 300 && more(), { passive: true });
      draw();
      return { find: (kind) => (kind === 'step' ? mark() : draw()) };
    },
  };

  // ---------------------------------------------------------------------------
  // LAMPIRAN
  // ---------------------------------------------------------------------------
  /** Dipakai panel ini dan menu ikon penjepit di halaman. Lampiran berisi program ditanyakan dulu sebelum ada yang ditulis. */
  R.saveAttachment = async (tab, { name, pageIndex, id, fileName }) => {
    const outputPath = await api.pickSave({ title: 'Simpan Lampiran', defaultName: fileName || 'lampiran' });
    if (!outputPath) return;
    const save = (confirmed) => R.call(tab, 'sessionAttachment', { name, pageIndex, id, outputPath, confirmed });
    let res = await save(false);
    if (res.code === 'RISKY_FILE') {
      if (!(await confirm('Lampiran Ini Bisa Menjalankan Program', res.error, { ok: 'Tetap Simpan', cancel: 'Jangan Simpan', danger: true }))) return;
      res = await save(true);
    }
    showToast(res.ok ? `"${res.outputFileName}" tersimpan.` : res.error, res.ok ? 'success' : 'error');
  };

  PANELS.attachments = {
    label: 'Lampiran',
    icon: 'attach',
    build(tab, { body: host, actions: bar }) {
      const list = el('div.at-list');
      host.append(list);

      async function add() {
        if (!tab.info.permissions.modify) {
          showToast('Pembuat dokumen ini melarang perubahan lampiran.', 'warning');
          return;
        }
        const files = await api.pickFiles({ title: 'Pilih file yang dilampirkan', multi: true });
        if (files.length) await R.change(tab, 'sessionEditAttachments', { add: files });
      }
      async function remove(item) {
        if (item.id) await R.annot.remove(tab, item);
        else await R.change(tab, 'sessionEditAttachments', { remove: [item.name] });
      }
      const row = (item, note) =>
        el(
          'div.at',
          { title: item.description || item.fileName },
          icon('file', 18),
          el('div.at-text', {}, el('strong', {}, item.fileName), el('span', {}, [item.size ? formatBytes(item.size) : null, item.modifiedAt ? formatDate(item.modifiedAt, false) : null, note].filter(Boolean).join(' · '))),
          iconButton('download', 'Simpan lampiran', () => R.saveAttachment(tab, item)),
          iconButton('trash', 'Hapus lampiran', () => remove(item))
        );
      let turn = 0;
      async function draw() {
        const mine = ++turn;
        const res = await R.call(tab, 'sessionComments', {});
        if (mine !== turn) return;
        const pinned = (res.items || []).filter((a) => a.type === 'attachment').map((a) => ({ ...a, fileName: a.fileName || 'lampiran' }));
        const all = [...tab.info.attachments.map((a) => row(a)), ...pinned.map((a) => row(a, `di halaman ${tab.info.pages[a.pageIndex]?.label}`))];
        list.replaceChildren(...(all.length ? all : [empty('Tidak ada file yang dilampirkan di dokumen ini.', el('button.btn.btn-sm', { type: 'button', onclick: add }, 'Lampirkan File'))]));
      }
      bar.append(iconButton('plus', 'Lampirkan file', add));
      draw();
      return { change: draw, destroy: () => turn++ };
    },
  };

  // ---------------------------------------------------------------------------
  // LAYER
  // ---------------------------------------------------------------------------
  PANELS.layers = {
    label: 'Layer',
    icon: 'layers',
    available: (tab) => tab.info.layers.length > 0,
    build(tab, { body: host }) {
      const list = el('div.ly-list');
      host.append(list, el('div.rd-panel-foot', {}, 'Hanya mengubah tampilan, bukan isi file.'));
      const draw = () =>
        list.replaceChildren(
          ...tab.info.layers.map((layer) =>
            checkbox(layer.name, layer.visible, async (visible) => {
              await R.change(tab, 'sessionLayer', { index: layer.index, visible });
              draw();
            })
          )
        );
      draw();
      return {};
    },
  };

  // ---------------------------------------------------------------------------
  // TANDA TANGAN DIGITAL
  // ---------------------------------------------------------------------------
  PANELS.signatures = {
    label: 'Tanda Tangan Digital',
    icon: 'shield',
    available: (tab) => tab.info.hasSignatures,
    build(tab, { body: host, actions: bar }) {
      const list = el('div.sg-list');
      host.append(list);
      let dead = false;
      async function check() {
        list.replaceChildren(el('div.rd-panel-empty', {}, el('span.spinner'), el('p', {}, 'Memeriksa tanda tangan')));
        const res = await S.verifySignatures(tab);
        if (dead) return;
        if (!res.ok) {
          list.replaceChildren(empty(res.error || 'Tanda tangan gagal diperiksa.'));
          return;
        }
        const signatures = res.signatures || [];
        list.replaceChildren(
          ...(tab.info.dirty ? [el('p.sg-note', {}, 'Pemeriksaan memakai file terakhir yang disimpan, belum termasuk perubahan Anda sekarang.')] : []),
          ...(signatures.length !== 1 ? [el('p.sg-note', {}, res.statusText)] : []),
          ...signatures.map((s) => S.signatureCard(s)),
          // Misalnya sisa tanda tangan lama yang sudah dilepas: tidak ikut diperiksa, tetapi pemakainya perlu tahu.
          ...(res.warnings || []).map((w) => el('p.tl-warn', {}, icon('warning', 14), w))
        );
      }
      bar.append(iconButton('refresh', 'Periksa ulang', check));
      check();
      return { destroy: () => (dead = true) };
    },
  };

  for (const [name, { label, icon: glyph }] of Object.entries(PANELS)) {
    const button = iconButton(glyph, label, () => (R.prefs.panelOpen && shown?.name === name ? R.togglePanel(false) : R.openPanel(name)));
    railButtons.set(name, button);
    rail.append(button);
  }
  render();
})();

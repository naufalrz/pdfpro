// Potong margin, ubah ukuran kertas, susun lembar cetak, dan ratakan isi halaman.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit } = S;
  const { el, debounce } = S.ui;

  const MM = 72 / 25.4;
  const SIDES = ['top', 'right', 'bottom', 'left'];
  const SIDE_NAMES = { top: 'Atas', right: 'Kanan', bottom: 'Bawah', left: 'Kiri' };
  const PAPERS = { A3: [841.89, 1190.55], A4: [595.28, 841.89], A5: [419.53, 595.28], F4: [609.45, 935.43], Letter: [612, 792], Legal: [612, 1008] };
  const toMm = (pt) => Math.round(pt / MM);
  const sizeText = (w, h) => `${toMm(w)} × ${toMm(h)} mm`;
  const savedTo = (suffix, fn, build) => async (t) => {
    const outputPath = await t.saveAs(typeof suffix === 'function' ? suffix(t) : suffix);
    return outputPath ? t.job(fn, { ...t.source, ...build(t), outputPath }) : null;
  };

  // ---------------------------------------------------------------------------
  // Potong: satu kotak per halaman, semuanya memakai margin yang sama
  // ---------------------------------------------------------------------------
  const marginsOf = (box, page) => ({
    left: box.xNorm * page.width,
    top: box.yNorm * page.height,
    right: (1 - box.xNorm - box.wNorm) * page.width,
    bottom: (1 - box.yNorm - box.hNorm) * page.height,
  });
  /** Margin yang lebih besar dari halamannya dibatasi, supaya kotaknya tetap bisa dipegang. */
  const boxOf = (m, page) => {
    const x = Math.min(Math.max(0, m.left), page.width - 9) / page.width;
    const y = Math.min(Math.max(0, m.top), page.height - 9) / page.height;
    return { xNorm: x, yNorm: y, wNorm: Math.max(9 / page.width, 1 - x - Math.max(0, m.right) / page.width), hNorm: Math.max(9 / page.height, 1 - y - Math.max(0, m.bottom) / page.height) };
  };
  const isCut = (m) => SIDES.some((side) => m[side] > 0.1);
  const isAuto = (t) => t.crop.way.value === 'auto';

  /** Margin dalam titik dari kotak isian. */
  const typedMargins = ({ crop }) => Object.fromEntries(SIDES.map((side) => [side, crop.sides[side].value * MM]));
  const found = ({ crop }, pageIndex) => {
    const { measure } = crop;
    const page = measure?.pages.get(pageIndex);
    if (!page || page.empty) return null;
    const source = crop.scope.value === 'uniform' ? measure.uniform : page.marginsPt;
    return source && Object.fromEntries(SIDES.map((side) => [side, Math.max(0, source[side] - crop.padding.value * MM)]));
  };

  function showBoxes(t) {
    const { crop } = t;
    const { pages } = t.viewer;
    const fixed = typedMargins(t);
    const boxes = [];
    for (const i of crop.pages.list() || []) {
      const m = isAuto(t) ? found(t, i) : isCut(fixed) && fixed;
      if (m) boxes.push({ id: `potong-${i}`, pageIndex: i, ...boxOf(m, pages[i]) });
    }
    crop.layer.set(boxes);
    crop.layer.draw(isAuto(t) ? null : (area) => {
      writeMargins(t, marginsOf(area, pages[area.pageIndex]));
      showBoxes(t);
      t.touch();
      return null;
    });
    pickShown(t);
  }
  /** Pegangan selalu tampil di halaman yang sedang dilihat. */
  const pickShown = (t) => !isAuto(t) && t.crop.layer.select(t.crop.layer.boxes.filter((b) => b.pageIndex === t.viewer.current).map((b) => b.id));

  function writeMargins({ crop }, m) {
    for (const side of SIDES) crop.sides[side].value = Math.round((m[side] / MM) * 10) / 10;
  }
  /** Kotak di satu halaman digeser dengan mouse: halaman lain mengikuti. */
  function follow(t, box) {
    const { layer } = t.crop;
    const m = marginsOf(box, t.viewer.pages[box.pageIndex]);
    writeMargins(t, m);
    for (const other of layer.boxes) {
      if (other !== box) Object.assign(other, boxOf(m, t.viewer.pages[other.pageIndex]));
      layer.place(other);
      label(t, other);
    }
  }
  const label = (t, box) => {
    const tag = t.crop.layer.nodes.get(box.id)?.querySelector('.cr-size');
    const page = t.viewer.pages[box.pageIndex];
    if (tag) tag.textContent = sizeText(box.wNorm * page.width, box.hNorm * page.height);
  };

  async function measure(t) {
    const { crop, doc } = t;
    if (!isAuto(t) || !crop.pages.list()?.length) return;
    const key = crop.pages.value;
    if (crop.measure?.key === key && crop.measure.doc === doc) return;
    crop.measure = { key, doc, pages: new Map(), busy: true };
    t.sync();
    const mine = crop.measure;
    const res = await api.detectContentMargins({ ...t.source, pageRange: key });
    if (t.doc !== doc || crop.measure !== mine) return;
    Object.assign(mine, { busy: false, error: res.ok ? '' : res.error, uniform: res.uniform?.marginsPt, pages: new Map((res.pages || []).map((p) => [p.pageIndex, p])) });
    showBoxes(t);
    t.sync();
  }

  const crop = {
    label: 'Potong',
    icon: 'rectangle',
    runLabel: 'Potong Halaman',
    options(t) {
      const way = kit.segments({ label: 'Cara memotong', hideLabel: true, options: [['manual', 'Atur sendiri'], ['auto', 'Buang margin kosong']] });
      const sides = Object.fromEntries(SIDES.map((side) => [side, kit.number({ label: SIDE_NAMES[side], value: 0, min: 0, max: 5000, step: 1, unit: 'mm' })]));
      const equal = kit.check('Sama di keempat sisi');
      const manual = el('div.tl-sec', {}, kit.hint('Seret kotak di halaman, atau isi jaraknya dari tepi.'), kit.pair(sides.top, sides.bottom), kit.pair(sides.left, sides.right), equal);
      const scope = kit.choice({
        label: 'Besar potongan',
        options: [['uniform', 'Sama di semua halaman', 'Memakai margin kosong terkecil, jadi tidak ada isi yang terpotong.'], ['page', 'Sesuai isi tiap halaman', 'Ukuran halaman bisa berbeda-beda.']],
      });
      const padding = kit.number({ label: 'Sisakan di tepi', value: 5, min: 0, max: 200, unit: 'mm' });
      const auto = el('div.tl-sec', { hidden: true }, scope, padding);
      const pages = kit.pages(t, { parity: true });
      const permanent = kit.check('Hapus permanen isi di luar kotak', false, 'Tanpa ini isinya hanya disembunyikan dan masih bisa dikembalikan.');
      const reset = kit.button('Kembalikan Ukuran Semula', 'undo', () => t.work(() => savedTo('_utuh', 'cropPdfPages', () => ({ reset: true, pageRange: pages.value }))(t), { describe: (res) => `${res.croppedPages} halaman kembali utuh` }));

      const layer = new S.BoxLayer(t.viewer, {
        className: () => 'crop',
        label: () => 'Bagian halaman yang disimpan',
        content: (box, node) => {
          const page = t.viewer.pages[box.pageIndex];
          node.append(el('i.cr-shade'), el('span.cr-size', {}, sizeText(box.wNorm * page.width, box.hNorm * page.height)));
        },
        movable: () => !isAuto(t),
        resizable: () => !isAuto(t),
        crossPage: false,
        minPt: 20,
        onDrag: (box) => follow(t, box),
        onChange: () => {
          const [box] = layer.selected().length ? layer.selected() : layer.boxes;
          if (box) follow(t, box);
          else writeMargins(t, { top: 0, right: 0, bottom: 0, left: 0 });
          t.touch();
        },
      });
      t.crop = { way, sides, manual, scope, padding, auto, pages, permanent, layer, measure: null };

      const remeasure = debounce(() => measure(t), 350);
      way.addEventListener('change', () => {
        showBoxes(t);
        measure(t);
      });
      for (const side of SIDES) {
        sides[side].addEventListener('input', () => {
          if (equal.value) for (const other of SIDES) if (other !== side) sides[other].value = sides[side].value;
          showBoxes(t);
        });
      }
      equal.addEventListener('change', () => {
        if (!equal.value) return;
        for (const side of SIDES) sides[side].value = sides.top.value;
        showBoxes(t);
      });
      for (const node of [scope, padding]) node.addEventListener('input', () => showBoxes(t));
      for (const event of ['input', 'change']) {
        pages.addEventListener(event, () => {
          showBoxes(t);
          remeasure();
        });
      }
      return [kit.section(null, way, manual, auto), kit.section(null, pages, permanent), kit.more('Batalkan potongan lama', kit.hint('Menampilkan lagi bagian halaman yang dulu disembunyikan. Potongan permanen tidak bisa dikembalikan.'), reset)];
    },
    enter(t) {
      t.viewer.root.classList.add('cr-on');
      showBoxes(t);
      measure(t);
    },
    leave(t) {
      t.viewer.root.classList.remove('cr-on');
      t.crop.layer.set([]);
      t.crop.layer.draw(null);
    },
    page(t) {
      if (t.crop.pages.mode.value !== 'now') return pickShown(t);
      showBoxes(t);
      return measure(t);
    },
    sync({ crop: c }) {
      c.manual.hidden = c.way.value === 'auto';
      c.auto.hidden = !c.manual.hidden;
    },
    undo: (t) => t.crop.layer.undo(),
    redo: (t) => t.crop.layer.redo(),
    problem(t) {
      const wrong = t.crop.pages.problem();
      if (wrong) return wrong;
      if (isAuto(t)) return t.crop.measure?.busy ? 'Memeriksa margin' : t.crop.measure?.error || (t.crop.layer.boxes.length ? '' : 'Tidak ada margin kosong yang bisa dibuang.');
      if (!isCut(typedMargins(t))) return 'Seret di halaman untuk menentukan bagian yang disimpan.';
      const m = typedMargins(t);
      const small = (t.crop.pages.list() || []).find((i) => {
        const p = t.viewer.pages[i];
        return p.width - m.left - m.right < 9 || p.height - m.top - m.bottom < 9;
      });
      return small === undefined ? '' : `Jaraknya lebih besar daripada halaman ${small + 1}.`;
    },
    note: (t) => `${t.crop.layer.boxes.length} halaman dipotong${t.crop.permanent.value ? ', isi di luar kotak dihapus permanen' : ''}`,
    run: savedTo('_dipotong', 'cropPdfPages', (t) => ({
      pageRange: t.crop.pages.value,
      permanent: t.crop.permanent.value,
      units: 'mm',
      ...(isAuto(t) ? { autoMargins: t.crop.scope.value, padding: t.crop.padding.value } : { margins: Object.fromEntries(SIDES.map((side) => [side, t.crop.sides[side].value])) }),
    })),
    describe: (t, res) => `${res.croppedPages} halaman dipotong${res.contentOutsideKept ? '' : ', isi di luarnya sudah dihapus'}`,
  };

  // Draf untuk pemulihan. Kotaknya bisa dihitung ulang dari isian ini.
  const cropDraft = ({ crop: c }) =>
    c && (isAuto({ crop: c }) || isCut(typedMargins({ crop: c })))
      ? { way: c.way.value, sides: Object.fromEntries(SIDES.map((side) => [side, c.sides[side].value])), scope: c.scope.value, padding: c.padding.value, pages: c.pages.value, permanent: c.permanent.value }
      : null;
  function restoreCrop(t, { sides, ...simple }) {
    t.setMode('crop');
    for (const [key, value] of Object.entries(simple)) t.crop[key].value = value;
    for (const side of SIDES) t.crop.sides[side].value = sides[side];
    showBoxes(t);
    measure(t);
    t.touch();
  }

  // ---------------------------------------------------------------------------
  // Ubah ukuran
  // ---------------------------------------------------------------------------
  const paperChoice = (label = 'Ukuran kertas', custom = false) => {
    const size = kit.select({ label, options: [...kit.PAPERS, ...(custom ? [['custom', 'Ukuran lain']] : [])], value: 'A4' });
    const width = kit.number({ label: 'Lebar', value: 210, min: 10, max: 5080, unit: 'mm' });
    const height = kit.number({ label: 'Tinggi', value: 297, min: 10, max: 5080, unit: 'mm' });
    const own = kit.pair(width, height);
    own.hidden = true;
    size.addEventListener('change', () => (own.hidden = size.value !== 'custom'));
    return { nodes: custom ? [size, own] : [size], isCustom: () => size.value === 'custom', name: () => size.value, points: () => PAPERS[size.value] || [width.value * MM, height.value * MM], read: () => (size.value === 'custom' ? { width: width.value * MM, height: height.value * MM } : size.value) };
  };
  const DIRECTIONS = [['auto', 'Otomatis'], ['portrait', 'Tegak'], ['landscape', 'Mendatar']];
  const readResize = ({ resize: r }) => ({ size: r.paper.read(), mode: r.mode.value, orientation: r.paper.isCustom() ? 'asis' : r.direction.value, pageRange: r.pages.value });

  const resize = {
    label: 'Ubah Ukuran',
    icon: 'fitPage',
    runLabel: 'Ubah Ukuran Halaman',
    options(t) {
      const paper = paperChoice('Ukuran baru', true);
      const direction = kit.segments({ label: 'Arah kertas', options: DIRECTIONS });
      const mode = kit.choice({
        label: 'Isi halaman',
        options: [
          ['fit', 'Sesuaikan isi dengan kertas baru', 'Perbandingan isinya tetap, sisanya menjadi margin.'],
          ['canvas', 'Ganti kertasnya saja', 'Ukuran isi tetap dan ditaruh di tengah.'],
          ['stretch', 'Regangkan sampai penuh', 'Isi bisa tampak lebih gepeng atau lebih tinggi.'],
        ],
      });
      const pages = kit.pages(t);
      t.resize = { paper, direction, mode, pages };
      return [kit.section(null, paper.nodes, direction), kit.section('Isi halaman', mode), kit.section(null, pages)];
    },
    sync: ({ resize: r }) => (r.direction.hidden = r.paper.isCustom()),
    sheets(t) {
      const { paper, direction, pages } = t.resize;
      const chosen = new Set(pages.list() || []);
      const [w, h] = paper.points();
      return t.doc.pages.map((page, i) => {
        if (!chosen.has(i)) return page;
        const wide = direction.value === 'landscape' || (direction.value === 'auto' && page.width > page.height);
        const [width, height] = paper.isCustom() ? [w, h] : wide ? [Math.max(w, h), Math.min(w, h)] : [Math.min(w, h), Math.max(w, h)];
        return { ...page, width, height };
      });
    },
    preview: (t, { pageIndex, maxEdge }) => (t.resize.pages.list()?.includes(pageIndex) ? api.resizePages({ ...t.source, ...readResize(t), previewOnly: true, previewPageIndex: pageIndex, previewMaxEdge: maxEdge }) : null),
    problem: (t) => t.resize.pages.problem(),
    note: (t) => `${t.resize.pages.describe()} menjadi ${t.resize.paper.isCustom() ? sizeText(...t.resize.paper.points()) : t.resize.paper.name()}`,
    run: savedTo((t) => (t.resize.paper.isCustom() ? '_ukuran' : `_${t.resize.paper.name()}`), 'resizePages', readResize),
    describe: (t, res) => `${res.resizedPages} halaman diubah`,
  };

  // ---------------------------------------------------------------------------
  // Susun lembar: beberapa halaman per lembar, atau buklet
  // ---------------------------------------------------------------------------
  const readSheet = ({ sheet: s }) => {
    const booklet = s.kind.value === 'booklet';
    return {
      mode: s.kind.value,
      paper: s.paper.read(),
      pageRange: s.pages.value,
      border: s.border.value,
      gapPt: s.gap.value * MM,
      marginPt: s.margin.value * MM,
      ...(booklet ? { binding: s.binding.value } : { perSheet: Number(s.count.value), orientation: s.direction.value, order: s.order.value }),
    };
  };
  const sheet = {
    label: 'Susun Lembar',
    icon: 'layout',
    runLabel: 'Susun Lembar',
    options(t) {
      const kind = kit.segments({ label: 'Susunan', hideLabel: true, options: [['nup', 'Beberapa per lembar'], ['booklet', 'Buklet']] });
      const count = kit.segments({ label: 'Halaman per lembar', options: ['2', '4', '6', '8', '9', '16'].map((n) => [n, n]) });
      const order = kit.select({ label: 'Urutan', options: [['horizontal', 'Ke kanan, lalu ke bawah'], ['vertical', 'Ke bawah, lalu ke kanan'], ['horizontal-reversed', 'Ke kiri, lalu ke bawah'], ['vertical-reversed', 'Ke bawah, lalu ke kiri']] });
      const direction = kit.segments({ label: 'Arah kertas', options: DIRECTIONS });
      const binding = kit.segments({ label: 'Sisi jilid', options: [['left', 'Kiri'], ['right', 'Kanan']] });
      const help = kit.hint('Cetak bolak-balik dengan pilihan balik di sisi pendek, lipat di tengah, lalu jilid.');
      const paper = paperChoice();
      const border = kit.check('Garis tepi di sekeliling halaman');
      const gap = kit.number({ label: 'Jarak antarhalaman', value: 3, min: 0, max: 100, unit: 'mm' });
      const margin = kit.number({ label: 'Margin lembar', value: 6, min: 0, max: 100, unit: 'mm' });
      const pages = kit.pages(t, { now: false });
      t.sheet = { kind, count, order, direction, binding, help, paper, border, gap, margin, pages };
      kind.addEventListener('change', () => ([gap.value, margin.value] = kind.value === 'booklet' ? [0, 0] : [3, 6]));
      return [kit.section(null, kind, count, binding, help), kit.section('Lembar', paper.nodes, direction, order, kit.pair(margin, gap), border), kit.section(null, pages)];
    },
    sync({ sheet: s }) {
      const booklet = s.kind.value === 'booklet';
      for (const node of [s.count, s.order, s.direction]) node.hidden = booklet;
      for (const node of [s.binding, s.help]) node.hidden = !booklet;
    },
    sheets: (t) => t.plan?.pages,
    async preview(t, { pageIndex, maxEdge }) {
      if (t.sheet.pages.problem()) return null;
      const { doc } = t;
      const key = JSON.stringify(readSheet(t));
      const same = t.plan?.key === key && t.plan.doc === doc;
      const res = await api.imposePages({ ...t.source, ...readSheet(t), previewOnly: true, previewPageIndex: same ? pageIndex : 0, previewMaxEdge: maxEdge });
      if (t.doc !== doc || !res.ok || same || key !== JSON.stringify(readSheet(t))) return res;
      // Jumlah dan ukuran lembar baru diketahui dari mesin; setelah itu tampilannya disusun ulang.
      t.plan = { key, doc, pages: Array.from({ length: res.pageCount }, () => ({ width: res.sheetWidth, height: res.sheetHeight })), grid: [res.columns, res.rows] };
      t.syncSheets();
      t.sync();
      return pageIndex === 0 ? res : { ok: false, cancelled: true };
    },
    problem: (t) => t.sheet.pages.problem(),
    note(t) {
      const sides = t.plan?.pages.length;
      if (!sides) return '';
      return t.sheet.kind.value === 'booklet' ? `${Math.ceil(sides / 2)} lembar kertas, dicetak bolak-balik` : `Menjadi ${sides} lembar`;
    },
    run: savedTo((t) => (t.sheet.kind.value === 'booklet' ? '_buklet' : `_${t.sheet.count.value}-per-lembar`), 'imposePages', readSheet),
    describe: (t, res) => (t.sheet.kind.value === 'booklet' ? `${res.sheetCount} lembar kertas, ${res.pageCount} sisi` : `${res.sourcePageCount} halaman menjadi ${res.sheetCount} lembar`),
  };

  // ---------------------------------------------------------------------------
  // Ratakan
  // ---------------------------------------------------------------------------
  const flatten = {
    label: 'Ratakan',
    icon: 'layers',
    runLabel: 'Ratakan',
    options(t) {
      const forms = kit.check('Kolom formulir', true, 'Isiannya menjadi bagian halaman dan tidak bisa diubah lagi.');
      const comments = kit.check('Komentar dan coretan', true, 'Stabilo, catatan, stempel, dan gambar tangan menyatu dengan halaman.');
      const pages = kit.pages(t);
      t.flat = { forms, comments, pages };
      return [kit.section('Yang diratakan', forms, comments), kit.section(null, pages), kit.hint('Tampilan dokumen tetap sama. Cocok sebelum dokumen dikirim ke pihak lain.')];
    },
    problem: ({ flat: f }) => (f.forms.value || f.comments.value ? f.pages.problem() : 'Pilih yang ingin diratakan.'),
    note: ({ flat: f }) => f.pages.describe(),
    run: savedTo('_rata', 'flattenPdf', ({ flat: f }) => ({ flattenForms: f.forms.value, flattenAnnots: f.comments.value, pageRange: f.pages.value })),
    describe: (t, res) => {
      const [comments, fields] = [res.beforeAnnots - res.afterAnnots, res.beforeWidgets - res.afterWidgets];
      const done = [comments > 0 ? `${comments} komentar` : '', fields > 0 ? `${fields} kolom formulir` : ''].filter(Boolean).join(' dan ');
      return done && `${done} diratakan`;
    },
  };

  S.tool('page-tools', {
    startTitle: 'Pilih PDF yang halamannya akan diubah',
    modes: { crop, resize, sheet, flatten },
    cleared: (t) => (t.plan = null),
    opened(t) {
      t.plan = null;
      if (t.crop) t.crop.measure = null;
    },
    draft: cropDraft,
    restore: restoreCrop,
  });
})();

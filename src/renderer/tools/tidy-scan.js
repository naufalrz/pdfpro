// Rapikan hasil scan: kertas menjadi putih, halaman lurus, tepi gelap hilang, dan halaman kosong dibuang setelah disetujui.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit, formatBytes, showToast } = S;
  const { el, announce, clamp, rangeText, paintCanvas } = S.ui;

  const KEPT_PREVIEWS = 8;

  const readChoices = ({ tidy: f }) => ({
    whiten: f.whiten.value ? f.strength.value : null,
    straighten: f.straighten.value,
    edges: f.edges.value,
    trim: f.trim.value,
    pageRange: f.pages.value,
  });
  const cleans = ({ tidy: f }) => f.whiten.value || f.straighten.value || f.edges.value;
  const works = (t) => cleans(t) || t.corners?.size > 0;
  /** Halaman yang diolah: yang dipilih, ditambah yang sudut kertasnya sudah diatur. */
  const chosen = (t) => [...new Set([...(cleans(t) ? t.tidy.pages.list() || [] : []), ...t.corners.keys()])].sort((a, b) => a - b);
  const dropped = (t) => (t.blanks || []).filter((b) => b.box.value).map((b) => b.pageIndex);
  /** Yang disusun sendiri untuk dokumen ini: titik sudut dan halaman yang dicentang. Pilihan lainnya cukup disetel lagi. */
  const hasWork = (t) => t.corners?.size > 0 || dropped(t).length > 0;

  // ---------------------------------------------------------------------------
  // Halaman kosong
  // ---------------------------------------------------------------------------
  /** Tidak ada yang tercentang dari awal: halaman hanya hilang bila pengguna sendiri memilihnya. */
  function listBlanks(t) {
    const { box, find } = t.tidy.blank;
    find.hidden = Boolean(t.blanks);
    if (!t.blanks) return box.replaceChildren();
    if (!t.blanks.length) return box.replaceChildren(kit.hint('Tidak ada halaman kosong di dokumen ini.'));
    const tile = (b) => {
      b.box = kit.check(`Halaman ${b.pageIndex + 1}`, Boolean(b.on), b.clean ? '' : 'Tidak sepenuhnya bersih');
      b.box.classList.add('ts-blank');
      b.picture = b.dataUrl ? el('img', { src: b.dataUrl, alt: '' }) : el('canvas', { hidden: true });
      b.box.lastElementChild.prepend(b.picture);
      b.box.input.addEventListener('change', () => {
        t.setDirty(hasWork(t));
        t.viewer.goTo(b.pageIndex); // dilihat besar dulu sebelum benar-benar dihapus
      });
      return b.box;
    };
    const pick = (on) => () => {
      for (const b of t.blanks) b.box.value = on;
      t.setDirty(hasWork(t));
      announce(box);
    };
    return box.replaceChildren(
      kit.hint(`${t.blanks.length} halaman tampak kosong. Centang yang boleh dihapus.`),
      el('div.ts-blanks', { role: 'group', 'aria-label': 'Halaman kosong' }, t.blanks.map(tile)),
      ...(t.blanks.length > 1 ? [el('div.tl-chips', {}, kit.button('Pilih Semua', null, pick(true)), kit.button('Kosongkan Pilihan', null, pick(false)))] : [])
    );
  }

  const findBlanks = (t) =>
    t.work(
      async () => {
        const { doc } = t;
        const res = await t.job('inspectScan', { ...t.source, blanks: true });
        if (t.doc !== doc) return null;
        if (!res.ok) return res;
        t.blanks = res.blanks;
        listBlanks(t);
        return { ...res, silent: true };
      },
      { keepDirty: true, describe: null }
    );

  // ---------------------------------------------------------------------------
  // Sudut kertas di foto yang diambil dari samping
  // ---------------------------------------------------------------------------
  const CORNERS = ['kiri atas', 'kanan atas', 'kanan bawah', 'kiri bawah'];
  const INSET = [[0.08, 0.08], [0.92, 0.08], [0.92, 0.92], [0.08, 0.92]];
  const STEPS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  /** Titik yang bersilangan atau cekung tidak bisa ditarik menjadi persegi panjang. */
  const isBox = (points) => points.every((p, i) => {
    const [a, b] = [points[(i + 1) % 4], points[(i + 2) % 4]];
    return (a[0] - p[0]) * (b[1] - p[1]) - (a[1] - p[1]) * (b[0] - p[0]) > 0.005;
  });

  function drawCorners(t, page) {
    page.overlay.querySelector('.ts-quad')?.remove();
    if (t.editing?.pageIndex !== page.index) return;
    const { points } = t.editing;
    const NS = 'http://www.w3.org/2000/svg';
    const outline = document.createElementNS(NS, 'svg');
    const lines = ['back', 'front'].map((name) => {
      const line = document.createElementNS(NS, 'polygon');
      line.setAttribute('class', name);
      return line;
    });
    outline.setAttribute('viewBox', '0 0 1 1');
    outline.setAttribute('preserveAspectRatio', 'none');
    outline.append(...lines);
    const place = () => {
      for (const line of lines) line.setAttribute('points', points.join(' '));
      handles.forEach((node, k) => Object.assign(node.style, { left: `${points[k][0] * 100}%`, top: `${points[k][1] * 100}%` }));
    };
    const move = (k, x, y) => {
      const next = points.map((p, i) => (i === k ? [clamp(x, 0, 1), clamp(y, 0, 1)] : p));
      if (!isBox(next)) return;
      points[k] = next[k];
      place();
    };
    const handles = CORNERS.map((name, k) => {
      let grab = null; // jarak tetikus dari titiknya, supaya titiknya tidak melompat saat dipegang
      const node = el('button.ts-corner', { type: 'button', title: `Sudut ${name}`, 'aria-label': `Sudut ${name}. Geser dengan tombol panah.` });
      const at = (e) => {
        const box = layer.getBoundingClientRect();
        return [(e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height];
      };
      node.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        const [x, y] = at(e);
        grab = [points[k][0] - x, points[k][1] - y];
        node.setPointerCapture(e.pointerId);
      });
      node.addEventListener('pointermove', (e) => {
        if (!grab) return;
        const [x, y] = at(e);
        move(k, x + grab[0], y + grab[1]);
      });
      for (const kind of ['pointerup', 'pointercancel']) node.addEventListener(kind, () => (grab = null));
      node.addEventListener('keydown', (e) => {
        const way = STEPS[e.key];
        if (!way) return;
        e.preventDefault();
        e.stopPropagation();
        const size = e.shiftKey ? 0.02 : 0.002;
        move(k, points[k][0] + way[0] * size, points[k][1] + way[1] * size);
      });
      return node;
    });
    const layer = el('div.ts-quad', { role: 'group', 'aria-label': 'Sudut kertas' }, outline, handles);
    place();
    page.overlay.append(layer);
  }

  /** Tampilkan halaman aslinya beserta keempat titiknya, dimulai dari usulan mesin. */
  async function editCorners(t) {
    const { doc } = t;
    const pageIndex = t.viewer.current;
    let points = t.corners.get(pageIndex);
    if (!points) {
      t.tidy.corner.start.disabled = true;
      const res = await api.findPaperCorners({ ...t.source, pageIndex });
      if (t.doc !== doc) return;
      if (!res.ok) {
        t.sync();
        showToast(res.error, 'warning');
        return;
      }
      if (!res.points) showToast('Sudut kertasnya tidak terlihat jelas, jadi geser sendiri keempat titiknya.', 'info');
      points = res.points || INSET;
    }
    t.editing = { pageIndex, points: points.map((p) => [...p]) };
    showCorners(t, pageIndex);
  }
  function endCorners(t, points) {
    const { pageIndex } = t.editing || { pageIndex: t.viewer.current };
    t.editing = null;
    if (points) t.corners.set(pageIndex, points);
    else t.corners.delete(pageIndex);
    t.touch(hasWork(t));
    showCorners(t, pageIndex);
  }
  function showCorners(t, pageIndex) {
    t.sync();
    t.syncSheets(); // halaman yang sedang diatur tampil dengan ukuran aslinya
    t.viewer.goTo(pageIndex);
    t.viewer.refresh([pageIndex]);
    const page = t.viewer.mounted.get(pageIndex);
    if (page) drawCorners(t, page);
    page?.overlay.querySelector('.ts-corner')?.focus({ preventScroll: true });
  }

  // ---------------------------------------------------------------------------
  // Pratinjau: mesin mengolah halamannya persis seperti saat disimpan, jadi hasilnya diingat sebentar
  // ---------------------------------------------------------------------------
  const pageKey = (t, i) => JSON.stringify([i, readChoices(t), t.corners.get(i)]);
  /** Ukuran dan catatan halaman menurut pratinjau terakhirnya, selama pilihannya masih sama. */
  const shownOf = (t, i) => (t.shown.get(i)?.key === pageKey(t, i) && t.editing?.pageIndex !== i ? t.shown.get(i) : null);
  async function preview(t, { pageIndex, maxEdge }) {
    if (!chosen(t).includes(pageIndex) || t.editing?.pageIndex === pageIndex || (t.scans && !t.scans.has(pageIndex))) return null;
    const { doc } = t;
    const key = pageKey(t, pageIndex);
    const corners = t.corners.has(pageIndex) ? [{ pageIndex, points: t.corners.get(pageIndex) }] : [];
    const kept = t.previews.get(key);
    if (kept && kept.maxEdge >= maxEdge && kept.maxEdge <= maxEdge * 1.5) return kept.res;
    t.waiting++;
    t.sync();
    const { warnings, ...res } = await api.tidyScan({ ...t.source, ...readChoices(t), corners, previewOnly: true, previewPageIndex: pageIndex, previewMaxEdge: maxEdge });
    if (t.doc !== doc) return { ok: false, cancelled: true };
    t.waiting--;
    if (res.ok) {
      t.previews.delete(key);
      t.previews.set(key, { maxEdge, res });
      if (t.previews.size > KEPT_PREVIEWS) t.previews.delete(t.previews.keys().next().value);
      // Catatannya alasan halaman ini dibiarkan; ukurannya bisa berubah bila dipotong atau ditegakkan dari sudutnya.
      t.shown.set(pageIndex, { key, note: warnings?.[0] || '', size: { width: res.width, height: res.height } });
      t.syncSheets();
    }
    t.sync();
    return res;
  }

  // ---------------------------------------------------------------------------
  // Draf: nomor halaman dan letak titiknya saja, tidak pernah gambar halamannya
  // ---------------------------------------------------------------------------
  const CHOICES = ['whiten', 'strength', 'straighten', 'edges', 'trim', 'pages'];
  const draftOf = (t) =>
    hasWork(t)
      ? {
          choices: Object.fromEntries(CHOICES.map((key) => [key, t.tidy[key].value])),
          corners: [...t.corners],
          blanks: (t.blanks || []).map(({ pageIndex, clean, box }) => ({ pageIndex, clean, on: box.value })),
        }
      : null;
  function restore(t, { choices, corners, blanks }, { changed }) {
    // Isi halamannya bisa sudah lain, dan halaman yang salah tidak boleh ikut terhapus.
    if (changed) return [...corners.map(([i]) => `Halaman ${i + 1}: sudut kertasnya`), ...blanks.filter((b) => b.on).map((b) => `Halaman ${b.pageIndex + 1}: ditandai untuk dihapus`)];
    for (const key of CHOICES) t.tidy[key].value = choices[key];
    t.corners = new Map(corners);
    t.blanks = blanks.length ? blanks : null;
    listBlanks(t);
    drawBlanks(t);
    t.touch();
    return [];
  }
  /** Gambar kecil halaman kosong digambar ulang dari dokumennya. */
  async function drawBlanks(t) {
    const { doc, blanks } = t;
    for (let at = 0; blanks && at < blanks.length; at += 20) {
      const part = blanks.slice(at, at + 20);
      const res = await t.call('sessionThumbnails', { pageIndexes: part.map((b) => b.pageIndex), maxEdge: 180 });
      if (t.doc !== doc || t.blanks !== blanks || !res.ok) return;
      for (const item of res.items) {
        const { picture } = part.find((b) => b.pageIndex === item.pageIndex);
        if (!item.error) paintCanvas(picture, item).hidden = false;
      }
    }
  }

  /** Halaman mana yang hasil scan. Tidak ditunggu: dokumen panjang lama diperiksa, dan alatnya sudah bisa dipakai. */
  async function findScans(t) {
    const { doc } = t;
    const res = await api.inspectScan(t.source);
    if (t.doc !== doc || !res.ok) return;
    t.scans = new Set(res.scans);
    t.sync();
  }

  const count = (n, what) => (n ? `${n} ${what}` : '');

  S.tool('tidy-scan', {
    startTitle: 'Pilih PDF hasil scan atau foto',
    runLabel: 'Rapikan',

    options(t) {
      const whiten = kit.check('Putihkan kertas dan ratakan bayangan', true, 'Cap, tanda tangan, stabilo, dan foto tetap berwarna. Kertas berwarna pucat ikut menjadi putih.');
      const strength = kit.segments({ label: 'Kekuatan', value: 'normal', options: [['light', 'Ringan'], ['normal', 'Sedang'], ['strong', 'Kuat']] });
      const risk = kit.hint('Pensil atau struk yang sudah sangat pudar bisa ikut hilang. Periksa pratinjaunya.');
      const straighten = kit.check('Luruskan halaman yang miring', true, 'Hanya bila kemiringannya terbaca jelas.');
      const edges = kit.check('Hapus tepi gelap dari scanner', true);
      const trim = kit.check('Potong halaman sampai tepi kertasnya', false, 'Tanpa ini ukuran halaman tetap.');
      const pages = kit.pages(t, { now: false });
      const start = kit.button('Atur Sudut Halaman Ini', 'rectangle', () => editCorners(t));
      const reset = kit.button('Kembalikan Bentuk Aslinya', 'undo', () => endCorners(t, null));
      const guide = kit.hint('Geser keempat titik ke sudut kertasnya, lalu tekan Selesai.');
      const done = el('button.btn.btn-primary', { type: 'button', onclick: () => endCorners(t, t.editing.points) }, 'Selesai');
      const cancel = kit.button('Batal', null, () => endCorners(t, t.corners.get(t.editing.pageIndex)));
      const finish = el('div.tl-chips', {}, done, cancel);
      const angled = kit.section('Kertas yang difoto dari samping', kit.hint('Kertasnya ditarik menjadi persegi panjang menurut keempat sudutnya.'), start, reset, guide, finish);
      t.viewer.on('mount', (page) => drawCorners(t, page));
      const find = kit.button('Cari Halaman Kosong', 'search', () => findBlanks(t));
      const box = el('div.tl-sec');
      t.tidy = { whiten, strength, risk, straighten, edges, trim, pages, corner: { start, reset, guide, finish }, blank: { find, box } };
      return [kit.section('Yang dirapikan', whiten, strength, risk, straighten, edges, trim), kit.section(null, pages), angled, kit.section('Halaman kosong', find, box)];
    },

    opened(t) {
      Object.assign(t, { blanks: null, scans: null, previews: new Map(), shown: new Map(), corners: new Map(), editing: null, waiting: 0 });
      listBlanks(t);
      findScans(t);
    },
    draft: draftOf,
    restore,
    cleared(t) {
      t.blanks = t.scans = t.editing = null;
      listBlanks(t);
    },

    sync(t) {
      const { tidy: f } = t;
      f.strength.hidden = !f.whiten.value;
      f.risk.hidden = !f.whiten.value || f.strength.value !== 'strong';
      f.trim.hidden = !f.edges.value;
      const { start, reset, guide, finish } = f.corner;
      const now = t.viewer.current;
      start.hidden = reset.hidden = Boolean(t.editing);
      guide.hidden = finish.hidden = !t.editing;
      start.disabled = Boolean(t.scans && !t.scans.has(now));
      start.title = start.disabled ? `Halaman ${now + 1} bukan foto atau hasil scan` : '';
      if (!t.corners?.has(now)) reset.hidden = true;
    },

    preview,
    previewOff: (t) => !works(t),
    sheets(t) {
      return t.doc.pages.map((page, i) => ({ ...page, ...shownOf(t, i)?.size }));
    },

    problem(t) {
      if (t.editing) return 'Tekan Selesai bila keempat titiknya sudah pas di sudut kertas.';
      const gone = dropped(t);
      if (gone.length === t.doc.pageCount) return 'Sisakan paling sedikit satu halaman.';
      if (!works(t)) return gone.length ? '' : 'Pilih yang ingin dirapikan.';
      const wrong = cleans(t) ? t.tidy.pages.problem() : '';
      if (wrong || gone.length || !t.scans) return wrong;
      return chosen(t).some((i) => t.scans.has(i)) ? '' : 'Halaman ini berisi teks asli, bukan hasil scan, jadi tidak ada yang perlu dirapikan.';
    },
    note(t) {
      if (t.waiting) return 'Menyiapkan pratinjau';
      const gone = dropped(t);
      const list = t.corners ? chosen(t) : [];
      const scans = t.scans ? list.filter((i) => t.scans.has(i) && !gone.includes(i)).length : list.length;
      const plan = [count(scans, 'halaman diperiksa dan dirapikan'), gone.length ? `halaman ${rangeText(gone)} dihapus` : ''].filter(Boolean).join(', ');
      const now = t.viewer.current;
      const reason = !list.includes(now) ? '' : t.scans && !t.scans.has(now) ? `Halaman ${now + 1} berisi teks asli, jadi dibiarkan.` : shownOf(t, now)?.note;
      return [plan, reason].filter(Boolean).join('. ');
    },

    async run(t) {
      const outputPath = await t.saveAs('_rapi');
      if (!outputPath) return null;
      const choices = cleans(t) ? readChoices(t) : { whiten: null, straighten: false, edges: false };
      const corners = [...t.corners].map(([pageIndex, points]) => ({ pageIndex, points }));
      return t.job('tidyScan', { ...t.source, ...choices, corners, dropPages: dropped(t), outputPath });
    },
    describe(t, res) {
      const parts = [
        count(res.flattened.length, 'halaman ditegakkan dari sudutnya'),
        count(res.cleaned.length, 'halaman dibersihkan'),
        count(res.straightened.length, res.cleaned.length ? 'diluruskan' : 'halaman diluruskan'),
        res.removed.length ? `halaman kosong ${rangeText(res.removed)} dihapus` : '',
        count((res.left.text || []).length, 'halaman teks dibiarkan'),
        count((res.left.photo || []).length, 'halaman foto dibiarkan'),
      ].filter(Boolean);
      return `${parts.join(', ')}. Dari ${formatBytes(res.originalSize)} menjadi ${formatBytes(res.outputSize)}`;
    },
  });
})();

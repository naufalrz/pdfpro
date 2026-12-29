// Tanda tangan gambar: tempel tanda tangan, paraf, dan tanda centang di mana saja, lalu jadikan bagian tetap dari halaman.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { kit } = S;
  const { el, iconButton, segments, announce, parseRange, clamp } = S.ui;

  const SIGNATURE_PT = 150; // lebar awal tanda tangan di kertas
  const MARK_PT = 15;
  const CAPTION_LEADING = 1.2;
  const MARKS = [
    ['Centang', 'M4 13l5.500 5.500L20 6'],
    ['Silang', 'M5 5l14 14M19 5L5 19'],
    ['Titik', 'M12 12h.010', 9],
    ['Lingkaran', 'M12 3a9 9 0 1 0 .010 0z', 2],
    ['Garis', 'M1.500 12h21'],
  ];

  /** Tanda kecil digambar sendiri supaya bentuknya sama di semua komputer. */
  function markImage([, path, weight = 3], color) {
    const canvas = Object.assign(document.createElement('canvas'), { width: 240, height: 240 });
    const g = canvas.getContext('2d');
    g.scale(10, 10);
    g.strokeStyle = color;
    g.lineWidth = weight;
    g.lineCap = g.lineJoin = 'round';
    g.stroke(new Path2D(path));
    return { dataUrl: canvas.toDataURL('image/png'), width: 240, height: 240, mark: true };
  }

  // ---------------------------------------------------------------------------
  // Menempel: pilih tanda tangan, lalu klik di halaman
  // ---------------------------------------------------------------------------
  function boxFor(t, art, pageIndex, x, y) {
    const { width, height } = t.viewer.pages[pageIndex];
    const w = Math.min(t.sizes[art.mark ? 'mark' : 'sign'], width * 0.6);
    const h = (w * art.height) / art.width;
    const [wNorm, hNorm] = [w / width, h / height];
    return { pageIndex, xNorm: clamp(x - wNorm / 2, 0, 1 - wNorm), yNorm: clamp(y - hNorm / 2, 0, Math.max(0, 1 - hNorm)), wNorm, hNorm, art, pages: 'one', range: '', opacity: 1, caption: '', captionSize: 9, captionColor: '#262e40' };
  }

  function arm(t, art, card = null) {
    t.armed = art;
    t.boxes.disabled = Boolean(art);
    t.viewer.root.classList.toggle('sg-arm', Boolean(art));
    t.panel.querySelectorAll('.sg-card.on, .sg-mark.on').forEach((n) => n.classList.remove('on'));
    card?.classList.add('on');
    t.cursor.hidden = true;
    if (art) {
      t.boxes.select([]);
      t.cursor.src = art.dataUrl;
    }
    t.sync();
  }

  function follow(t, e) {
    const at = t.armed && t.viewer.locate(e.clientX, e.clientY);
    const page = at?.inside && t.viewer.mounted.get(at.page);
    t.cursor.hidden = !page;
    if (!page) return;
    const box = boxFor(t, t.armed, at.page, at.x, at.y);
    if (t.cursor.parentElement !== page.overlay) page.overlay.append(t.cursor);
    t.boxes.place(box, t.cursor);
  }

  function drop(t, art, at) {
    const [box] = t.boxes.add(boxFor(t, art, at.page, at.x, at.y));
    // Tanda centang biasanya dipasang beberapa kali berturut-turut; tanda tangan cukup sekali.
    if (t.armed && !art.mark) arm(t, null);
    if (!t.armed) t.boxes.select([box.id]);
    t.viewer.root.focus({ preventScroll: true });
  }
  const dropCentre = (t, art) => {
    const r = t.viewer.root.getBoundingClientRect();
    const at = t.viewer.locate(r.left + r.width / 2, r.top + r.height / 2);
    if (at) drop(t, art, { page: at.page, x: clamp(at.x, 0, 1), y: clamp(at.y, 0, 1) });
  };
  /** Klik mouse: ikut penunjuk. Enter di papan ketik: langsung ditaruh di tengah layar. */
  const choose = (t, art, card) => (e) => {
    if (t.state !== 'ready') return;
    if (t.armed === art) arm(t, null);
    else if (e.detail === 0) dropCentre(t, art);
    else arm(t, art, card);
  };

  // ---------------------------------------------------------------------------
  // Isi kotak, keterangan, dan salinannya di halaman lain
  // ---------------------------------------------------------------------------
  const pagesOf = (t, box) => (box.pages === 'all' ? t.viewer.pages.map((_, i) => i) : box.pages === 'range' ? parseRange(box.range, t.doc.pageCount) || [] : [box.pageIndex]);
  function fill(t, box, node, pageIndex = box.pageIndex) {
    node.append(el('img', { src: box.art.dataUrl, alt: '', draggable: false, style: { opacity: box.opacity } }));
    const text = box.caption.trim();
    if (!text) return;
    const { height } = t.viewer.pages[pageIndex];
    const room = height * (1 - box.yNorm - box.hNorm) - 12 - (text.split('\n').length - 1) * box.captionSize * CAPTION_LEADING;
    // Di dasar halaman keterangan pindah ke atas gambar, sama seperti hasil simpannya.
    node.append(el(`div.sg-caption${room < 4 ? '.above' : ''}`, { style: { color: box.captionColor, fontSize: `calc(var(--pt) * ${box.captionSize})`, lineHeight: CAPTION_LEADING } }, text));
  }

  function drawCopies(t, page) {
    page.overlay.querySelectorAll(':scope > .sg-copy').forEach((n) => n.remove());
    for (const box of t.boxes.boxes) {
      if (box.pages === 'one' || box.pageIndex === page.index || !pagesOf(t, box).includes(page.index)) continue;
      const node = el('div.sg-copy', {
        title: 'Klik untuk mengatur tanda tangan ini',
        onpointerdown: (e) => {
          if (t.armed || e.button !== 0) return;
          e.stopPropagation();
          e.preventDefault();
          box.pageIndex = page.index;
          t.boxes.redraw();
          redrawCopies(t);
          t.boxes.select([box.id]);
        },
      });
      t.boxes.place(box, node);
      fill(t, box, node, page.index);
      page.overlay.append(node);
    }
  }
  const redrawCopies = (t) => [...t.viewer.mounted.values()].forEach((page) => drawCopies(t, page));

  // ---------------------------------------------------------------------------
  // Kolom kiri
  // ---------------------------------------------------------------------------
  async function drawSaved(t) {
    const items = await S.signatures.list();
    const own = items.map((art) => {
      const card = el('button.sg-card', { type: 'button', title: 'Klik, lalu klik di halaman', 'aria-label': 'Pakai tanda tangan ini', draggable: true }, el('img', { src: art.dataUrl, alt: '', draggable: false }));
      card.addEventListener('click', choose(t, art, card));
      card.addEventListener('dragstart', (e) => {
        t.dragged = art;
        e.dataTransfer.effectAllowed = 'copy';
        e.dataTransfer.setData('text/plain', 'tanda tangan');
      });
      card.addEventListener('dragend', () => (t.dragged = null));
      return el('div.sg-slot', {}, card, iconButton('trash', 'Hapus dari daftar', () => S.signatures.remove(art.id)));
    });
    t.saved.replaceChildren(...own);
    t.saved.hidden = !own.length;
    if (t.armed && !t.armed.mark) arm(t, null);
  }

  async function create(t) {
    const art = await S.signatures.create();
    if (!art || t.state !== 'ready') return;
    await drawSaved(t);
    dropCentre(t, art);
  }

  /** Isian kotak yang dipilih; perubahan langsung terlihat di halaman. */
  function boxOptions(t) {
    const pages = segments('Pasang di', [['one', 'Halaman ini'], ['all', 'Semua'], ['range', 'Pilih']], 'one');
    const range = el('input.input', { type: 'text', placeholder: 'Contoh: 1-3, 7', spellcheck: false, 'aria-label': 'Nomor halaman' });
    const rangeError = el('div.field-error', { role: 'alert' });
    const opacity = kit.slider({ label: 'Kepekatan', value: 100, min: 10, max: 100, format: (v) => `${v}%` });
    const caption = kit.text({ label: 'Keterangan di bawahnya', rows: 2, placeholder: 'Misalnya nama dan jabatan' });
    const insert = (text) => () => {
      const { input } = caption;
      input.setRangeText(text(), input.selectionStart, input.selectionEnd, 'end');
      input.focus();
      announce(input);
    };
    const now = (style) => () => new Intl.DateTimeFormat('id-ID', style).format(new Date());
    const texts = el('div.tl-chips', {}, kit.button('Nama saya', 'plus', insert(() => S.reader.author)), kit.button('Tanggal', 'plus', insert(now({ dateStyle: 'long' }))), kit.button('Jam', 'plus', insert(now({ timeStyle: 'short' }))));
    const size = kit.number({ label: 'Ukuran huruf', value: 9, min: 4, max: 72, unit: 'pt' });
    const color = kit.color({ label: 'Warna keterangan', value: '#262e40' });
    const node = el(
      'div.tl-sec',
      { hidden: true },
      el('div.tl-sec-head', {}, el('h2', {}, 'Yang dipilih'), iconButton('copy', 'Gandakan (Ctrl+D)', () => t.boxes.duplicate()), iconButton('trash', 'Hapus (Delete)', () => t.boxes.remove())),
      el('div.field', {}, el('span.tl-label', {}, 'Pasang di'), pages, el('div.tl-range-box', {}, range, rangeError)),
      opacity,
      caption,
      texts,
      kit.pair(size),
      color
    );
    const ids = () => t.boxes.selected().map((b) => b.id);
    const set = (patch, merge = null) => ids().length && t.boxes.update(ids(), patch, { merge });
    pages.addEventListener('change', () => {
      range.parentElement.hidden = pages.value !== 'range';
      set({ pages: pages.value, ...(pages.value === 'range' ? { range: range.value } : {}) });
      if (pages.value === 'range') range.focus();
    });
    range.addEventListener('input', () => {
      const list = parseRange(range.value, t.doc.pageCount);
      rangeError.textContent = range.value.trim() && !list ? `Isi nomor 1 sampai ${t.doc.pageCount}, contoh: 1-3, 7.` : '';
      set((box) => ({ range: range.value, pageIndex: list?.length && !list.includes(box.pageIndex) ? list[0] : box.pageIndex }), 'range');
      if (list?.length && !list.includes(t.viewer.current)) t.viewer.goTo(list[0]);
    });
    opacity.addEventListener('input', () => set({ opacity: opacity.value / 100 }, 'opacity'));
    caption.addEventListener('input', () => set({ caption: caption.value }, 'caption'));
    caption.addEventListener('change', () => set({ caption: caption.value }, 'caption'));
    size.addEventListener('input', () => set({ captionSize: size.value }, 'size'));
    color.addEventListener('change', () => set({ captionColor: color.value }));
    return {
      node,
      show(list) {
        node.hidden = !list.length;
        if (!list.length) return;
        const [box] = list;
        pages.set(box.pages);
        range.parentElement.hidden = box.pages !== 'range';
        // Kolom yang sedang diketik tidak ditimpa supaya kursornya tidak melompat.
        const fillIn = (input, value) => document.activeElement !== input && (input.value = value);
        fillIn(range, box.range);
        rangeError.textContent = '';
        opacity.value = Math.round(box.opacity * 100);
        fillIn(caption.input, box.caption);
        if (document.activeElement !== size.input) size.value = box.captionSize;
        color.value = box.captionColor;
        const marks = list.every((b) => b.art.mark);
        for (const part of [caption, texts, size.parentElement, color]) part.hidden = marks;
      },
    };
  }

  S.tool('sign', {
    startTitle: 'Pilih PDF yang akan ditandatangani',
    zoomMode: 'page',

    setup(t) {
      t.sizes = { sign: SIGNATURE_PT, mark: MARK_PT };
      t.cursor = el('img.sg-cursor', { alt: '', hidden: true });
      t.boxes = new S.BoxLayer(t.viewer, {
        content: (box, node) => fill(t, box, node),
        className: () => 'sg-box',
        label: (box) => (box.art.mark ? 'Tanda' : 'Tanda tangan'),
        keepAspect: () => true,
        multi: true,
        minPt: 4,
        onSelect: (list) => t.chosen?.show(list),
        onChange: (kind) => {
          // Ukuran terakhir dipakai untuk tempelan berikutnya.
          if (kind === 'resize') {
            const [box] = t.boxes.selected();
            t.sizes[box.art.mark ? 'mark' : 'sign'] = box.wNorm * t.viewer.pages[box.pageIndex].width;
          }
          redrawCopies(t);
          t.touch(t.boxes.boxes.length > 0);
        },
      });
      // Tanda tangan ditaruh dengan ketukan, dan tanda centang sering diketuk berturut-turut: itu bukan ketukan ganda untuk memperbesar.
      t.viewer.on('mount', (page) => drawCopies(t, page)).finger(() => (t.armed ? { use: 'page', zoom: false } : null));
      const { root } = t.viewer;
      root.addEventListener('pointermove', (e) => t.armed && follow(t, e));
      root.addEventListener('pointerleave', () => (t.cursor.hidden = true));
      root.addEventListener(
        'pointerdown',
        (e) => {
          if (!t.armed || e.button !== 0) return;
          const at = t.viewer.locate(e.clientX, e.clientY);
          if (!at?.inside) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          drop(t, t.armed, at);
        },
        true
      );
      // Menyeret tanda tangan dari kolom kiri langsung ke halaman.
      root.addEventListener('dragover', (e) => t.dragged && e.preventDefault());
      root.addEventListener('drop', (e) => {
        const at = t.dragged && t.viewer.locate(e.clientX, e.clientY);
        if (!at) return;
        e.preventDefault();
        if (at.inside) drop(t, t.dragged, at);
        t.dragged = null;
      });
      t.panel.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !t.armed) return;
        e.stopPropagation();
        arm(t, null);
      }, true);
      document.addEventListener('app:signatures', () => drawSaved(t));
    },

    options(t) {
      t.saved = el('div.sg-saved', { hidden: true });
      const ink = kit.color({ label: 'Warna', value: '#1e2a5a' });
      const marks = el('div.sg-marks');
      const drawMarks = () => {
        if (t.armed?.mark) arm(t, null);
        marks.replaceChildren(
          ...MARKS.map((mark) => {
            const art = markImage(mark, ink.value);
            const button = el('button.sg-mark', { type: 'button', title: `${mark[0]}: klik, lalu klik di halaman`, 'aria-label': mark[0] }, el('img', { src: art.dataUrl, alt: '', draggable: false }));
            button.addEventListener('click', choose(t, art, button));
            return button;
          })
        );
      };
      ink.addEventListener('change', drawMarks);
      drawMarks();
      drawSaved(t);
      t.chosen = boxOptions(t);
      return [
        kit.section('Tanda tangan', t.saved, kit.button('Buat Tanda Tangan', 'plus', () => create(t))),
        kit.section('Tanda cepat', marks, ink),
        t.chosen.node,
        kit.hint('Ini gambar biasa di atas halaman. Untuk tanda tangan bersertifikat yang bisa diperiksa keasliannya, pakai Tanda Tangan Digital.'),
      ];
    },

    opened(t) {
      arm(t, null);
      t.boxes.set([]);
    },
    hidden: (t) => arm(t, null),
    draft: ({ boxes: { boxes } }, pack) => (boxes.length ? { boxes: boxes.map((b) => ({ ...b, art: pack(b.art) })) } : null),
    restore(t, { boxes }, { unpack }) {
      const { fits, lost } = S.drafts.sift(t, boxes.map((b) => ({ ...b, art: unpack(b.art) })), () => 'tempelan tanda tangan', (b) => Boolean(b.art));
      if (fits.length) t.boxes.restore(fits);
      return lost;
    },

    undo: ({ boxes }) => boxes.undo(),
    redo: ({ boxes }) => boxes.redo(),
    selectAll: ({ boxes }) => boxes.select(boxes.boxes.map((b) => b.id)),

    runLabel: 'Simpan PDF Bertanda Tangan',
    problem(t) {
      const { boxes } = t.boxes;
      if (!boxes.length) return t.armed ? 'Klik di halaman untuk menempelkannya. Esc untuk batal.' : 'Buat atau pilih tanda tangan, lalu klik di halaman.';
      return boxes.some((b) => !pagesOf(t, b).length) ? 'Nomor halaman tanda tangan belum benar.' : '';
    },
    note(t) {
      if (t.armed) return 'Klik di halaman untuk menempelkannya. Esc untuk selesai.';
      const places = t.boxes.boxes.map((b) => pagesOf(t, b));
      const pages = new Set(places.flat()).size;
      return `${places.reduce((n, p) => n + p.length, 0)} tempelan di ${pages} halaman`;
    },

    async run(t) {
      arm(t, null);
      const outputPath = await t.saveAs('_ttd');
      if (!outputPath) return null;
      return t.job('signPdf', {
        ...t.source,
        outputPath,
        placements: t.boxes.boxes.map((b) => ({
          ...(b.pages === 'all' ? { allPages: true } : b.pages === 'range' ? { pageRange: b.range } : { pageIndex: b.pageIndex }),
          ...{ xNorm: b.xNorm, yNorm: b.yNorm, wNorm: b.wNorm, hNorm: b.hNorm, opacity: b.opacity },
          imageDataUrl: b.art.dataUrl,
          ...(b.art.mark ? {} : { caption: b.caption, captionSize: b.captionSize, captionColor: b.captionColor }),
        })),
      });
    },
    describe: (t, res) => `${res.stampCount} tempelan di ${res.pagesModified} halaman`,
  });
})();

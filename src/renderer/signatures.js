// ============================================================================
// TANDA TANGAN — daftar tersimpan dan dialog untuk menggambar, mengetik, atau mengunggahnya.
//
//   S.signatures.list()    → [{ id, dataUrl, width, height }]
//   S.signatures.create()  → tanda tangan baru, atau null bila dibatalkan
//   S.signatures.remove(id)
//
// Hasilnya selalu PNG tembus pandang yang tepinya sudah dipangkas.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { el, icon, dialog, segments, colorButton, clamp } = S.ui;

  const MAX_SAVED = 12;
  const MAX_EDGE = 1600; // cukup tajam untuk dicetak, dan file PDF tetap kecil
  const PAD = { width: 560, height: 190, density: 3 };
  const INK = '#1e2a5a';
  const SCRIPTS = ['Segoe Script', 'Ink Free', 'Brush Script MT', 'Lucida Handwriting', 'Freestyle Script', 'Bradley Hand ITC', 'Edwardian Script ITC', 'Vladimir Script', 'Mistral', 'Rage Italic', 'French Script MT', 'Monotype Corsiva', 'Lucida Calligraphy', 'Gabriola', 'Comic Sans MS'];
  const MAX_SCRIPTS = 8;

  const newCanvas = (width, height) => Object.assign(document.createElement('canvas'), { width, height });
  const reader = (canvas) => canvas.getContext('2d', { willReadFrequently: true });

  // ---------------------------------------------------------------------------
  // Pangkas & olah gambar
  // ---------------------------------------------------------------------------
  /** Potong ruang kosong di sekeliling tinta. null bila gambarnya kosong. */
  function trim(canvas, margin = 4) {
    const { width, height } = canvas;
    const { data } = reader(canvas).getImageData(0, 0, width, height);
    let [x0, y0, x1, y1] = [width, height, -1, -1];
    for (let y = 0, i = 3; y < height; y++) {
      for (let x = 0; x < width; x++, i += 4) {
        if (data[i] < 24) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    if (x1 < 0) return null;
    const w = x1 - x0 + 1 + 2 * margin;
    const h = y1 - y0 + 1 + 2 * margin;
    const k = Math.min(1, MAX_EDGE / Math.max(w, h));
    const out = newCanvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
    const g = out.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(canvas, x0 - margin, y0 - margin, w, h, 0, 0, out.width, out.height);
    return out;
  }
  const toSignature = (canvas) => {
    const cut = canvas && trim(canvas);
    return cut && { dataUrl: cut.toDataURL('image/png'), width: cut.width, height: cut.height };
  };

  const brightness = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

  /**
   * Terang kertas di tiap petak gambar. Foto tanda tangan hampir selalu punya bayangan, jadi "putih" tidak sama
   * di semua tempat: tiap petak memakai bagian terterangnya, lalu petak yang tertutup tinta dibantu tetangganya.
   */
  function paperMap(data, width, height) {
    const cell = Math.max(12, Math.round(Math.max(width, height) / 48));
    const cols = Math.ceil(width / cell);
    const rows = Math.ceil(height / cell);
    const raw = new Float32Array(cols * rows);
    const histogram = new Uint32Array(256);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        histogram.fill(0);
        const [xEnd, yEnd] = [Math.min(width, (c + 1) * cell), Math.min(height, (r + 1) * cell)];
        let n = 0;
        for (let y = r * cell; y < yEnd; y++) {
          for (let x = c * cell; x < xEnd; x++, n++) histogram[brightness(data, (y * width + x) * 4) | 0]++;
        }
        let level = 255;
        for (let seen = 0; level > 0 && (seen += histogram[level]) < n * 0.15; level--);
        raw[r * cols + c] = level;
      }
    }
    const around = (source, pick) => {
      const out = new Float32Array(source.length);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const near = [];
          for (let y = Math.max(0, r - 1); y <= Math.min(rows - 1, r + 1); y++) for (let x = Math.max(0, c - 1); x <= Math.min(cols - 1, c + 1); x++) near.push(source[y * cols + x]);
          out[r * cols + c] = pick(near);
        }
      }
      return out;
    };
    const paper = around(around(raw, (near) => Math.max(...near)), (near) => near.reduce((a, b) => a + b, 0) / near.length);
    return (x, y) => {
      const u = clamp(x / cell - 0.5, 0, cols - 1);
      const v = clamp(y / cell - 0.5, 0, rows - 1);
      const [c, r] = [u | 0, v | 0];
      const [c2, r2] = [Math.min(cols - 1, c + 1), Math.min(rows - 1, r + 1)];
      const [fu, fv] = [u - c, v - r];
      return (paper[r * cols + c] * (1 - fu) + paper[r * cols + c2] * fu) * (1 - fv) + (paper[r2 * cols + c] * (1 - fu) + paper[r2 * cols + c2] * fu) * fv;
    };
  }

  /** Buang bintik yang terpisah dari goresan (debu, tekstur kertas), termasuk tepi samarnya. */
  function dropSpecks(data, width, height) {
    const seen = new Uint8Array(width * height);
    const smallest = Math.max(10, Math.round(width * height * 0.00003));
    const stack = [];
    for (let start = 0; start < seen.length; start++) {
      if (seen[start] || !data[start * 4 + 3]) continue;
      const blob = [];
      let solid = 0;
      seen[start] = 1;
      stack.push(start);
      while (stack.length) {
        const p = stack.pop();
        blob.push(p);
        if (data[p * 4 + 3] >= 96) solid++;
        const x = p % width;
        for (const q of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width]) {
          if (q < 0 || q >= seen.length || seen[q] || !data[q * 4 + 3]) continue;
          seen[q] = 1;
          stack.push(q);
        }
      }
      if (solid < smallest) for (const p of blob) data[p * 4 + 3] = 0;
    }
  }

  /** @param tint warna pengganti tinta, atau null untuk warna aslinya */
  function liftInk(source, { sensitivity, tint }) {
    const { width, height } = source;
    const g = reader(source);
    const image = g.getImageData(0, 0, width, height);
    const { data } = image;
    const color = tint && [1, 3, 5].map((k) => parseInt(tint.slice(k, k + 2), 16));
    let clear = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] < 200) clear++;
    if (clear < width * height * 0.02) {
      const paper = paperMap(data, width, height);
      const edge = 0.68 + 0.29 * sensitivity;
      for (let y = 0, i = 0; y < height; y++) {
        for (let x = 0; x < width; x++, i += 4) {
          const white = Math.max(1, paper(x, y));
          const alpha = clamp((edge - brightness(data, i) / white) / 0.24, 0, 1);
          // Warna tinta dipisahkan dari warna kertas di tepi goresan, supaya tidak ada pinggiran putih.
          for (let k = 0; k < 3 && alpha > 0; k++) data[i + k] = clamp((data[i + k] - (1 - alpha) * white) / alpha, 0, 255);
          data[i + 3] = alpha * 255;
        }
      }
      dropSpecks(data, width, height);
    }
    if (color) for (let i = 0; i < data.length; i += 4) [data[i], data[i + 1], data[i + 2]] = color;
    const out = newCanvas(width, height);
    out.getContext('2d').putImageData(image, 0, 0);
    return out;
  }

  // ---------------------------------------------------------------------------
  // Gambar dengan mouse, pena, atau layar sentuh
  // ---------------------------------------------------------------------------
  /** Goresan halus: tebalnya mengikuti kecepatan mouse, atau tekanan bila memakai pena. */
  function paintStroke(g, { points, color, size }) {
    g.strokeStyle = g.fillStyle = color;
    g.lineCap = 'round';
    const [first] = points;
    if (points.length < 3) {
      g.beginPath();
      g.arc(first.x, first.y, size * 0.65, 0, Math.PI * 2);
      g.fill();
      return;
    }
    const middle = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    let width = size * 0.8;
    for (let i = 1; i < points.length - 1; i++) {
      const [before, at, after] = [points[i - 1], points[i], points[i + 1]];
      const a = i === 1 ? before : middle(before, at);
      const b = i === points.length - 2 ? after : middle(at, after);
      const speed = Math.hypot(at.x - before.x, at.y - before.y) / Math.max(1, at.t - before.t);
      const goal = at.pressure === null ? size * clamp(1.25 - speed * 0.3, 0.5, 1.25) : size * (0.35 + 1.4 * at.pressure);
      const next = width + (goal - width) * 0.35;
      const steps = Math.max(2, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y)));
      let last = a;
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const u = 1 - t;
        const spot = { x: u * u * a.x + 2 * u * t * at.x + t * t * b.x, y: u * u * a.y + 2 * u * t * at.y + t * t * b.y };
        g.lineWidth = width + (next - width) * t;
        g.beginPath();
        g.moveTo(last.x, last.y);
        g.lineTo(spot.x, spot.y);
        g.stroke();
        last = spot;
      }
      width = next;
    }
  }

  function drawPane() {
    const { width, height, density } = PAD;
    const canvas = el('canvas.sg-pad', { 'aria-label': 'Area menggambar tanda tangan' });
    Object.assign(canvas, { width: width * density, height: height * density });
    const color = colorButton({ label: 'Warna tinta', value: INK });
    const size = el('input.tl-range', { type: 'range', min: 1, max: 7, step: 0.5, value: 3, 'aria-label': 'Tebal goresan', title: 'Tebal goresan' });
    let strokes = [];
    let live = null;
    let frame = 0;

    const paint = () => {
      frame = 0;
      const g = canvas.getContext('2d');
      g.setTransform(density, 0, 0, density, 0, 0);
      g.clearRect(0, 0, width, height);
      for (const stroke of live ? [...strokes, live] : strokes) paintStroke(g, stroke);
      back.disabled = wipe.disabled = !strokes.length;
    };
    const refresh = () => (frame ||= requestAnimationFrame(paint));
    const point = (e) => {
      const r = canvas.getBoundingClientRect();
      return { x: ((e.clientX - r.left) * width) / r.width, y: ((e.clientY - r.top) * height) / r.height, t: e.timeStamp, pressure: e.pointerType === 'pen' ? e.pressure : null };
    };
    let penAt = -Infinity;
    canvas.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'pen') penAt = e.timeStamp;
      // Jari kedua bukan goresan baru. Telapak tangan yang mendarat lebih dulu diganti pena, dan sesudah pena diabaikan.
      if (e.button !== 0 || (e.pointerType === 'touch' && (live || e.timeStamp - penAt < 700))) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      live = { id: e.pointerId, color: color.value, size: Number(size.value), points: [point(e)] };
      refresh();
    });
    canvas.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'pen') penAt = e.timeStamp;
      if (live?.id !== e.pointerId) return;
      const moves = e.getCoalescedEvents?.() || [];
      live.points.push(...(moves.length ? moves : [e]).map(point));
      refresh();
    });
    const end = (e) => {
      if (live?.id !== e.pointerId) return;
      if (e.type === 'pointerup') strokes.push(live); // goresan yang dibatalkan Windows tidak tertinggal
      live = null;
      refresh();
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    // Warna dan tebal berlaku untuk seluruh goresan, jadi bisa dicoba setelah tanda tangan selesai digambar.
    const restyle = () => {
      strokes.forEach((s) => Object.assign(s, { color: color.value, size: Number(size.value) }));
      refresh();
    };
    color.addEventListener('change', restyle);
    size.addEventListener('input', restyle);
    const back = el('button.btn.btn-sm', { type: 'button', disabled: true, onclick: () => (strokes.pop(), refresh()) }, icon('undo', 14), 'Goresan Terakhir');
    const wipe = el('button.btn.btn-sm', { type: 'button', disabled: true, onclick: () => ((strokes = []), refresh()) }, 'Hapus Semua');
    return {
      node: el('div.sg-pane', {}, el('div.sg-sheet', {}, canvas, el('span.sg-line')), el('div.sg-tools', {}, color, size, el('span.sg-gap'), back, wipe)),
      read: () => {
        if (!strokes.length) return { error: 'Gambar tanda tangannya dulu.' };
        paint();
        return toSignature(canvas);
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Ketik dengan huruf tulisan tangan
  // ---------------------------------------------------------------------------
  let scripts = null;
  /** Huruf yang benar-benar terpasang: lebarnya berbeda dari huruf pengganti. */
  function installedScripts() {
    if (scripts) return scripts;
    const g = newCanvas(1, 1).getContext('2d');
    const widthOf = (family) => {
      g.font = `72px ${family}`;
      return g.measureText('Tanda Tangan Qwmg').width;
    };
    const plain = ['serif', 'monospace'].map(widthOf);
    scripts = SCRIPTS.filter((name) => ['serif', 'monospace'].some((family, i) => Math.abs(widthOf(`"${name}", ${family}`) - plain[i]) > 1)).slice(0, MAX_SCRIPTS);
    return scripts.length ? scripts : (scripts = ['cursive']);
  }

  function typePane() {
    const name = el('input.input', { type: 'text', value: S.reader.author || '', placeholder: 'Tulis nama Anda', maxLength: 60, 'aria-label': 'Nama', spellcheck: false });
    const color = colorButton({ label: 'Warna tinta', value: INK });
    const list = el('div.sg-fonts', { role: 'radiogroup', 'aria-label': 'Gaya tulisan' });
    const families = installedScripts();
    let chosen = families[0];
    const cards = families.map((family) =>
      el('button.sg-font', {
        type: 'button',
        role: 'radio',
        title: family,
        style: { fontFamily: `"${family}"` },
        onclick: () => {
          chosen = family;
          sync();
        },
      })
    );
    const sync = () =>
      cards.forEach((card, i) => {
        card.textContent = name.value.trim() || 'Nama Anda';
        card.style.color = color.value;
        card.setAttribute('aria-checked', String(families[i] === chosen));
        card.classList.toggle('on', families[i] === chosen);
      });
    name.addEventListener('input', sync);
    color.addEventListener('change', sync);
    list.append(...cards);
    sync();
    return {
      node: el('div.sg-pane', {}, el('div.sg-tools', {}, name, color), list),
      read: () => {
        const text = name.value.trim();
        if (!text) return { error: 'Tulis nama Anda dulu.' };
        const font = `220px "${chosen}"`;
        const probe = newCanvas(1, 1).getContext('2d');
        probe.font = font;
        const m = probe.measureText(text);
        // Huruf bersambung sering keluar dari kotak ukurnya, jadi sisakan ruang di semua sisi.
        const room = 160;
        const canvas = newCanvas(Math.ceil(m.actualBoundingBoxLeft + m.actualBoundingBoxRight) + 2 * room, Math.ceil(m.actualBoundingBoxAscent + m.actualBoundingBoxDescent) + 2 * room);
        const g = canvas.getContext('2d');
        g.font = font;
        g.fillStyle = color.value;
        g.fillText(text, room + m.actualBoundingBoxLeft, room + m.actualBoundingBoxAscent);
        return toSignature(canvas);
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Unggah foto atau hasil scan
  // ---------------------------------------------------------------------------
  function uploadPane() {
    const view = el('div.sg-sheet.sg-checker');
    const clean = el('input', { type: 'checkbox', checked: true });
    const strength = el('input.tl-range', { type: 'range', min: 0, max: 100, value: 55, 'aria-label': 'Banyaknya goresan tipis yang ikut' });
    const tint = segments('Warna tinta', [['', 'Warna asli'], ['#111111', 'Hitam'], ['#1d3f9c', 'Biru']], '');
    let source = null;
    let result = null;

    const process = () => {
      if (!source) return;
      result = clean.checked || tint.value ? liftInk(source, clean.checked ? { sensitivity: strength.value / 100, tint: tint.value } : { sensitivity: 1, tint: tint.value }) : source;
      result = toSignature(result);
      view.replaceChildren(result ? el('img', { src: result.dataUrl, alt: 'Hasil tanda tangan' }) : el('p', {}, 'Tidak ada goresan yang terbaca. Geser kepekaannya ke kanan.'));
      strength.disabled = !clean.checked;
    };
    const later = S.ui.debounce(process, 120);
    const turn = () => {
      if (!source) return;
      const next = newCanvas(source.height, source.width);
      const g = next.getContext('2d');
      g.translate(next.width, 0);
      g.rotate(Math.PI / 2);
      g.drawImage(source, 0, 0);
      source = next;
      process();
    };
    const pick = async () => {
      const [filePath] = await api.pickFiles({ title: 'Pilih Foto Tanda Tangan', filters: [{ name: 'Gambar', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp', 'heic', 'heif'] }] });
      const usable = filePath && (await S.pictureFile(filePath));
      if (!usable) return;
      const image = new Image();
      image.src = await api.readImageDataUrl(usable);
      try {
        await image.decode();
      } catch {
        source = result = null;
        view.replaceChildren(el('p', {}, 'Gambar ini tidak bisa dibaca. Pakai file PNG atau JPG.'));
        return;
      }
      const k = Math.min(1, MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
      source = newCanvas(Math.max(1, Math.round(image.naturalWidth * k)), Math.max(1, Math.round(image.naturalHeight * k)));
      const g = source.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(image, 0, 0, source.width, source.height);
      process();
    };
    view.append(el('p', {}, 'Tulis tanda tangan di kertas putih, lalu foto atau scan.'));
    clean.addEventListener('change', process);
    tint.addEventListener('change', process);
    strength.addEventListener('input', later);
    return {
      node: el(
        'div.sg-pane',
        {},
        view,
        el('div.sg-tools', {}, el('button.btn.btn-sm', { type: 'button', onclick: pick }, icon('image', 14), 'Pilih Gambar'), el('button.btn.btn-sm', { type: 'button', onclick: turn }, icon('rotateCw', 14), 'Putar'), el('span.sg-gap'), tint),
        el('div.sg-tools', {}, el('label.check-line', {}, clean, el('span', {}, 'Hapus latar kertas')), strength)
      ),
      read: () => result || { error: source ? 'Tidak ada goresan yang terbaca di gambar itu.' : 'Pilih gambar tanda tangannya dulu.' },
    };
  }

  // ---------------------------------------------------------------------------
  // Dialog & daftar tersimpan
  // ---------------------------------------------------------------------------
  const PANES = { draw: ['Gambar', drawPane], type: ['Ketik', typePane], upload: ['Unggah Foto', uploadPane] };

  async function create() {
    const panes = {};
    const host = el('div');
    const error = el('div.field-error', { role: 'alert' });
    const keep = el('input', { type: 'checkbox', checked: true });
    const show = (key) => {
      panes[key] ||= PANES[key][1]();
      error.textContent = '';
      host.replaceChildren(panes[key].node);
      panes[key].node.querySelector('input[type=text]')?.focus();
    };
    for (const event of ['pointerdown', 'input']) host.addEventListener(event, () => (error.textContent = ''));
    const tabs = segments('Cara membuat', Object.entries(PANES).map(([key, [label]]) => [key, label]), 'draw', show);
    show('draw');
    let made = null;
    await dialog({
      title: 'Buat Tanda Tangan',
      width: 620,
      body: [tabs, host, error, el('label.check-line', {}, keep, el('span', {}, 'Simpan untuk dipakai lagi', el('small', {}, 'Tersimpan terenkripsi di komputer ini, tidak dikirim ke mana pun.')))],
      actions: [
        { label: 'Batal', value: null },
        {
          label: 'Pakai',
          primary: true,
          value: true,
          run: () => {
            const res = panes[tabs.value].read() || { error: 'Tanda tangannya masih kosong.' };
            error.textContent = res.error || '';
            if (res.error) return false;
            made = res;
            return true;
          },
        },
      ],
    });
    if (!made) return null;
    const entry = { id: `ttd-${crypto.randomUUID()}`, ...made };
    if (keep.checked) await save([entry, ...(await list())].slice(0, MAX_SAVED));
    return entry;
  }

  let saved = null; // null = belum pernah terbaca
  let warned = false;
  const list = async () => {
    if (saved) return saved;
    const res = await api.getSignatures();
    if (saved || res.ok) return (saved ||= res.items);
    // Filenya bisa hanya sedang dipakai program lain, jadi lain kali dibaca lagi. Kalau dianggap kosong, simpanan berikutnya
    // akan menyingkirkan tanda tangan yang sebenarnya masih ada.
    if (!warned) S.showToast(res.error, 'warning');
    warned = true;
    return [];
  };
  async function save(next) {
    saved = next;
    const res = await api.setSignatures(next);
    if (!res.ok) S.showToast(res.error, 'warning');
    else if (res.kept) S.showToast(`Tersimpan. File tanda tangan lama yang tidak bisa dibuka tetap ada dengan nama "${S.ui.baseName(res.kept)}".`, 'info', { action: ['Tampilkan', () => api.showInFolder(res.kept)] });
    document.dispatchEvent(new CustomEvent('app:signatures'));
  }

  S.signatures = { list, create, remove: async (id) => save((await list()).filter((s) => s.id !== id)) };
})();

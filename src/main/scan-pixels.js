// ============================================================================
// PIKSEL HASIL PINDAI — warna kertas, bayangan, foto di halaman, tepi gelap, dan halaman kosong.
//
// Berkas ini hanya menghitung piksel; PDF-nya diurus pdf-scan-engine.js.
// Gambar di sini selalu { data, width, height, n } dengan baris rapat; n: 1 abu-abu, 3 RGB.
//
// Semua keputusan diambil pada salinan kecil sekitar 100 dpi yang dibagi menjadi sel kira-kira satu milimeter,
// lalu diterapkan ke piksel aslinya. Jadi waktu dan memorinya tidak ikut membengkak bersama resolusinya.
// ============================================================================
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
/** Pengurutan bawaan pada Float32Array berkali lipat lebih cepat daripada sort() dengan pembanding. */
const sorted = (values) => Float32Array.from(values).sort();
const median = (values) => (values.length ? sorted(values)[values.length >> 1] : 0);

/** Rata-rata kotak `factor` × `factor` piksel. Sisa piksel di tepi kanan dan bawah ikut kotak terakhir yang utuh. */
function shrink({ data, width, height, n }, factor) {
  if (factor <= 1) return { data, width, height, n };
  const f = Math.min(factor, width, height);
  const w = Math.floor(width / f);
  const h = Math.floor(height / f);
  const out = Buffer.allocUnsafe(w * h * n);
  const sums = new Uint32Array(w * n);
  const scale = 1 / (f * f);
  for (let y = 0; y < h; y++) {
    sums.fill(0);
    for (let dy = 0; dy < f; dy++) {
      let p = (y * f + dy) * width * n;
      if (n === 1) for (let x = 0; x < w; x++) for (let end = p + f; p < end; p++) sums[x] += data[p];
      else
        for (let at = 0; at < sums.length; at += 3) {
          let [r, g, b] = [0, 0, 0];
          for (const end = p + f * 3; p < end; p += 3) {
            r += data[p];
            g += data[p + 1];
            b += data[p + 2];
          }
          sums[at] += r;
          sums[at + 1] += g;
          sums[at + 2] += b;
        }
    }
    for (let i = 0, o = y * w * n; i < sums.length; i++) out[o++] = sums[i] * scale;
  }
  return { data: out, width: w, height: h, n };
}

// ---------------------------------------------------------------------------
// Warna kertas
// ---------------------------------------------------------------------------
/** Piksel paling terang di tiap sel, sesudah derau diratakan 3 × 3. Goresan yang lebih tipis dari selnya sudah hilang di sini. */
function brightCells({ data, width, height, n }, cell) {
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const v = new Float32Array(cols * rows * n);
  const stride = width * n;
  const lines = new Uint16Array(stride + 2 * n); // jumlah tiga baris, dengan tepi yang diulang di kiri dan kanan
  for (let y = 0; y < height; y++) {
    const [a, b, c] = [Math.max(0, y - 1) * stride, y * stride, Math.min(height - 1, y + 1) * stride];
    for (let i = 0; i < stride; i++) lines[i + n] = data[a + i] + data[b + i] + data[c + i];
    for (let k = 0; k < n; k++) {
      lines[k] = lines[n + k];
      lines[stride + n + k] = lines[stride + k];
    }
    let at = ((y / cell) | 0) * cols * n;
    for (let x = 0, i = 0; x < width; at += n) {
      const end = Math.min(width, x + cell);
      for (let k = 0; k < n; k++) {
        let most = v[at + k];
        for (let j = i + k, stop = end * n; j < stop; j += n) {
          const sum = lines[j] + lines[j + n] + lines[j + 2 * n];
          if (sum > most) most = sum;
        }
        v[at + k] = most;
      }
      x = end;
      i = end * n;
    }
  }
  for (let i = 0; i < v.length; i++) v[i] /= 9;
  return { v, cols, rows, n };
}

/** Nilai terbesar (`up`) atau terkecil di antara tiap sel dan delapan tetangganya. */
function spread({ v, cols, rows, n }, up) {
  const sign = up ? 1 : -1; // mencari yang terkecil = mencari yang terbesar dari kebalikannya
  const pass = (src, step, atStart, atEnd) => {
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i++) {
      let best = src[i] * sign;
      if (!atStart(i) && src[i - step] * sign > best) best = src[i - step] * sign;
      if (!atEnd(i) && src[i + step] * sign > best) best = src[i + step] * sign;
      out[i] = best * sign;
    }
    return out;
  };
  const row = cols * n;
  const across = pass(v, n, (i) => i % row < n, (i) => i % row >= row - n);
  return { v: pass(across, row, (i) => i < row, (i) => i >= v.length - row), cols, rows, n };
}

/** Kelompok sel yang bersentuhan: [{ cells:[indeks], box:[x0, y0, x1, y1], sides: jumlah tepi gambar yang disentuhnya }]. */
function groupCells(member, cols, rows) {
  const seen = new Uint8Array(cols * rows);
  const groups = [];
  for (let start = 0; start < seen.length; start++) {
    if (seen[start] || !member(start)) continue;
    const cells = [start];
    const box = [cols, rows, 0, 0];
    seen[start] = 1;
    for (let q = 0; q < cells.length; q++) {
      const x = cells[q] % cols;
      const y = (cells[q] - x) / cols;
      box[0] = Math.min(box[0], x);
      box[1] = Math.min(box[1], y);
      box[2] = Math.max(box[2], x);
      box[3] = Math.max(box[3], y);
      for (let ny = Math.max(0, y - 1); ny <= Math.min(rows - 1, y + 1); ny++)
        for (let nx = Math.max(0, x - 1); nx <= Math.min(cols - 1, x + 1); nx++) {
          const next = ny * cols + nx;
          if (seen[next] || !member(next)) continue;
          seen[next] = 1;
          cells.push(next);
        }
    }
    groups.push({ cells, box, sides: (box[0] <= 1) + (box[1] <= 1) + (box[2] >= cols - 2) + (box[3] >= rows - 2) });
  }
  return groups;
}

const SMOOTH = 0.06; // perubahan terang antarsel yang masih mungkin bayangan; tepi gambar dan kotak berwarna selalu lebih tajam

/**
 * Sel mana yang kertas. Dimulai dari bidang terang yang rata, lalu merambat selama terang dan warnanya berubah perlahan:
 * bayangan ikut terbawa, sedangkan foto, stabilo, dan kotak berwarna berhenti di tepinya.
 * @returns {{ is: Uint8Array, light: number }|null}  null bila tidak ada bidang yang bisa dianggap kertas
 */
function findPaper({ v, cols, rows, n }) {
  const total = cols * rows;
  const light = new Float32Array(total);
  const warm = new Float32Array(total); // merah dan biru dibanding terangnya; 1 berarti netral
  const cool = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    light[i] = Math.max(1, n === 1 ? v[i] : 0.3 * v[i * 3] + 0.59 * v[i * 3 + 1] + 0.11 * v[i * 3 + 2]);
    warm[i] = n === 1 ? 1 : v[i * 3] / light[i];
    cool[i] = n === 1 ? 1 : v[i * 3 + 2] / light[i];
  }
  const tintGap = (i, r, b) => Math.max(Math.abs(warm[i] - r), Math.abs(cool[i] - b));
  /** Tetangga ke-`side` (kiri, kanan, atas, bawah), atau sel itu sendiri di tepi gambar. */
  const beside = (i, side) => {
    if (side === 0) return i % cols ? i - 1 : i;
    if (side === 1) return (i + 1) % cols ? i + 1 : i;
    return side === 2 ? (i >= cols ? i - cols : i) : i + cols < total ? i + cols : i;
  };
  const isSmooth = (i) => {
    for (let side = 0; side < 4; side++) if (Math.abs(light[beside(i, side)] - light[i]) > light[i] * 0.04) return false;
    return true;
  };
  const smooth = [];
  for (let i = 0; i < total; i++) if (isSmooth(i)) smooth.push(i);
  if (smooth.length < total * 0.05) return null;
  const levels = sorted(smooth.map((i) => light[i]));
  const top = levels[Math.floor(levels.length * 0.8)];
  const clear = smooth.filter((i) => light[i] >= top * 0.75);
  const [r, b] = [median(clear.map((i) => warm[i])), median(clear.map((i) => cool[i]))];
  // Kertas kuning, merah muda, atau hijau muda masih pucat; langit biru dan dinding berwarna tidak.
  if (top < 80 || Math.abs(r - 1) > 0.3 || Math.abs(b - 1) > 0.35) return null;

  const is = new Uint8Array(total);
  const queue = clear.filter((i) => light[i] >= top * 0.85 && tintGap(i, r, b) <= 0.06);
  queue.forEach((i) => (is[i] = 1));
  for (let q = 0; q < queue.length; q++) {
    const i = queue[q];
    for (let side = 0; side < 4; side++) {
      const j = beside(i, side);
      if (is[j] || light[j] < top * 0.3) continue;
      if (Math.abs(light[j] - light[i]) > light[i] * SMOOTH || tintGap(j, warm[i], cool[i]) > 0.03 || tintGap(j, r, b) > 0.15) continue;
      is[j] = 1;
      queue.push(j);
    }
  }
  // Bayangan bertepi tajam (ponsel, tangan) tidak terambat, tetapi selalu masuk dari tepi gambar dan tetap rata di dalamnya.
  for (const { cells, box, sides } of groupCells((i) => !is[i], cols, rows)) {
    if (!sides || Math.min(box[2] - box[0], box[3] - box[1]) < 12) continue;
    const flat = cells.filter((i) => light[i] >= top * 0.3 && tintGap(i, r, b) <= 0.1 && isSmooth(i));
    if (flat.length >= cells.length * 0.75) flat.forEach((i) => (is[i] = 1));
  }
  return { is, light: top };
}

/** Sel-sel bidang kertas terbesar di sebuah foto; dipakai mencari sudut kertasnya. null bila tidak ada yang tampak seperti kertas. */
function paperCells(image, cell) {
  const level = spread(spread(brightCells(image, cell), true), false);
  const { cols, rows } = level;
  const paper = findPaper(level);
  if (!paper) return null;
  const { cells } = groupCells((i) => paper.is[i], cols, rows).reduce((best, group) => (group.cells.length > best.cells.length ? group : best), { cells: [] });
  return { cells, cols, rows, cell };
}

/** Teruskan warna kertas ke bawah foto dan bidang gelap dari sekelilingnya, lalu haluskan. */
function paperField({ v, cols, rows, n }, is) {
  const field = Float32Array.from(v);
  const filled = Uint8Array.from(is);
  let ring = [];
  for (let i = 0; i < filled.length; i++) if (filled[i]) ring.push(i);
  const holes = [];
  while (ring.length) {
    const next = [];
    for (const i of ring) {
      const x = i % cols;
      for (const j of [x ? i - 1 : -1, x < cols - 1 ? i + 1 : -1, i - cols, i + cols < filled.length ? i + cols : -1]) {
        if (j < 0 || filled[j]) continue;
        filled[j] = 2;
        next.push(j);
      }
    }
    for (const j of next) average(j, (at) => filled[at] === 1);
    for (const j of next) filled[j] = 1;
    holes.push(...next);
    ring = next;
  }
  function average(j, usable) {
    const x = j % cols;
    const y = (j - x) / cols;
    let count = 0;
    const sum = [0, 0, 0];
    for (let ny = Math.max(0, y - 1); ny <= Math.min(rows - 1, y + 1); ny++)
      for (let nx = Math.max(0, x - 1); nx <= Math.min(cols - 1, x + 1); nx++) {
        const at = ny * cols + nx;
        if (!usable(at)) continue;
        count++;
        for (let k = 0; k < n; k++) sum[k] += field[at * n + k];
      }
    for (let k = 0; k < n; k++) field[j * n + k] = count ? sum[k] / count : field[j * n + k];
  }
  for (let pass = 0; pass < 8; pass++) for (const j of holes) average(j, () => true);
  // Yang lebih terang dari sekelilingnya, seperti kotak isian putih di formulir berwarna, memakai terangnya sendiri supaya tulisannya tidak ikut memucat.
  for (const j of holes) for (let k = 0; k < n; k++) field[j * n + k] = Math.max(field[j * n + k], v[j * n + k]);
  return spreadMean(field, cols, rows, n);
}

function spreadMean(v, cols, rows, n) {
  const out = new Float32Array(v.length);
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++)
      for (let k = 0; k < n; k++) {
        let sum = 0;
        let count = 0;
        for (let ny = Math.max(0, y - 1); ny <= Math.min(rows - 1, y + 1); ny++)
          for (let nx = Math.max(0, x - 1); nx <= Math.min(cols - 1, x + 1); nx++, count++) sum += v[(ny * cols + nx) * n + k];
        out[(y * cols + x) * n + k] = sum / count;
      }
  return out;
}

/** Baris sel di dalam poligon cembung yang membungkus kelompok ini: [[y, x0, x1]]. Foto yang tertempel miring pun terbungkus pas. */
function hullRows({ cells, box }, cols) {
  const ends = new Map(); // baris → [paling kiri, paling kanan]
  for (const i of cells) {
    const x = i % cols;
    const y = (i - x) / cols;
    const row = ends.get(y);
    if (!row) ends.set(y, [x, x]);
    else if (x < row[0]) row[0] = x;
    else if (x > row[1]) row[1] = x;
  }
  /** Sisi kiri (tanda 1) atau kanan (tanda -1): hanya titik yang benar-benar menonjol keluar. */
  const side = (k, sign) => {
    const chain = [];
    for (let y = box[1]; y <= box[3]; y++) {
      const row = ends.get(y);
      if (!row) continue;
      const p = [row[k], y];
      while (chain.length > 1) {
        const [a, b] = chain.slice(-2);
        if (sign * ((b[0] - a[0]) * (p[1] - a[1]) - (p[0] - a[0]) * (b[1] - a[1])) < 0) break;
        chain.pop();
      }
      chain.push(p);
    }
    return (y) => {
      const next = chain.findIndex((p) => p[1] >= y);
      const [b, a] = [chain[next], chain[Math.max(0, next - 1)]];
      return a[1] === b[1] ? b[0] : a[0] + ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]);
    };
  };
  const [left, right] = [side(0, 1), side(1, -1)];
  return Array.from({ length: box[3] - box[1] + 1 }, (_, i) => [box[1] + i, Math.round(left(box[1] + i)), Math.round(right(box[1] + i))]);
}

/** Ada bagian yang tebalnya paling sedikit tujuh sel. Tepi bayangan yang tajam hanya setebal satu dua sel. */
const isThick = ({ cells }, is, cols, rows) =>
  cells.some((i) => {
    const x = i % cols;
    const y = (i - x) / cols;
    if (x < 3 || y < 3 || x >= cols - 3 || y >= rows - 3) return false;
    for (let ny = y - 3; ny <= y + 3; ny++) for (let nx = x - 3; nx <= x + 3; nx++) if (is[ny * cols + nx]) return false;
    return true;
  });

const RIM = 2;
/** Sel di batas foto diputuskan piksel demi piksel, supaya tidak tersisa bingkai kertas kelabu di sekelilingnya. */
function markRim(keep, cols, rows) {
  const inside = Uint8Array.from(keep);
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      let count = 0;
      let all = 0;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(rows - 1, y + 1); ny++) for (let nx = Math.max(0, x - 1); nx <= Math.min(cols - 1, x + 1); nx++, all++) count += inside[ny * cols + nx];
      if (count && count < all) keep[y * cols + x] = RIM;
    }
}

/**
 * Pelajari selembar hasil pindai.
 * @returns {{ kind:'paper'|'photo', factor, small, cell, cols, rows, field, isPaper, keep, light }}
 *   field: warna kertas di tiap sel; keep: 1 = bagian foto yang tidak boleh diubah, RIM = batasnya; light: terang kertasnya
 *   'photo' berarti gambarnya sendiri sebuah foto, bukan lembar kertas
 */
function studySheet(image, dpi, detail = 100) {
  const factor = Math.max(1, Math.floor(dpi / detail + 0.3));
  const small = shrink(image, factor);
  const { width, height, n } = small;
  const cell = Math.max(2, Math.round(dpi / factor / 25));
  const level = spread(spread(brightCells(small, cell), true), false);
  const { cols, rows } = level;
  const base = { factor, small, cell, cols, rows };
  const paper = findPaper(level);
  if (!paper) return { ...base, kind: 'photo' };
  const { is } = paper;
  const field = paperField(level, is);

  const keep = new Uint8Array(cols * rows);
  for (const { cells, box, sides } of groupCells((i) => !is[i], cols, rows)) {
    if (Math.min(box[2] - box[0], box[3] - box[1]) < 17 || !isThick({ cells }, is, cols, rows)) continue;
    // Langit pucat di dalam foto mirip kertas, jadi yang dijaga seluruh kotaknya. Meja di sekeliling kertas tidak begitu.
    const rowsInside = sides < 3 ? hullRows({ cells, box }, cols) : [];
    const area = rowsInside.reduce((sum, [, x0, x1]) => sum + x1 - x0 + 1, 0);
    if (area && cells.length >= area * 0.45) for (const [y, x0, x1] of rowsInside) keep.fill(1, y * cols + x0, y * cols + x1 + 1);
    else cells.forEach((i) => (keep[i] = 1));
  }
  const kept = keep.reduce((sum, v) => sum + v, 0);
  markRim(keep, cols, rows);
  const share = kept / keep.length;
  // Langit atau dinding yang pucat mirip kertas, tetapi di kertas ada huruf-hurufnya. Makin besar fotonya, makin banyak yang diminta.
  if (share >= 0.85 || (share >= 0.05 && countLetters() < 20 + 200 * share)) return { ...base, kind: 'photo' };
  return { ...base, kind: 'paper', field, isPaper: is, keep, light: paper.light };

  /** Goresan gelap seukuran huruf (1 sampai 12 mm) di atas kertasnya. */
  function countLetters() {
    const ink = new Uint8Array(width * height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const c = ((y / cell) | 0) * cols + ((x / cell) | 0);
        if (is[c] && !keep[c]) ink[y * width + x] = 250 * clamp(1 - small.data[(y * width + x) * n] / (field[c * n] + 1), 0, 1);
      }
    const mm = dpi / factor / 25.4;
    return (findMarks(ink, width, height, 75) || { filter: () => ({ length: Infinity }) }).filter((m) => {
      const [w, h] = [m.x1 - m.x0 + 1, m.y1 - m.y0 + 1];
      return Math.max(w, h) >= mm && Math.max(w, h) <= 12 * mm && m.count <= w * h * 0.85;
    }).length;
  }
}

// ---------------------------------------------------------------------------
// Tepi gelap
// ---------------------------------------------------------------------------
const EDGE_LIMIT = 0.15; // bagian lembar terlebar yang masih dianggap tepi; lebih dari itu mungkin memang isinya

/**
 * Tepi hitam pemindai di tiap sisi: kedalamannya di setiap baris atau kolom gambar kecil. Hanya jalur yang panjang, gelap,
 * tidak berwarna, dan berakhir di kertas; garis tabel atau tulisan yang menyentuhnya tidak ikut terhitung.
 * `desk`: lembarnya baru ditarik dari foto, jadi yang tersisa di tepi seutas meja yang warnanya bisa apa saja, dan tipis.
 * @returns {{ left, top, right, bottom: Uint16Array, any: boolean }}
 */
function findEdges({ small, cell, cols, field, light, factor }, dpi, desk = false) {
  const { data, width, height, n } = small;
  const ppi = dpi / factor;
  const edges = { any: false };
  // Meja cokelat di samping kertas yang teduh hampir sama terangnya, jadi dibandingkan tiap warnanya dengan kertas agak ke dalam.
  const lastRow = field.length / n / cols - 1;
  const inner = (at, last) => clamp((at / cell) | 0, Math.min(3, last >> 1), Math.max(last - 3, last >> 1));
  const look = (x, y) => {
    const at = (y * width + x) * n;
    if (desk) {
      const c = (inner(y, lastRow) * cols + inner(x, cols - 1)) * n;
      return Math.min(...Array.from({ length: n }, (_, k) => data[at + k] / Math.max(1, field[c + k])));
    }
    const value = n === 1 ? data[at] : 0.3 * data[at] + 0.59 * data[at + 1] + 0.11 * data[at + 2];
    const c = (((y / cell) | 0) * cols + ((x / cell) | 0)) * n;
    return value / Math.max(1, n === 1 ? field[c] : 0.3 * field[c] + 0.59 * field[c + 1] + 0.11 * field[c + 2]);
  };
  const colorAt = (x, y) => {
    if (n === 1) return 0;
    const at = (y * width + x) * n;
    return Math.max(data[at], data[at + 1], data[at + 2]) - Math.min(data[at], data[at + 1], data[at + 2]);
  };
  const sides = {
    left: [height, width, (i, d) => [d, i]],
    right: [height, width, (i, d) => [width - 1 - d, i]],
    top: [width, height, (i, d) => [i, d]],
    bottom: [width, height, (i, d) => [i, height - 1 - d]],
  };
  for (const [side, [length, across, at]] of Object.entries(sides)) {
    const limit = Math.floor(across * (desk ? 0.025 : EDGE_LIMIT));
    const raw = new Int32Array(length);
    for (let i = 0; i < length; i++) {
      let start = 0;
      while (start < 4 && look(...at(i, start)) >= 0.7) start++; // kadang ada seutas garis putih di luar tepi hitamnya
      if (start === 4) continue;
      let d = start;
      while (d < limit && !(look(...at(i, d)) >= 0.9 && look(...at(i, Math.min(across - 1, d + 1))) >= 0.9)) d++;
      raw[i] = d < limit ? d : -1;
    }
    const depth = new Uint16Array(length);
    const reach = Math.max(3, Math.round(ppi * 0.15));
    const middle = raw.some((d) => d > 0) ? Array.from({ length }, (_, i) => median(raw.subarray(Math.max(0, i - reach), i + reach + 1).filter((d) => d >= 0))) : new Array(length).fill(0);
    // Di pojok, barisnya hitam sepenuhnya karena tepi sebelahnya; tebalnya mengikuti baris terdekat yang bisa diukur.
    for (const [start, step] of [[0, 1], [length - 1, -1]]) {
      let at = start;
      while (raw[at] < 0 && Math.abs(at - start) < length * EDGE_LIMIT) at += step;
      if (raw[at] > 0) for (; at !== start - step; at -= step) middle[at] = middle[at] || (raw[at] > 0 ? raw[at] : middle[at + step]);
    }
    for (let from = 0; from < length; from++) {
      if (!middle[from]) continue;
      let to = from;
      while (to < length && middle[to]) to++;
      if (to - from >= Math.min(ppi * 0.7, length * 0.4) && (desk || (isLid(from, to) && !hasWriting(from, to)))) {
        edges.any = true;
        for (let i = from; i < to; i++) {
          const own = raw[i] >= 0 && raw[i] <= middle[i] + 3 ? raw[i] : middle[i];
          depth[i] = own ? own + 2 : 0; // tepinya pudar satu dua piksel
        }
      }
      from = to;
    }
    edges[side] = depth;

    /** Tutup pemindai itu hitam atau kelabu tua dan rata. Pita berwarna di kop surat bukan. */
    function isLid(from, to) {
      let [sum, squares, color, count] = [0, 0, 0, 0];
      for (let i = from; i < to; i += 2)
        for (let d = 0; d < middle[i] - 2; d += 2) {
          const [x, y] = at(i, d);
          const value = look(x, y);
          sum += value;
          squares += value * value;
          color += colorAt(x, y);
          count++;
        }
      if (!count) return true; // garis setipis dua piksel: gelapnya sudah diperiksa di atas
      const mean = sum / count;
      return mean <= 0.5 && Math.sqrt(Math.max(0, squares / count - mean * mean)) <= 0.2 && color / count <= Math.max(26, light * 0.14);
    }

    /**
     * Tulisan terang di dalam bidang gelapnya: kop surat atau bilah judul hitam yang dicetak sampai ke tepi kertas. Tandanya,
     * sesudah bagian yang terang masih ada yang gelap lagi. Bintik debu di tutup pemindai lebih kecil daripada huruf.
     */
    function hasWriting(from, to) {
      const near = Math.round(ppi * 0.4);
      const level = median(Array.from({ length: to - from }, (_, k) => look(...at(from + k, middle[from + k] >> 1))));
      let wide = 0;
      for (let i = from; i < to; i++) {
        const around = sorted(raw.subarray(Math.max(from, i - near), Math.min(to, i + near + 1)).map((d) => (d < 0 ? limit : d)));
        const deep = around[Math.floor((around.length - 1) * 0.95)];
        let [dark, bright, inside] = [0, 0, 0];
        for (let d = 0; d < deep; d++) {
          const value = look(...at(i, d));
          if (value <= level + 0.1) {
            dark++;
            inside = bright;
          } else if (dark && value >= level + 0.25) bright++;
        }
        wide = inside > 1 && dark >= deep * 0.3 ? wide + 1 : Math.max(0, wide - 1); // huruf kecil terputus-putus
        if (wide >= Math.max(4, ppi * 0.043)) return true;
      }
      return false;
    }
  }
  return edges;
}

// ---------------------------------------------------------------------------
// Membersihkan
// ---------------------------------------------------------------------------
/** Seberapa jauh dari warna kertas yang ikut menjadi putih, dalam simpangan deraunya dan dalam persen terangnya. */
const STRENGTHS = { light: [1.5, 0.02], normal: [2.4, 0.04], strong: [3, 0.11] };

/**
 * Putihkan kertas dan/atau hapus tepi gelap, langsung di `image.data`.
 * whiten: kunci STRENGTHS atau null. Tanpa itu tepi gelap diisi warna kertasnya, dan hanya bayangan di dekat tepi yang diratakan.
 * @returns {boolean}  false bila tidak ada yang perlu diubah
 */
function cleanSheet(image, study, { whiten = null, edges = null } = {}) {
  if (study.kind !== 'paper' || (!whiten && !edges)) return false;
  const { data, width, height, n } = image;
  const { factor, cell, cols, rows, field, keep, isPaper, small } = study;
  const gain = new Float32Array(field.length);
  const margin = [Math.max(1, Math.round(cols * 0.08)), Math.max(1, Math.round(rows * 0.08))];
  let uneven = false;
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      const at = (y * cols + x) * n;
      const inside = (clamp(y, margin[1], rows - 1 - margin[1]) * cols + clamp(x, margin[0], cols - 1 - margin[0])) * n;
      for (let k = 0; k < n; k++) {
        gain[at + k] = whiten ? 255 / Math.max(1, field[at + k]) : clamp(field[inside + k] / Math.max(1, field[at + k]), 1, 3);
        if (gain[at + k] > 1.04) uneven = true;
      }
    }
  const { table, clear } = whiten ? whiteTable(image, study, gain, STRENGTHS[whiten]) : { table: Uint8Array.from({ length: 1024 }, (_, i) => Math.min(255, Math.round(i / 2))), clear: true };
  if (clear && !uneven && !edges?.any) return false;

  const steep = steepCells();
  const line = new Float32Array(small.width * n);
  const safe = new Uint8Array(small.width); // 1 = foto, dibiarkan
  for (let sy = 0; sy < small.height; sy++) {
    const from = sy * factor;
    const to = sy === small.height - 1 ? height : from + factor;
    const guarded = blendRow(sy, line, safe);
    for (let y = from; y < to; y++) {
      let p = y * width * n;
      for (let sx = 0; sx < small.width; sx++) {
        const stop = sx === small.width - 1 ? (y + 1) * width * n : p + factor * n;
        if (guarded && safe[sx]) {
          p = stop;
          continue;
        }
        for (let k = 0; k < n; k++) {
          const factorHere = line[sx * n + k] * 2;
          for (let q = p + k; q < stop; q += n) data[q] = table[Math.min(1023, (data[q] * factorHere + 0.5) | 0)];
        }
        p = stop;
      }
    }
  }
  if (edges?.any) paintEdges(image, study, edges, (at, x, y) => {
    const c = Math.min(rows - 1, (y / factor / cell) | 0) * cols + Math.min(cols - 1, (x / factor / cell) | 0);
    for (let k = 0; k < n; k++) data[at * n + k] = whiten ? 255 : Math.min(255, field[c * n + k] * gain[c * n + k]);
  });
  return true;

  /** Penguat dan perlindungan untuk sebaris piksel gambar kecil, dihaluskan antarsel. */
  function blendRow(sy, into, guard) {
    const fy = clamp((sy + 0.5) / cell - 0.5, 0, rows - 1);
    const r0 = fy | 0;
    const r1 = Math.min(rows - 1, r0 + 1);
    const ty = fy - r0;
    let any = false;
    for (let sx = 0; sx < small.width; sx++) {
      const fx = clamp((sx + 0.5) / cell - 0.5, 0, cols - 1);
      const c0 = fx | 0;
      const c1 = Math.min(cols - 1, c0 + 1);
      const tx = fx - c0;
      const mix = (v, step, k) => (v[(r0 * cols + c0) * step + k] * (1 - tx) + v[(r0 * cols + c1) * step + k] * tx) * (1 - ty) + (v[(r1 * cols + c0) * step + k] * (1 - tx) + v[(r1 * cols + c1) * step + k] * tx) * ty;
      const own = ((sy / cell) | 0) * cols + ((sx / cell) | 0);
      const range = steep.get(own);
      for (let k = 0; k < n; k++) into[sx * n + k] = range ? 255 / clamp(localPaper(sx, sy, k), range[k], range[n + k]) : mix(gain, n, k);
      guard[sx] = keep[own] === RIM ? (looksPaper(sx, sy, own) ? 0 : 1) : keep[own];
      if (guard[sx]) any = true;
    }
    return any;
  }

  function looksPaper(sx, sy, own) {
    for (let k = 0; k < n; k++) if (small.data[(sy * small.width + sx) * n + k] < field[own * n + k] * 0.9) return false;
    return true;
  }

  /** Sel di sekitar bayangan yang tepinya setajam pisau: kertas tergelap dan terterang di dekatnya, per saluran. */
  function steepCells() {
    const found = new Map();
    if (!whiten) return found;
    for (let y = 0; y < rows; y++)
      for (let x = 0; x < cols; x++) {
        const here = field[(y * cols + x) * n] * 0.15;
        const near = [[-2, 0], [2, 0], [0, -2], [0, 2]].some(([dx, dy]) => Math.abs(field[(clamp(y + dy, 0, rows - 1) * cols + clamp(x + dx, 0, cols - 1)) * n] - here / 0.15) > here);
        if (!near) continue;
        const range = new Float32Array(n * 2).fill(999, 0, n);
        for (let ny = Math.max(0, y - 2); ny <= Math.min(rows - 1, y + 2); ny++)
          for (let nx = Math.max(0, x - 2); nx <= Math.min(cols - 1, x + 2); nx++) {
            const at = ny * cols + nx;
            if (!isPaper[at] || keep[at]) continue;
            for (let k = 0; k < n; k++) {
              range[k] = Math.min(range[k], field[at * n + k]);
              range[n + k] = Math.max(range[n + k], field[at * n + k]);
            }
          }
        if (range[n] > range[0] * 1.3) found.set(y * cols + x, range);
      }
    return found;
  }

  /** Terang kertas tepat di piksel ini: tulisan di sekitarnya tertutup, tepi bayangannya tidak bergeser. */
  function localPaper(sx, sy, k) {
    const { data: px, width: w, height: h } = small;
    let least = 255;
    for (let y = sy - 1; y <= sy + 1; y++)
      for (let x = sx - 1; x <= sx + 1; x++) {
        let most = 0;
        for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) most = Math.max(most, px[(ny * w + nx) * n + k]);
        least = Math.min(least, most);
      }
    return least;
  }

  /**
   * Kurva terang: kertas beserta deraunya menjadi putih penuh, sedangkan tinta yang pucat digelapkan sedikit supaya
   * bedanya dengan kertas tidak berkurang. Warna tua hampir tidak berubah.
   */
  function whiteTable(source, sheet, gains, [spreadShare, least]) {
    const hist = new Uint32Array(512);
    let count = 0;
    let white = 0;
    for (let y = 0; y < height; y += 3)
      for (let x = y % 5; x < width; x += 5) {
        const c = Math.min(rows - 1, (y / factor / cell) | 0) * cols + Math.min(cols - 1, (x / factor / cell) | 0);
        if (!isPaper[c] || keep[c]) continue;
        for (let k = 0; k < n; k++) {
          const v = source.data[(y * width + x) * n + k];
          hist[Math.min(511, Math.round(v * gains[c * n + k]))]++;
          count++;
          if (v >= 251) white++;
        }
      }
    let mode = 255;
    for (let i = 215; i < 300; i++) if (hist[i] + hist[i - 1] + hist[i + 1] > hist[mode] + hist[mode - 1] + hist[mode + 1]) mode = i;
    let [sum, above] = [0, hist[mode] / 2];
    for (let i = mode + 1; i < 512; i++) {
      sum += hist[i] * (i - mode) ** 2;
      above += hist[i];
    }
    const noise = above ? Math.sqrt(sum / above) : 0;
    const paperWhite = mode - clamp(noise * spreadShare, mode * least, mode * 0.14);
    const curve = Uint8Array.from({ length: 1024 }, (_, i) => {
      const t = Math.min(1, i / 2 / paperWhite);
      return Math.round(255 * (1 - Math.min(1, (1 - t) * (1 + 0.6 * t ** 3))));
    });
    // Kertas yang memang sudah putih bersih tidak perlu disandikan ulang.
    return { table: curve, clear: count > 0 && white >= count * 0.97 };
  }
}

/** Panggil `paint(indeks piksel, x, y)` untuk setiap piksel di tepi gelap. */
function paintEdges({ width, height }, { small, factor }, edges, paint) {
  for (let y = 0; y < height; y++) {
    const sy = Math.min(small.height - 1, (y / factor) | 0);
    const [l, r] = [edges.left[sy] * factor, edges.right[sy] * factor];
    for (let x = 0; x < width; x++) {
      if (x >= l && x < width - r) {
        const sx = Math.min(small.width - 1, (x / factor) | 0);
        if (y >= edges.top[sx] * factor && y < height - edges.bottom[sx] * factor) continue;
      }
      paint(y * width + x, x, y);
    }
  }
}

// ---------------------------------------------------------------------------
// Halaman kosong
// ---------------------------------------------------------------------------
/**
 * Apakah lembar ini kosong. Yang diabaikan: bintik debu, bekas pembolong kertas, lipatan, noda, tulisan pucat yang tembus
 * dari baliknya, dan apa pun yang menempel di tepi. Nomor halaman, cap, atau coretan pensil sekecil apa pun membuatnya berisi.
 * @returns {{ blank: boolean, clean: boolean }}  clean: tanpa noda yang jelas; tulisan balik yang sangat samar tidak terhitung
 */
function judgeBlank(image, dpi) {
  const study = studySheet(image, dpi, 150);
  if (study.kind !== 'paper' || study.keep.includes(1)) return { blank: false, clean: false };
  const { small, cell, cols, field, factor } = study;
  const { data, width, height, n } = small;
  const mm = dpi / factor / 25.4;
  const edges = findEdges(study, dpi);
  // Gelapnya tiap piksel dibanding kertasnya, dari saluran warna yang paling gelap: cap merah pucat tetap terlihat di birunya.
  const ink = new Uint8Array(width * height);
  const border = Math.round(2.5 * mm);
  const noise = [0, 0]; // jumlah kuadrat dan banyaknya piksel yang nyaris seterang kertas
  for (let y = border; y < height - border; y++)
    for (let x = Math.max(border, edges.left[y] + border); x < width - Math.max(border, edges.right[y] + border); x++) {
      if (y < edges.top[x] + border || y >= height - edges.bottom[x] - border) continue;
      const c = (((y / cell) | 0) * cols + ((x / cell) | 0)) * n;
      const at = (y * width + x) * n;
      let least = data[at] / (field[c] + 1);
      if (n === 3) least = Math.min(least, data[at + 1] / (field[c + 1] + 1), data[at + 2] / (field[c + 2] + 1));
      const depth = least < 1 ? ((1 - least) * 250) | 0 : 0;
      if (!depth) continue;
      ink[y * width + x] = depth;
      if (depth < 25) {
        noise[0] += depth * depth;
        noise[1]++;
      }
    }
  const threshold = Math.max(28, Math.sqrt(noise[0] / Math.max(1, noise[1])) * 4.5);
  const marks = findMarks(ink, width, height, threshold);
  if (!marks) return { blank: false, clean: false };
  const dots = [];
  const rings = [];
  const pieces = []; // potongan pucat yang mungkin bagian sebuah lipatan
  const creases = [];
  let spots = 0;
  for (const m of marks) {
    const [w, h] = [m.x1 - m.x0 + 1, m.y1 - m.y0 + 1];
    const size = Math.max(w, h) / mm;
    const peak = m.peak / 250;
    if (size <= 0.5 || (peak < 0.3 && m.sharp < m.peak * 0.62)) continue; // debu; atau pucat dan kabur: tembus dari baliknya, noda, bayangan
    if (size <= 1.3) {
      dots.push(m);
      continue;
    }
    const round = w / h > 0.78 && w / h < 1.28;
    const [cx, cy] = [(m.x0 + m.x1) / 2 / mm, (m.y0 + m.y1) / 2 / mm];
    const fromSide = Math.min(cx, width / mm - cx, cy, height / mm - cy);
    if (round && size >= 3.8 && size <= 9 && fromSide <= 25) {
      if (m.deep / (w * h) >= 0.6) continue; // lubang pembolong yang tampak hitam
      rings.push({ ...m, cx, cy });
      continue;
    }
    if (round && size <= 3 && m.deep / (w * h) >= 0.66 && ++spots <= 4) continue; // noda bulat padat; angka selalu berongga
    const crease = peak < 0.45 && creases.length < 6 && Math.max(w / width, h / height) >= 0.6 && findCrease(m);
    if (crease) {
      creases.push(...crease);
      continue;
    }
    if (peak < 0.3 && Math.min(w, h) <= 2 * mm) {
      pieces.push({ flat: w > h, long: Math.max(w / h, h / w) >= 10, cx, cy, x: [m.x0 / width, m.x1 / width], y: [m.y0 / height, m.y1 / height] });
      continue;
    }
    return { blank: false, clean: false };
  }
  // Lubang yang hanya tampak lingkarannya selalu berpasangan pada jarak yang sama dari satu sisi.
  if (rings.some((a) => !rings.some((b) => b !== a && (Math.abs(a.cx - b.cx) <= 2.5 || Math.abs(a.cy - b.cy) <= 2.5)))) return { blank: false, clean: false };
  // Lipatan yang samar terputus-putus, tetapi potongannya tetap segaris dan bersama-sama membentang selebar kertas.
  for (const a of pieces.filter((p) => p.long)) {
    const [at, along] = a.flat ? ['cy', 'x'] : ['cx', 'y'];
    const same = pieces.filter((b) => b.long && b.flat === a.flat && Math.abs(b[at] - a[at]) <= 4);
    if (Math.max(...same.map((b) => b[along][1])) - Math.min(...same.map((b) => b[along][0])) >= 0.5) creases.push(a);
  }
  if (pieces.some((p) => !creases.some((a) => (a.flat ? Math.abs(a.cy - p.cy) : Math.abs(a.cx - p.cx)) <= 3))) return { blank: false, clean: false };
  // Titik-titik yang berderet itu garis isian, bukan debu.
  const rows = new Map();
  for (const m of dots) {
    const row = Math.round((m.y0 + m.y1) / 2 / mm);
    rows.set(row, (rows.get(row) || 0) + 1);
  }
  if (dots.length > 80 || [...rows.values()].some((count) => count >= 14)) return { blank: false, clean: false };
  if (hasFaintInk()) return { blank: false, clean: false };
  return { blank: true, clean: !marks.length && !edges.any };

  /**
   * Paraf, pensil, atau cap yang nyaris tak terlihat, yang di atas tenggelam dalam derau atau terpecah menjadi seperti debu.
   * Sesudah deraunya diratakan, goresan di sisi ini tetap bertepi tajam, sedangkan yang tembus dari baliknya kabur tersaring kertas.
   */
  function hasFaintInk() {
    const soft = new Uint8Array(ink.length);
    let [sum, squares, count] = [0, 0, 0];
    for (let y = 1; y < height - 1; y++)
      for (let x = 1; x < width - 1; x++) {
        const at = y * width + x;
        let around = 0;
        for (let i = at - width; i <= at + width; i += width) around += ink[i - 1] + ink[i] + ink[i + 1];
        const value = (soft[at] = around / 9);
        if (value >= 25) continue;
        sum += value;
        squares += value * value;
        count++;
      }
    const mean = sum / Math.max(1, count);
    const faint = findMarks(soft, width, height, Math.max(13, mean + 4.5 * Math.sqrt(Math.max(0, squares / Math.max(1, count) - mean * mean))), 12000);
    if (!faint) return true;
    const writing = faint.filter((m) => {
      const [w, h] = [m.x1 - m.x0 + 1, m.y1 - m.y0 + 1];
      if (Math.max(w, h) <= 1.3 * mm || m.peak >= 75) return false; // debu, dan yang jelas terlihat sudah dinilai di atas
      const isLine = Math.min(w, h) <= 2 * mm && Math.max(w / h, h / w) >= 10;
      return !isLine && !(Math.max(w / width, h / height) >= 0.6 && findCrease(m));
    });
    const isSharp = (least) => (m) => m.sharp >= (m.peak - mean) * least;
    return writing.filter(isSharp(0.64)).length > writing.length / 2 || writing.filter(isSharp(0.68)).some((m) => Math.max(m.x1 - m.x0, m.y1 - m.y0) >= 6 * mm);
  }

  /** Lipatan: garis lurus sejajar tepi kertas, atau dua yang bersilangan. Hasilnya letak garis-garis itu; null bila bukan lipatan. */
  function findCrease({ members, x0, y0, x1, y1 }) {
    const band = Math.round(6 * mm);
    const across = new Uint32Array(Math.floor((x1 - x0) / band) + 3);
    const down = new Uint32Array(Math.floor((y1 - y0) / band) + 3);
    for (const at of members) {
      across[Math.floor(((at % width) - x0) / band)]++;
      down[Math.floor((((at / width) | 0) - y0) / band)]++;
    }
    const best = (list) => list.reduce((top, v, i) => (v + (list[i + 1] || 0) > top[1] ? [i, v + (list[i + 1] || 0)] : top), [0, 0])[0];
    const [cx, cy] = [best(across), best(down)];
    const upright = [0, 0]; // jumlah letak dan banyaknya piksel di garis yang tegak, lalu yang mendatar
    const level = [0, 0];
    let outside = 0;
    for (const at of members) {
      const x = at % width;
      const y = (at - x) / width;
      const [bx, by] = [Math.floor((x - x0) / band) - cx, Math.floor((y - y0) / band) - cy];
      const [isUpright, isLevel] = [bx === 0 || bx === 1, by === 0 || by === 1];
      if (isUpright && !isLevel) (upright[0] += x), upright[1]++;
      else if (isLevel && !isUpright) (level[0] += y), level[1]++;
      else if (!isUpright) outside++;
    }
    if (outside > members.length * 0.05) return null;
    const lines = [];
    if (x1 - x0 >= width * 0.3 && level[1]) lines.push({ flat: true, cy: level[0] / level[1] / mm });
    if (y1 - y0 >= height * 0.3 && upright[1]) lines.push({ flat: false, cx: upright[0] / upright[1] / mm });
    return lines;
  }
}

/** Kelompok piksel bertinta yang bersentuhan: kotaknya, tinta terkuatnya, jumlah yang pekat, dan tepi tertajamnya. null bila terlalu banyak. */
function findMarks(ink, width, height, threshold, most = 3000) {
  const seen = new Uint8Array(width * height);
  const stack = [];
  const marks = [];
  for (let start = 0; start < ink.length; start++) {
    if (seen[start] || ink[start] < threshold) continue;
    const members = [];
    const m = { x0: width, y0: height, x1: 0, y1: 0, count: 0, peak: 0, deep: 0, sharp: 0, members };
    seen[start] = 1;
    stack.push(start);
    while (stack.length) {
      const at = stack.pop();
      members.push(at);
      const x = at % width;
      const y = (at - x) / width;
      if (x < m.x0) m.x0 = x;
      if (x > m.x1) m.x1 = x;
      if (y < m.y0) m.y0 = y;
      if (y > m.y1) m.y1 = y;
      if (ink[at] > m.peak) m.peak = ink[at];
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++)
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const next = ny * width + nx;
          if (seen[next] || ink[next] < threshold) continue;
          seen[next] = 1;
          stack.push(next);
        }
    }
    m.count = members.length;
    for (const at of members) {
      if (ink[at] >= m.peak * 0.5) m.deep++;
      const x = at % width;
      if (x > 1 && x < width - 2) m.sharp = Math.max(m.sharp, Math.abs(ink[at + 1] - ink[at - 1]));
      if (at >= width && at + width < ink.length) m.sharp = Math.max(m.sharp, Math.abs(ink[at + width] - ink[at - width]));
    }
    marks.push(m);
    if (marks.length > most) return null;
  }
  return marks;
}

module.exports = { STRENGTHS, shrink, paperCells, studySheet, findEdges, cleanSheet, paintEdges, judgeBlank };

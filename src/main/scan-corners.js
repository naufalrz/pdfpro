// ============================================================================
// SUDUT KERTAS — kertas yang difoto dari samping ditarik kembali menjadi persegi panjang.
//
// Titik sudut selalu berurutan: kiri atas, kanan atas, kanan bawah, kiri bawah. Gambarnya { data, width, height, n }.
// ============================================================================
const { paperCells } = require('./scan-pixels');

const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
const areaOf = (points) => Math.abs(points.reduce((sum, [x, y], i) => sum + x * points[(i + 1) % points.length][1] - points[(i + 1) % points.length][0] * y, 0)) / 2;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Segi empat yang bisa ditarik: tidak bersilangan, tidak cekung, dan tidak terlalu kecil. Titiknya 0..1 dari ukuran halaman. */
const isUsable = (points) =>
  Array.isArray(points) &&
  points.length === 4 &&
  points.every((p) => Array.isArray(p) && p.length === 2 && p.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) &&
  points.every((p, i) => cross(p, points[(i + 1) % 4], points[(i + 2) % 4]) > 1e-4) &&
  areaOf(points) >= 0.02;

function hullOfPoints(points) {
  const list = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (source) => {
    const chain = [];
    for (const p of source) {
      while (chain.length > 1 && cross(chain[chain.length - 2], chain[chain.length - 1], p) <= 0) chain.pop();
      chain.push(p);
    }
    return chain.slice(0, -1);
  };
  return [...half(list), ...half(list.reverse())];
}

/** Segi empat terluas yang sudutnya diambil dari selubung itu. */
function widestQuad(hull) {
  let best = null;
  const farthest = (i, k, from, to) => {
    let most = [0, -1];
    for (let j = from; j < to; j++) {
      const area = Math.abs(cross(hull[i], hull[k], hull[j % hull.length]));
      if (area > most[0]) most = [area, j % hull.length];
    }
    return most;
  };
  for (let i = 0; i < hull.length; i++)
    for (let k = i + 2; k < hull.length; k++) {
      const [a, b] = [farthest(i, k, i + 1, k), farthest(i, k, k + 1, i + hull.length)];
      if (a[1] >= 0 && b[1] >= 0 && (!best || a[0] + b[0] > best.area)) best = { area: a[0] + b[0], at: [i, a[1], k, b[1]] };
    }
  return best && best.at.map((i) => hull[i]);
}

/**
 * Rapatkan tiap sisi ke batas kertas yang sebenarnya. Sel-selnya selebar beberapa piksel, padahal seutas meja di tepi
 * halaman langsung terlihat. Di tiap sisi dicari titik peralihan dari warna kertas ke warna mejanya, lalu ditarik garis lurus.
 */
function tighten({ data, width, height, n }, quad, reach) {
  const colorAt = (x, y) => {
    const at = (clamp(Math.round(y - 0.5), 0, height - 1) * width + clamp(Math.round(x - 0.5), 0, width - 1)) * n;
    return [data[at], data[at + n - 1], data[at + (n >> 1)]];
  };
  const gap = (p, q) => Math.max(...p.map((v, k) => Math.abs(v - q[k])));
  const middle = (list) => [0, 1, 2].map((k) => list.map((c) => c[k]).sort((a, b) => a - b)[list.length >> 1]);
  const lines = quad.map((from, side) => {
    const to = quad[(side + 1) % 4];
    const long = distance(from, to);
    const [ux, uy] = [(to[0] - from[0]) / long, (to[1] - from[1]) / long];
    const at = (s, d) => colorAt(from[0] + ux * s - uy * d, from[1] + uy * s + ux * d); // d: ke arah dalam kertas
    const depths = [1, 2, 3, 4, 5];
    let found = [];
    for (let i = 1; i < 60; i++) {
      const s = (long * i) / 60;
      const [paper, desk] = [middle(depths.map((k) => at(s, reach + k * 2))), middle(depths.map((k) => at(s, -reach - k)))];
      if (gap(paper, desk) < 24) continue;
      for (let d = reach; d >= -reach; d -= 0.5)
        if (gap(at(s, d), paper) > gap(at(s, d), desk)) {
          found.push([s, d + 0.5]);
          break;
        }
    }
    let line = [0, 0]; // jarak sisi barunya di awal dan kemiringannya
    for (let pass = 0; pass < 3 && found.length >= 12; pass++) {
      const [ms, md] = [0, 1].map((k) => found.reduce((sum, p) => sum + p[k], 0) / found.length);
      const slope = found.reduce((sum, [s, d]) => sum + (s - ms) * (d - md), 0) / found.reduce((sum, [s]) => sum + (s - ms) ** 2, 0);
      line = [md - slope * ms, slope];
      const off = ([s, d]) => Math.abs(d - line[0] - line[1] * s);
      const usual = found.map(off).sort((a, b) => a - b)[found.length >> 1];
      found = found.filter((p) => off(p) <= Math.max(1, usual * 3));
    }
    const inside = (s) => line[0] + line[1] * s + 1; // satu piksel ke dalam: batasnya sendiri campuran kertas dan meja
    return [0, long].map((s) => [from[0] + ux * s - uy * inside(s), from[1] + uy * s + ux * inside(s)]);
  });
  return quad.map((corner, i) => {
    const [[a, b], [c, d]] = [lines[(i + 3) % 4], lines[i]];
    const whole = (b[0] - a[0]) * (d[1] - c[1]) - (b[1] - a[1]) * (d[0] - c[0]);
    const t = ((c[0] - a[0]) * (d[1] - c[1]) - (c[1] - a[1]) * (d[0] - c[0])) / whole;
    const met = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    return distance(met, corner) <= reach * 3 ? met : corner;
  });
}

/**
 * Usulan keempat sudut kertas di sebuah foto, 0..1 dari ukuran gambarnya. null bila kertasnya tidak terlihat jelas terpisah
 * dari mejanya, atau memang sudah memenuhi gambar.
 */
function findOutline(image) {
  const found = paperCells(image, Math.max(3, Math.round(Math.max(image.width, image.height) / 225)));
  if (!found) return null;
  const { cells, cols, rows, cell } = found;
  const ends = new Map(); // yang menentukan bentuknya hanya sel paling kiri dan paling kanan di tiap baris
  for (const i of cells) {
    const x = i % cols;
    const y = (i - x) / cols;
    const row = ends.get(y) || ends.set(y, [x, x]).get(y);
    row[0] = Math.min(row[0], x);
    row[1] = Math.max(row[1], x);
  }
  const hull = hullOfPoints([...ends].flatMap(([y, [x0, x1]]) => [[x0, y], [x1 + 1, y], [x0, y + 1], [x1 + 1, y + 1]]));
  const quad = hull.length >= 4 && widestQuad(hull);
  if (!quad) return null;
  const [whole, own] = [areaOf(hull), areaOf(quad)];
  if (own < cols * rows * 0.15 || own < whole * 0.9 || cells.length < whole * 0.8) return null;
  const sides = tighten(image, quad.map(([x, y]) => [x * cell, y * cell]), cell * 2);
  const start = quad.reduce((best, [x, y], i) => (x + y < quad[best][0] + quad[best][1] ? i : best), 0);
  const points = [0, 1, 2, 3].map((i) => {
    const [x, y] = sides[(start + i) % 4];
    return [clamp(x / image.width, 0, 1), clamp(y / image.height, 0, 1)];
  });
  const isWhole = points.every(([x, y]) => Math.min(x, 1 - x) < 0.015 && Math.min(y, 1 - y) < 0.015);
  return isWhole || !isUsable(points) ? null : points;
}

const LENS = 0.75; // jarak fokus kamera ponsel dibanding sisi panjang fotonya
/**
 * Perbandingan tinggi terhadap lebar kertas yang sebenarnya. Sisi yang menjauh dari kamera tampak lebih pendek, jadi panjang
 * di fotonya saja tidak cukup (Zhang & He, "Whiteboard scanning and image enhancement").
 */
function realShape([tl, tr, br, bl], { width, height }) {
  const ray = ([x, y]) => [x - width / 2, y - height / 2, 1];
  const turn = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const [m1, m2, m3, m4] = [tl, tr, bl, br].map(ray);
  const k2 = dot(turn(m1, m4), m3) / dot(turn(m2, m4), m3);
  const k3 = dot(turn(m1, m4), m2) / dot(turn(m3, m4), m2);
  const focus = LENS * Math.max(width, height);
  const reach = (k, m) => Math.hypot((k * m[0] - m1[0]) / focus, (k * m[1] - m1[1]) / focus, k * m[2] - m1[2]);
  const shape = reach(k3, m3) / reach(k2, m2);
  const seen = (distance(tl, bl) + distance(tr, br)) / (distance(tl, tr) + distance(bl, br));
  return Number.isFinite(shape) && shape > seen / 3 && shape < seen * 3 ? shape : seen;
}

const PAPERS = [[595.28, 841.89], [609.45, 935.43], [612, 792], [612, 1008]]; // A4, F4, Letter, Legal
/** Ukuran kertas baku yang bentuknya paling mirip (selisih sampai 5%), atau null. Yang mendatar juga dikenali. */
function standardPaper(shape) {
  const all = PAPERS.flatMap(([w, h]) => [[w, h], [h, w]]);
  const gap = ([w, h]) => Math.abs(Math.log(shape / (h / w)));
  const best = all.reduce((a, b) => (gap(b) < gap(a) ? b : a));
  return gap(best) <= 0.05 ? best : null;
}

/** Ukuran hasil dalam piksel: setajam sisi terpanjang di fotonya, tetapi tidak lebih banyak pikselnya daripada fotonya. */
function flatSize([tl, tr, br, bl], shape, { width, height }) {
  const across = Math.max(distance(tl, tr), distance(bl, br), Math.max(distance(tl, bl), distance(tr, br)) / shape);
  const scale = Math.min(1, Math.sqrt((width * height) / (across * across * shape)));
  return { width: Math.max(1, Math.round(across * scale)), height: Math.max(1, Math.round(across * shape * scale)) };
}

/** Tarik segi empat `corners` (piksel) menjadi persegi panjang width × height. */
function pullFlat({ data, width: w, height: h, n }, [p0, p1, p2, p3], { width, height }) {
  const [dx1, dy1, dx2, dy2] = [p1[0] - p2[0], p1[1] - p2[1], p3[0] - p2[0], p3[1] - p2[1]];
  const [sx, sy] = [0, 1].map((k) => p0[k] - p1[k] + p2[k] - p3[k]);
  const whole = dx1 * dy2 - dx2 * dy1;
  const [g, i] = [(sx * dy2 - dx2 * sy) / whole, (dx1 * sy - sx * dy1) / whole];
  const [ax, ay] = [0, 1].map((k) => p1[k] - p0[k] + g * p1[k]);
  const [bx, by] = [0, 1].map((k) => p3[k] - p0[k] + i * p3[k]);
  const out = Buffer.allocUnsafe(width * height * n);
  const stride = w * n;
  let at = 0;
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const depth = g * u + i * v + 1;
      const px = Math.min(w - 1, Math.max(0, (ax * u + bx * v + p0[0]) / depth - 0.5));
      const py = Math.min(h - 1, Math.max(0, (ay * u + by * v + p0[1]) / depth - 0.5));
      const [x0, y0] = [px | 0, py | 0];
      const [tx, ty] = [px - x0, py - y0];
      const a = y0 * stride + x0 * n;
      const right = x0 < w - 1 ? n : 0;
      const down = y0 < h - 1 ? stride : 0;
      for (let k = 0; k < n; k++, at++) {
        const top = data[a + k] * (1 - tx) + data[a + right + k] * tx;
        const bottom = data[a + down + k] * (1 - tx) + data[a + down + right + k] * tx;
        out[at] = top * (1 - ty) + bottom * ty + 0.5;
      }
    }
  }
  return { data: out, width, height, n };
}

module.exports = { isUsable, findOutline, realShape, standardPaper, flatSize, pullFlat };

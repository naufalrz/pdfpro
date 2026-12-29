// ============================================================================
// MEMBACA KODE QR DI HALAMAN — dari sesi pembaca, jadi perubahan yang belum disimpan ikut terbaca.
//
// Halaman digambar proses pembaca petak demi petak, lalu setiap petak dibaca proses pekerja. Dengan begitu halaman tetap
// bisa digulir selama kodenya dicari, dan pencariannya bisa dibatalkan.
// ============================================================================
const { samePlace, describeCode } = require('./qr-codes');

const MM = 72 / 25.4;
const CANCELLED = Object.freeze({ ok: false, cancelled: true, error: 'Dibatalkan.' });

const MAX_TILE_PIXELS = 8e6; // 32 MB per petak
const MAX_TOTAL_PIXELS = 130e6; // kertas gambar A0 dibaca pada ±290 dpi, supaya tidak berlangsung bermenit-menit
const OVERLAP = 35 * MM; // kode yang lebih kecil dari ini selalu utuh di salah satu petak; yang lebih besar terbaca di gambar utuhnya
const AREA_MARGIN = 4 * MM; // kotak yang ditarik pas di tepi kode memotong ruang kosong yang dibutuhkan untuk mengenalinya

/**
 * Petak-petak yang digambar, dalam titik dari kiri atas halaman. Gambar utuh dulu untuk kode besar dan sedang, lalu lebih rapat
 * untuk kode kecil di hasil pindai. Area pilihan digambar lebih rapat lagi.
 * @returns {Array<{ scale, x, y, w, h }>}
 */
function planTiles({ width, height }, area = null) {
  const region = { x: 0, y: 0, w: width, h: height };
  if (area) {
    region.x = Math.max(0, area.xNorm * width - AREA_MARGIN);
    region.y = Math.max(0, area.yNorm * height - AREA_MARGIN);
    region.w = Math.min(width, (area.xNorm + area.wNorm) * width + AREA_MARGIN) - region.x;
    region.h = Math.min(height, (area.yNorm + area.hNorm) * height + AREA_MARGIN) - region.y;
  }
  const [coarse, fine] = area ? [300, 600] : [200, 400];
  const fitting = (dpi, pixels) => Math.min(dpi / 72, Math.sqrt(pixels / (region.w * region.h)));
  const scale = fitting(fine, MAX_TOTAL_PIXELS);
  let [columns, rows] = [1, 1];
  const side = (length, count) => (length + (count - 1) * OVERLAP) / count;
  while (side(region.w, columns) * side(region.h, rows) * scale * scale > MAX_TILE_PIXELS) {
    if (side(region.w, columns) > side(region.h, rows)) columns++;
    else rows++;
  }
  const [w, h] = [side(region.w, columns), side(region.h, rows)];
  const tiles = [{ scale: fitting(coarse, MAX_TILE_PIXELS), ...region }];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) tiles.push({ scale, x: region.x + column * (w - OVERLAP), y: region.y + row * (h - OVERLAP), w, h });
  }
  return tiles;
}

/** Temuan semua petak menjadi satu daftar: yang sama di tempat yang sama dihitung sekali, urut dari atas ke bawah. */
function mergeFinds(finds) {
  const codes = [];
  for (const find of finds) {
    const same = codes.find((code) => code.text === find.text && code.format === find.format && code.part?.index === find.part?.index);
    if (!same) codes.push({ ...find, boxes: [find.box] });
    else if (!same.boxes.some((box) => samePlace({ ...find, box }, find))) same.boxes.push(find.box);
  }
  const top = (code) => Math.min(...code.boxes.map((box) => box.y));
  return codes.sort((a, b) => top(a) - top(b));
}

/** Isi panjang bisa dipecah ke beberapa kode. Yang lengkap di halaman ini disambung; yang tidak, diberi tahu bagian ke berapa. */
function joinParts(codes) {
  const out = [];
  for (const code of codes) {
    if (!code.part) {
      out.push(code);
      continue;
    }
    const { size, id, index } = code.part;
    const family = codes.filter((other) => other.part && other.format === code.format && other.part.size === size && other.part.id === id);
    const parts = Array.from({ length: size }, (_, i) => family.find((other) => other.part.index === i));
    if (!parts.every(Boolean)) out.push({ ...code, missing: `Ini bagian ${index + 1} dari ${size} kode yang saling menyambung. Bagian lainnya tidak ditemukan di halaman ini, jadi isinya belum lengkap.` });
    else if (code === family[0]) out.push({ ...code, text: parts.map((p) => p.text).join(''), boxes: family.flatMap((p) => p.boxes) });
  }
  return out;
}

/**
 * Baca semua kode di satu halaman, atau di sebuah area halaman itu.
 * @param {object} request { sessionId, pageIndex, area?: { xNorm, yNorm, wNorm, hNorm } }
 * @param {object} context { callView(api, request), callJob(api, request), signal }
 * @returns {{ ok, codes: Array<ReturnType<typeof describeCode> & { places: Array<{x,y}> }> }} `places` = titik tengah, 0..1 dari kiri atas
 */
async function readPageCodes({ sessionId, pageIndex, area = null }, onProgress, { callView, callJob, signal = null }) {
  const info = await callView('sessionInfo', { sessionId });
  if (!info.ok) return info;
  const page = info.pages[pageIndex];
  if (!page) return { ok: false, error: 'Halaman tidak ada di dokumen ini.' };

  const tiles = planTiles(page, area);
  const render = ({ scale, x, y, w, h }) => callView('sessionRender', { sessionId, pageIndex, scale, clip: { x: x * scale, y: y * scale, w: w * scale, h: h * scale } });
  const finds = [];
  let next = render(tiles[0]);
  for (const [k, tile] of tiles.entries()) {
    onProgress?.({ current: k, total: tiles.length, message: `Memeriksa halaman ${pageIndex + 1}` });
    const image = await next;
    if (signal?.aborted) return { ...CANCELLED };
    if (!image.ok) return image;
    next = tiles[k + 1] ? render(tiles[k + 1]) : null; // digambar selagi petak ini dibaca
    const res = await callJob('decodeCodes', { data: image.data, width: image.width, height: image.height });
    if (signal?.aborted || res.cancelled) return { ...CANCELLED };
    // Proses pekerjanya yang berhenti, bukan sesi pembacanya; kodenya tidak diteruskan supaya sesinya tidak dibuka ulang.
    if (!res.ok) return { ok: false, error: res.code === 'ENGINE_STOPPED' ? 'Kode QR di halaman ini gagal dibaca. Coba lagi, atau tandai area kodenya saja.' : res.error };
    for (const item of res.items) finds.push({ ...item, box: { x: (image.x + item.box.x) / tile.scale, y: (image.y + item.box.y) / tile.scale, w: item.box.w / tile.scale, h: item.box.h / tile.scale } });
  }

  const codes = joinParts(mergeFinds(finds)).map((code) => {
    const about = describeCode(code);
    if (code.missing) Object.assign(about, { warnings: [code.missing, ...about.warnings], link: about.link && { ...about.link, url: null } });
    return { ...about, places: code.boxes.map((box) => ({ x: (box.x + box.w / 2) / page.width, y: (box.y + box.h / 2) / page.height })) };
  });
  return { ok: true, pageIndex, codes };
}

module.exports = { readPageCodes, planTiles, mergeFinds, joinParts };

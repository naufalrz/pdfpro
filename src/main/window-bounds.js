// Ukuran dan letak jendela yang pasti muat di layar. Laptop 1366×768, atau layar Full HD berskala 150–175%,
// hanya menyediakan tinggi 570–720 titik: jendela yang lebih tinggi menaruh tombol Simpan di bawah tepi layar.
const WANTED = { width: 1320, height: 860 };
const SMALLEST = { width: 960, height: 660 };
// Bingkai tak terlihat Windows membuat jendela yang menempel di tepi tercatat sedikit di luar layar.
const FRAME = 8;

const clamp = (n, low, high) => Math.max(low, Math.min(n, high));
const span = (from, size, otherFrom, otherSize) => Math.max(0, Math.min(from + size, otherFrom + otherSize) - Math.max(from, otherFrom));
const overlap = (a, b) => span(a.x, a.width, b.x, b.width) * span(a.y, a.height, b.y, b.height);

/** Batas ukuran terkecil: cukup untuk semua alat, kecuali salah satu layarnya memang lebih kecil dari itu. */
const smallestSize = (areas) => ({
  minWidth: Math.min(SMALLEST.width, ...areas.map((a) => a.width)),
  minHeight: Math.min(SMALLEST.height, ...areas.map((a) => a.height)),
});

/**
 * @param saved { x, y, width, height, maximized } dari pemakaian terakhir; boleh kosong atau rusak
 * @param areas bidang kerja tiap layar (tanpa bilah tugas), layar utama paling depan
 * @returns ukuran dan letak untuk BrowserWindow, ditambah `maximized`
 */
function windowBounds(saved, areas) {
  const min = smallestSize(areas);
  if (!['x', 'y', 'width', 'height'].every((key) => Number.isFinite(saved?.[key]))) {
    const [area] = areas;
    const fits = WANTED.width <= area.width && WANTED.height <= area.height;
    return { width: Math.min(WANTED.width, area.width), height: Math.min(WANTED.height, area.height), ...min, maximized: !fits };
  }
  const area = areas.reduce((best, a) => (overlap(saved, a) > overlap(saved, best) ? a : best));
  const width = clamp(saved.width, min.minWidth, area.width + 2 * FRAME);
  const height = clamp(saved.height, min.minHeight, area.height + 2 * FRAME);
  const size = { width: Math.round(width), height: Math.round(height), ...min, maximized: Boolean(saved.maximized) };
  // Layar tempat jendela itu berada sudah dicabut: biarkan Windows menaruhnya di tengah layar utama.
  if (!overlap(saved, area)) return size;
  const within = (at, from, room, taken) => Math.round(clamp(at, from - FRAME, Math.max(from - FRAME, from + room - taken + FRAME)));
  return { x: within(saved.x, area.x, area.width, width), y: within(saved.y, area.y, area.height, height), ...size };
}

module.exports = { windowBounds, smallestSize };

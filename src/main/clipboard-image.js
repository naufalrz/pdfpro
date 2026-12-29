// ============================================================================
// Gambar di papan klip Windows.
//
// Bitmap yang disalin program lain diserahkan Electron sebagai PNG. JPEG atau GIF yang disalin tanpa bitmap hanya muncul
// dengan nama format Windows-nya, misalnya: electron application/osclipboard;format="JFIF"
// ============================================================================
const PICTURE_TYPE = /^(?:electron application\/osclipboard;format=")?(?:image\/)?(?:png|jpe?g|jfif|gif|bmp)"?$/i;
const isPng = (type) => /png/i.test(type);

/** Jenis gambar menurut isinya, karena label di papan klip ditulis program lain. null = bukan gambar yang dikenal. */
function extensionOf(bytes) {
  const head = bytes.subarray(0, 4).toString('latin1');
  if (head === '\x89PNG') return 'png';
  if (head.startsWith('\xff\xd8')) return 'jpg';
  if (head === 'GIF8') return 'gif';
  return head.startsWith('BM') ? 'bmp' : null;
}

/**
 * Gambar yang sedang ada di papan klip.
 * @returns {{bytes, extension} | {broken: true} | null} null = tidak ada gambar; broken = ada, tetapi isinya tidak terbaca
 */
async function readClipboardImage(clipboard) {
  const offers = (await clipboard.read()).flatMap((item) => item.types.filter((type) => PICTURE_TYPE.test(type)).map((type) => ({ item, type })));
  offers.sort((a, b) => Number(isPng(b.type)) - Number(isPng(a.type))); // PNG tidak kehilangan mutu
  for (const { item, type } of offers) {
    try {
      const bytes = Buffer.from(await (await item.getType(type)).arrayBuffer());
      const extension = extensionOf(bytes); // gambar yang rusak datang tanpa isi
      if (extension) return { bytes, extension };
    } catch {
      // papan klip berganti isi selagi dibaca; coba bentuk lainnya
    }
  }
  return offers.length ? { broken: true } : null;
}

const writeClipboardImage = (clipboard, ClipboardItem, png) => clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);

module.exports = { readClipboardImage, writeClipboardImage };
// Kode QR: membaca dari halaman digital dan hasil pindai, menjelaskan isinya, serta memasang kode baru.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const qr = require('../src/main/qr-codes');
const service = require('../src/main/qr-service');
const session = require('../src/main/pdf-session-engine');
const stamp = require('../src/main/pdf-stamp-engine');

const mm = (value) => (value * 72) / 25.4;
const WORDS = 'yang bertanda tangan di bawah ini menerangkan bahwa dokumen nomor surat keputusan direktur keuangan tahun anggaran berjalan'.split(' ');

async function runTests() {
  const mupdf = await core.getMuPDF();
  const { Matrix, ColorSpace } = mupdf;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-qr-test-'));
  const p = (name) => path.join(tmp, name);
  let passed = 0;
  let total = 0;
  async function test(name, fn) {
    total++;
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      console.error(`  [FAIL] ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  // ------------------------------------------------------------------
  // Bahan uji
  // ------------------------------------------------------------------
  // Derau yang selalu sama, supaya hasil uji tidak bergantung pada keberuntungan.
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

  const saveDoc = (doc, name) => {
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer('compress').asUint8Array()));
    doc.destroy();
    return p(name);
  };

  /** Halaman surat berisi tulisan, dengan kode di (x, y) dari kiri atas. codes: [{ code, x, y, mm }] */
  function letter(codes = [], { size = [595, 842], text = true, extra = '' } = {}) {
    const [W, H] = size;
    const doc = new mupdf.PDFDocument();
    const ops = [];
    for (let y = 60; text && y < H - 60; y += 16) {
      if (codes.some((c) => y > c.y - 14 && y < c.y + mm(c.mm) + 20)) continue;
      ops.push(`BT /F1 10 Tf 40 ${H - y} Td (${Array.from({ length: 12 }, () => WORDS[Math.floor(random() * WORDS.length)]).join(' ')}) Tj ET`);
    }
    for (const c of codes) ops.push(c.ops || qr.drawCode(c.code, { x: c.x, y: H - c.y - mm(c.mm), size: mm(c.mm) }));
    doc.insertPage(-1, doc.addPage([0, 0, W, H], 0, { Font: { F1: doc.addSimpleFont(new mupdf.Font('Helvetica')) } }, [...ops, extra].join('\n')));
    return doc;
  }

  /** Halaman yang sama sesudah dicetak dan dipindai: agak berputar, miring, berderau, dan dikompres. */
  function scanned(doc, name, { dpi = 200, angle = 0, skew = 0, noise = 12, quality = 60, bilevel = false }) {
    const k = dpi / 72;
    const [w, h] = [Math.round(595 * k), Math.round(842 * k)];
    const pixmap = new mupdf.Pixmap(ColorSpace.DeviceGray, [0, 0, w, h], false);
    pixmap.clear(255);
    const a = (angle * Math.PI) / 180;
    const turn = [Math.cos(a), Math.sin(a), -Math.sin(a) + skew, Math.cos(a), 0, 0];
    const device = new mupdf.DrawDevice([Matrix.translate(-297.5, -421), turn, Matrix.translate(297.5, 421), Matrix.scale(k, k)].reduce((m, next) => Matrix.concat(m, next)), pixmap);
    doc.loadPage(0).run(device, Matrix.identity);
    device.close();
    doc.destroy();
    const pixels = pixmap.getPixels();
    for (let i = 0; i < pixels.length; i++) {
      const value = pixels[i] * 0.85 + 20 + (random() + random() + random() + random() - 2) * noise * 2;
      pixels[i] = bilevel ? (value < 128 ? 0 : 255) : Math.max(0, Math.min(255, value));
    }
    const out = new mupdf.PDFDocument();
    const image = out.addImage(new mupdf.Image(Buffer.from(bilevel ? pixmap.asPNG() : pixmap.asJPEG(quality))));
    out.insertPage(-1, out.addPage([0, 0, 595, 842], 0, { XObject: { I: image } }, 'q 595 0 0 842 0 0 cm /I Do Q'));
    return saveDoc(out, name);
  }

  const direct = { callView: (api, request) => session[api](request), callJob: (api, request) => qr[api](request) };
  /** Baca satu halaman lewat sesi pembaca, seperti dari layar. */
  async function read(filePath, { pageIndex = 0, area = null, context = direct, onProgress = null } = {}) {
    const opened = await session.sessionOpen({ filePath });
    assert.ok(opened.ok, opened.error);
    try {
      return await service.readPageCodes({ sessionId: opened.sessionId, pageIndex, area }, onProgress, context);
    } finally {
      await session.sessionClose({ sessionId: opened.sessionId });
    }
  }
  const textsOf = (res) => {
    assert.ok(res.ok, res.error);
    return res.codes.map((code) => code.text);
  };
  const ok = (res) => {
    assert.ok(res.ok, res.error);
    return res;
  };
  const notesOf = (res) => (res.warnings || []).join(' | ');

  /** Kotak titik-titik gelap di halaman, dalam titik dari kiri atas. */
  function inkBox(filePath, pageIndex = 0, scale = 4) {
    const doc = core.openAuthenticatedPdf(mupdf, filePath, '');
    const pixmap = doc.loadPage(pageIndex).toPixmap(Matrix.scale(scale, scale), ColorSpace.DeviceGray, false, true);
    const [w, h, pixels] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getPixels()];
    let [x0, y0, x1, y1] = [w, h, 0, 0];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (pixels[y * w + x] > 128) continue;
        [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
      }
    }
    pixmap.destroy();
    doc.destroy();
    return { x0: x0 / scale, y0: y0 / scale, x1: x1 / scale, y1: y1 / scale, width: w / scale, height: h / scale };
  }

  const SHORT = 'https://contoh.go.id/cek?no=123';
  const LONG = 'https://tte.contoh.go.id/verifikasi/dokumen/7f3a9c1e-22bb-4c55-9d10-aa77e1f0c9b2?kunci=8841f2';
  const [short, long] = [await qr.makeCode(SHORT), await qr.makeCode(LONG)];

  console.log('\nMenjalankan pengujian kode QR...\n');

  // ================================================================
  // Membaca
  // ================================================================
  await test('Isi kode dibaca persis seperti yang ditulis, sampai panjang terbesarnya', async () => {
    const contents = [
      SHORT,
      'Nomor: 12/ABC/2026\nTanggal: 1 Mei 2026',
      'Séléksi naïve “kutip” 😀 👨‍👩‍👧 ❤️',
      'WIFI:T:WPA;S:Kantor Pusat;P:rahasia\\;123;;',
      'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Budi é\r\nEND:VCARD',
      'https://contoh.go.id/a%20b/~x?q=1&r=[2]#bagian;c=(3)',
      'https://\u0440aypal.com/\u202Egnp.exe',
      'a'.repeat(2331),
      '1',
    ];
    for (const text of contents) {
      const code = await qr.makeCode(text);
      const file = saveDoc(letter([{ code, x: 100, y: 100, mm: code.goodMm }], { text: false }), 'isi.pdf');
      assert.deepEqual(textsOf(await read(file)), [text]);
    }
  });

  await test('Dua kode di halaman hasil pindai ditemukan walau miring, berderau, atau beresolusi rendah', async () => {
    const cases = [
      { size: 12, dpi: 150, angle: 1.7, skew: 0.01 },
      { size: 10, dpi: 200, angle: -2, skew: 0.01 },
      { size: 15, dpi: 200, angle: 8, skew: 0.05 },
      { size: 15, dpi: 150, angle: 1, noise: 30, quality: 30 },
      { size: 15, dpi: 200, angle: 1, bilevel: true },
      { size: 20, dpi: 100, angle: 1.7 },
    ];
    for (const { size, ...look } of cases) {
      const file = scanned(letter([{ code: short, x: 420, y: 90, mm: size * 1.28 }, { code: long, x: 70, y: 640, mm: size * 1.7 }]), 'pindai.pdf', look);
      assert.deepEqual(textsOf(await read(file)), [SHORT, LONG], JSON.stringify({ size, ...look }));
    }
  });

  await test('Kode terlalu kecil untuk gambar pertama ditemukan di petak yang lebih rapat', async () => {
    const file = scanned(letter([{ code: short, x: 300, y: 400, mm: 7.8 }]), 'kecil.pdf', { dpi: 200, angle: 1, noise: 10 });
    let calls = 0;
    const seen = [];
    const context = { ...direct, callJob: async (api, request) => {
      const res = await direct.callJob(api, request);
      seen.push([++calls, res.items.length]);
      return res;
    } };
    assert.deepEqual(textsOf(await read(file, { context })), [SHORT]);
    assert.equal(seen[0][1], 0, 'gambar utuhnya memang belum cukup');
  });

  await test('Halaman tanpa kode dan kode yang rusak berat tidak menghasilkan temuan palsu', async () => {
    assert.deepEqual(textsOf(await read(saveDoc(letter(), 'teks.pdf'))), []);
    assert.deepEqual(textsOf(await read(scanned(letter(), 'teks-pindai.pdf', { dpi: 200, angle: 0.4, noise: 25 }))), []);
    const at = { x: 200, y: 300, mm: 25 };
    const broken = letter([{ code: short, ...at }], { extra: `1 g ${at.x + 18} ${842 - at.y - 60} 40 45 re f` });
    assert.deepEqual(textsOf(await read(saveDoc(broken, 'rusak.pdf'))), []);
    // Noda kecil masih tertolong oleh ketahanan kodenya.
    const stained = letter([{ code: short, ...at }], { extra: `0.5 g ${at.x + 38} ${842 - at.y - 40} 7 7 re f` });
    assert.deepEqual(textsOf(await read(saveDoc(stained, 'noda.pdf'))), [SHORT]);
  });

  await test('Kode yang sama di dua tempat disebut sekali dengan dua letak, urut dari atas', async () => {
    const res = await read(saveDoc(letter([{ code: long, x: 60, y: 650, mm: 30 }, { code: short, x: 420, y: 60, mm: 25 }, { code: short, x: 420, y: 650, mm: 25 }]), 'ganda.pdf'));
    assert.deepEqual(textsOf(res), [SHORT, LONG]);
    const [first, second] = res.codes[0].places;
    assert.ok(Math.abs(first.x - (420 + mm(12.5)) / 595) < 0.01 && Math.abs(first.y - (60 + mm(12.5)) / 842) < 0.01, JSON.stringify(first));
    assert.ok(Math.abs(second.y - (650 + mm(12.5)) / 842) < 0.01, JSON.stringify(second));
    assert.equal(res.codes[1].places.length, 1);
  });

  await test('Area pilihan: hanya kode di dalamnya, juga bila kotaknya ditarik pas di tepi kode', async () => {
    const file = saveDoc(letter([{ code: short, x: 420, y: 60, mm: 25 }, { code: long, x: 60, y: 650, mm: 30 }]), 'area.pdf');
    const quiet = (4 / (short.modules + 8)) * mm(25);
    const tight = { xNorm: (420 + quiet) / 595, yNorm: (60 + quiet) / 842, wNorm: (mm(25) - 2 * quiet) / 595, hNorm: (mm(25) - 2 * quiet) / 842 };
    assert.deepEqual(textsOf(await read(file, { area: tight })), [SHORT]);
    assert.deepEqual(textsOf(await read(file, { area: { xNorm: 0, yNorm: 0.7, wNorm: 0.5, hNorm: 0.3 } })), [LONG]);
    assert.deepEqual(textsOf(await read(file, { area: { xNorm: 0.1, yNorm: 0.3, wNorm: 0.4, hNorm: 0.2 } })), []);
  });

  await test('Petak menutup seluruh halaman, tidak melebihi batas memori, dan tetap sedikit untuk kertas besar', () => {
    for (const [width, height] of [[595, 842], [842, 595], [2384, 3370], [226, 3000], [20, 20]]) {
      const [whole, ...tiles] = service.planTiles({ width, height });
      const label = `${width}×${height}`;
      assert.deepEqual([whole.x, whole.y, whole.w, whole.h], [0, 0, width, height], label);
      for (const t of [whole, ...tiles]) assert.ok(t.w * t.h * t.scale * t.scale <= 8.001e6, label);
      assert.ok(tiles.length <= 40, `${label}: ${tiles.length} petak`);
      // Setiap kode yang lebih kecil dari 35 mm harus utuh di salah satu petak.
      const side = Math.min(mm(34), width, height);
      for (let x = 0; x <= width - side; x += 23) {
        for (let y = 0; y <= height - side; y += 23) assert.ok(tiles.some((t) => x >= t.x - 0.01 && y >= t.y - 0.01 && x + side <= t.x + t.w + 0.01 && y + side <= t.y + t.h + 0.01), `${label} di ${x}, ${y}`);
      }
    }
    assert.ok(service.planTiles({ width: 595, height: 842 })[1].scale > 5.5, 'A4 dibaca pada 400 dpi');
  });

  await test('Membatalkan menghentikan pencarian, dan pekerja yang berhenti tidak dianggap sesi yang hilang', async () => {
    const file = saveDoc(letter([{ code: short, x: 420, y: 60, mm: 25 }]), 'batal.pdf');
    const controller = new AbortController();
    let decoded = 0;
    const stopping = { ...direct, signal: controller.signal, callJob: async (api, request) => {
      decoded++;
      controller.abort();
      return direct.callJob(api, request);
    } };
    const cancelled = await read(file, { context: stopping });
    assert.deepEqual([cancelled.ok, cancelled.cancelled, decoded], [false, true, 1]);
    const crashed = await read(file, { context: { ...direct, callJob: async () => ({ ok: false, code: 'ENGINE_STOPPED', error: 'Mesin berhenti.' }) } });
    assert.equal(crashed.ok, false);
    assert.equal(crashed.code, undefined);
    assert.match(crashed.error, /tandai area/);
    const lost = await service.readPageCodes({ sessionId: 'tidak-ada', pageIndex: 0 }, null, direct);
    assert.equal(lost.code, 'SESSION_LOST');
  });

  await test('Isi yang dipecah ke beberapa kode disambung bila lengkap, dan diberi tahu bila kurang', () => {
    const part = (index, text, id = '7') => ({ text, format: 'QRCode', boxes: [{ x: index * 50, y: 0, w: 40, h: 40 }], part: { index, size: 3, id } });
    const [joined, ...rest] = service.joinParts([part(1, 'dua '), part(0, 'satu '), part(2, 'tiga')]);
    assert.deepEqual([joined.text, joined.boxes.length, rest.length, joined.missing], ['satu dua tiga', 3, 0, undefined]);
    const lonely = service.joinParts([part(1, 'dua')]);
    assert.match(lonely[0].missing, /bagian 2 dari 3/);
  });

  // ================================================================
  // Menjelaskan isinya
  // ================================================================
  await test('Nama situs dipisahkan, termasuk yang menyamar, dan hanya http atau https yang bisa dibuka', () => {
    const about = (text) => qr.describeCode({ text });
    const plain = about('https://tte.contoh.go.id/cek?no=1');
    assert.deepEqual(plain.link, { url: 'https://tte.contoh.go.id/cek?no=1', host: 'tte.contoh.go.id', asciiHost: null });
    assert.deepEqual([plain.kind, plain.warnings], ['Alamat situs', []]);
    assert.equal(about('HTTPS://CONTOH.GO.ID/A').link.host, 'contoh.go.id');
    assert.equal(about('http://contoh.go.id:8080/').link.host, 'contoh.go.id:8080');
    assert.equal(about('https://contoh.go.id/\n').link.url, 'https://contoh.go.id/');

    // "а" Kiril: tampak sama dengan "a" biasa.
    const fake = about('https://b\u0430nk.co.id/masuk');
    assert.equal(fake.link.host, 'b\u0430nk.co.id');
    assert.match(fake.link.asciiHost, /^xn--/);
    assert.match(fake.warnings.join(), /sangat mirip/);
    const typedAscii = about('https://xn--bcher-kva.example/');
    assert.deepEqual([typedAscii.link.host, typedAscii.link.asciiHost], ['bücher.example', 'xn--bcher-kva.example']);

    const user = about('https://bank.co.id@jahat.example/masuk');
    assert.equal(user.link.host, 'jahat.example');
    assert.match(user.warnings.join(), /jahat\.example/);

    for (const text of ['javascript:alert(1)', 'file:///C:/Windows/x.exe', 'contoh.go.id', 'www.contoh.go.id', 'Buka https://contoh.go.id sekarang', 'https://', 'http://a b/', 'intent://x#Intent;scheme=http;end', 'ms-settings:']) {
      assert.equal(about(text).link, null, text);
    }
  });

  await test('Karakter tersembunyi dan pembalik arah ditandai letaknya, emoji dan aksara Arab tidak dituduh', () => {
    const reversed = qr.describeCode({ text: 'https://contoh.go.id/\u202Efdp.exe' });
    assert.deepEqual(reversed.parts, [{ text: 'https://contoh.go.id/' }, { code: 'U+202E', name: 'pengubah arah tulisan' }, { text: 'fdp.exe' }]);
    assert.equal(reversed.link.url, null);
    assert.match(reversed.warnings.join(' '), /membalik arah.*tidak bisa dibuka/);
    const parts = (text) => qr.describeCode({ text }).parts.map((part) => part.code || part.text);
    assert.deepEqual(parts('a\u200Bb\u00ADc\u0001'), ['a', 'U+200B', 'b', 'U+00AD', 'c', 'U+0001']);
    assert.deepEqual(parts('baris satu\r\nbaris dua\n\tkolom'), ['baris satu\r\nbaris dua\n\tkolom']);
    for (const text of ['❤️ 👨‍👩‍👧 1️⃣ 🏴󠁧󠁢󠁷󠁬󠁳󠁿 👍🏽', 'می‌خواهم', 'क्‍ष']) assert.deepEqual(parts(text), [text]);
    // Pesan yang diselundupkan di belakang emoji tetap kelihatan.
    assert.deepEqual(parts('😀\u{e0041}'), ['😀', 'U+E0041']);
    assert.deepEqual(parts('a\u200Db'), ['a', 'U+200D', 'b']);
    assert.deepEqual(parts('bank.id\u2800'), ['bank.id', 'U+2800'], 'huruf Braille kosong tampak seperti spasi');
  });

  await test('Isi lain dikenali jenisnya dan ditampilkan sebagai teks', () => {
    const kind = (text) => qr.describeCode({ text }).kind;
    assert.deepEqual(['WIFI:S:x;;', 'BEGIN:VCARD\nEND:VCARD', 'mailto:a@b.id', 'tel:021', 'geo:-6,106', '00020101021126580014ID.CO.QRIS5802ID6304ABCD', 'Nomor 12'].map(kind), ['Jaringan Wi-Fi', 'Kartu nama', 'Alamat email', 'Nomor telepon', 'Lokasi', 'Kode pembayaran (QRIS)', 'Teks']);
    assert.equal(qr.describeCode({ text: 'x', format: 'DataMatrix' }).name, 'Data Matrix');
  });

  await test('Kode jenis lain yang lazim di surat dan paket ikut dibaca, dan data GS1 ditulis dengan kurung', async () => {
    const writer = require('zxing-wasm/writer'); // sudah disiapkan qr.makeCode() di atas
    const draw = async (text, format, options = '') => {
      const { symbol, error } = await writer.writeBarcode(text, { format, scale: 1, addQuietZones: false, options });
      assert.ok(symbol?.data, error);
      const linear = symbol.height === 1 || format === 'Code128' || format === 'EAN13';
      const [ux, uy] = linear ? [1.1, 40 / symbol.height] : [2, 2];
      const ops = ['0 g'];
      for (let y = 0; y < symbol.height; y++) for (let x = 0; x < symbol.width; x++) if (!symbol.data[y * symbol.width + x]) ops.push(`${200 + x * ux} ${500 - (y + 1) * uy} ${ux} ${uy} re`);
      return [...ops, 'f'].join('\n');
    };
    for (const [text, format] of [['Berkas 12/2026', 'DataMatrix'], ['Berkas 12/2026', 'Aztec'], ['Berkas 12/2026', 'PDF417'], ['ARSIP-000123', 'Code128'], ['8991234567891', 'EAN13']]) {
      const res = await read(saveDoc(letter([{ ops: await draw(text, format), x: 200, y: 330, mm: 60 }]), 'lain.pdf'));
      assert.deepEqual(res.codes.map((c) => [c.text, c.format, c.places.length]), [[text, format, 1]], format);
    }
    const gs1 = '(01)09501101530003(17)261231(10)ABC';
    const res = await read(saveDoc(letter([{ ops: await draw(gs1, 'QRCode', 'gs1'), x: 200, y: 330, mm: 60 }]), 'gs1.pdf'));
    assert.deepEqual([res.codes[0].text, res.codes[0].kind], [gs1, 'Data barang (GS1)']);
  });

  // ================================================================
  // Memasang
  // ================================================================
  const blank = (name, pages = [{}]) => {
    const doc = new mupdf.PDFDocument();
    for (const { rotate = 0, crop = null, ops = '' } of pages) {
      const page = doc.addPage([0, 0, 595, 842], rotate, { Font: { F1: doc.addSimpleFont(new mupdf.Font('Helvetica')) } }, ops);
      if (crop) page.put('CropBox', crop);
      doc.insertPage(-1, page);
    }
    return saveDoc(doc, name);
  };
  const place = (filePath, name, options) => stamp.applyQrCode({ filePath, outputPath: p(name), text: SHORT, ...options });

  await test('Letak dan ukuran tepat di halaman berotasi dan ber-CropBox, dan kodenya terbaca lagi', async () => {
    const crop = [40, 60, 540, 760];
    const file = blank('putar.pdf', [0, 90, 180, 270].map((rotate) => ({ rotate, crop })));
    const quiet = (4 / (short.modules + 8)) * mm(30);
    for (const [position, right, bottom] of [['bottom-right', true, true], ['top-left', false, false]]) {
      const res = ok(await place(file, 'putar-hasil.pdf', { position, sizeMm: 30, margin: 8 }));
      assert.deepEqual([res.pagesModified, res.qr.checked, res.qr.unreadable, res.warnings], [4, 4, [], undefined]);
      for (let i = 0; i < 4; i++) {
        const box = inkBox(res.outputPath, i);
        const gap = mm(8) + quiet;
        const actual = [right ? box.width - box.x1 : box.x0, bottom ? box.height - box.y1 : box.y0, box.x1 - box.x0, box.y1 - box.y0];
        const expected = [gap, gap, mm(30) - 2 * quiet, mm(30) - 2 * quiet];
        actual.forEach((value, k) => assert.ok(Math.abs(value - expected[k]) < 0.6, `${position} halaman ${i + 1}: ${actual} seharusnya ${expected}`));
        assert.deepEqual(textsOf(await read(res.outputPath, { pageIndex: i })), [SHORT]);
      }
    }
  });

  await test('Kodenya bentuk vektor hitam dengan tepi putih selebar empat kotak, juga di atas kertas berwarna', async () => {
    const res = ok(await place(blank('warna.pdf', [{ ops: '0.1 0.2 0.5 rg 0 0 595 842 re f' }]), 'warna-hasil.pdf', { sizeMm: 40 }));
    const doc = core.openAuthenticatedPdf(mupdf, res.outputPath, '');
    const raw = Buffer.from(doc.saveToBuffer('decompress').asUint8Array()).toString('latin1');
    assert.doesNotMatch(raw, /\/Subtype\s*\/Image/);
    const scale = 6;
    const pixmap = doc.loadPage(0).toPixmap(Matrix.scale(scale, scale), ColorSpace.DeviceGray, false, true);
    const at = (x, y) => pixmap.getPixels()[Math.round(y * scale) * pixmap.getWidth() + Math.round(x * scale)];
    const unit = mm(40) / (short.modules + 8);
    const [left, top] = [595 - mm(10) - mm(40), 842 - mm(10) - mm(40)];
    for (let k = 0.5; k < short.modules + 8; k++) {
      for (let ring = 0.5; ring < 4; ring++) for (const [x, y] of [[k, ring], [ring, k], [k, short.modules + 8 - ring], [short.modules + 8 - ring, k]]) assert.ok(at(left + x * unit, top + y * unit) > 250, `tepi putih di ${x}, ${y}`);
    }
    for (let row = 0; row < short.modules; row++) for (let column = 0; column < short.modules; column++) assert.equal(at(left + (column + 4.5) * unit, top + (row + 4.5) * unit) < 5, short.isDark(row, column), `kotak ${row}, ${column}`);
    pixmap.destroy();
    doc.destroy();
    assert.deepEqual(res.qr.unreadable, []);
  });

  await test('Ukuran mengikuti panjang isi, dan yang terlalu kecil diperingatkan dengan ukuran yang disarankan', async () => {
    const file = blank('ukuran.pdf');
    const auto = ok(await place(file, 'ukuran-1.pdf'));
    assert.deepEqual([auto.qr.sizeMm, auto.warnings], [25, undefined]);
    const text = 'x'.repeat(900);
    const big = ok(await place(file, 'ukuran-2.pdf', { text }));
    assert.ok(big.qr.sizeMm > 55 && !big.warnings, JSON.stringify(big.qr));
    const small = ok(await place(file, 'ukuran-3.pdf', { text, sizeMm: 20 }));
    assert.match(notesOf(small), new RegExp(`20 mm terlalu kecil.*paling kecil ${small.qr.minMm} mm`));
    const edge = ok(await place(file, 'ukuran-4.pdf', { text, sizeMm: small.qr.minMm }));
    assert.equal(edge.warnings, undefined);
    // Pada ukuran terkecil, cetakan hitam putih 300 dpi yang dipindai lagi masih terbaca.
    const printed = scanned(core.openAuthenticatedPdf(mupdf, edge.outputPath, ''), 'ukuran-cetak.pdf', { dpi: 300, bilevel: true, noise: 8, angle: 0.6 });
    assert.deepEqual(textsOf(await read(printed)), [text]);
  });

  await test('Ketahanan yang lebih tinggi menghasilkan kode lebih rapat, dan isi yang terlalu panjang ditolak dengan saran', async () => {
    const sizes = [];
    for (const level of ['L', 'M', 'Q', 'H']) sizes.push((await qr.makeCode(LONG, { level })).modules);
    assert.deepEqual([...sizes].sort((a, b) => a - b), sizes);
    assert.ok(sizes[3] > sizes[0]);
    const file = blank('panjang.pdf');
    const refused = await place(file, 'panjang-hasil.pdf', { text: 'x'.repeat(2400) });
    assert.deepEqual([refused.ok, refused.code], [false, 'TOO_LONG']);
    assert.match(refused.error, /2\.331 huruf.*ketahanan yang lebih rendah/);
    assert.ok(!fs.existsSync(p('panjang-hasil.pdf')));
    assert.equal((await place(file, 'panjang-hasil.pdf', { text: 'x'.repeat(2400), level: 'L' })).ok, true);
    assert.equal((await place(file, 'x.pdf', { text: '  ' })).code, 'EMPTY_TEXT');
    assert.equal((await place(file, 'x.pdf', { position: 'entah' })).code, 'BAD_VALUE');
    assert.equal((await place(file, 'x.pdf', { level: 'Z' })).code, 'BAD_VALUE');
  });

  await test('Kode {n} diisi per halaman, tulisan di bawahnya tetap teks, dan hanya halaman pilihan yang diberi kode', async () => {
    const file = blank('nomor.pdf', Array.from({ length: 5 }, () => ({})));
    const res = ok(await place(file, 'nomor-hasil.pdf', { text: 'https://contoh.go.id/cek?hal={n}-{total}&berkas={nama_file}', caption: 'Pindai untuk memeriksa halaman {n}', pageRange: '1, terakhir' }));
    assert.equal(res.pagesModified, 2);
    const pages = [];
    for (let i = 0; i < 5; i++) pages.push(textsOf(await read(res.outputPath, { pageIndex: i })));
    assert.deepEqual(pages, [['https://contoh.go.id/cek?hal=1-5&berkas=nomor'], [], [], [], ['https://contoh.go.id/cek?hal=5-5&berkas=nomor']]);
    const doc = core.openAuthenticatedPdf(mupdf, res.outputPath, '');
    assert.match(doc.loadPage(4).toStructuredText().asText(), /Pindai untuk memeriksa halaman 5/);
    doc.destroy();
  });

  await test('Isi pengganti di dalam alamat ditulis sebagai bagian alamat, sedangkan di teks biasa apa adanya', async () => {
    const file = blank('Surat Q&A #2.pdf');
    const inAddress = ok(await place(file, 'alamat-hasil.pdf', { text: 'https://contoh.go.id/cek?berkas={nama_file}&hal={n}' }));
    assert.deepEqual(textsOf(await read(inAddress.outputPath)), ['https://contoh.go.id/cek?berkas=Surat%20Q%26A%20%232&hal=1']);
    const inText = ok(await place(file, 'teks-hasil.pdf', { text: 'Berkas {nama_file}' }));
    assert.deepEqual(textsOf(await read(inText.outputPath)), ['Berkas Surat Q&A #2']);
  });

  await test('Kotak putih yang menutupi isi halaman diberi tahu, sedangkan kode lama yang diganti tidak', async () => {
    const line = 'BT /F1 11 Tf 480 60 Td (Budi Santoso) Tj ET';
    const file = blank('tutup.pdf', [{}, { ops: line }, {}, { ops: line }]);
    assert.match(notesOf(ok(await place(file, 'tutup-hasil.pdf'))), /menutupi isi yang sudah ada di halaman 2, 4\./);
    const first = ok(await place(blank('ganti.pdf'), 'ganti-1.pdf'));
    const second = ok(await place(first.outputPath, 'ganti-2.pdf', { text: LONG, replaceExisting: true }));
    assert.equal(second.warnings, undefined);
    assert.deepEqual(textsOf(await read(second.outputPath)), [LONG]);
  });

  await test('Kode yang tidak terbaca di file jadinya dilaporkan dengan halamannya', async () => {
    const covered = (doc) => {
      const annot = doc.loadPage(1).createAnnotation('Square');
      annot.setRect([500, 740, 560, 830]);
      annot.setColor([0.2, 0.2, 0.2]);
      annot.setInteriorColor([0.2, 0.2, 0.2]);
      annot.update();
    };
    const doc = core.openAuthenticatedPdf(mupdf, blank('tertutup.pdf', [{}, {}]), '');
    covered(doc);
    const res = ok(await place(saveDoc(doc, 'tertutup-2.pdf'), 'tertutup-hasil.pdf'));
    assert.deepEqual([res.qr.checked, res.qr.unreadable], [2, [1]]);
    assert.match(res.warnings[0], /halaman 2 tidak terbaca setelah disimpan\. Perbesar/);
    // Kode yang terpotong tepi halaman tidak boleh sekaligus disuruh diperbesar dan dikecilkan.
    const cut = ok(await place(blank('potong.pdf'), 'potong-hasil.pdf', { sizeMm: 300 }));
    assert.match(notesOf(cut), /tidak terbaca setelah disimpan\. \| .*terpotong\. Kecilkan/);
    assert.doesNotMatch(notesOf(cut), /Perbesar/);
  });

  await test('Sejak filenya tertulis, kemajuannya ditandai supaya tidak lagi ditawarkan untuk dibatalkan', async () => {
    const steps = [];
    const outputPath = p('tahap-hasil.pdf');
    ok(await stamp.applyQrCode({ filePath: blank('tahap.pdf', [{}, {}]), outputPath, text: SHORT }, (progress) => steps.push([Boolean(progress.saved), fs.existsSync(outputPath)])));
    assert.deepEqual(steps, [[false, false], [false, false], [true, true], [true, true], [true, true]]);
  });

  await test('Dokumen berpassword tetap terkunci, dan kodenya tetap diperiksa ulang', async () => {
    const doc = core.openAuthenticatedPdf(mupdf, blank('kunci.pdf'), '');
    fs.writeFileSync(p('kunci-2.pdf'), Buffer.from(doc.saveToBuffer('encrypt=aes-256,user-password=buka,owner-password=pemilik').asUint8Array()));
    doc.destroy();
    const res = ok(await place(p('kunci-2.pdf'), 'kunci-hasil.pdf', { password: 'buka' }));
    assert.deepEqual([res.qr.checked, res.qr.unreadable], [1, []]);
    assert.throws(() => core.openAuthenticatedPdf(mupdf, res.outputPath, ''));
  });

  await test('Pratinjau sama dengan hasilnya tanpa menulis file, dan kodenya bisa dicabut lagi', async () => {
    const file = blank('cabut.pdf', [{}, {}]);
    const preview = ok(await stamp.applyQrCode({ filePath: file, text: SHORT, previewOnly: true, previewPageIndex: 1, previewMaxEdge: 900 }));
    assert.equal(preview.previewPageIndex, 1);
    assert.match(preview.previewDataUrl, /^data:image\/png/);
    assert.equal(preview.qr.sizeMm, 25);
    assert.ok(ok(await stamp.applyQrCode({ filePath: file, text: '', previewOnly: true, previewPageIndex: 0 })).previewDataUrl, 'isian kosong tetap menampilkan halamannya');
    const made = ok(await place(file, 'cabut-1.pdf'));
    const { stamps } = ok(await stamp.listStamps({ filePath: made.outputPath }));
    assert.deepEqual(stamps.map((s) => [s.kind, s.label, s.pages]), [['qrCode', SHORT, [0, 1]]]);
    const removed = ok(await stamp.removeStamps({ filePath: made.outputPath, outputPath: p('cabut-2.pdf') }));
    assert.equal(removed.removedCount, 2);
    assert.deepEqual(textsOf(await read(removed.outputPath)), []);
  });

  await test('Isi kode tidak pernah masuk ke log, termasuk saat pembacaannya gagal', async () => {
    const { setReportSink } = require('../src/main/error-report');
    const lines = [];
    setReportSink((source, text) => lines.push(`${source} ${text}`));
    try {
      const failed = await qr.decodeCodes({ data: new Uint8ClampedArray(4), width: 'rahasia-123', height: -5 });
      assert.equal(typeof failed.ok, 'boolean');
      await place(blank('log.pdf'), 'log-hasil.pdf', { text: `rahasia-123 ${'x'.repeat(3000)}` });
    } finally {
      setReportSink(null);
    }
    assert.doesNotMatch(lines.join('\n'), /rahasia/);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  console.log(`\n${passed}/${total} pengujian kode QR lolos.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

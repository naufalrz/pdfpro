// Merapikan hasil pindai: kertas menjadi putih tanpa tinta yang hilang, halaman lurus bersama teks tersembunyi dan tautannya,
// tepi gelap bersih, dan halaman kosong ditemukan tanpa salah menuduh halaman yang berisi.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const engine = require('../src/main/pdf-scan-engine');
const pixels = require('../src/main/scan-pixels');
const ocr = require('../src/main/pdf-ocr-engine');
const { A4, LINES, SPOTS, drawSheet, letterItems, photograph, photoPixels, scanSheet, writeSheets } = require('./dirty-scan');

const DPI = 150;

async function runTests() {
  const mupdf = await core.getMuPDF();
  const { ColorSpace, Matrix } = mupdf;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-scan-test-'));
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
  const must = (res) => {
    assert.equal(res.ok, true, res.error);
    return res;
  };

  const letter = (options = {}, items = letterItems()) => scanSheet(mupdf, items, { dpi: DPI, ...options });
  const write = (name, list, options) => writeSheets(mupdf, p(name), list, options);
  const tidy = async (file, options = {}) => must(await engine.tidyScan({ filePath: file, outputPath: file.replace(/\.pdf$/, `-rapi${Math.random().toString(36).slice(2, 7)}.pdf`), ...options }));
  const using = (file, fn, password = '') => {
    const doc = core.openAuthenticatedPdf(mupdf, file, password);
    try {
      return fn(doc);
    } finally {
      doc.destroy();
    }
  };
  /** Gambar halaman seperti tampil di layar, 2 piksel per titik. */
  const look = (file, index = 0, scale = 2, password = '') =>
    using(file, (doc) => {
      const px = doc.loadPage(index).toPixmap(Matrix.scale(scale, scale), ColorSpace.DeviceRGB, false, true);
      const shown = { data: Buffer.from(px.getPixels()), width: px.getWidth(), height: px.getHeight(), scale };
      core.destroyQuietly(px);
      return shown;
    }, password);
  const imageOf = (file, index = 0) =>
    using(file, (doc) => {
      const ref = doc.findPage(index).get('Resources', 'XObject', 'Im0');
      const raw = ref.readRawStream();
      return { size: raw.getLength(), sha: crypto.createHash('sha1').update(raw.asUint8Array()).digest('hex'), bpc: ref.get('BitsPerComponent').asNumber(), space: String(ref.get('ColorSpace').resolve()), filter: String(ref.get('Filter')) };
    });
  const contentsOf = (file, index = 0) => using(file, (doc) => String(doc.findPage(index).get('Contents').resolve()));

  /** Terang kertas, terang tinta, dan warna tintanya di dalam sebuah kotak [x, y, w, h]. */
  function measure({ data, width, scale }, [x, y, w, h]) {
    const px = [];
    for (let v = Math.round(y * scale); v < (y + h) * scale; v++)
      for (let u = Math.round(x * scale); u < (x + w) * scale; u++) {
        const at = (v * width + u) * 3;
        px.push([0.3 * data[at] + 0.59 * data[at + 1] + 0.11 * data[at + 2], data[at], data[at + 1], data[at + 2]]);
      }
    px.sort((a, b) => a[0] - b[0]);
    const mean = (from, to) => [0, 1, 2, 3].map((k) => px.slice(from, to).reduce((sum, v) => sum + v[k], 0) / Math.max(1, to - from));
    const ink = mean(0, Math.ceil(px.length * 0.01));
    const paper = mean(Math.floor(px.length * 0.7), Math.floor(px.length * 0.9));
    return { ink: ink[0], paper: paper[0], color: ink.slice(1), field: paper.slice(1), contrast: paper[0] - ink[0], area: mean(0, px.length).slice(1) };
  }

  // ------------------------------------------------------------------
  // Memutihkan
  // ------------------------------------------------------------------
  await test('Kertas kuning, kelabu, dan berbayang menjadi putih; tulisan, pensil, cap, stabilo, dan tanda tangan tidak memudar', async () => {
    const papers = {
      kuning: { paper: [236, 224, 188] },
      kelabu: { paper: [205, 205, 208] },
      sisi: { paper: [236, 232, 222], shade: (u, v) => 1 - 0.45 * u - 0.1 * v },
      sudut: { paper: [240, 238, 232], shade: (u, v) => 1 - 0.55 * Math.max(0, 1 - Math.hypot(u, v) / 0.9) },
    };
    const names = Object.keys(papers);
    const file = write('kotor.pdf', names.map((name) => ({ sheet: letter(papers[name]) })));
    const res = await tidy(file);
    assert.deepEqual(res.cleaned, [0, 1, 2, 3]);
    assert.deepEqual(res.straightened, [], 'yang sudah lurus tidak ikut diputar');
    for (const [i, name] of names.entries()) {
      const [before, after] = [look(file, i), look(res.outputPath, i)];
      for (const [spot, box] of Object.entries(SPOTS)) {
        if (spot === 'foto') continue;
        const [a, b] = [measure(before, box), measure(after, box)];
        assert.ok(b.contrast >= a.contrast, `${name}, ${spot}: beda tinta dan kertas ${a.contrast.toFixed(0)} menjadi ${b.contrast.toFixed(0)}`);
        if (spot !== 'stabilo') assert.ok(b.paper >= 251, `${name}, ${spot}: kertasnya ${b.paper.toFixed(0)}`);
      }
      const color = (spot) => measure(after, SPOTS[spot]);
      assert.ok(color('cap').color[0] - color('cap').color[2] > 60, `${name}: cap tetap merah`);
      assert.ok(color('paraf').color[2] - color('paraf').color[0] > 60, `${name}: tanda tangan tetap biru`);
      const [r, g, b] = color('stabilo').field;
      assert.ok(r > 235 && g > 225 && b < 130, `${name}: stabilo tetap kuning (${[r, g, b].map(Math.round)})`);
      for (const empty of [[60, 640, 400, 100], [250, 520, 100, 60], [5, 5, 60, 60], [530, 770, 60, 60]]) assert.ok(measure(after, empty).ink >= 250, `${name}: kertas kosongnya bersih`);
    }
    assert.ok(res.outputSize < res.originalSize, `${res.originalSize} menjadi ${res.outputSize}`);
  });

  await test('Makin kuat, makin banyak yang menjadi putih; yang ringan pun tidak menyisakan bayangan', async () => {
    const file = write('kuat.pdf', [{ sheet: letter({ paper: [228, 226, 218], back: letterItems(), through: 0.1, noise: 5 }) }]);
    const ghosts = {};
    for (const whiten of ['light', 'normal', 'strong']) {
      const after = look((await tidy(file, { whiten })).outputPath);
      ghosts[whiten] = 255 - measure(after, [120, 640, 300, 100]).area[1] + 255 - measure(after, [400, 420, 120, 40]).ink;
      assert.ok(measure(after, SPOTS.pensil).contrast > 45, `${whiten}: pensil tetap terbaca`);
    }
    assert.ok(ghosts.strong < ghosts.light && ghosts.normal <= ghosts.light, JSON.stringify(ghosts));
  });

  await test('Formulir berwarna: tulisan pensil di kotak isian putihnya tidak memudar dan tidak berubah warna', async () => {
    const form = [
      { ops: 'q 0.98 0.86 0.88 rg 40 60 515 720 re f Q q 1 g 200 600 300 22 re f 200 560 300 22 re f Q' },
      { text: 'FORMULIR PENDAFTARAN', x: 180, y: 110, size: 18, bold: true, color: '#b02040' },
      { text: 'Jl. Melati 5 Bandung', x: 210, y: 276, size: 13, family: 'Arial', color: '#8a8a8a' },
    ];
    const file = write('formulir.pdf', [{ sheet: letter({ paper: [246, 244, 240] }, form), quality: 90 }]);
    const [before, after] = [file, (await tidy(file)).outputPath].map((f) => measure(look(f), [205, 264, 200, 14]));
    assert.ok(after.contrast >= before.contrast - 1, `beda tinta dan kertas ${before.contrast.toFixed(0)} menjadi ${after.contrast.toFixed(0)}`);
    assert.ok(Math.max(...after.color) - Math.min(...after.color) < 12, `pensilnya tetap kelabu (${after.color.map(Math.round)})`);
  });

  await test('Foto di dalam lembar tidak berubah, dan halaman yang seluruhnya foto dibiarkan', async () => {
    const photo = photoPixels(mupdf, 900, 640);
    const whole = { data: Buffer.from(photo.getPixels()), width: 900, height: 640, n: 3 };
    core.destroyQuietly(photo);
    const file = write('foto.pdf', [{ sheet: letter({ paper: [226, 224, 216], shade: (u) => 1 - 0.2 * u }, letterItems({ photo: true })), as: 'flate' }, { sheet: whole, size: [595, 423] }]);
    const res = await tidy(file);
    assert.deepEqual(res.cleaned, [0]);
    assert.deepEqual(res.left.photo, [1]);
    assert.deepEqual(res.warnings, [], 'foto yang dibiarkan itu wajar, bukan peringatan');
    const alone = await engine.tidyScan({ filePath: file, pageRange: '2' });
    assert.match(alone.error, /Halaman 2 berupa foto, jadi warnanya tidak diubah\./);
    assert.equal(imageOf(res.outputPath, 1).sha, imageOf(file, 1).sha);
    const [a, b] = [measure(look(file), SPOTS.foto), measure(look(res.outputPath), SPOTS.foto)];
    a.area.forEach((v, k) => assert.ok(Math.abs(v - b.area[k]) < 1.5, `warna foto ${a.area.map(Math.round)} menjadi ${b.area.map(Math.round)}`));
    assert.ok(measure(look(res.outputPath), [560, 580, 30, 150]).ink > 248, 'tidak ada bingkai kelabu di sekeliling fotonya');
  });

  await test('Hitam-putih tetap 1 bit, abu-abu tetap abu-abu, dan ukurannya tidak membengkak', async () => {
    const edges = { left: 14, top: 8 };
    const file = write('jenis.pdf', [
      { sheet: letter({ edges }), as: 'bit' },
      { sheet: letter({ gray: true, paper: [214, 214, 214] }) },
      { sheet: letter({ gray: true, paper: [214, 214, 214], noise: 6 }), quality: 35 },
      { sheet: letter({ gray: true }), as: 'bit' },
    ]);
    const res = await tidy(file);
    assert.deepEqual(res.cleaned, [0, 1, 2], 'halaman hitam-putih yang bersih tidak disandikan ulang');
    for (const i of [0, 1, 2]) {
      const [before, after] = [imageOf(file, i), imageOf(res.outputPath, i)];
      assert.deepEqual([after.bpc, after.space], [before.bpc, before.space], `halaman ${i + 1}`);
      assert.ok(after.size <= before.size, `halaman ${i + 1}: ${before.size} menjadi ${after.size} byte`);
    }
    const bits = look(res.outputPath, 0);
    assert.ok(measure(bits, [1, 100, 14, 600]).ink > 250, 'tepi hitamnya hilang');
    assert.ok(measure(bits, SPOTS.tulisan).contrast > 200);
  });

  // ------------------------------------------------------------------
  // Meluruskan
  // ------------------------------------------------------------------
  /** Teks tersembunyi yang tepat di atas tulisan miring di gambarnya, seperti buatan program OCR. */
  const hiddenText = (tilt) => {
    const r = (-tilt * Math.PI) / 180;
    const [c, s] = [Math.cos(r), Math.sin(r)];
    const words = LINES.map((text, i) => {
      const [x, y] = [60 - A4[0] / 2, A4[1] / 2 - (130 + i * 20)];
      return `${c} ${s} ${-s} ${c} ${A4[0] / 2 + x * c - y * s} ${A4[1] / 2 + x * s + y * c} Tm (${text}) Tj`;
    });
    return `BT 3 Tr /F1 11 Tf ${words.join(' ')} ET\n`;
  };
  const turned = (tilt, [x, y]) => {
    const r = (tilt * Math.PI) / 180;
    const [u, v] = [x - A4[0] / 2, y - A4[1] / 2];
    return [A4[0] / 2 + u * Math.cos(r) - v * Math.sin(r), A4[1] / 2 + u * Math.sin(r) + v * Math.cos(r)];
  };
  const wordAt = (file, word, index = 0) =>
    using(file, (doc) => {
      const [q] = doc.loadPage(index).search(word)[0];
      return { slope: q[3] - q[1], x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4, box: [Math.min(q[0], q[4]), Math.min(q[1], q[3]), Math.max(q[2], q[6]), Math.max(q[5], q[7])] };
    });

  await test('Halaman miring diluruskan bersama teks tersembunyi, tautan, komentar, dan kolom formulirnya', async () => {
    for (const tilt of [2.4, -3.2]) {
      const file = write(`miring${tilt}.pdf`, [
        {
          sheet: letter({ tilt, paper: [232, 230, 222] }),
          extra: hiddenText(tilt),
          after(pageObj, doc) {
            const page = doc.loadPage(0);
            const mark = page.createAnnotation('Highlight');
            const corners = [[218, 140], [318, 140], [218, 152], [318, 152]].map((c) => turned(tilt, c)); // baris kedua
            mark.setQuadPoints([corners.flat()]);
            mark.setColor([0, 1, 0]);
            mark.update();
            const [x, y] = turned(tilt, [430, 376]);
            page.createLink([x - 100, y - 8, x + 100, y + 8], 'https://contoh.id/');
            const [fx, fy] = turned(tilt, [460, 535]);
            const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: '(Paraf)', Rect: [fx - 60, A4[1] - fy - 45, fx + 60, A4[1] - fy + 45], F: 4 });
            pageObj.get('Annots').push(field);
            const fields = doc.newArray();
            fields.push(field);
            core.getCatalog(doc).put('AcroForm', doc.addObject({ Fields: fields }));
          },
        },
      ]);
      assert.ok(Math.abs(wordAt(file, 'asisten').slope) > 1, 'sebelumnya teksnya memang miring');
      const res = await tidy(file);
      assert.deepEqual([res.straightened, res.cleaned], [[0], [0]]);
      const after = look(res.outputPath);
      for (const word of ['asisten', 'pihak', 'termasuk']) {
        const at = wordAt(res.outputPath, word);
        assert.ok(Math.abs(at.slope) < 0.15, `"${word}" mendatar (${at.slope.toFixed(2)})`);
        const [x0, y0, x1, y1] = at.box;
        assert.ok(measure(after, [x0, y0, x1 - x0, y1 - y0]).contrast > 100, `ada tinta tepat di bawah "${word}"`);
      }
      // Baris pertama di gambar aslinya duduk di y = 130 titik.
      const first = wordAt(res.outputPath, 'kontrak');
      assert.ok(Math.abs(first.y - 127) < 2.5, `baris pertama kembali ke tempatnya (${first.y.toFixed(1)})`);
      using(res.outputPath, (doc) => {
        const page = doc.loadPage(0);
        assert.deepEqual(page.getBounds(), [0, 0, ...A4], 'ukuran kertasnya tetap');
        const [link] = page.getLinks();
        const [x0, y0, x1, y1] = link.getBounds();
        assert.ok(Math.abs((x0 + x1) / 2 - 430) < 1.5 && Math.abs((y0 + y1) / 2 - 376) < 1.5 && Math.abs(x1 - x0 - 200) < 0.1, `tautan di ${link.getBounds().map(Math.round)}`);
        const [q] = page.getAnnotations()[0].getQuadPoints();
        assert.ok(Math.abs(q[1] - q[3]) < 0.5 && Math.abs(q[0] - 218) < 1.5 && Math.abs(q[1] - 140) < 1.5, `stabilo di ${q.map(Math.round)}`);
        const [f0, g0, f1, g1] = page.getWidgets()[0].getBounds();
        assert.ok(Math.abs((f0 + f1) / 2 - 460) < 1.5 && Math.abs((g0 + g1) / 2 - 535) < 1.5 && Math.abs(f1 - f0 - 120) < 0.1);
      });
      // Tampilan stabilonya ikut berputar, bukan direntangkan: hijau di tengah kotaknya, tidak di atas atau bawahnya.
      const green = (x, y) => measure(after, [x, y, 6, 2]).field;
      assert.ok(green(300, 145)[0] < 120 && green(300, 145)[1] > 200, `hijau di dalam (${green(300, 145).map(Math.round)})`);
      assert.ok(green(300, 134)[0] > 200 && green(300, 157)[0] > 200, 'tidak hijau di luar');
    }
  });

  const tiltOf = (file, index = 0) => using(file, (doc) => ocr.estimateSkew(ocr.renderGray(mupdf, doc.loadPage(index), { area: [0, 0, ...A4], scale: 1.5 })));

  await test('Lembar yang bertempel foto juga diluruskan menurut tulisannya', async () => {
    const withPhoto = (options) => ({ sheet: letter({ paper: [236, 226, 200], shade: (u) => 0.75 + 0.25 * u, ...options }, letterItems({ photo: true })) });
    const file = write('berfoto.pdf', [withPhoto({ tilt: 2, edges: { left: 10, top: 6 } }), withPhoto({ tilt: -3 }), withPhoto({})]);
    const res = await tidy(file);
    assert.deepEqual([res.cleaned, res.straightened], [[0, 1, 2], [0, 1]]);
    for (const i of [0, 1]) {
      const rest = using(res.outputPath, (doc) => ocr.estimateSkew(ocr.renderGray(mupdf, doc.loadPage(i), { area: [40, 80, 560, 420], scale: 1.5 })));
      assert.ok(Math.abs(rest) < 0.2, `halaman ${i + 1} masih miring ${rest}`);
    }
  });

  await test('Halaman dengan /Rotate dan pindaian yang terpotong menjadi beberapa jalur juga lurus dan bersih', async () => {
    const sheet = letter({ tilt: 2, paper: [226, 224, 216], edges: { left: 10 } });
    const third = Math.floor(sheet.height / 3);
    const strips = [0, 1, 2].map((i) => {
      const from = i * third;
      const height = i === 2 ? sheet.height - from : third;
      return { data: sheet.data.subarray(from * sheet.width * 3, (from + height) * sheet.width * 3), width: sheet.width, height, n: 3 };
    });
    const { addScanImage } = require('./dirty-scan');
    const file = write('susunan.pdf', [
      { sheet, after: (page) => page.put('Rotate', 90) },
      {
        after(page, doc) {
          const images = doc.newDictionary();
          let ops = '';
          let top = 0;
          strips.forEach((strip, i) => {
            images.put(`Im${i}`, addScanImage(mupdf, doc, strip));
            const h = (strip.height * A4[1]) / sheet.height;
            top += h;
            ops += `q ${A4[0]} 0 0 ${h} 0 ${A4[1] - top} cm /Im${i} Do Q\n`;
          });
          page.get('Resources').put('XObject', images);
          page.put('Contents', doc.addStream(ops, {}));
        },
      },
    ]);
    const res = await tidy(file);
    assert.deepEqual([res.cleaned, res.straightened], [[0, 1], [0, 1]]);
    assert.ok(Math.abs(tiltOf(res.outputPath, 1)) < 0.2);
    const lying = using(res.outputPath, (doc) => {
      doc.findPage(0).put('Rotate', 0); // dibaca tegak supaya kemiringannya bisa diukur
      const back = p('ditegakkan.pdf');
      fs.writeFileSync(back, Buffer.from(doc.saveToBuffer('').asUint8Array()));
      return back;
    });
    assert.ok(Math.abs(tiltOf(lying)) < 0.2, 'halaman yang diputar 90 derajat juga lurus');
    const joined = look(res.outputPath, 1);
    for (const spot of ['tulisan', 'pensil', 'paraf']) assert.ok(measure(joined, SPOTS[spot]).paper >= 251 && measure(joined, SPOTS[spot]).contrast > 45, spot);
    assert.ok(measure(joined, [1, 60, 12, 600]).ink > 245, 'tepi hitamnya hilang di ketiga jalur');

    const upright = write('rebah.pdf', [{ sheet: scanSheet(mupdf, letterItems(), { dpi: DPI, tilt: 2, paper: [226, 224, 216] }), after: (page) => page.put('Rotate', 180) }]);
    const flipped = await tidy(upright);
    assert.deepEqual(flipped.straightened, [0], 'halaman terbalik tetap bisa diluruskan');
    assert.ok(Math.abs(tiltOf(flipped.outputPath)) < 0.2, `sisa kemiringan ${tiltOf(flipped.outputPath)}`);
  });

  await test('Yang sudah lurus atau tidak pasti kemiringannya tidak diputar', async () => {
    const scribble = [
      { ops: 'q 0.1 G 2 w 100 700 m 500 640 l S 120 300 m 480 420 l S 300 200 m 200 600 l S 90 500 m 300 480 l S Q' },
      { text: 'coretan', x: 120, y: 700, size: 20 },
    ];
    // Foto kertas dari samping: baris atas miring ke satu arah, baris bawah ke arah lain.
    const fan = LINES.map((text, i) => {
      const r = ((i - 2) * 2.2 * Math.PI) / 180;
      return { ops: `q 0.1 g ${Math.cos(r)} ${Math.sin(r)} ${-Math.sin(r)} ${Math.cos(r)} 60 ${700 - i * 110} cm 0 0 460 3 re f 0 -14 420 3 re f 0 -28 440 3 re f Q` };
    });
    const file = write('lurus.pdf', [{ sheet: letter({ tilt: 0.12 }) }, { sheet: letter({}, scribble) }, { sheet: letter({}, fan) }, { sheet: letter({ tilt: 12 }) }]);
    const res = await engine.tidyScan({ filePath: file, outputPath: p('lurus-rapi.pdf'), whiten: null, edges: false });
    assert.equal(res.code, 'NOTHING_TO_TIDY', JSON.stringify(res));
    assert.equal(res.error, 'Tidak ada yang perlu dirapikan. Dengan pilihan ini tidak ada halaman yang berubah.', 'tidak mengaku kertasnya putih selagi pemutihannya dimatikan');
    assert.ok(!fs.existsSync(p('lurus-rapi.pdf')));
  });

  await test('Halaman tidak diluruskan bila isinya akan keluar dari kertas', async () => {
    // Selembar koran yang lebih besar dari kaca pemindainya: tulisan miring memenuhi gambar sampai ke sudut-sudutnya.
    const rows = Array.from({ length: 48 }, (_, i) => ({ text: `${LINES[i % 5]} ${LINES[(i + 1) % 5]}`, x: 3, y: 14 + i * 24.8, size: 11.4 }));
    const wide = letter({ tilt: 4, size: [760, 1180] }, rows);
    const cut = { width: 1000, height: 1500, n: 3, data: Buffer.concat(Array.from({ length: 1500 }, (_, y) => wide.data.subarray(((y + 400) * wide.width + 150) * 3, ((y + 400) * wide.width + 1150) * 3))) };
    const file = write('penuh.pdf', [{ sheet: cut, size: [480, 720] }]);
    assert.ok(Math.abs(using(file, (doc) => ocr.estimateSkew(ocr.renderGray(mupdf, doc.loadPage(0), { area: [0, 0, 480, 720], scale: 1.5 }))) - 4) < 0.3, 'miringnya sendiri terbaca jelas');
    const res = await engine.tidyScan({ filePath: file, whiten: null, edges: false });
    assert.equal(res.code, 'NOTHING_TO_TIDY', JSON.stringify(res));
    assert.match(res.error, /Halaman 1 tetap miring, karena isi di pojoknya akan terpotong/);

    // Catatan pensil di pojok kertas yang miring: terlalu pucat untuk dianggap tulisan gelap, tetapi tetap tidak boleh keluar.
    const noted = (color) => {
      const page = letter({ tilt: 4, paper: [238, 236, 230] });
      const note = drawSheet(mupdf, [{ text: 'cek 12', x: 6, y: 20, size: 14, family: 'Arial', color }, { text: 'ok 7', x: 555, y: 835, size: 14, family: 'Arial', color }], { dpi: DPI });
      for (let i = 0; i < page.data.length; i++) page.data[i] = (page.data[i] * note.data[i]) / 255;
      return { sheet: page };
    };
    const corner = write('pojok.pdf', [noted('#c8c8c8'), noted('#ffffff')]);
    const some = await tidy(corner);
    assert.deepEqual([some.cleaned, some.straightened, some.left.tight], [[0, 1], [1], [0]]);
    assert.match(some.warnings.join(), /^Halaman 1 tetap miring/);
    assert.ok(measure(look(some.outputPath), [6, 8, 40, 14]).contrast > 35, 'catatan di pojoknya masih ada');
  });

  await test('Pindaian miring yang sudah diberi kode QR: kertasnya diputihkan, kodenya tetap terbaca, dan kenapa tetap miring dijelaskan', async () => {
    const { readCodes } = require('../src/main/qr-codes');
    const { applyQrCode } = require('../src/main/pdf-stamp-engine');
    const plain = write('sebelum-qr.pdf', [{ sheet: letter({ tilt: 2.4, paper: [232, 230, 222] }) }]);
    const file = must(await applyQrCode({ filePath: plain, outputPath: p('miring-qr.pdf'), text: 'https://contoh.id/a', caption: 'Pindai untuk memeriksa', position: 'bottom-right' })).outputPath;
    const res = await tidy(file);
    assert.deepEqual([res.cleaned, res.straightened, res.left.printed], [[0], [], [0]]);
    assert.match(res.warnings.join(), /^Halaman 1 tetap miring, karena nomor, kode, atau tulisan yang ditambahkan/);
    const { data, width, height } = look(res.outputPath, 0, 3);
    const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let i = 0; i < width * height; i++) rgba.set(data.subarray(i * 3, i * 3 + 3), i * 4);
    assert.deepEqual((await readCodes({ data: rgba, width, height })).map((c) => c.text), ['https://contoh.id/a']);
  });

  // ------------------------------------------------------------------
  // Sudut kertas
  // ------------------------------------------------------------------
  await test('Kertas yang difoto dari samping: sudutnya diusulkan tepat, lalu ditegakkan menjadi A4 yang lurus dan bersih', async () => {
    const paper = letter({ paper: [236, 228, 206], shade: (u, v) => 1 - 0.25 * u - 0.1 * v });
    const views = [{ yaw: 24, pitch: 14 }, { yaw: -18, pitch: 22, lens: 0.85 }];
    const shots = views.map((view) => photograph(paper, view));
    const size = [450, 600];
    const file = write('foto-miring.pdf', [...shots.map(({ photo }) => ({ sheet: photo, size })), { sheet: letter() }]);
    const chosen = [];
    const suggested = [];
    for (const [pageIndex, { points: real }] of shots.entries()) {
      const { points } = must(await engine.findPaperCorners({ filePath: file, pageIndex }));
      const off = Math.max(...points.map(([x, y], i) => Math.hypot((x - real[i][0]) * size[0], (y - real[i][1]) * size[1])));
      suggested.push({ pageIndex, points });
      assert.ok(off < 2.5, `usulan halaman ${pageIndex + 1} meleset ${off.toFixed(1)} titik`);
      chosen.push({ pageIndex, points: real });
    }
    assert.equal(must(await engine.findPaperCorners({ filePath: file, pageIndex: 2 })).points, null, 'kertas yang memenuhi gambar tidak perlu diusulkan');

    const res = await tidy(file, { corners: chosen });
    assert.deepEqual([res.flattened, res.cleaned.slice(0, 2)], [[0, 1], [0, 1]]);
    assert.ok(res.outputSize < res.originalSize);
    for (const i of [0, 1]) {
      assert.deepEqual(using(res.outputPath, (doc) => doc.loadPage(i).getBounds()).map(Math.round), [0, 0, ...A4], `halaman ${i + 1} berukuran A4`);
      assert.ok(Math.abs(tiltOf(res.outputPath, i)) < 0.2);
      const after = look(res.outputPath, i);
      // Setiap macam tinta kembali ke tempatnya di kertas, jadi perbandingannya memang benar.
      for (const spot of ['tulisan', 'cap', 'paraf', 'pensil']) assert.ok(measure(after, SPOTS[spot]).contrast > 45 && measure(after, SPOTS[spot]).paper >= 251, `halaman ${i + 1}, ${spot}: ${JSON.stringify(measure(after, SPOTS[spot]))}`);
      for (const empty of [[60, 640, 400, 100], [250, 520, 100, 60], [8, 8, 60, 60], [525, 770, 60, 60]]) assert.ok(measure(after, empty).ink >= 245, `halaman ${i + 1}: bagian kosongnya bersih di ${empty}`);
    }
    assert.equal(using(res.outputPath, (doc) => Math.round(doc.loadPage(2).getBounds()[2])), 595, 'halaman lain tidak berubah');

    // Titik yang dipasang sedikit di luar kertasnya tidak menyisakan mejanya sebagai garis cokelat di tepi halaman.
    const loose = chosen.map(({ pageIndex, points }) => ({ pageIndex, points: points.map(([x, y], i) => [x + (i % 3 ? 0.006 : -0.006), y + (i > 1 ? 0.006 : -0.006)]) }));
    for (const [name, list] of Object.entries({ usulan: suggested, longgar: loose })) {
      const { outputPath } = await tidy(file, { corners: list });
      for (const i of [0, 1]) {
        const after = look(outputPath, i);
        for (const side of [[0.5, 40, 5, 760], [589, 40, 5, 760], [40, 0.5, 510, 5], [40, 836, 510, 5]]) assert.ok(measure(after, side).ink >= 235, `${name}, halaman ${i + 1}: sisa meja di ${side} (${measure(after, side).ink.toFixed(0)})`);
        for (const spot of ['tulisan', 'cap', 'paraf', 'pensil']) assert.ok(measure(after, SPOTS[spot]).contrast > 45, `${name}, ${spot}`);
      }
    }

    const shown = must(await engine.tidyScan({ filePath: file, corners: chosen.slice(0, 1), previewOnly: true, previewPageIndex: 0, previewMaxEdge: 700 }));
    assert.deepEqual([shown.touched, Math.round(shown.width), Math.round(shown.height)], [true, ...A4]);
  });

  await test('Sudut saja: halaman lain dan warnanya tidak berubah; yang tidak bisa ditarik dijelaskan', async () => {
    const { photo, points } = photograph(letter({ gray: false }), { yaw: 20, width: 900, height: 1200 });
    const bits = Buffer.from(photo.data);
    const file = write('sudut.pdf', [
      { sheet: photo, size: [450, 600] },
      { sheet: { ...photo, data: bits }, as: 'bit', size: [450, 600] },
      { sheet: letter({ paper: [230, 220, 190] }), extra: hiddenText(0) },
    ]);
    const only = { whiten: null, straighten: false, edges: false };
    const res = await tidy(file, { ...only, corners: [{ pageIndex: 1, points }] });
    assert.deepEqual([res.flattened, res.cleaned, res.straightened], [[1], [], []]);
    assert.deepEqual([imageOf(res.outputPath, 1).bpc, imageOf(res.outputPath, 0).sha], [1, imageOf(file, 0).sha], 'hitam-putih tetap 1 bit, dan halaman lain tetap sama');
    assert.ok(measure(look(res.outputPath, 1), SPOTS.tulisan).contrast > 150);

    const refused = await engine.tidyScan({ filePath: file, ...only, corners: [{ pageIndex: 2, points }] });
    assert.equal(refused.code, 'NOTHING_TO_TIDY');
    assert.match(refused.error, /Halaman 3 sudah berisi teks hasil OCR, tautan, atau komentar/);
    assert.match((await engine.findPaperCorners({ filePath: file, pageIndex: 2 })).error, /Halaman 3 sudah berisi teks/);
    const [a, b, c, d] = points;
    for (const wrong of [[a, c, b, d], [a, b, c], [a, a, c, d], [[-0.2, 0], b, c, d], 'salah']) assert.match((await engine.tidyScan({ filePath: file, corners: [{ pageIndex: 0, points: wrong }] })).error, /^Sudut kertas di halaman 1 /);
  });

  // ------------------------------------------------------------------
  // Tepi
  // ------------------------------------------------------------------
  await test('Tepi hitam hilang tanpa isi di dekatnya ikut terhapus; ukuran kertas hanya berubah bila diminta', async () => {
    const near = [...letterItems(), { text: 'Hal. 12', x: 24, y: 30, size: 11 }, { ops: 'q 0.8 0.1 0.1 rg 560 400 30 200 re f Q' }];
    const file = write('tepi.pdf', [{ sheet: letter({ edges: { left: 16, top: 11, bottom: (t) => 4 + 14 * t }, paper: [238, 236, 230] }, near) }]);
    const res = await tidy(file, { straighten: false });
    const [before, after] = [look(file), look(res.outputPath)];
    assert.ok(measure(before, [1, 60, 13, 700]).paper < 60);
    for (const band of [[0, 0, 595, 9], [0, 60, 14, 700], [300, 832, 290, 9]]) assert.ok(measure(after, band).ink > 240, `tepi ${band}`);
    assert.ok(measure(after, [24, 20, 40, 12]).contrast > 140, 'nomor halaman di sebelah tepinya tetap ada');
    const [r, g, b] = measure(after, [565, 260, 25, 150]).field;
    assert.ok(r > 170 && g < 80 && b < 80, 'pita berwarna di tepi bukan tepi pemindai');
    using(res.outputPath, (doc) => assert.deepEqual(doc.loadPage(0).getBounds(), [0, 0, ...A4]));

    const kept = await tidy(file, { whiten: null, straighten: false });
    const raw = look(kept.outputPath);
    assert.ok(measure(raw, [0, 60, 14, 700]).ink > 205, 'tanpa pemutihan, tepinya diisi warna kertas');
    assert.ok(Math.abs(measure(raw, [250, 520, 100, 60]).paper - measure(before, [250, 520, 100, 60]).paper) < 3, 'kertasnya sendiri tidak diputihkan');

    const cut = await tidy(file, { trim: true, straighten: false });
    assert.deepEqual(cut.trimmed, [0]);
    using(cut.outputPath, (doc) => {
      const [, , w, h] = doc.loadPage(0).getBounds();
      assert.ok(Math.abs(w - 578.5) < 2.5 && h > 820 && h < 829, `${w} x ${h}`);
    });
  });

  await test('Kop dan bilah hitam yang dicetak sampai ke tepi kertas bukan tepi pemindai: tulisan putihnya tetap ada', async () => {
    const white = (text, x, y, size) => ({ text, x, y, size, bold: true, family: 'Arial', color: '#ffffff' });
    const body = LINES.map((text, i) => ({ text, x: 90, y: 200 + i * 22 }));
    const kop = [{ ops: 'q 0.08 g 0 762 595 80 re f Q' }, white('PT MAJU BERSAMA SENTOSA', 120, 50, 26), ...body];
    const side = [{ ops: 'q 0.12 g 0 0 50 842 re f Q' }, white('BAB', 8, 300, 16), white('12', 12, 330, 24), ...body];
    const file = write('kop.pdf', [{ sheet: letter({ paper: [238, 236, 230] }, kop) }, { sheet: letter({ paper: [238, 236, 230] }, side) }, { sheet: letter({ gray: true }, kop), as: 'bit' }, { sheet: letter({ paper: [238, 236, 230], edges: { left: 20, top: 14 } }, body) }]);
    const res = await tidy(file);
    assert.deepEqual(res.cleaned, [0, 1, 3], 'kop hitam di lembar hitam-putih juga dibiarkan');
    for (const [page, dark, letters] of [[0, [20, 5, 555, 15], [120, 30, 420, 22]], [1, [5, 400, 40, 300], [8, 285, 34, 48]], [2, [20, 5, 555, 15], [120, 30, 420, 22]]]) {
      const after = look(res.outputPath, page);
      assert.ok(measure(after, dark).area[1] < 60, `halaman ${page + 1}: bidang hitamnya utuh`);
      const { area } = measure(after, letters);
      assert.ok(area[1] > 60 && area[1] < 190, `halaman ${page + 1}: tulisan putih di atas hitam (${area[1].toFixed(0)})`);
    }
    assert.ok(measure(look(res.outputPath, 3), [1, 60, 17, 700]).ink > 240, 'tepi pemindai yang sebenarnya tetap dihapus');
  });

  // ------------------------------------------------------------------
  // Halaman kosong
  // ------------------------------------------------------------------
  const paper = [236, 233, 224];
  const small = (text, more = {}) => ({ text, x: 290, y: 800, size: 10, ...more });
  await test('Halaman kosong yang kotor dikenali; nomor halaman, cap, paraf, dan pensil membuatnya berisi', async () => {
    const empty = {
      putih: {},
      kuning: { paper: [236, 224, 188], shade: (u) => 1 - 0.4 * u },
      tembus: { paper, back: letterItems(), through: 0.12 },
      'tembus kuat': { paper, back: letterItems(), through: 0.2 },
      berbintik: { paper, specks: 40 },
      berlubang: { paper, holes: [[34, 307, 17], [34, 534, 17]] },
      bertepi: { paper, edges: { left: (t) => 3 + 14 * t, top: 10 } },
      terlipat: { paper, shade: (u, v) => 1 - 0.18 * Math.exp(-(((v - 0.5) * 60) ** 2)) - 0.12 * Math.exp(-(((u - 0.5) * 200) ** 2)) },
      'kelabu berderau': { gray: true, paper: [200, 200, 200], noise: 6 },
    };
    for (const [name, options] of Object.entries(empty)) assert.equal(pixels.judgeBlank(letter(options, []), DPI).blank, true, `kosong, ${name}`);
    assert.equal(pixels.judgeBlank(letter({}, []), DPI).clean, true);
    assert.equal(pixels.judgeBlank(letter({ paper, back: letterItems(), through: 0.2 }, []), DPI).clean, false, 'yang bernoda ditandai');
    const filled = {
      'nomor halaman': [[small('8')], { paper }],
      'nomor kecil': [[small('1', { size: 9 })], { paper }],
      'nomor kelabu': [[small('12', { color: '#999999' })], { paper }],
      'cap pucat': [[{ ops: 'q 0.93 0.72 0.74 RG 2 w 150 300 m 150 327.6 127.6 350 100 350 c 72.4 350 50 327.6 50 300 c 50 272.4 72.4 250 100 250 c 127.6 250 150 272.4 150 300 c S Q' }], { paper }],
      paraf: [[{ ops: 'q 0.12 0.2 0.6 RG 1 w 500 40 m 505 60 510 65 512 50 c 514 40 520 60 530 52 c S Q' }], {}],
      pensil: [[small('cek', { color: '#c8c8c8', size: 14, y: 300 })], { paper }],
      'pensil di atas tulisan tembus': [[small('cek lagi', { color: '#c0c0c0', size: 14, y: 300 })], { paper, back: letterItems(), through: 0.1 }],
      'garis isian': [[small('.'.repeat(120), { x: 60, y: 400 })], {}],
      foto: [[{ photo: [330, 580, 200, 150] }], {}],
    };
    for (const [name, [items, options]] of Object.entries(filled)) assert.equal(pixels.judgeBlank(letter(options, items), DPI).blank, false, `berisi, ${name}`);
  });

  await test('Tanda tangan, paraf, dan pensil yang nyaris tak terlihat pun membuat halamannya berisi, di setiap kerapatan pindaian', async () => {
    const signed = (color, w, size = 1) => ({ ops: `q ${color} RG ${w} w ${size} 0 0 ${size} 380 120 cm 0 0 m 20 50 30 60 36 10 c 40 -20 50 40 70 30 c 90 22 80 0 120 16 c S Q` });
    const faint = {
      'tanda tangan biru pucat': signed('0.72 0.78 0.92', 0.6),
      'tanda tangan kelabu sangat pucat': signed('0.84 0.84 0.84', 0.8),
      'paraf kecil pucat': signed('0.7 0.74 0.88', 2.5, 0.3),
      'pensil sangat pucat': small('ok sudah dicek', { color: '#dcdcdc', size: 14, y: 420, family: 'Arial' }),
    };
    for (const [dpi, noise] of [[100, 3], [150, 4], [200, 6]]) {
      for (const [name, item] of Object.entries(faint)) assert.equal(pixels.judgeBlank(letter({ paper, dpi, noise }, [item]), dpi).blank, false, `${name}, ${dpi} dpi`);
      assert.equal(pixels.judgeBlank(letter({ paper, dpi, noise }, []), dpi).blank, true, `kosong berderau, ${dpi} dpi`);
      assert.equal(pixels.judgeBlank(letter({ paper, dpi, noise, back: letterItems(), through: 0.14 }, []), dpi).blank, true, `tembus dari baliknya, ${dpi} dpi`);
    }
  });

  await test('Surat di halaman yang ukurannya salah, sebesar kartu nama atau semeter, tidak disangka kosong dan tetap bersih', async () => {
    const pages = [letter({ paper: [230, 226, 214] }), letter({ paper }, [small('3')]), letter({ paper }, [])];
    for (const size of [[8, 11], [200, 283], [1240, 1754]]) {
      const file = write('ukuran.pdf', pages.map((sheet) => ({ sheet, size })));
      assert.deepEqual(must(await engine.inspectScan({ filePath: file, blanks: true })).blanks.map((b) => b.pageIndex), [2], size.join(' x '));
      const after = look((await tidy(file, { pageRange: '1' })).outputPath, 0, 1190 / size[0]);
      assert.ok(measure({ ...after, scale: 2 }, SPOTS.pensil).contrast > 45 && measure({ ...after, scale: 2 }, SPOTS.tulisan).paper >= 251, size.join(' x '));
    }
  });

  /** 1 surat, 2 kosong bernoda, 3 nomor saja, 4 kertas kosong tanpa gambar, 5 gambar rusak, 6 kosong tetapi berkomentar, 7 teks asli */
  const mixture = write('campur.pdf', [
    { sheet: letter({ paper }) },
    { sheet: letter({ paper, back: letterItems(), through: 0.12 }, []) },
    { sheet: letter({ paper }, [small('3')]) },
    {},
    {
      sheet: letter({}, []),
      after(page, doc) {
        const ref = page.get('Resources', 'XObject', 'Im0');
        ref.writeRawStream(Buffer.from(ref.readRawStream().asUint8Array()).subarray(0, 4000));
      },
    },
    {
      sheet: letter({}, []),
      after(_page, doc) {
        const note = doc.loadPage(5).createAnnotation('Text');
        note.setRect([100, 100, 120, 120]);
        note.setContents('periksa');
        note.update();
      },
    },
    { extra: 'BT /F1 12 Tf 60 700 Td (Halaman teks asli) Tj ET' },
  ]);

  await test('Pemeriksaan menunjukkan halaman kosong beserta gambar kecilnya; halaman rusak dan berkomentar tidak ikut', async () => {
    const seen = [];
    const res = must(await engine.inspectScan({ filePath: mixture, blanks: true }, (s) => seen.push(s.current)));
    assert.deepEqual(res.blanks.map((b) => [b.pageIndex, b.clean]), [[1, false], [3, true]]);
    assert.ok(res.blanks.every((b) => b.dataUrl.startsWith('data:image/png;base64,')));
    assert.deepEqual(res.scans, [0, 1, 2, 4, 5]);
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(must(await engine.inspectScan({ filePath: mixture })).blanks, null, 'tanpa diminta, halaman kosong tidak dicari');
  });

  await test('Halaman yang isi atau gambarnya tidak ikut terunduh tidak disangka kosong; dokumen tanpa halaman disebut apa adanya', async () => {
    const lose = (key) => (page, doc) => doc.deleteObject((key ? page.get('Resources', 'XObject', key) : page.get('Contents')).asIndirect());
    const sheets = ['1', '2', '3'].map((n) => letter({ paper }, [small(n)])); // gambar yang sama persis hanya disimpan sekali
    const file = write('terputus.pdf', [{ sheet: sheets[0] }, { sheet: sheets[1], after: lose('Im0') }, { sheet: sheets[2], after: lose(null) }, {}]);
    assert.deepEqual(must(await engine.inspectScan({ filePath: file, blanks: true })).blanks.map((b) => b.pageIndex), [3]);
    const res = await tidy(file, { dropBlank: true });
    assert.deepEqual([res.removed, res.pageCount], [[3], 3]);

    fs.writeFileSync(p('nol.pdf'), new mupdf.PDFDocument().saveToBuffer('').asUint8Array());
    for (const work of [engine.inspectScan({ filePath: p('nol.pdf'), blanks: true }), engine.tidyScan({ filePath: p('nol.pdf') }), engine.tidyScan({ filePath: p('nol.pdf'), dropBlank: true })]) assert.match((await work).error, /tidak punya halaman yang bisa dibaca/);
  });

  await test('Hanya halaman yang disetujui yang dihapus, dan hasilnya menyebut halaman mana', async () => {
    const kept = await tidy(mixture);
    assert.deepEqual([kept.removed, kept.pageCount], [[], 7], 'tanpa persetujuan tidak ada yang dihapus');
    const res = await tidy(mixture, { dropPages: [3], straighten: false });
    assert.deepEqual([res.removed, res.pageCount], [[3], 6]);
    using(res.outputPath, (doc) => {
      assert.equal(doc.countPages(), 6);
      assert.match(doc.loadPage(5).toStructuredText().asText(), /Halaman teks asli/);
      assert.equal(doc.loadPage(4).getAnnotations().length, 1, 'komentar di halaman lain ikut terbawa');
    });
    assert.ok(measure(look(res.outputPath), [250, 520, 100, 60]).paper > 250, 'halaman lain tetap dirapikan');

    const only = await tidy(mixture, { dropPages: [1, 3], whiten: null, straighten: false, edges: false });
    assert.deepEqual([only.removed, only.cleaned, only.pageCount], [[1, 3], [], 5]);

    const auto = await tidy(mixture, { dropBlank: true });
    assert.deepEqual(auto.removed, [1, 3]);
    assert.match(engine.describeTidy(auto), / menjadi .+, halaman kosong dihapus: 2, 4$/,'ukurannya tidak terbaca sebagai nomor halaman');
    const some = await tidy(mixture, { dropBlank: true, pageRange: '3-7' });
    assert.deepEqual(some.removed, [3], 'hanya di antara halaman yang dipilih');

    const blank = write('kosong.pdf', [{ sheet: letter({}, []) }, {}]);
    const all = await engine.tidyScan({ filePath: blank, dropPages: [0, 1] });
    assert.equal(all.code, 'NO_PAGES_LEFT');
    const safe = await engine.tidyScan({ filePath: blank, dropBlank: true });
    assert.equal(safe.code, 'NOTHING_TO_TIDY');
    assert.match(safe.error, /Semua halaman tampak kosong, jadi tidak ada yang dihapus/);
    assert.ok(!fs.readdirSync(os.tmpdir()).some((name) => name.startsWith('pdfpro-rapi-')), 'folder kerjanya dibersihkan');
  });

  // ------------------------------------------------------------------
  // Dokumen
  // ------------------------------------------------------------------
  await test('Pratinjau persis sama dengan yang disimpan, per halaman dan per kekuatan', async () => {
    const file = write('pratinjau.pdf', [{ sheet: letter({ paper, tilt: 2, shade: (u) => 1 - 0.3 * u, edges: { left: 9 } }) }, { extra: 'BT /F1 12 Tf 60 700 Td (teks) Tj ET' }]);
    for (const options of [{}, { whiten: 'strong', straighten: false }, { whiten: null, trim: true }]) {
      const shown = must(await engine.tidyScan({ filePath: file, previewOnly: true, previewMaxEdge: 700, ...options }));
      const res = await tidy(file, options);
      const png = (dataUrl) => {
        const image = new mupdf.Image(Buffer.from(dataUrl.split(',')[1], 'base64'));
        const px = image.toPixmap();
        return { data: Buffer.from(px.getPixels()), width: px.getWidth(), height: px.getHeight() };
      };
      const picture = png(shown.previewDataUrl);
      const saved = look(res.outputPath, 0, 700 / using(res.outputPath, (doc) => core.getPageFrame(mupdf, doc.loadPage(0)).height));
      assert.deepEqual([picture.width, picture.height], [saved.width, saved.height]);
      assert.ok(picture.data.equals(saved.data), 'setiap pikselnya sama');
      assert.equal(shown.touched, true);
      assert.deepEqual([shown.width, shown.height], using(res.outputPath, (doc) => doc.loadPage(0).getBounds()).slice(2));
    }
    const text = must(await engine.tidyScan({ filePath: file, previewOnly: true, previewPageIndex: 1 }));
    assert.equal(text.touched, false);
    assert.match(text.warnings[0], /Halaman 2 berisi teks asli/);
    const outside = must(await engine.tidyScan({ filePath: file, previewOnly: true, pageRange: '2' }));
    assert.match(outside.warnings[0], /Halaman 1 tidak termasuk yang dipilih/);
  });

  await test('Halaman berisi teks asli, gambar CMYK, dan halaman di luar pilihan tidak disentuh sedikit pun', async () => {
    const file = write('campuran.pdf', [
      { sheet: letter({ paper }), extra: `BT /F1 12 Tf 60 60 Td (${LINES.join(' ').repeat(3).slice(0, 700)}) Tj ET` },
      {
        sheet: letter({ paper }),
        after(page, doc) {
          const bytes = Buffer.alloc(100 * 140 * 4, 30);
          page.get('Resources', 'XObject').put('Im0', doc.addStream(bytes, { Type: 'XObject', Subtype: 'Image', Width: 100, Height: 140, ColorSpace: 'DeviceCMYK', BitsPerComponent: 8 }));
        },
      },
      { sheet: letter({ paper }) },
      { sheet: letter({ paper: [230, 228, 220] }), extra: 'BT /F1 9 Tf 280 20 Td (Halaman 4) Tj ET' },
    ]);
    const before = fs.readFileSync(file);
    const res = await tidy(file, { pageRange: '1,2,4' });
    assert.deepEqual([res.cleaned, res.left.text, res.left.special], [[3], [0], [1]]);
    for (const i of [0, 1, 2]) {
      assert.equal(imageOf(res.outputPath, i).sha, imageOf(file, i).sha, `gambar halaman ${i + 1}`);
      assert.doesNotMatch(contentsOf(res.outputPath, i), /^\[/, `isi halaman ${i + 1}`);
    }
    assert.ok(fs.readFileSync(file).equals(before), 'file aslinya utuh');
    assert.deepEqual(res.warnings.length, 1);
    assert.match(res.warnings[0], /halaman 2 tersusun dari beberapa lapisan atau memakai warna cetak/);
  });

  await test('Gambar yang dipakai dua halaman dikerjakan sekali; bila halaman satunya tidak dipilih, dibiarkan', async () => {
    const file = write('kembar.pdf', [{ sheet: letter({ paper }) }, { sheet: letter({ paper, gray: true }) }], {
      after(doc) {
        doc.findPage(1).get('Resources').put('XObject', doc.findPage(0).get('Resources', 'XObject'));
      },
    });
    const res = await tidy(file);
    assert.deepEqual(res.cleaned, [0, 1]);
    assert.ok([0, 1].every((i) => measure(look(res.outputPath, i), SPOTS.tulisan).paper > 250));
    const one = await engine.tidyScan({ filePath: file, pageRange: '1' });
    assert.match(one.error, /dipakai juga oleh halaman lain yang tidak dipilih/);

    // Meluruskan tidak mengubah gambarnya, jadi tetap dikerjakan; alasan warnanya tidak ikut diputihkan tetap disebut.
    const bent = write('kembar-miring.pdf', [{ sheet: letter({ paper, tilt: 2 }) }, { sheet: letter({ paper, gray: true }) }], {
      after(doc) {
        doc.findPage(1).get('Resources').put('XObject', doc.findPage(0).get('Resources', 'XObject'));
      },
    });
    const half = await tidy(bent, { pageRange: '1' });
    assert.deepEqual([half.straightened, half.cleaned], [[0], []]);
    assert.match(half.warnings.join(), /halaman 1 dipakai juga oleh halaman lain/);
  });

  await test('Tanda tangan digital diperingatkan, kata sandi tetap terpasang, dan pilihan yang salah ditolak', async () => {
    const sign = (doc) => {
      const value = doc.addObject({ Type: 'Sig', Filter: 'Adobe.PPKLite', SubFilter: 'adbe.pkcs7.detached', ByteRange: [0, 10, 20, 10] });
      const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig', T: '(TandaTangan)', V: value, Rect: [60, 100, 200, 140], F: 4 });
      const annots = doc.newArray();
      annots.push(field);
      doc.findPage(0).put('Annots', annots);
      const fields = doc.newArray();
      fields.push(field);
      core.getCatalog(doc).put('AcroForm', doc.addObject({ Fields: fields, SigFlags: 3 }));
    };
    const signed = write('ttd.pdf', [{ sheet: letter({ paper }) }, {}], { after: sign });
    assert.ok((await tidy(signed)).warnings.includes(core.SIGNED_BROKEN_WARNING));
    const cut = await tidy(signed, { dropBlank: true });
    assert.deepEqual(cut.warnings.filter((w) => /tanda tangan digital/i.test(w)).length, 1, cut.warnings.join('\n'));

    const locked = write('kunci.pdf', [{ sheet: letter({ paper }) }, {}], { options: 'compress,encrypt=aes-256,user-password=rahasia,owner-password=pemilik' });
    assert.equal((await engine.tidyScan({ filePath: locked })).code, 'PASSWORD_REQUIRED');
    for (const options of [{}, { dropPages: [1] }]) {
      const res = await tidy(locked, { password: 'rahasia', ...options });
      assert.throws(() => using(res.outputPath, () => 0));
      assert.ok(measure(look(res.outputPath, 0, 2, 'rahasia'), SPOTS.tulisan).paper > 250);
    }
    assert.match((await engine.tidyScan({ filePath: signed, whiten: 'sangat' })).error, /Kekuatan pemutihan tidak dikenal/);
    assert.match((await engine.tidyScan({ filePath: signed, pageRange: '9' })).error, /Halaman 9 tidak ada/);

    // Tanpa tujuan, hasilnya di samping aslinya; menimpa aslinya hanya bila itu tujuan yang diberikan.
    const beside = must(await engine.tidyScan({ filePath: signed }));
    assert.equal(beside.outputPath, p('ttd_rapi.pdf'));
    const over = must(await engine.tidyScan({ filePath: signed, outputPath: signed }));
    assert.ok(over.originalSize > over.outputSize, 'ukuran sebelum dan sesudahnya tetap benar');
  });

  await test('OCR membaca hasilnya paling sedikit sebaik aslinya', async () => {
    const options = { paper: [214, 206, 184], shade: (u) => 1 - 0.55 * u, tilt: 2.6, edges: { left: 12, top: 9 }, back: letterItems(), through: 0.1 };
    const file = write('baca.pdf', [{ sheet: letter(options) }]);
    const res = await tidy(file);
    const read = async (target) => {
      const doc = core.openAuthenticatedPdf(mupdf, target);
      const result = await ocr.recognizePage(mupdf, doc.loadPage(0), { language: 'ind', dpi: 200 });
      doc.destroy();
      const text = result.lines.map((l) => l.text).join(' ');
      const words = LINES.join(' ').split(' ');
      return { found: words.filter((w) => text.includes(w)).length / words.length, confidence: result.confidence };
    };
    const [before, after] = [await read(file), await read(res.outputPath)];
    console.log(`         kata terbaca ${(before.found * 100).toFixed(0)}% menjadi ${(after.found * 100).toFixed(0)}%, keyakinan ${before.confidence} menjadi ${after.confidence}`);
    assert.ok(after.found >= before.found && after.found > 0.9, JSON.stringify({ before, after }));
    await ocr.releaseOcrWorkers();
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed}/${total} pengujian rapikan hasil pindai lolos.\n`);
}

runTests();

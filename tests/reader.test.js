// Sisi baca pembaca: gambar halaman, teks, pencarian, gambar mini, potongan halaman, dan layer.
// Perubahan dokumen (komentar, halaman, simpan, urungkan) diuji di pdf-session.test.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-reader-test-'));
process.env.PDFPRO_RECOVERY_DIR = path.join(tmp, 'pemulihan');
const core = require('../src/main/pdf-core');
const session = require('../src/main/pdf-session-engine');

async function runTests() {
  const mupdf = await core.getMuPDF();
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
  const ok = (res) => {
    assert.equal(res.ok, true, res.error);
    return res;
  };
  function makePdf(name, pages, options = 'compress', prepare = null) {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    for (const { box = [0, 0, 595, 842], rotate = 0, content } of pages) {
      const fonts = doc.newDictionary();
      fonts.put('F1', font);
      const resources = doc.newDictionary();
      resources.put('Font', fonts);
      doc.insertPage(-1, doc.addPage(box, rotate, resources, Buffer.from(content, 'latin1')));
    }
    prepare?.(doc);
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(options).asUint8Array()));
    doc.destroy();
    return p(name);
  }
  const line = (text, x, y, size = 16) => `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET `;
  async function open(filePath, extra = {}) {
    const info = ok(await session.sessionOpen({ filePath, ...extra }));
    const { sessionId } = info;
    return { info, call: async (fn, payload = {}) => ok(await session[fn]({ sessionId, ...payload })), raw: (fn, payload = {}) => session[fn]({ sessionId, ...payload }) };
  }
  /** Batas titik gelap sebuah gambar, 0..1 dari kiri atas. */
  function inkBox({ width, height, data }) {
    let [x0, y0, x1, y1] = [width, height, -1, -1];
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (data[i] + data[i + 1] + data[i + 2] >= 384) continue;
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
    return { x: x0 / width, y: y0 / height, w: (x1 + 1 - x0) / width, h: (y1 + 1 - y0) / height };
  }
  const inside = (inner, outer, slack = 0.01) => inner.x >= outer.x - slack && inner.y >= outer.y - slack && inner.x + inner.w <= outer.x + outer.w + slack && inner.y + inner.h <= outer.y + outer.h + slack;

  console.log('\nMenjalankan pengujian sisi baca pembaca...\n');
  try {
    const book = makePdf('baca.pdf', [
      { content: line('Bab 1: Pendahuluan Kontrak Resmi', 56, 760) },
      { content: line('Bab 2: Ketentuan Kontrak Kerja', 56, 760) + line('kontrakan lama di Jalan Caf\xe9', 56, 700) },
      { content: '0.8 g 0 0 595 842 re f' },
    ]);

    await test('Gambar halaman mengikuti zoom dan putaran tampilan, dan teksnya di tempat yang sama dengan lapisan teks', async () => {
      const doc = await open(book);
      const upright = await doc.call('sessionRender', { pageIndex: 0, scale: 1.5 });
      assert.deepEqual([upright.width, upright.height], [Math.round(595 * 1.5), Math.round(842 * 1.5)]);
      const turned = await doc.call('sessionRender', { pageIndex: 0, scale: 1.5, rotation: 90 });
      assert.deepEqual([turned.width, turned.height], [upright.height, upright.width]);
      const { lines } = await doc.call('sessionTextLayer', { pageIndex: 0 });
      const words = lines.flatMap((l) => l.words);
      assert.deepEqual(words.map((w) => w.t), ['Bab', '1:', 'Pendahuluan', 'Kontrak', 'Resmi']);
      const x0 = Math.min(...words.map((w) => w.x));
      const textBox = { x: x0, y: Math.min(...words.map((w) => w.y)), w: Math.max(...words.map((w) => w.x + w.w)) - x0, h: Math.max(...words.map((w) => w.h)) };
      assert.ok(inside(inkBox(upright), textBox), 'sorotan teks tidak menutup hurufnya');
      const ink = inkBox(turned);
      assert.ok(ink.x > 0.8 && ink.h > ink.w, 'sesudah diputar 90°, teks atas berada di kanan');
    });

    await test('Potongan halaman untuk zoom tinggi sama dengan bagian yang sama dari gambar penuh', async () => {
      const doc = await open(book);
      const full = await doc.call('sessionRender', { pageIndex: 0, scale: 2 });
      const clip = { x: 100, y: 120, w: 300, h: 80 };
      const part = await doc.call('sessionRender', { pageIndex: 0, scale: 2, clip });
      assert.deepEqual([part.width, part.height], [300, 80]);
      let difference = 0;
      for (let y = 0; y < clip.h; y++) for (let x = 0; x < clip.w; x++) difference = Math.max(difference, Math.abs(part.data[(y * clip.w + x) * 4] - full.data[((y + clip.y) * full.width + x + clip.x) * 4]));
      assert.ok(difference <= 8, `selisih ${difference}`);
      const capped = await doc.call('sessionRender', { pageIndex: 0, scale: 60 });
      assert.ok(capped.scale < 60 && capped.width * capped.height < 80e6, 'gambar raksasa dibatasi, bukan menghabiskan memori');
      assert.match((await doc.raw('sessionRender', { pageIndex: 9 })).error, /Halaman tidak ada/);
    });

    await test('Pencarian: huruf besar-kecil, kata utuh, aksen, pola, rentang, dan letak sorotan', async () => {
      const doc = await open(book);
      const find = (query, options = {}) => doc.call('sessionSearch', { query, ...options });
      const all = await find('KONTRAK');
      assert.deepEqual(all.matches.map((m) => m.pageIndex), [0, 1, 1]);
      assert.equal((await find('KONTRAK', { caseSensitive: true })).totalMatches, 0);
      assert.equal((await find('kontrak', { wholeWord: true })).totalMatches, 2);
      assert.equal((await find('cafe')).totalMatches, 1, 'aksen diabaikan');
      assert.equal((await find('cafe', { ignoreAccents: false })).totalMatches, 0);
      assert.equal((await find('Bab \\d:', { regex: true })).totalMatches, 2);
      assert.equal((await find('kontrak', { pageRange: '2' })).totalMatches, 2);
      assert.equal((await find('   ')).totalMatches, 0);
      assert.equal(all.noTextPages, 1, 'halaman tanpa teks dikabarkan supaya bisa ditawari OCR');
      const image = await doc.call('sessionRender', { pageIndex: 0, scale: 2 });
      const [rect] = all.matches[0].rects;
      const shown = inkBox(image);
      assert.ok(rect.xNorm > shown.x && rect.xNorm + rect.wNorm < shown.x + shown.w && rect.yNorm < shown.y + shown.h && rect.yNorm + rect.hNorm > shown.y);
      const bad = await doc.raw('sessionSearch', { query: '(', regex: true });
      assert.equal(bad.ok, false);
      assert.ok(bad.error.length > 10);
    });

    await test('Pencarian yang digantikan ketikan berikutnya berhenti, hasil yang sangat banyak dibatasi', async () => {
      const long = makePdf('panjang.pdf', Array.from({ length: 30 }, () => ({ content: Array.from({ length: 40 }, (_, i) => line('data data data data data data data data', 40, 800 - i * 18, 10)).join('') })));
      const doc = await open(long);
      const [old, fresh] = await Promise.all([doc.raw('sessionSearch', { query: 'dat' }), doc.raw('sessionSearch', { query: 'data' })]);
      assert.equal(old.superseded, true);
      assert.equal(ok(fresh).truncated, true);
      assert.ok(fresh.totalMatches >= 1000);
      // Dokumen yang tampil di dua sisi punya dua kolom cari; yang satu tidak menghentikan yang lain.
      const sides = await Promise.all([doc.raw('sessionSearch', { query: 'dat' }), doc.raw('sessionSearch', { query: 'data', seat: 'samping' })]);
      for (const found of sides) assert.ok(ok(found).totalMatches >= 1000);
    });

    await test('Gambar mini, potongan Snapshot, dan nomor halaman di luar dokumen', async () => {
      const doc = await open(book);
      const { items } = await doc.call('sessionThumbnails', { pageIndexes: [2, 0, 99], maxEdge: 120 });
      assert.deepEqual(items.map((i) => i.pageIndex), [2, 0]);
      assert.ok(items.every((i) => Math.max(i.width, i.height) === 120));
      const shot = await doc.call('sessionCopyRegion', { pageIndex: 2, xNorm: 0.25, yNorm: 0.25, wNorm: 0.5, hNorm: 0.25, dpi: 144 });
      assert.ok(Math.abs(shot.width - 595) <= 1 && Math.abs(shot.height - 421) <= 1);
      assert.equal(shot.dpi, 144);
      assert.ok(Math.abs(shot.data[0] - 204) <= 2);
      assert.match((await doc.raw('sessionCopyRegion', { pageIndex: 0, xNorm: 0, yNorm: 0, wNorm: 0, hNorm: 0 })).error, /Tandai area/);
    });

    await test('Layer bisa disembunyikan dan ditampilkan lagi tanpa mengubah dokumen', async () => {
      const layered = makePdf('layer.pdf', [{ content: '/OC /L1 BDC 0 g 100 400 200 200 re f EMC' }], 'compress', (doc) => {
        const group = doc.addObject(doc.newDictionary());
        group.put('Type', doc.newName('OCG'));
        group.put('Name', doc.newString('Catatan Gambar'));
        const usual = doc.newDictionary();
        const on = doc.newArray();
        on.push(group);
        usual.put('ON', on);
        usual.put('Order', on);
        const list = doc.newArray();
        list.push(group);
        const props = doc.newDictionary();
        props.put('OCGs', list);
        props.put('D', usual);
        doc.getTrailer().get('Root').put('OCProperties', props);
        const names = doc.newDictionary();
        names.put('L1', group);
        doc.findPage(0).get('Resources').put('Properties', names);
      });
      const doc = await open(layered);
      assert.deepEqual(doc.info.layers.map((l) => [l.name, l.visible]), [['Catatan Gambar', true]]);
      const inkAt = async () => inkBox(await doc.call('sessionRender', { pageIndex: 0, scale: 0.5 })).w > 0.2;
      assert.equal(await inkAt(), true);
      const hidden = await doc.call('sessionLayer', { index: 0, visible: false });
      assert.deepEqual([hidden.layers[0].visible, hidden.dirty], [false, false]);
      assert.equal(await inkAt(), false);
      await doc.call('sessionLayer', { index: 0, visible: true });
      assert.equal(await inkAt(), true);
    });

    await test('Baris bertag judul membawa peringkatnya; isi biasa, kaki halaman, dan dokumen tanpa tag tidak', async () => {
      const part = (tag, id, text) => `/${tag} <</MCID ${id}>> BDC ${text} EMC `;
      const content =
        `/Artifact BMC ${line('Kepala halaman', 56, 810, 9)} EMC ` +
        part('H1', 0, line('Judul Bab', 56, 760, 20) + line('yang panjang', 56, 736, 20)) +
        part('P', 1, line('Isi paragraf', 56, 700, 12)) +
        part('Span', 2, line('1.1', 56, 660, 14)) +
        part('Span', 3, line('Latar Belakang', 79, 660, 14)) +
        line('Kaki halaman', 56, 30, 9);
      const tagged = makePdf('bertag.pdf', [{ content }, { content }], 'compress', (doc) => {
        const root = doc.addObject({ Type: 'StructTreeRoot', RoleMap: { Subjudul: 'H2' } });
        const make = (S, P, K) => doc.addObject({ Type: 'StructElem', S, P, Pg: doc.findPage(0), ...(K === undefined ? {} : { K }) });
        const [title, body, second] = [make('H1', root, 0), make('P', root, 1), make('Subjudul', root)];
        const [number, name] = [make('Span', second, 2), make('Span', second, 3)];
        second.put('K', doc.addObject([number, name]));
        root.put('K', doc.addObject([title, body, second]));
        root.put('ParentTree', doc.addObject({ Nums: [0, doc.addObject([title, body, number, name])] }));
        doc.findPage(0).put('StructParents', 0); // halaman kedua sengaja tidak terhubung ke pohon tag
        core.getCatalog(doc).put('StructTreeRoot', root);
      });
      const doc = await open(tagged);
      const headingsOf = async (reader, pageIndex) => (await reader.call('sessionTextLayer', { pageIndex })).lines.map((l) => [l.words.map((w) => w.t).join(' '), l.heading?.level, l.heading?.id]);
      assert.deepEqual(await headingsOf(doc, 0), [
        ['Kepala halaman', undefined, undefined],
        ['Judul Bab', 1, 0],
        ['yang panjang', 1, 0],
        ['Isi paragraf', undefined, undefined],
        ['1.1 Latar Belakang', 2, 1],
        ['Kaki halaman', undefined, undefined],
      ]);
      assert.ok((await headingsOf(doc, 1)).every(([, level]) => level === undefined));
      assert.ok((await headingsOf(await open(book), 0)).every(([, level]) => level === undefined));
    });

    await test('Tag yang bersarang sangat dalam tidak merusak mesin PDF; judulnya saja yang tidak ditandai', async () => {
      const nested = (name, deep) =>
        makePdf(name, [{ content: `/H1 <</MCID 0>> BDC ${line('Judul Bab', 56, 760, 20)} EMC` }], 'compress', (doc) => {
          const root = doc.addObject({ Type: 'StructTreeRoot' });
          let above = root;
          for (let i = 0; i < deep; i++) above = doc.addObject({ Type: 'StructElem', S: 'Div', P: above });
          const title = doc.addObject({ Type: 'StructElem', S: 'H1', P: above, K: 0 });
          const leaf = doc.addObject({ Limits: [0, 0], Nums: [0, doc.addObject([title])] });
          root.put('ParentTree', doc.addObject({ Kids: [leaf] })); // dokumen besar membagi pohonnya seperti ini
          doc.findPage(0).put('StructParents', 0);
          core.getCatalog(doc).put('StructTreeRoot', root);
        });
      const first = async (file) => (await (await open(file)).call('sessionTextLayer', { pageIndex: 0 })).lines[0];
      assert.equal((await first(nested('wajar.pdf', 30))).heading?.level, 1);
      const deep = await first(nested('dalam.pdf', 300)); // sebanyak ini MuPDF menulis di luar tumpukannya
      assert.deepEqual([deep.words.map((w) => w.t).join(' '), deep.heading], ['Judul Bab', undefined]);
    });

    console.log(`\nHasil: ${passed}/${total} pengujian sisi baca pembaca lulus!\n`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

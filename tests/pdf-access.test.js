// Pengujian aksesibilitas: aturan pemeriksaan, penandaan otomatis, dan perbaikan yang tidak mengubah rupa halaman.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const { checkAccessibility, fixAccessibility } = require('../src/main/pdf-access-engine');

let passed = 0;
async function test(name, fn) {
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
const ok = (r) => {
  assert.equal(r.ok, true, r.error);
  return r;
};

(async () => {
  const mupdf = await core.getMuPDF();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-akses-'));
  const p = (name) => path.join(root, name);
  const stateOf = (report, id) => report.checks.find((c) => c.id === id)?.state;

  /** Dokumen dengan huruf F1/F2 (tebal) dan gambar Im. `build(doc, page)` boleh menambah tautan, isian, atau tag. */
  function makePdf(name, pages, { build = null, save = 'compress' } = {}) {
    const doc = new mupdf.PDFDocument();
    const fonts = { F1: doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin'), F2: doc.addSimpleFont(new mupdf.Font('Helvetica-Bold'), 'Latin') };
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 30], false);
    pixmap.clear(120);
    const image = doc.addImage(new mupdf.Image(pixmap));
    for (const content of pages) doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: fonts, XObject: { Im: image } }), content));
    build?.(doc, (i) => doc.loadPage(i));
    fs.writeFileSync(p(name), doc.saveToBuffer(save).asUint8Array());
    doc.destroy();
    return p(name);
  }
  const line = (text, x, y, size = 11, font = 'F1', color = '0 g') => `${color} BT /${font} ${size} Tf ${x} ${y} Td (${text}) Tj ET`;
  const sentence = 'Kebun ini berada di Riau dan produksinya naik untuk tahun ini dengan mutu yang lebih baik dari tahun lalu.';
  const words = (y, n = 3) => Array.from({ length: n }, (_, i) => line(sentence, 60, y - i * 14)).join('\n');

  const rich = [
    line('Laporan Produksi Kebun', 60, 780, 24, 'F2'),
    words(745),
    line('Hasil per Afdeling', 60, 680, 16, 'F2'),
    words(655, 2),
    line('\\225', 70, 610), line('Butir pertama tentang pemupukan', 88, 610),
    line('\\225', 70, 594), line('Butir kedua tentang panen', 88, 594),
    // Tabel 3 x 3 bergaris
    '0 G 1 w', ...[0, 1, 2, 3].map((r) => `60 ${560 - r * 22} m 420 ${560 - r * 22} l S`), ...[0, 1, 2, 3].map((c) => `${60 + c * 120} 560 m ${60 + c * 120} 494 l S`),
    ...[['Afdeling', 'Luas', 'Produksi'], ['Satu', '120', '3400'], ['Dua', '98', '2810']].flatMap((row, r) => row.map((cell, c) => line(cell, 66 + c * 120, 545 - r * 22, 11, r ? 'F1' : 'F2'))),
    'q 160 0 0 120 60 340 cm /Im Do Q',
    line('Kunjungi situs kami untuk keterangan lebih lanjut.', 60, 310),
  ].join('\n');
  const richFile = makePdf('lengkap.pdf', [rich, words(780, 10)], {
    build(doc, page) {
      const first = page(0);
      first.createLink([60, 522, 180, 536], 'https://example.com/');
      doc.findPage(1).put('Annots', doc.newArray());
      const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: doc.newString('nama'), Rect: [60, 500, 260, 520], F: 4, P: doc.findPage(1) });
      doc.findPage(1).get('Annots').push(field);
      doc.getTrailer().get('Root').resolve().put('AcroForm', { Fields: [field], DA: doc.newString('/Helv 11 Tf 0 g') });
    },
  });

  /** Tag yang dibaca dari file: [nama, teks atau jumlah anak], dalam urutan baca. */
  function tagsIn(file, password = '') {
    const doc = core.openAuthenticatedPdf(mupdf, file, password);
    const out = [];
    const visit = (node, depth) => {
      const dict = node.resolve();
      if (!dict.isDictionary() || !dict.get('S').isName()) return;
      out.push({ S: dict.get('S').asName(), depth, obj: dict, alt: dict.get('Alt').isString() ? dict.get('Alt').asString() : '' });
      const kids = dict.get('K').resolve();
      for (let i = 0; kids.isArray() && i < kids.length; i++) if (!kids.get(i).isNumber()) visit(kids.get(i), depth + 1);
    };
    const tree = doc.getTrailer().get('Root').resolve().get('StructTreeRoot').resolve();
    if (tree.isDictionary()) visit(tree.get('K'), 0);
    return { doc, tags: out, names: out.map((t) => t.S) };
  }
  function looks(file, password = '') {
    const doc = core.openAuthenticatedPdf(mupdf, file, password);
    const out = [];
    for (let i = 0; i < doc.countPages(); i++) {
      const page = doc.loadPage(i);
      out.push([Buffer.from(page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true).getPixels()).toString('base64'), page.toStructuredText().asText()]);
    }
    doc.destroy();
    return out;
  }

  await test('dokumen tanpa tag: yang kurang disebutkan, dan judulnya diusulkan', async () => {
    const r = ok(await checkAccessibility({ filePath: richFile }));
    assert.equal(r.tagged, false);
    assert.equal(r.canTag, true);
    for (const id of ['tagged', 'language', 'title', 'fields']) assert.equal(stateOf(r, id), 'fail', id);
    for (const id of ['permission', 'text', 'contrast', 'encoding']) assert.equal(stateOf(r, id), 'pass', id);
    assert.equal(stateOf(r, 'tables'), 'skip');
    assert.equal(r.suggestedTitle, 'Laporan Produksi Kebun');
    assert.equal(r.guessedLanguage, 'id');
  });

  await test('penandaan otomatis: susunan lengkap, rupa dan teks setiap halaman tetap sama', async () => {
    const outputPath = p('bertag.pdf');
    const early = [];
    const r = ok(await fixAccessibility({ filePath: richFile, outputPath, autoTag: true, title: 'Laporan Produksi', language: 'id-ID' }, ({ saved }) => early.push([fs.existsSync(outputPath), Boolean(saved)])));
    assert.ok(early.some(([written]) => written) && early.every(([written, saved]) => written === saved), 'sejak filenya tertulis tidak bisa dibatalkan lagi');
    assert.deepEqual(looks(outputPath), looks(richFile));
    const { names, tags, doc } = tagsIn(outputPath);
    for (const [name, n] of Object.entries({ H1: 1, H2: 1, L: 1, LI: 2, Table: 1, TR: 3, TH: 3, TD: 6, Figure: 1, Link: 1, Form: 1 })) assert.equal(names.filter((x) => x === name).length, n, name);
    assert.ok(names.indexOf('H1') < names.indexOf('L') && names.indexOf('L') < names.indexOf('Table') && names.indexOf('Table') < names.indexOf('Figure'), names.join(' '));
    assert.equal(tags.find((t) => t.S === 'TH').obj.get('A').resolve().get('Scope').asName(), 'Column');
    doc.destroy();
    assert.deepEqual([stateOf(r.report, 'tagged'), stateOf(r.report, 'content'), stateOf(r.report, 'annotations'), stateOf(r.report, 'tabs'), stateOf(r.report, 'title'), stateOf(r.report, 'language')], Array(6).fill('pass'));
    assert.equal(stateOf(r.report, 'alt'), 'fail', 'gambar baru belum punya teks pengganti');
    assert.equal(r.report.figures.length, 1);
    assert.match(r.report.figures[0].previewDataUrl, /^data:image\/png/);
  });

  await test('teks pengganti diisi di file yang sudah ditandai', async () => {
    const before = ok(await checkAccessibility({ filePath: p('bertag.pdf') }));
    const r = ok(await fixAccessibility({ filePath: p('bertag.pdf'), outputPath: p('beralt.pdf'), altTexts: [{ id: before.figures[0].id, text: 'Peta kebun (utara di atas)' }] }));
    assert.equal(stateOf(r.report, 'alt'), 'pass');
    assert.equal(r.report.title, 'Laporan Produksi', 'judul lama tidak hilang');
    assert.equal(r.report.language, 'id-ID');
    const { tags, doc } = tagsIn(p('beralt.pdf'));
    assert.equal(tags.find((t) => t.S === 'Figure').alt, 'Peta kebun (utara di atas)');
    doc.destroy();
    const wrong = await fixAccessibility({ filePath: p('bertag.pdf'), outputPath: p('x.pdf'), altTexts: [{ id: 999999, text: 'x' }] });
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /berubah sejak diperiksa/);
    assert.equal(fs.existsSync(p('x.pdf')), false);
  });

  await test('setiap penanda di halaman terhubung bolak-balik dengan tagnya', async () => {
    const { tags, doc } = tagsIn(p('bertag.pdf'));
    const tree = doc.getTrailer().get('Root').resolve().get('StructTreeRoot').resolve();
    const nums = tree.get('ParentTree').resolve().get('Nums').resolve();
    const parents = new Map();
    for (let i = 0; i < nums.length; i += 2) parents.set(nums.get(i).asNumber(), nums.get(i + 1).resolve());
    let checked = 0;
    for (const { obj } of tags) {
      const kids = obj.get('K').resolve();
      for (let i = 0; i < kids.length; i++) {
        const kid = kids.get(i);
        if (!kid.isNumber()) continue;
        const list = parents.get(obj.get('Pg').resolve().get('StructParents').asNumber());
        assert.equal(list.get(kid.asNumber()).resolve().get('S').asName(), obj.get('S').asName());
        checked++;
      }
    }
    assert.ok(checked > 15, String(checked));
    for (let i = 0; i < doc.countPages(); i++) {
      const annots = doc.findPage(i).get('Annots').resolve();
      for (let k = 0; annots.isArray() && k < annots.length; k++) assert.ok(['Link', 'Form'].includes(parents.get(annots.get(k).resolve().get('StructParent').asNumber()).get('S').asName()));
    }
    doc.destroy();
  });

  await test('hasil scan diminta melewati OCR dulu', async () => {
    const file = makePdf('scan.pdf', ['q 595 0 0 842 0 0 cm /Im Do Q']);
    const r = ok(await checkAccessibility({ filePath: file }));
    assert.equal(r.canTag, false);
    assert.equal(stateOf(r, 'text'), 'fail');
    assert.equal(r.checks.find((c) => c.id === 'tagged').fix, undefined);
    const made = await fixAccessibility({ filePath: file, outputPath: p('y.pdf'), autoTag: true });
    assert.equal(made.code, 'NO_TEXT');
    assert.equal(fs.existsSync(p('y.pdf')), false);
  });

  await test('kontras: batasnya 4,5 untuk huruf biasa dan 3 untuk huruf besar, juga di atas latar berwarna', async () => {
    const judge = async (name, content) => stateOf(ok(await checkAccessibility({ filePath: makePdf(name, [content]) })), 'contrast');
    assert.equal(await judge('k1.pdf', line('Abu-abu muda yang samar', 60, 700, 11, 'F1', '0.7 g')), 'fail');
    assert.equal(await judge('k2.pdf', line('Abu-abu tua yang jelas', 60, 700, 11, 'F1', '0.4 g')), 'pass');
    assert.equal(await judge('k3.pdf', line('Judul besar', 60, 700, 28, 'F1', '0.56 g')), 'pass');
    assert.equal(await judge('k4.pdf', line('Huruf kecil', 60, 700, 11, 'F1', '0.56 g')), 'fail');
    assert.equal(await judge('k5.pdf', `0 0 0.5 rg 50 690 300 30 re f\n${line('Putih di atas biru tua', 60, 700, 11, 'F1', '1 g')}`), 'pass');
    assert.equal(await judge('k6.pdf', `1 1 0 rg 50 690 300 30 re f\n${line('Putih di atas kuning', 60, 700, 11, 'F1', '1 g')}`), 'fail');
  });

  await test('bahasa yang tertulis dicocokkan dengan isinya', async () => {
    const withLang = (name, lang) => makePdf(name, [words(780, 8)], { build: (doc) => doc.getTrailer().get('Root').resolve().put('Lang', doc.newString(lang)) });
    const wrong = ok(await checkAccessibility({ filePath: withLang('b1.pdf', 'en-US') }));
    assert.equal(stateOf(wrong, 'language'), 'fail');
    assert.match(wrong.checks.find((c) => c.id === 'language').detail, /Inggris.*Indonesia/);
    assert.equal(stateOf(ok(await checkAccessibility({ filePath: withLang('b2.pdf', 'id') })), 'language'), 'pass');
    assert.equal(stateOf(ok(await checkAccessibility({ filePath: withLang('b3.pdf', 'ar-SA') })), 'language'), 'pass', 'bahasa yang tidak bisa ditebak dipercaya');
  });

  /** Dokumen dengan susunan tag buatan sendiri. Simpul: [nama, nomor penanda atau anak-anaknya, kunci teks pengganti]. */
  function makeTagged(name, tree, { marks = 12, marked = true, alt = {} } = {}) {
    const content = Array.from({ length: marks }, (_, i) => `/P <</MCID ${i}>> BDC ${line(`Isi ke ${i}`, 60, 780 - i * 20)} EMC`).join('\n');
    return makePdf(name, [content], {
      build(doc) {
        const catalog = doc.getTrailer().get('Root').resolve();
        const struct = doc.addObject({ Type: 'StructTreeRoot' });
        const owners = [];
        const build = ([S, kids, id], parent) => {
          const elem = doc.addObject({ Type: 'StructElem', S, P: parent, Pg: doc.findPage(0) });
          if (alt[id]) elem.put('Alt', doc.newString(alt[id]));
          const list = doc.newArray();
          for (const kid of typeof kids === 'number' ? [kids] : kids) {
            if (typeof kid === 'number') {
              list.push(kid);
              owners[kid] = elem;
            } else list.push(build(kid, elem));
          }
          elem.put('K', list);
          return elem;
        };
        struct.put('K', build(['Document', tree], struct));
        const parents = doc.newArray();
        for (let i = 0; i < marks; i++) parents.push(owners[i] || doc.newNull());
        struct.put('ParentTree', doc.addObject({ Nums: [0, doc.addObject(parents)] }));
        doc.findPage(0).put('StructParents', 0);
        catalog.put('StructTreeRoot', struct);
        if (marked) catalog.put('MarkInfo', { Marked: true });
      },
    });
  }

  await test('susunan tabel, daftar, dan judul yang salah ditemukan', async () => {
    const judge = async (name, tree, options) => ok(await checkAccessibility({ filePath: makeTagged(name, tree, options) }));
    const good = await judge('s1.pdf', [['H1', 0], ['Table', [['TR', [['TH', 1], ['TH', 2]]], ['TR', [['TD', 3], ['TD', 4]]]]], ['H2', 5], ['L', [['LI', [['LBody', 6]]], ['LI', [['LBody', 7]]]]], ['P', 8], ['P', 9], ['P', 10], ['P', 11]]);
    for (const id of ['tables', 'tableHeaders', 'lists', 'headings', 'content']) assert.equal(stateOf(good, id), 'pass', id);
    const bad = await judge('s2.pdf', [['H1', 0], ['H3', 1], ['Table', [['TR', [['TD', 2], ['TD', 3]]], ['TR', [['TD', 4]]]]], ['TR', [['TD', 5]]], ['LI', [['LBody', 6]]], ['P', 7], ['P', 8], ['P', 9], ['P', 10], ['P', 11]]);
    for (const id of ['tables', 'tableHeaders', 'lists', 'headings']) assert.equal(stateOf(bad, id), 'fail', id);
    assert.deepEqual(bad.checks.find((c) => c.id === 'headings').pages, [0]);
  });

  await test('teks pengganti: kosong, nama file, dan yang tertutup teks pengganti induknya', async () => {
    const tree = [['Figure', 0, 'a'], ['Figure', 1, 'b'], ['Sect', [['Figure', 2, 'd']], 'c'], ...Array.from({ length: 9 }, (_, i) => ['P', i + 3])];
    const r = ok(await checkAccessibility({ filePath: makeTagged('g1.pdf', tree, { alt: { b: 'IMG_0042.JPG', c: 'Bagan', d: 'Bagan organisasi' } }) }));
    assert.deepEqual(r.figures.map((f) => f.problem), ['missing', 'file', '']);
    assert.equal(stateOf(r, 'alt'), 'fail');
    assert.equal(stateOf(r, 'altRead'), 'fail');
  });

  await test('susunan tag yang ada tetapi tidak diakui cukup diakui, tidak dibuat ulang', async () => {
    const file = makeTagged('t1.pdf', [['H1', 0], ...Array.from({ length: 11 }, (_, i) => ['P', i + 1])], { marked: false });
    assert.equal(ok(await checkAccessibility({ filePath: file })).tagged, false);
    const r = ok(await fixAccessibility({ filePath: file, outputPath: p('t2.pdf'), autoTag: true, language: 'id-ID' }));
    assert.equal(r.report.tagged, true);
    const { names, doc } = tagsIn(p('t2.pdf'));
    assert.deepEqual(names, ['Document', 'H1', ...Array(11).fill('P')]);
    doc.destroy();
  });

  await test('isi yang digambar di luar tag ditemukan, hiasan (Artifact) tidak dipersoalkan', async () => {
    const add = (name, extra) => {
      const file = makeTagged(name, Array.from({ length: 12 }, (_, i) => ['P', i]));
      const doc = core.openAuthenticatedPdf(mupdf, file, '');
      const page = doc.findPage(0);
      const old = page.get('Contents').readStream().asUint8Array();
      page.put('Contents', doc.addStream(Buffer.concat([Buffer.from(old), Buffer.from(`\n${extra}`)]), {}));
      fs.writeFileSync(p(`+${name}`), doc.saveToBuffer('compress').asUint8Array());
      doc.destroy();
      return p(`+${name}`);
    };
    assert.equal(stateOf(ok(await checkAccessibility({ filePath: add('i1.pdf', line('Tulisan lepas', 300, 300)) })), 'content'), 'fail');
    assert.equal(stateOf(ok(await checkAccessibility({ filePath: add('i2.pdf', `/Artifact BMC ${line('Halaman 1', 300, 30)} EMC`) })), 'content'), 'pass');
  });

  await test('dokumen terkunci: password diminta, izin pembaca layar dilaporkan, dan kuncinya dipertahankan', async () => {
    const file = makePdf('kunci.pdf', [rich], { save: 'compress,encrypt=aes-256,user-password=buka,owner-password=tuan,permissions=4' });
    assert.equal((await checkAccessibility({ filePath: file })).code, 'PASSWORD_REQUIRED');
    assert.equal((await checkAccessibility({ filePath: file, password: 'salah' })).code, 'PASSWORD_WRONG');
    const r = ok(await checkAccessibility({ filePath: file, password: 'buka' }));
    assert.equal(stateOf(r, 'permission'), 'fail');
    const fixed = ok(await fixAccessibility({ filePath: file, password: 'buka', outputPath: p('kunci2.pdf'), autoTag: true, title: 'Rahasia' }));
    assert.equal(fixed.report.tagged, true);
    assert.equal((await checkAccessibility({ filePath: p('kunci2.pdf') })).code, 'PASSWORD_REQUIRED');
    assert.deepEqual(looks(p('kunci2.pdf'), 'buka'), looks(file, 'buka'));
  });

  await test('file rusak dan file tanpa isi dijelaskan dengan bahasa biasa', async () => {
    fs.writeFileSync(p('rusak.pdf'), 'bukan pdf');
    const broken = await checkAccessibility({ filePath: p('rusak.pdf') });
    assert.equal(broken.ok, false);
    assert.doesNotMatch(broken.error, /mupdf|undefined|object|stream/i);
    assert.equal((await checkAccessibility({ filePath: p('tidak-ada.pdf') })).code, 'NOT_FOUND');
    const blank = ok(await checkAccessibility({ filePath: makePdf('kosong.pdf', ['']) }));
    assert.equal(blank.canTag, false);
  });

  await test('halaman selebar lima meter bisa diperiksa dan ditandai', async () => {
    const file = makePdf('denah.pdf', [rich], { build: (doc) => doc.findPage(0).put('MediaBox', [0, 0, 14400, 14400]) });
    assert.notEqual(stateOf(ok(await checkAccessibility({ filePath: file })), 'contrast'), undefined);
    const fixed = ok(await fixAccessibility({ filePath: file, outputPath: p('denah2.pdf'), autoTag: true, title: 'Denah' }));
    assert.equal(fixed.report.tagged, true);
  });

  fs.rmSync(root, { recursive: true, force: true });
  console.log(`Hasil: ${passed} lulus${process.exitCode ? ', ada yang gagal' : ''}`);
})();

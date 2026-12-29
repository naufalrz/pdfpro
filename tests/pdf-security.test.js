const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const core = require('../src/main/pdf-core');
const security = require('../src/main/pdf-security-engine');
const editor = require('../src/main/pdf-editor-engine');
const { writeScan, LETTER, LETTER_RULES } = require('./scan-page');

async function runTests() {
  const mupdf = await core.getMuPDF();
  const { Matrix, ColorSpace } = mupdf;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-security-test-'));
  const p = (name) => path.join(tmp, name);
  let total = 0;
  let passed = 0;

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

  // ===== bantuan =====================================================================================
  const open = (file, password = '') => core.openAuthenticatedPdf(mupdf, file, password);
  const line = (text, x, y, size = 12) => `BT /F1 ${size} Tf ${x} ${y} Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET`;
  const hexText = (text) => `<FEFF${Buffer.from(text, 'utf16le').swap16().toString('hex')}>`;

  /** Dokumen uji kosong beserta penyusun objeknya. */
  function newPdf() {
    const doc = new mupdf.PDFDocument();
    const name = (n) => doc.newName(n);
    const str = (s) => doc.newString(s);
    const arr = (...items) => {
      const list = doc.newArray();
      items.forEach((item) => list.push(item));
      return list;
    };
    const dict = (entries) => {
      const out = doc.newDictionary();
      for (const [key, value] of Object.entries(entries)) out.put(key, value);
      return out;
    };
    const obj = (entries) => doc.addObject(dict(entries));
    const stream = (data, entries = {}) => doc.addStream(data, dict(entries));
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    const fonts = (more = {}) => dict({ Font: dict({ F1: font, ...more }) });
    const form = (content, box, entries = {}) => stream(content, { Type: name('XObject'), Subtype: name('Form'), BBox: arr(...box), Resources: fonts(), ...entries });
    const image = (jpeg, width, height, entries = {}) => {
      const gray = jpeg.gray ? 'DeviceGray' : 'DeviceRGB';
      return doc.addRawStream(jpeg.bytes || jpeg, dict({ Type: name('XObject'), Subtype: name('Image'), Width: width, Height: height, BitsPerComponent: 8, ColorSpace: name(gray), Filter: name('DCTDecode'), ...entries }));
    };
    const page = (content, { resources = fonts(), box = [0, 0, 595, 842], rotate = 0, crop = null } = {}) => {
      const added = doc.addPage(box, rotate, resources, content);
      if (crop) added.put('CropBox', crop);
      doc.insertPage(-1, added);
      return doc.findPage(doc.countPages() - 1);
    };
    const annot = (page, entries) => {
      const ref = obj({ Type: name('Annot'), ...entries });
      const dictOfPage = page.resolve();
      if (dictOfPage.get('Annots').isNull()) dictOfPage.put('Annots', doc.newArray());
      dictOfPage.get('Annots').push(ref);
      return ref;
    };
    const file = (fileName, data) => obj({ Type: name('Filespec'), F: str(fileName), UF: str(fileName), EF: dict({ F: stream(data, { Type: name('EmbeddedFile') }) }) });
    const script = (code) => dict({ S: name('JavaScript'), JS: str(code) });
    const root = doc.getTrailer().get('Root');
    return { doc, name, str, arr, dict, obj, stream, font, fonts, form, image, page, annot, file, script, root };
  }

  function save(fileName, { doc }, options = 'compress') {
    fs.writeFileSync(p(fileName), Buffer.from(doc.saveToBuffer(options).asUint8Array()));
    doc.destroy();
    return p(fileName);
  }

  /** PDF berisi baris teks biasa; satu larik baris per halaman. */
  function textPdf(fileName, pages, options = {}) {
    const k = newPdf();
    for (const lines of pages) k.page([].concat(lines).map((text, i) => line(text, 60, 780 - i * 20)).join('\n'), options);
    return save(fileName, k);
  }

  function pageText(file, index = 0, password = '') {
    const doc = open(file, password);
    try {
      return doc.loadPage(index).toStructuredText('preserve-whitespace').asText();
    } finally {
      doc.destroy();
    }
  }

  /** Semua yang bisa dibaca orang dari sebuah file: byte mentah, setiap objek, dan setiap stream yang sudah diurai. */
  function everything(file, password = '') {
    const bytes = fs.readFileSync(file);
    const doc = open(file, password);
    const parts = [bytes.toString('latin1')];
    for (let n = 1; n < doc.countObjects(); n++) {
      const ref = doc.newIndirect(n);
      const value = ref.resolve();
      if (value.isNull()) continue;
      const text = value.toString(true);
      parts.push(text);
      for (const m of text.matchAll(/<FEFF([0-9A-F]+)>/g)) parts.push(Buffer.from(m[1], 'hex').swap16().toString('utf16le'));
      if (!ref.isStream()) continue;
      for (const read of ['readStream', 'readRawStream']) {
        try {
          parts.push(Buffer.from(ref[read]().asUint8Array()).toString('latin1'));
        } catch {
          // stream gambar tidak punya bentuk terurai
        }
      }
    }
    doc.destroy();
    return parts.join('\n');
  }

  function countImages(file) {
    const doc = open(file);
    let count = 0;
    for (let n = 1; n < doc.countObjects(); n++) {
      const ref = doc.newIndirect(n);
      if (ref.isStream() && ref.get('Subtype').isName() && ref.get('Subtype').asName() === 'Image') count++;
    }
    doc.destroy();
    return count;
  }

  function render(file, index = 0, { scale = 1, password = '' } = {}) {
    const doc = open(file, password);
    const pixmap = doc.loadPage(index).toPixmap(Matrix.scale(scale, scale), ColorSpace.DeviceRGB, false, true);
    const out = { data: Buffer.from(pixmap.getPixels()), width: pixmap.getWidth(), height: pixmap.getHeight(), stride: pixmap.getStride() };
    doc.destroy();
    return out;
  }
  const inBox = (x, y, [x0, y0, x1, y1]) => x >= x0 && x < x1 && y >= y0 && y < y1;
  /** Selisih warna terbesar di luar `boxes` (piksel). */
  function worstDifference(a, b, boxes = []) {
    assert.deepEqual([a.width, a.height], [b.width, b.height]);
    let worst = 0;
    for (let y = 0; y < a.height; y++) {
      for (let x = 0; x < a.width; x++) {
        if (boxes.some((box) => inBox(x, y, box))) continue;
        for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(a.data[y * a.stride + x * 3 + c] - b.data[y * b.stride + x * 3 + c]));
      }
    }
    return worst;
  }
  /** Rentang terang-gelap di dalam satu kotak: 0 berarti polos. */
  function contrast({ data, stride }, [x0, y0, x1, y1], channels = 3) {
    let [low, high] = [255, 0];
    for (let y = y0; y < y1; y++) {
      for (let at = y * stride + x0 * channels; at < y * stride + x1 * channels; at++) {
        low = Math.min(low, data[at]);
        high = Math.max(high, data[at]);
      }
    }
    return high - low;
  }
  const pixelAt = ({ data, stride }, x, y) => [...data.subarray(y * stride + x * 3, y * stride + x * 3 + 3)];

  const ok = (res) => {
    assert.equal(res.ok, true, res.error);
    return res;
  };
  /** Pastikan `pattern` tidak ada; yang dicetak saat gagal hanya potongan yang ditemukan, bukan seluruh isi file. */
  const lacks = (text, pattern, note = 'masih ada yang seharusnya hilang') => assert.deepEqual([...new Set(text.match(new RegExp(pattern.source, `${pattern.flags}g`)) || [])], [], note);
  const fails = (res, code) => {
    assert.equal(res.ok, false, 'seharusnya gagal');
    assert.equal(res.code, code, res.error);
    assert.doesNotMatch(res.error, /undefined|null|cannot|error:/i);
    return res;
  };

  // ===== dokumen uji =================================================================================
  const NAME = 'Budi Santoso';

  /** JPEG berbintik (mudah terlihat bila bergeser atau buram) dengan EXIF, komentar, dan data di belakang gambarnya. */
  function photo(width, height, note = '') {
    const pixmap = new mupdf.Pixmap(ColorSpace.DeviceRGB, [0, 0, width, height], false);
    const data = pixmap.getPixels();
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dark = ((x >> 3) * 7 + (y >> 3) * 13) % 5 < 2;
        data.set(dark ? [30, 60, 120] : [225, 215, 190], y * pixmap.getStride() + x * 3);
      }
    }
    const jpeg = Buffer.from(pixmap.asJPEG(92, false));
    pixmap.destroy();
    if (!note) return jpeg;
    const segment = (marker, body) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
    return Buffer.concat([jpeg.subarray(0, 2), segment(0xe1, Buffer.from(`Exif\0\0KAMERA ${note}`)), segment(0xfe, Buffer.from(`KOMENTAR ${note}`)), jpeg.subarray(2), Buffer.from(`EKOR ${note}`)]);
  }

  /** Dokumen yang memuat setiap jenis data tersembunyi. Semua isi yang harus hilang mengandung kata RHS. */
  function dirtyPdf(fileName) {
    const k = newPdf();
    const { doc, name, str, arr, dict, obj, root } = k;
    const picture = k.image(photo(120, 64, 'RHS-FOTO'), 120, 64);
    picture.resolve().put('Metadata', k.stream('<x:xmpmeta xmlns:x="adobe:ns:meta/">RHS-XMPGAMBAR</x:xmpmeta>', { Type: name('Metadata'), Subtype: name('XML') }));
    const shown = obj({ Type: name('OCG'), Name: str('Layer tampil') });
    const hidden = obj({ Type: name('OCG'), Name: str('Layer RHS-LAYER') });
    root.put('OCProperties', dict({ OCGs: arr(shown, hidden), D: dict({ ON: arr(shown), OFF: arr(hidden), Order: arr(shown, hidden) }) }));
    const resources = dict({ Font: dict({ F1: k.font }), XObject: dict({ Im: picture }), Properties: dict({ On: shown, Off: hidden }) });
    const first = k.page(
      [
        line('Teks biasa yang harus tetap ada', 60, 780, 14),
        'q 120 0 0 64 60 690 cm /Im Do Q',
        `1 g ${line('RHS-PUTIH', 60, 660)} 0 g`,
        'BT /F1 12 Tf 3 Tr 60 640 Td (RHS-MODE3) Tj 0 Tr ET',
        `${line('RHS-TERTIMPA', 60, 620)} 1 g 55 615 120 16 re f 0 g`,
        line('RHS-KECIL', 60, 560, 0.1),
        line('Catatan kaki kecil', 60, 545, 5),
        `/OC /On BDC ${line('Isi layer tampil', 60, 600)} EMC`,
        `/OC /Off BDC ${line('RHS-ISILAYER', 60, 580)} EMC`,
        line('RHS-LUARHALAMAN', 60, -40),
      ].join('\n'),
      { resources }
    );
    const second = k.page(line('RHS-REVISILAMA', 60, 780));

    k.annot(first, { Subtype: name('Text'), Rect: arr(300, 700, 320, 720), Contents: str('RHS-KOMENTAR'), T: str('Pemeriksa') });
    k.annot(first, { Subtype: name('FileAttachment'), Rect: arr(500, 700, 520, 720), FS: k.file('catatan.txt', 'RHS-LAMPIRAN1') });
    k.annot(first, { Subtype: name('Link'), Rect: arr(60, 775, 260, 795), A: dict({ S: name('URI'), URI: str('https://contoh.id/tetap') }) });
    k.annot(first, { Subtype: name('Link'), Rect: arr(60, 450, 160, 470), A: dict({ S: name('Launch'), F: str('rhs-program.exe'), Next: k.script('RHS-JSTAUTAN') }) });
    const field = k.annot(first, {
      Subtype: name('Widget'), FT: name('Tx'), T: str('nama'), V: str('Siti Aminah'), Rect: arr(100, 495, 250, 515), F: 4, DA: str('/F1 12 Tf 0 g'),
      AP: dict({ N: k.form(line('Siti Aminah', 2, 5), [0, 0, 150, 20]) }), AA: dict({ K: k.script('RHS-JSKOLOM') }),
    });
    root.put('AcroForm', obj({ Fields: arr(field), DA: str('/F1 12 Tf 0 g'), DR: k.fonts() }));

    first.resolve().put('AA', dict({ O: k.script('RHS-JSHALAMAN') }));
    first.resolve().put('Thumb', k.stream(Buffer.alloc(27, 77), { Width: 3, Height: 3, BitsPerComponent: 8, ColorSpace: name('DeviceRGB') }));
    first.resolve().put('PieceInfo', dict({ AplikasiX: dict({ Private: str('RHS-PIECEINFO') }) }));
    root.put('Names', dict({ EmbeddedFiles: dict({ Names: arr(str('gaji.xlsx'), k.file('gaji.xlsx', 'RHS-LAMPIRAN2')) }), JavaScript: dict({ Names: arr(str('init'), k.script('RHS-JSDOKUMEN')) }) }));
    root.put('OpenAction', k.script('RHS-JSBUKA'));
    root.put('Metadata', k.stream('<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator><rdf:Seq><rdf:li>RHS-XMP</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>', { Type: name('Metadata'), Subtype: name('XML') }));
    const chapter = obj({ Title: str('RHS-BOOKMARK'), Dest: arr(first, name('Fit')) });
    const outline = obj({ Type: name('Outlines'), First: chapter, Last: chapter, Count: 1 });
    chapter.resolve().put('Parent', outline);
    root.put('Outlines', outline);
    doc.getTrailer().put('Info', obj({ Title: str('RHS-JUDUL'), Author: str('RHS-PENULIS'), Proyek: str('RHS-PROYEK') }));
    void second;
    const file = save(fileName, k);

    // Revisi kedua ditambahkan di belakang file, jadi isi halaman 2 yang lama masih tertinggal.
    const again = open(file);
    again.findPage(1).resolve().put('Contents', again.addStream(line('Halaman kedua sudah direvisi', 60, 780), {}));
    fs.writeFileSync(file, Buffer.from(again.saveToBuffer('incremental,compress').asUint8Array()));
    again.destroy();
    return file;
  }

  /** Dokumen dengan satu nama di halaman dan di setiap tempat lain yang ikut terkirim bersama file. */
  async function leakyPdf(fileName) {
    const k = newPdf();
    const { doc, name, str, arr, dict, obj, root } = k;
    const layer = obj({ Type: name('OCG'), Name: str(`Layer ${NAME}`) });
    root.put('OCProperties', dict({ OCGs: arr(layer), D: dict({ ON: arr(), OFF: arr(layer) }) }));
    const resources = dict({
      Font: dict({ F1: k.font }),
      XObject: dict({ Kop: k.form(line(`Kop surat ${NAME} cabang`, 0, 5), [0, 0, 300, 20]), Sisa: k.form(line(`Tak digambar ${NAME}`, 0, 5), [0, 0, 300, 20]) }),
      Properties: dict({ L1: layer }),
    });
    const first = k.page(
      [
        `/P <</MCID 0>> BDC ${line(`Surat untuk ${NAME} di Palangka Raya`, 60, 780)} EMC`,
        `/Span <</ActualText ${hexText(NAME)}>> BDC ${line('BSxx', 60, 760)} EMC`,
        'q 1 0 0 1 60 730 cm /Kop Do Q',
        `/OC /L1 BDC ${line(`Layer tersembunyi ${NAME}`, 60, 710)} EMC`,
        `/Figure <</MCID 1 /Alt ${hexText(`Foto ${NAME}`)}>> BDC 0.8 g 60 640 80 40 re f 0 g EMC`,
        line('Baris ini harus tetap ada', 60, 600),
      ].join('\n'),
      { resources }
    );
    const second = k.page(line('Halaman kedua tanpa nama', 60, 780));

    k.annot(first, { Subtype: name('Text'), Rect: arr(300, 770, 320, 790), Contents: str(`Tanya ${NAME} dulu`), T: str(NAME), RC: str('<body xmlns="http://www.w3.org/1999/xhtml"><p>Tanya <b>Budi</b> Santoso dulu</p></body>') });
    k.annot(first, { Subtype: name('FreeText'), Rect: arr(300, 720, 500, 740), Contents: str(`Untuk ${NAME} saja`), DA: str('/F1 12 Tf 0 g'), AP: dict({ N: k.form(line(`Untuk ${NAME} saja`, 2, 5), [0, 0, 200, 20]) }) });
    k.annot(first, { Subtype: name('Link'), Rect: arr(60, 560, 200, 575), A: dict({ S: name('URI'), URI: str('mailto:info@contoh.id?subject=Budi%20Santoso') }) });
    k.annot(first, { Subtype: name('Link'), Rect: arr(60, 595, 200, 612), A: dict({ S: name('URI'), URI: str('https://contoh.id/aman') }) });
    k.annot(first, { Subtype: name('Link'), Rect: arr(60, 540, 200, 555), Dest: str(`bab ${NAME}`) });
    const widget = (entries) => k.annot(first, { Subtype: name('Widget'), F: 4, DA: str('/F1 12 Tf 0 g'), ...entries });
    const text = widget({ FT: name('Tx'), T: str('nama'), V: str(NAME), DV: str(NAME), TU: str(`Isi ${NAME}`), Rect: arr(300, 560, 500, 580), AP: dict({ N: k.form(`/Tx BMC ${line(NAME, 2, 5)} EMC`, [0, 0, 200, 20]) }) });
    const choice = widget({ FT: name('Ch'), T: str('pilih'), V: str('Ani'), Opt: arr(str('Ani'), str(NAME)), Rect: arr(300, 530, 500, 550), AP: dict({ N: k.form(line('Ani', 2, 5), [0, 0, 200, 20]) }) });
    const state = `${NAME} setuju`;
    const check = widget({ FT: name('Btn'), T: str('cek'), V: name(state), AS: name(state), Rect: arr(300, 500, 310, 510), AP: dict({ N: dict({ [state]: k.form('0 0 10 10 re f', [0, 0, 10, 10]), Off: k.form('0 0 10 10 re S', [0, 0, 10, 10]) }) }) });
    root.put('AcroForm', obj({ Fields: arr(text, choice, check), DA: str('/F1 12 Tf 0 g'), DR: k.fonts(), XFA: k.stream(`<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><nama>${NAME}</nama><lain>tetap</lain></xfa:datasets>`) }));

    const zip = new JSZip();
    zip.file('word/document.xml', '<w:document><w:p><w:r><w:t>Budi</w:t></w:r><w:r><w:t xml:space="preserve"> Santoso</w:t></w:r></w:p></w:document>');
    const letter = await zip.generateAsync({ type: 'nodebuffer' });
    root.put('Names', dict({
      Dests: dict({ Names: arr(str(`bab ${NAME}`), arr(second, name('Fit'))) }),
      EmbeddedFiles: dict({ Names: arr(str('harga.csv'), k.file('harga.csv', 'barang;harga\nPupuk;1000'), str('surat.docx'), k.file('surat.docx', letter)) }),
      JavaScript: dict({ Names: arr(str('init'), k.script(`var pemilik = "${NAME}";`)) }),
    }));
    root.put('Metadata', k.stream(`<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator><rdf:Seq><rdf:li>${NAME}</rdf:li></rdf:Seq></dc:creator><dc:title><rdf:Alt><rdf:li xml:lang="x-default">Judul tetap</rdf:li></rdf:Alt></dc:title></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`, { Type: name('Metadata'), Subtype: name('XML') }));
    const chapter = obj({ Title: str(`Bab tentang ${NAME}`), Dest: str(`bab ${NAME}`) });
    const outline = obj({ Type: name('Outlines'), First: chapter, Last: chapter, Count: 1 });
    chapter.resolve().put('Parent', outline);
    root.put('Outlines', outline);
    doc.getTrailer().put('Info', obj({ Title: str('Judul tetap'), Author: str(NAME), Catatan: str(`oleh ${NAME}, 2026`) }));

    const tree = obj({ Type: name('StructTreeRoot') });
    const part = obj({ Type: name('StructElem'), S: name('Document'), P: tree });
    const paragraph = obj({ Type: name('StructElem'), S: name('P'), P: part, Pg: first, K: 0, ActualText: str('Bunyi surat lengkap') });
    const figure = obj({ Type: name('StructElem'), S: name('Figure'), P: part, Pg: first, K: 1, Alt: str(`Foto ${NAME} tersenyum`) });
    part.resolve().put('K', arr(paragraph, figure));
    tree.resolve().put('K', part);
    tree.resolve().put('ParentTree', dict({ Nums: arr(0, arr(paragraph, figure)) }));
    first.resolve().put('StructParents', 0);
    root.put('StructTreeRoot', tree);
    return save(fileName, k);
  }

  const leaks = (file, password) => [...everything(file, password).matchAll(/budi[\s_%0-9#]{0,4}santoso/gi)].length;

  console.log('\nMenjalankan pengujian keamanan PDF (proteksi, metadata, data tersembunyi, sensor)...\n');
  try {
    // ===== proteksi ==================================================================================
    const contract = textPdf('kontrak.pdf', [['Isi kontrak rahasia'], ['Halaman dua']]);

    await test('Proteksi: batasan izin tanpa Password Izin yang berbeda ditolak, bukan dipasang percuma', async () => {
      for (const extra of [{}, { ownerPassword: 'buka123' }]) {
        const res = await security.protectPdf({ filePath: contract, userPassword: 'buka123', ...extra, permissions: { print: 'none', copy: false }, outputPath: p('percuma.pdf') });
        fails(res, 'OWNER_PASSWORD_NEEDED');
        assert.equal(fs.existsSync(p('percuma.pdf')), false);
      }
      // Tanpa batasan, password buka saja memang cukup.
      const plain = ok(await security.protectPdf({ filePath: contract, userPassword: 'buka123', outputPath: p('buka-saja.pdf') }));
      assert.equal(plain.needsOpenPassword, true);
    });

    await test('Proteksi: izin berlaku untuk pembaca dan pemilik tetap berhak penuh; default AES-256 R6', async () => {
      const permissions = { print: 'low', copy: false, modify: false, annotate: false, fillForms: true, assemble: false, accessibility: true };
      const res = ok(await security.protectPdf({ filePath: contract, userPassword: 'buka', ownerPassword: 'pemilik', permissions, outputPath: p('izin.pdf') }));
      assert.equal(res.verified, true);
      const reader = mupdf.Document.openDocument(fs.readFileSync(p('izin.pdf')), 'application/pdf').asPDF();
      assert.equal(reader.needsPassword(), true);
      assert.equal(reader.authenticatePassword('salah'), 0);
      assert.equal(reader.authenticatePassword('buka'), 2, 'password buka tidak boleh memberi hak pemilik');
      const allowed = Object.fromEntries(['print', 'print-hq', 'copy', 'edit', 'annotate', 'form', 'assemble', 'accessibility'].map((key) => [key, Boolean(reader.hasPermission(key))]));
      assert.deepEqual(allowed, { print: true, 'print-hq': false, copy: false, edit: false, annotate: false, form: true, assemble: false, accessibility: true });
      assert.match(reader.loadPage(0).toStructuredText().asText(), /Isi kontrak rahasia/);
      const encrypt = reader.getTrailer().get('Encrypt');
      assert.deepEqual([encrypt.get('V').asNumber(), encrypt.get('R').asNumber(), encrypt.get('CF', 'StdCF', 'CFM').asName()], [5, 6, 'AESV3']);
      const owner = mupdf.Document.openDocument(fs.readFileSync(p('izin.pdf')), 'application/pdf').asPDF();
      assert.ok(owner.authenticatePassword('pemilik') & 4);
      reader.destroy();
      owner.destroy();
    });

    await test('Proteksi: password dengan koma, sama dengan, spasi, dan huruf non-ASCII diterima', async () => {
      for (const [i, password] of ['a,b=c', 'user-password=x,encrypt=none', ' spasi di ujung ', 'sandi é ñ ü', '密码パスワード', 'kunci🔑'].entries()) {
        const out = p(`sandi-${i}.pdf`);
        ok(await security.protectPdf({ filePath: contract, userPassword: password, ownerPassword: `pemilik ${password}`, permissions: { print: false }, outputPath: out }));
        const doc = mupdf.Document.openDocument(fs.readFileSync(out), 'application/pdf').asPDF();
        assert.equal(doc.authenticatePassword(password.replace(/.$/u, '')), 0, `"${password}" yang terpotong tidak boleh diterima`);
        assert.equal(doc.authenticatePassword(password), 2, password);
        assert.equal(doc.hasPermission('print'), false);
        assert.match(doc.loadPage(1).toStructuredText().asText(), /Halaman dua/);
        doc.destroy();
        const owner = mupdf.Document.openDocument(fs.readFileSync(out), 'application/pdf').asPDF();
        assert.ok(owner.authenticatePassword(`pemilik ${password}`) & 4);
        owner.destroy();
      }
    });

    await test('Proteksi: dokumen yang sudah terkunci bisa dikunci ulang, termasuk dengan AES-128 dan RC4', async () => {
      const locked = p('terkunci.pdf');
      ok(await security.protectPdf({ filePath: contract, userPassword: 'lama', outputPath: locked }));
      fails(await security.protectPdf({ filePath: locked, openPassword: 'keliru', userPassword: 'baru', outputPath: p('gagal.pdf') }), 'PASSWORD_WRONG');
      fails(await security.protectPdf({ filePath: locked, userPassword: 'baru', outputPath: p('gagal.pdf') }), 'PASSWORD_REQUIRED');
      assert.equal(fs.existsSync(p('gagal.pdf')), false);
      for (const [encryption, method] of [['aes-256', /AES-256/], ['aes-128', /AES-128/], ['rc4-128', /RC4-128/]]) {
        const out = p(`ulang-${encryption}.pdf`);
        ok(await security.protectPdf({ filePath: locked, openPassword: 'lama', userPassword: 'baru,é', ownerPassword: 'pemilik', encryption, permissions: { copy: false, print: 'high' }, outputPath: out }));
        const props = ok(await security.getDocumentProperties({ filePath: out, password: 'baru,é' }));
        assert.match(props.security.method, method);
        assert.deepEqual([props.security.permissions.copy, props.security.printing], [false, 'high']);
        assert.match(pageText(out, 0, 'baru,é'), /Isi kontrak rahasia/);
        assert.throws(() => open(out, 'lama'));
      }
      fails(await security.protectPdf({ filePath: contract, outputPath: p('gagal.pdf') }), 'PASSWORD_NEEDED');
      fails(await security.protectPdf({ filePath: contract, userPassword: 'x'.repeat(128), outputPath: p('gagal.pdf') }), 'PASSWORD_TOO_LONG');
    });

    // ===== metadata dan properti =====================================================================
    const readXmp = (doc) => Buffer.from(doc.getTrailer().get('Root', 'Metadata').readStream().asUint8Array()).toString('utf8');

    await test('Metadata: Info dan XMP selalu sama, termasuk Unicode dan properti khusus', async () => {
      const k = newPdf();
      k.page(line('Laporan', 60, 780));
      k.doc.getTrailer().put('Info', k.obj({ Title: k.str('Judul lama'), Author: k.str('Penulis lama'), Bagian: k.str('Keuangan') }));
      k.root.put('Metadata', k.stream('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmpRights="http://ns.adobe.com/xap/1.0/rights/"><dc:title><rdf:Alt><rdf:li xml:lang="x-default">Judul lama</rdf:li></rdf:Alt></dc:title><dc:creator><rdf:Seq><rdf:li>Penulis lama</rdf:li></rdf:Seq></dc:creator><xmpRights:Marked>True</xmpRights:Marked></rdf:Description></rdf:RDF></x:xmpmeta>', { Type: k.name('Metadata'), Subtype: k.name('XML') }));
      const src = save('meta.pdf', k);
      const title = 'Rencana “2026” é 計画 <A & B>';
      const res = ok(await security.editMetadata({ filePath: src, metadata: { title, author: 'Ani; Budi', keywords: 'sawit, kebun', creationDate: '2026-01-02T03:04:05Z', custom: { 'Nomor Kontrak': 'KTR/01', Bagian: null } }, outputPath: p('meta-baru.pdf') }));
      const doc = open(res.outputPath);
      assert.equal(doc.getMetaData('info:Title'), title);
      const xmp = readXmp(doc);
      lacks(xmp, /Judul lama|Penulis lama/);
      assert.ok(xmp.includes('Rencana “2026” é 計画 &lt;A &amp; B&gt;'), xmp);
      const info = doc.getTrailer().get('Info').resolve();
      assert.equal(info.get('Nomor Kontrak').asString(), 'KTR/01');
      assert.equal(info.get('Bagian').isNull(), true);
      assert.match(info.get('ModDate').asString(), /^D:20\d\d/);
      assert.match(xmp, /<xmpRights:Marked>True<\/xmpRights:Marked>/, 'isi XMP yang tidak disentuh harus tetap ada');
      assert.match(xmp, /KTR\/01/);
      doc.destroy();
      const props = ok(await security.getDocumentProperties({ filePath: res.outputPath }));
      assert.deepEqual([res.metadata.title, props.metadata.title, props.metadata.author, props.metadata.keywords], [title, title, 'Ani; Budi', 'sawit, kebun']);
      assert.equal(props.metadata.creationDate, '2026-01-02T03:04:05.000Z');
      assert.deepEqual(props.customProperties, { 'Nomor Kontrak': 'KTR/01' });
      assert.deepEqual(props.xmp.outOfSync, []);
    });

    await test('Metadata: tampilan awal dan bahasa tersimpan, dan kolom yang tidak disebut tidak berubah', async () => {
      const src = ok(await security.editMetadata({ filePath: contract, metadata: { title: 'Kontrak', author: 'Legal' }, outputPath: p('lihat-0.pdf') })).outputPath;
      const initialView = { pageMode: 'bookmarks', pageLayout: 'TwoPageRight', openPage: 2, zoom: '125', hideToolbar: true, displayDocTitle: true };
      const res = ok(await security.editMetadata({ filePath: src, initialView, language: 'id-ID', outputPath: p('lihat.pdf') }));
      const doc = open(res.outputPath);
      const root = doc.getTrailer().get('Root').resolve();
      assert.equal(root.get('PageMode').asName(), 'UseOutlines');
      assert.equal(root.get('PageLayout').asName(), 'TwoPageRight');
      assert.equal(root.get('Lang').asString(), 'id-ID');
      assert.deepEqual(['HideToolbar', 'DisplayDocTitle'].map((key) => root.get('ViewerPreferences', key).asBoolean()), [true, true]);
      const action = root.get('OpenAction').isArray() ? root.get('OpenAction') : root.get('OpenAction', 'D');
      assert.equal(action.get(0).asIndirect(), doc.findPage(1).asIndirect());
      assert.equal(action.get(4).asNumber(), 1.25);
      doc.destroy();
      const props = ok(await security.getDocumentProperties({ filePath: res.outputPath }));
      assert.deepEqual([props.metadata.title, props.metadata.author, props.language, props.initialView.openPage, String(props.initialView.zoom)], ['Kontrak', 'Legal', 'id-ID', 2, '125']);
    });

    await test('Properti dokumen: kertas, font, enkripsi, dan isi khusus dilaporkan sesuai isinya', async () => {
      const k = newPdf();
      const embedded = k.doc.addFont(new mupdf.Font('Courier'));
      k.page(line('Potret', 60, 780), { resources: k.fonts({ F2: embedded }) });
      k.page(line('Mendatar', 60, 500), { rotate: 90 });
      k.page(line('Letter', 60, 700), { box: [0, 0, 612, 792] });
      const mixed = save('campuran.pdf', k);
      const props = ok(await security.getDocumentProperties({ filePath: mixed }));
      assert.equal(props.fileSize, fs.statSync(mixed).size);
      assert.equal(props.pageCount, 3);
      assert.deepEqual(props.pageSizes.map((s) => [s.label, Math.round(s.widthMm), Math.round(s.heightMm), s.pages]), [['A4 potret', 210, 297, '1'], ['A4 lanskap', 297, 210, '2'], ['Letter potret', 216, 279, '3']]);
      const font = (name) => props.fonts.find((f) => f.name.includes(name));
      assert.deepEqual([font('Helvetica').embedded, font('Courier') || props.fonts.some((f) => f.embedded)].map(Boolean), [false, true]);
      assert.equal(props.security.encrypted, false);
      assert.equal(props.fastWebView, false);

      const dirty = ok(await security.getDocumentProperties({ filePath: dirtyPdf('properti.pdf') }));
      const { contents } = dirty;
      assert.deepEqual([contents.attachments, contents.layers, contents.bookmarks, contents.comments, contents.formFields, contents.signatures], [2, 2, 1, 1, 1, 0]);
      assert.deepEqual([...contents.attachmentNames].sort(), ['catatan.txt', 'gaji.xlsx']);
      assert.ok(contents.javascript >= 4);
      assert.deepEqual(dirty.xmp.outOfSync.includes('title'), true, 'XMP yang basi harus diberitahukan');

      const locked = ok(await security.protectPdf({ filePath: mixed, ownerPassword: 'pemilik', permissions: { print: 'none', copy: true }, outputPath: p('izin-saja.pdf') }));
      const sec = ok(await security.getDocumentProperties({ filePath: locked.outputPath })).security;
      assert.deepEqual([sec.encrypted, sec.needsOpenPassword, sec.openedAs, sec.restricted, sec.permissions.print, sec.permissions.copy], [true, false, 'user', true, false, true]);
      assert.equal(ok(await security.getDocumentProperties({ filePath: locked.outputPath, password: 'pemilik' })).security.openedAs, 'owner');
    });

    // ===== data tersembunyi ==========================================================================
    await test('Data tersembunyi: setiap jenis ditemukan beserta contohnya', async () => {
      const report = ok(await security.inspectHiddenData({ filePath: dirtyPdf('kotor.pdf') }));
      const { counts } = report;
      for (const id of ['metadata', 'xmp', 'attachments', 'javascript', 'actions', 'hiddenText', 'hiddenLayers', 'offPage', 'revisions', 'thumbnails', 'pieceInfo', 'comments', 'formFields', 'bookmarks']) assert.ok(counts[id] > 0, id);
      assert.deepEqual([counts.attachments, counts.hiddenLayers, counts.thumbnails, counts.comments, counts.formFields, counts.bookmarks], [2, 1, 1, 1, 1, 1]);
      const samples = (id) => report.categories.find((c) => c.id === id).samples.join(' ');
      for (const word of ['RHS-PUTIH', 'RHS-MODE3', 'RHS-TERTIMPA', 'RHS-KECIL']) assert.ok(samples('hiddenText').includes(word), word);
      assert.doesNotMatch(samples('hiddenText'), /Teks biasa|layer tampil|Catatan kaki/);
      assert.match(samples('offPage'), /RHS-LUARHALAMAN/);
      const clean = ok(await security.inspectHiddenData({ filePath: textPdf('bersih.pdf', [['Teks biasa']]), categories: ['javascript', 'attachments', 'hiddenText', 'offPage', 'comments'] }));
      assert.equal(clean.totalFound, 0);
    });

    await test('Data tersembunyi: teks 0,1 pt ditemukan dan dihapus sebanyak apa pun barisnya', async () => {
      const notice = ['Yth. pelanggan,', 'Tagihan bulan Maret 2026 sudah terbit.', 'Mohon dibayar sebelum tanggal 20.', 'Hormat kami, Bagian Penagihan'].map((text, i) => line(text, 60, 780 - i * 15, 11)).join('\n');
      const data = ['Budi Santoso NIK 3174051203900001 Jalan Melati 12 Bandung', 'Siti Aminah NIK 3174051203900002 Jalan Mawar 3 Bogor', 'Andi Wijaya NIK 3174051203900003 Jalan Kenanga 8 Depok'];
      const hidden = newPdf();
      hidden.page(`${notice}\n${data.map((text, i) => line(text, 300, 700 - i * 0.2, 0.1)).join('\n')}`);
      const src = save('tagihan-teks-kecil.pdf', hidden);
      assert.ok(ok(await security.inspectHiddenData({ filePath: src })).counts.hiddenText >= 100, 'tiga baris 0,1 pt melebihi huruf yang tampak');
      ok(await security.sanitizePdf({ filePath: src, categories: 'all', outputPath: p('tagihan-bersih.pdf') }));
      assert.doesNotMatch(everything(p('tagihan-bersih.pdf')), /317405120390000/);
    });

    await test('Data tersembunyi: label denah yang diperkecil dan teks mikro tetap tampak dan tidak dihapus', async () => {
      // Denah A0 diperkecil ke 480 pt: nama ruangnya 0,8 pt di halaman, kecil tetapi terbaca bila diperbesar.
      const report = newPdf();
      const rooms = ['R. Rapat Direksi', 'R. Server', 'Gudang Arsip', 'Lobi Utama', 'R. Keuangan', 'Pantri'].map((name, i) => line(name, 300 + (i % 3) * 1000, 1800 - Math.floor(i / 3) * 900, 5.7)).join('\n');
      const plan = report.form(`0 0 0 RG 8 w 100 100 3170 2184 re S 1100 100 m 1100 2284 l S 2100 100 m 2100 2284 l S 100 1300 m 3270 1300 l S\n${rooms}`, [0, 0, 3370, 2384]);
      report.page([line('Laporan Pemeriksaan Gedung', 60, 780, 16), line('Pemeriksaan dilakukan oleh Budi Santoso pada tanggal 3 Maret 2026.', 60, 750, 11), line('Kondisi bangunan secara umum baik dan layak digunakan.', 60, 735, 11), line('Denah lantai satu terlampir di bawah ini.', 60, 720, 11), line('Catatan: dokumen ini sah tanpa tanda tangan basah.', 60, 60, 5), `q ${480 / 3370} 0 0 ${480 / 3370} 60 300 cm /Denah Do Q`].join('\n'), { resources: report.dict({ Font: report.dict({ F1: report.font }), XObject: report.dict({ Denah: plan }) }) });
      // Sertifikat berbingkai teks mikro 0,6 pt.
      const micro = 'SERTIFIKAT LSP NASIONAL '.repeat(30);
      report.page([line(micro, 40, 40, 0.6), line(micro, 40, 42, 0.6), line(micro, 40, 800, 0.6), line('SERTIFIKAT', 150, 650, 28), line('Diberikan kepada Budi Santoso', 120, 560, 14)].join('\n'));
      const drawing = save('laporan-denah.pdf', report);
      assert.equal(ok(await security.inspectHiddenData({ filePath: drawing })).counts.hiddenText, 0);
      ok(await security.sanitizePdf({ filePath: drawing, categories: 'all', outputPath: p('laporan-denah-bersih.pdf') }));
      const left = everything(p('laporan-denah-bersih.pdf'));
      for (const word of ['R. Rapat Direksi', 'Gudang Arsip', 'SERTIFIKAT LSP', 'Catatan: dokumen']) assert.ok(left.includes(word), word);
    });

    await test('Sanitasi total: lampiran, JavaScript, OpenAction, revisi lama, dan sisanya tidak bisa dibaca lagi', async () => {
      const src = dirtyPdf('kotor-semua.pdf');
      assert.match(everything(src), /RHS-LAMPIRAN2/);
      const res = ok(await security.sanitizePdf({ filePath: src, categories: 'all', outputPath: p('bersih-semua.pdf') }));
      assert.equal(res.verified, true);
      assert.deepEqual(res.remaining, {});
      const left = everything(res.outputPath);
      lacks(left, /RHS-[A-Z0-9]+|rhs-program/);
      lacks(left, /\/(JavaScript|OpenAction|EmbeddedFile|Launch|Thumb|PieceInfo|Metadata|Info)\b/);
      assert.equal((fs.readFileSync(res.outputPath, 'latin1').match(/startxref/g) || []).length, 1, 'tidak boleh disimpan bertahap');
      const text = pageText(res.outputPath);
      for (const keep of ['Teks biasa yang harus tetap ada', 'Isi layer tampil', 'Catatan kaki kecil', 'Siti Aminah']) assert.ok(text.includes(keep), keep);
      assert.match(pageText(res.outputPath, 1), /sudah direvisi/);
      const doc = open(res.outputPath);
      assert.equal(doc.loadPage(0).getLinks().some((l) => l.getURI() === 'https://contoh.id/tetap'), true);
      doc.destroy();
      // Ikon komentar dan lampiran memang hilang; sisanya harus tampak sama persis.
      const gone = [[295, 115, 325, 150], [495, 115, 525, 150]];
      assert.ok(worstDifference(render(src), render(res.outputPath), gone) <= 8);
      const again = ok(await security.inspectHiddenData({ filePath: res.outputPath }));
      assert.equal(again.hiddenFound, 0, JSON.stringify(again.counts));
    });

    await test('Metadata mode sanitasi: lampiran, JavaScript, dan OpenAction ikut dibuang, bukan hanya properti', async () => {
      const res = ok(await security.editMetadata({ filePath: dirtyPdf('kotor-meta.pdf'), mode: 'sanitize', outputPath: p('bersih-meta.pdf') }));
      const left = everything(res.outputPath);
      lacks(left, /RHS-(?!KOMENTAR|BOOKMARK)[A-Z0-9]+|\/(JavaScript|OpenAction|EmbeddedFile)\b/);
      for (const visible of ['RHS-KOMENTAR', 'RHS-BOOKMARK']) assert.ok(left.includes(visible), `${visible} tampak bagi pembaca, jadi tidak dihapus diam-diam`);
      assert.deepEqual([res.metadata.title, res.metadata.author], ['', '']);
      assert.match(pageText(res.outputPath), /Teks biasa yang harus tetap ada/);
    });

    await test('Sanitasi sebagian: hanya jenis yang dipilih yang dihapus, dan sisanya dilaporkan', async () => {
      const src = dirtyPdf('kotor-sebagian.pdf');
      const res = ok(await security.sanitizePdf({ filePath: src, categories: ['javascript', 'attachments'], outputPath: p('sebagian.pdf') }));
      const left = everything(res.outputPath);
      lacks(left, /RHS-JS\w+|RHS-LAMPIRAN\d/);
      for (const keep of ['RHS-KOMENTAR', 'RHS-JUDUL', 'RHS-PUTIH', 'RHS-BOOKMARK']) assert.ok(left.includes(keep), keep);
      assert.ok(res.kept.comments > 0 && res.kept.hiddenText > 0);
      assert.match((res.warnings || []).join(' '), /Tidak ikut dibersihkan/);
      fails(await security.sanitizePdf({ filePath: src, categories: ['entah'], outputPath: p('x.pdf') }), 'INVALID_CATEGORY');
    });

    await test('Simpan ulang tidak menghilangkan gambar yang kamusnya merujuk objek lain', async () => {
      const k = newPdf();
      const depth = k.doc.addObject(8);
      const picture = k.image(photo(200, 120), 200, 120, { BitsPerComponent: depth, Interpolate: false });
      k.page(`${line('Laporan', 60, 780)}\nq 400 0 0 240 60 400 cm /Im Do Q`, { resources: k.dict({ Font: k.dict({ F1: k.font }), XObject: k.dict({ Im: picture }) }) });
      const src = save('bergambar.pdf', k, '');
      const before = render(src);
      const steps = {
        sanitasi: () => security.sanitizePdf({ filePath: src, categories: 'all', outputPath: p('gambar-1.pdf') }),
        metadata: () => security.editMetadata({ filePath: src, metadata: { title: 'Baru' }, outputPath: p('gambar-2.pdf') }),
        proteksi: () => security.protectPdf({ filePath: src, ownerPassword: 'x', outputPath: p('gambar-3.pdf') }),
        sensor: () => security.applyPermanentRedaction({ filePath: src, areas: [{ pageIndex: 0, xNorm: 0, yNorm: 0.9, wNorm: 0.1, hNorm: 0.05 }], fillColor: null, outputPath: p('gambar-4.pdf') }),
      };
      for (const [label, run] of Object.entries(steps)) assert.ok(worstDifference(before, render(ok(await run()).outputPath)) <= 2, label);
    });

    await test('Tulisan lama di balik suntingan hasil pindai ditemukan, lalu hilang dari gambarnya tanpa mengubah rupa halaman', async () => {
      const [word, name] = [[84, 88, 126, 104], [296, 287, 420, 306]]; // letak "kontrak" dan "Budi Santoso Wijaya"
      /** Tinta yang terlihat bila tulisan baru (beserta garis bawahnya) dan tambalan di halaman itu disingkirkan. */
      const uncovered = (file) => {
        const doc = open(file);
        const contents = doc.findPage(0).get('Contents');
        const bytes = Buffer.from(contents.readStream().asUint8Array()).toString('latin1');
        contents.writeStream(Buffer.from(bytes.replace(/\/PSPTulis BMC[\s\S]*?EMC/g, '').replace(/\bBT\b[\s\S]*?\bET\b/g, '').replace(/\/PSIm\d+ Do/g, ''), 'latin1'));
        const bare = p('tanpa-tambalan.pdf');
        fs.writeFileSync(bare, Buffer.from(doc.saveToBuffer('compress').asUint8Array()));
        doc.destroy();
        const img = render(bare, 0, { scale: 2 });
        return [word, name].map((box) => {
          let dark = 0;
          for (let y = box[1] * 2; y < box[3] * 2; y++) for (let x = box[0] * 2; x < box[2] * 2; x++) if (img.data[y * img.stride + x * 3 + 1] < 170) dark++;
          return dark;
        });
      };
      for (const kind of ['foto', 'bit', 'lapis']) {
        const src = writeScan(mupdf, p(`pindai-${kind}.pdf`), LETTER, { rules: LETTER_RULES, kind });
        const read = ok(await editor.extractEditableTextLines({ filePath: src, pageIndex: 0 }));
        const change = (from, to) => {
          const found = read.paragraphs.find((x) => x.scan && x.runs.some((r) => r.text.includes(from)));
          return { type: 'text-edit', pageIndex: 0, paragraphId: found.id, runs: found.runs.map((r) => ({ ...r, text: r.text.replace(from, to) })) };
        };
        const edited = p(`pindai-${kind}-edit.pdf`);
        ok(await editor.applyCanvasEdits({ filePath: src, outputPath: edited, edits: [change('kontrak', 'SPK'), change('Budi Santoso Wijaya', 'Siti')] }));
        assert.ok(uncovered(edited).every((dark) => dark > 100), `${kind}: tulisan lamanya masih di bawah tambalan`);
        const seen = ok(await security.inspectHiddenData({ filePath: edited }));
        assert.equal(seen.counts.scanEdits, 2, kind);
        assert.match(seen.categories.find((c) => c.id === 'scanEdits').note, /masih bisa dibuka/);

        const clean = p(`pindai-${kind}-bersih.pdf`);
        const res = ok(await security.sanitizePdf({ filePath: edited, categories: 'hidden', outputPath: clean }));
        assert.deepEqual([res.verified, res.removed.scanEdits], [true, 2], kind);
        assert.deepEqual(uncovered(clean), [0, 0], `${kind}: tinta lama harus hilang dari gambar dasarnya`);
        assert.ok(worstDifference(render(edited, 0, { scale: 2 }), render(clean, 0, { scale: 2 })) < 40, `${kind}: rupa halaman tetap`);
        assert.equal(pageText(clean), pageText(edited));
        assert.ok(!res.warnings?.some((w) => /Tampilan halaman/.test(w)), String(res.warnings));

        // Menyensor satu tempat ikut membersihkan tulisan lama di seluruh halaman, karena tulisan itu tidak bisa dicari.
        const area = { pageIndex: 0, xNorm: 84 / 595, yNorm: 88 / 420, wNorm: 20 / 595, hNorm: 16 / 420 };
        const censored = ok(await security.applyPermanentRedaction({ filePath: edited, areas: [area], fillColor: 'none', outputPath: p('pindai-sensor.pdf') }));
        assert.deepEqual(uncovered(censored.outputPath), [0, 0], `${kind}: sisa kata lama di luar kotak sensor`);
        assert.ok(censored.warnings.some((w) => /suntingan hasil pindai/.test(w)));
        assert.ok(!('scanEdits' in ok(await security.inspectHiddenData({ filePath: censored.outputPath, categories: ['xmp'] })).counts));
      }
    });

    await test('Sanitasi: teks pengganti dari isi yang dibuang dan sisa di Resources ikut hilang, yang masih dipakai selamat', async () => {
      const k = newPdf();
      const { name, str, arr, dict, obj, stream, root } = k;
      const picture = (width) => k.image(photo(width, 32), width, 32);
      // Font Type 3 dan pola ini tidak punya Resources sendiri: gambarnya diambil dari kamus halaman.
      const type3 = obj({
        Type: name('Font'), Subtype: name('Type3'), FontBBox: arr(0, 0, 1000, 1000), FontMatrix: arr(0.001, 0, 0, 0.001, 0, 0), FirstChar: 97, LastChar: 97, Widths: arr(1000),
        CharProcs: dict({ a: stream('1000 0 d0 900 0 0 900 0 0 cm /Im1 Do') }), Encoding: dict({ Type: name('Encoding'), Differences: arr(97, name('a')) }),
      });
      const pattern = stream('q 20 0 0 20 0 0 cm /Im2 Do Q', { PatternType: 1, PaintType: 1, TilingType: 1, BBox: arr(0, 0, 20, 20), XStep: 20, YStep: 20 });
      const layer = obj({ Type: name('OCG'), Name: str('Layer mati') });
      root.put('OCProperties', dict({ OCGs: arr(layer), D: dict({ OFF: arr(layer) }) }));
      const resources = obj({
        Font: dict({ F1: k.font, T3: type3 }), Pattern: dict({ P1: pattern }),
        XObject: dict({ Im1: picture(64), Im2: picture(72), Im3: picture(80), Lama: k.form(line('RHS-FORMLAMA', 0, 5), [0, 0, 200, 20]) }),
        Properties: dict({ Off: layer, Luar: dict({ ActualText: str('RHS-LUAR') }), Sisa: obj({ ActualText: str('RHS-SISA') }), Ada: dict({ ActualText: str('Tampil') }) }),
      });
      const tag = (text, content) => `/Span <</ActualText (${text})>> BDC ${content} EMC`;
      const first = k.page([
        '/Span <</MCID 0 /ActualText (RHS-MODE3)>> BDC BT /F1 12 Tf 3 Tr 60 640 Td (kode) Tj 0 Tr ET EMC',
        '/Span /Luar BDC 700 600 100 50 re f EMC',
        tag('RHS-LAYER1', `/OC /Off BDC ${tag('RHS-LAYER2', line('kode', 60, 600))} EMC`),
        tag('RHS-KOSONG', ''),
        `/Span /Ada BDC ${line('Tampak', 60, 700)} EMC`,
        'BT /T3 60 Tf 60 500 Td (a) Tj ET /Pattern cs /P1 scn 200 500 100 60 re f',
      ].join('\n'), { resources });
      k.page(line('Halaman dua', 60, 700), { resources });
      first.resolve().put('StructParents', 0);
      const tree = obj({ Type: name('StructTreeRoot') });
      const element = obj({ Type: name('StructElem'), S: name('Span'), P: tree, Pg: first, K: 0, ActualText: str('RHS-STRUKTUR') });
      tree.resolve().put('K', arr(element));
      tree.resolve().put('ParentTree', dict({ Nums: arr(0, arr(element)) }));
      root.put('StructTreeRoot', tree);
      const src = save('pengganti-tersembunyi.pdf', k);

      const found = ok(await security.inspectHiddenData({ filePath: src }));
      assert.match(found.categories.find((c) => c.id === 'other').samples.join('; '), /2 gambar atau potongan halaman yang tidak dipakai.*1 teks pengganti yang tidak dipakai/);
      assert.ok(found.categories.find((c) => c.id === 'hiddenText').samples.includes('RHS-KOSONG'));
      const res = ok(await security.sanitizePdf({ filePath: src, categories: 'hidden', outputPath: p('pengganti-bersih.pdf') }));
      assert.equal(res.verified, true);
      const left = everything(res.outputPath);
      lacks(left, /RHS-\w+/);
      assert.deepEqual([src, res.outputPath].map(countImages), [3, 2], 'hanya gambar yang tidak dipakai yang dibuang');
      assert.match(pageText(res.outputPath), /Tampil/);
      assert.ok(contrast(render(src), [60, 290, 110, 340]) > 100, 'huruf Type 3 harus tampak di dokumen uji');
      for (const index of [0, 1]) assert.equal(worstDifference(render(src, index), render(res.outputPath, index)), 0);
      assert.equal(ok(await security.inspectHiddenData({ filePath: res.outputPath })).hiddenFound, 0);
    });

    // ===== sensor: pencarian =========================================================================
    await test('Sensor: lebih dari 500 temuan di satu halaman terhapus semua', async () => {
      const k = newPdf();
      k.page(Array.from({ length: 70 }, (_, i) => line(`${'rahasia '.repeat(10)}baris ${i}`, 30, 820 - i * 11, 7)).join('\n'));
      const src = save('banyak.pdf', k);
      const found = ok(await security.searchRedactMatches({ filePath: src, patterns: ['rahasia'] }));
      assert.equal(found.totalMatches, 700);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: ['rahasia'], outputPath: p('banyak-sensor.pdf') }));
      assert.equal(res.totalRedacted, 700);
      assert.equal(res.verified, true);
      lacks(everything(res.outputPath), /rahasia/);
      assert.equal(pageText(res.outputPath).match(/baris \d+/g).length, 70);
    });

    await test('Sensor: huruf besar/kecil, kata utuh, dan rentang halaman dihormati', async () => {
      const src = textPdf('kata.pdf', [['Budi budi BUDI Budiman'], ['Budi di halaman dua']]);
      const upper = ok(await security.applyPermanentRedaction({ filePath: src, patterns: ['Budi'], caseSensitive: true, outputPath: p('kata-besar.pdf') }));
      assert.match(pageText(upper.outputPath), /budi BUDI\s+man/);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: ['Budi'], caseSensitive: true, wholeWord: true, pageRange: '1', outputPath: p('kata-sensor.pdf') }));
      assert.equal(res.totalRedacted, 1);
      assert.match(pageText(res.outputPath), /budi BUDI Budiman/);
      assert.match(pageText(res.outputPath, 1), /Budi di halaman dua/);
      assert.match(res.warnings.join(' '), /Kata yang dicari hanya dihapus di halaman 1\. Halaman lain tidak diperiksa\./);
      const texts = async (options) => ok(await security.searchRedactMatches({ filePath: src, patterns: ['Budi'], ...options })).matches.map((m) => `${m.pageNumber}:${m.text}`);
      assert.deepEqual(await texts({}), ['1:Budi', '1:budi', '1:BUDI', '1:Budi', '2:Budi']);
      assert.deepEqual(await texts({ caseSensitive: true }), ['1:Budi', '1:Budi', '2:Budi']);
      assert.deepEqual(await texts({ caseSensitive: true, wholeWord: true, pageRange: '1' }), ['1:Budi']);
    });

    await test('Sensor: teks yang terpotong baris, berjarak, berligatur, dan berteks pengganti tetap ditemukan', async () => {
      const k = newPdf();
      const unicode = new mupdf.Font('Helvetica');
      const wide = k.doc.addFont(unicode);
      const glyphs = (codes) => `<${codes.map((code) => unicode.encodeCharacter(code).toString(16).padStart(4, '0')).join('')}>`;
      const ligature = [...'kon'].map((c) => c.charCodeAt(0)).concat(0xfb01, [...'rmasi'].map((c) => c.charCodeAt(0)));
      const content = [
        line('Surat ini dibuat dengan sadar oleh Budi', 60, 780),
        line('Santoso di Palangka Raya, disaksikan San-', 60, 766),
        line('toso yang lain.', 60, 752),
        line('B U D I  S A N T O S O', 60, 720),
        ...[...'3171234567890002'].map((c, i) => line(c, 60 + i * 16, 690)),
        `BT /F2 12 Tf 60 660 Td ${glyphs(ligature)} Tj ET`,
        `BT /F1 12 Tf 60 630 Td (Nama ) Tj /Span <</ActualText ${hexText(NAME)}>> BDC (XXXX) Tj EMC ( selesai) Tj ET`,
        line('kantor budi.santoso@', 400, 600),
        line('contoh.co.id', 400, 586),
      ].join('\n');
      k.page(content, { resources: k.fonts({ F2: wide }) });
      const src = save('sulit.pdf', k);
      const found = ok(await security.searchRedactMatches({ filePath: src, patterns: [NAME, 'konfirmasi', '3171234567890002'], presets: ['email'] }));
      const names = found.matches.filter((m) => m.pattern === NAME);
      assert.equal(names.length, 3, JSON.stringify(found.matches.map((m) => m.text)));
      assert.equal(names.find((m) => m.rects.length === 2) !== undefined, true, 'temuan lintas baris punya dua kotak');
      const others = found.matches.filter((m) => m.pattern !== NAME).map((m) => m.text.replace(/\s/g, ''));
      assert.deepEqual([others.includes('konfirmasi'), others.includes('3171234567890002'), others.includes('budi.santoso@contoh.co.id')], [true, true, true], JSON.stringify(others));
      const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: [NAME, 'konfirmasi', '3171234567890002'], presets: ['email'], outputPath: p('sulit-sensor.pdf') }));
      const text = pageText(res.outputPath);
      assert.match(text, /dengan sadar oleh/);
      assert.match(text, /di Palangka Raya, disaksikan San-/);
      assert.match(text, /Nama\s+selesai/);
      lacks(everything(res.outputPath), /XXXX|contoh\.co\.id/);
      assert.equal(ok(await security.searchRedactMatches({ filePath: res.outputPath, patterns: [NAME, 'konfirmasi', '3171234567890002'], presets: ['email'] })).totalMatches, 0);
    });

    await test('Sensor: tulisan berjarak huruf ditemukan tepat sekali pada jarak berapa pun, tanpa menyambung kata biasa', async () => {
      const gaps = Array.from({ length: 56 }, (_, i) => (i + 5) / 100).concat(1 / 6);
      const spaced = (text, gap, x, y, before = '', after = '') => `BT /F1 12 Tf 0 Tc ${x} ${y} Td (${before}) Tj ${(gap * 12).toFixed(4)} Tc (${text}) Tj 0 Tc (${after}) Tj ET`;
      const rows = (gap) => [
        spaced(NAME.toUpperCase(), gap, 60, 780),
        spaced('siti nur halimah', gap, 60, 750),
        spaced('3171234567890001', gap, 60, 720),
        spaced('HENDRA WIJAYA', gap, 60, 690, 'Saksi \\(', '\\) hadir'),
        spaced('AGUS DWI', gap, 60, 660),
        spaced('PRASETYO', gap, 60, 644),
        spaced('SRI', gap, 60, 610),
        line('Tabel 5 3 2 dan baris biasa', 60, 580),
      ].join('\n');
      const k = newPdf();
      for (const gap of gaps) k.page(rows(gap), { box: [0, 0, 900, 842] });
      const src = save('jarak-huruf.pdf', k);
      const names = [NAME, 'Siti Nur Halimah', 'Hendra Wijaya', 'Agus Dwi Prasetyo', 'Sri'];
      for (const wholeWord of [false, true]) {
        const found = ok(await security.searchRedactMatches({ filePath: src, patterns: names, presets: ['nik'], wholeWord })).matches;
        for (const label of [...names, 'NIK / No. KK']) {
          const wrong = gaps.map((gap, i) => [gap, found.filter((m) => m.pageIndex === i && m.pattern === label).length]).filter(([, n]) => n !== 1);
          assert.deepEqual(wrong, [], `${label}${wholeWord ? ' sebagai kata utuh' : ''}: [jarak, jumlah temuan]`);
        }
      }
      assert.equal(ok(await security.searchRedactMatches({ filePath: src, patterns: ['532'] })).totalMatches, 0, 'angka di sel tabel bukan satu nomor');

      const narrow = newPdf();
      for (const gap of [0.15, 0.16, 0.17, 0.18]) narrow.page(rows(gap), { box: [0, 0, 900, 842] });
      const res = ok(await security.applyPermanentRedaction({ filePath: save('jarak-sempit.pdf', narrow), patterns: names, outputPath: p('jarak-sensor.pdf') }));
      assert.equal(res.totalRedacted, 4 * names.length);
      for (let i = 0; i < 4; i++) {
        const text = pageText(res.outputPath, i).replace(/\s/g, '');
        lacks(text, /budi|santoso|halimah|wijaya|prasetyo|sri/i);
        for (const keep of ['3171234567890001', 'Saksi(', 'hadir', 'Tabel532danbarisbiasa']) assert.ok(text.includes(keep), keep);
      }

      // Kalimat biasa dengan spasi sempit sampai lebar, dan huruf yang sedikit renggang: batas katanya tetap batas kata.
      const words = 'surat kuasa dari pihak kedua kepada a b c atau 2 3 4 5 saja'.split(' ');
      const plain = newPdf();
      let pages = 0;
      for (const letter of [0, 0.02, 0.05, 0.1]) {
        for (const space of [0.1, 0.15, 0.17, 0.2, 0.28, 0.5]) {
          plain.page(`BT /F1 11 Tf ${letter * 11} Tc ${((space - 0.278) * 11).toFixed(3)} Tw 40 700 Td (${words.join(' ')}) Tj ET`, { box: [0, 0, 900, 842] });
          pages++;
        }
      }
      const prose = save('kalimat.pdf', plain);
      const across = words.slice(0, 6).flatMap((word, i, all) => (all[i + 1] ? [word.slice(-2) + all[i + 1].slice(0, 2), word + all[i + 1]] : []));
      assert.deepEqual(ok(await security.searchRedactMatches({ filePath: prose, patterns: across })).matches.map((m) => `${m.pageNumber}:${m.text}`), []);
      const whole = ok(await security.searchRedactMatches({ filePath: prose, patterns: words.filter((word) => word.length > 1), wholeWord: true }));
      assert.equal(whole.totalMatches, pages * words.filter((word) => word.length > 1).length);
    });

    await test('Sensor: tulisan berjarak dengan kerning (AV, VA, YA) ditemukan, tanpa menyambung daftar biasa', async () => {
      // Word dan Chrome tetap merapatkan pasangan seperti AV dan YA di tengah huruf yang direnggangkan.
      const kern = { AV: 135, VA: 135, TA: 93, YA: 120, AY: 105, WA: 120, VI: 60 };
      const kerned = (text) => `[(${[...text].map((c, i) => c + (kern[c + text[i + 1]] ? `) ${kern[c + text[i + 1]]} (` : '')).join('')})] TJ`;
      const names = ['Eva Savitri', 'Tatang Avandi', 'Yayan Wahyudi', 'Taufik Oktavia'];
      const gaps = [0.15, 0.16, 0.17, 0.18, 0.19];
      const k = newPdf();
      const resources = k.dict({ Font: k.dict({ F2: k.doc.addSimpleFont(new mupdf.Font('Times-Roman')) }) });
      for (const gap of gaps) {
        const rows = names.map((name, i) => `BT /F2 11 Tf 0 Tc 60 ${780 - i * 30} Td (Nama: ) Tj ${(gap * 11).toFixed(3)} Tc ${kerned(name.toUpperCase())} 0 Tc ( \\(saksi\\)) Tj ET`);
        // Daftar huruf dan angka dengan spasi sesempit jarak huruf itu: bukan tulisan berjarak.
        rows.push(`BT /F2 11 Tf ${((gap - 0.25) * 11).toFixed(3)} Tw 60 600 Td (Pilihan a, b, c, d. Nomor 11 7 11 17 dan 7 1 7.) Tj ET`);
        k.page(rows.join('\n'), { resources });
      }
      const src = save('kerning.pdf', k);
      for (const wholeWord of [false, true]) {
        const found = ok(await security.searchRedactMatches({ filePath: src, patterns: names, wholeWord })).matches;
        const wrong = names.flatMap((name) => gaps.map((gap, i) => [name, gap, found.filter((m) => m.pageIndex === i && m.pattern === name).length])).filter(([, , n]) => n !== 1);
        assert.deepEqual(wrong, [], `[nama, jarak, jumlah temuan]${wholeWord ? ' sebagai kata utuh' : ''}`);
      }
      assert.equal(ok(await security.searchRedactMatches({ filePath: src, patterns: ['a,b', 'c,d', '71'] })).totalMatches, 0, 'daftar biasa tidak tersambung');
      const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: names, outputPath: p('kerning-sensor.pdf') }));
      assert.equal(res.totalRedacted, names.length * gaps.length);
      for (let i = 0; i < gaps.length; i++) lacks(pageText(res.outputPath, i).replace(/\s/g, ''), /SAVITRI|AVANDI|WAHYUDI|OKTAVIA/);
    });

    await test('Sensor: jenis data siap pakai menemukan yang benar tanpa salah tebak', async () => {
      const src = textPdf('jenis.pdf', [[
        'NIK 3171234567890001, KTP lama 62.7105.120390.0001, KK 3171 2345 6789 0004',
        'NPWP 01.234.567.8-901.000',
        'Email budi.santoso@contoh.co.id',
        'HP 0812-3456-7890 atau +62 813 1111 2222, Telp (0536) 322-1234, 322-1235',
        'Kartu 4111 1111 1111 1111, Rp 1.250.000.000, kode 12.03.04.05.06',
        'Rek. BCA 1234567890, 159-00-0123456-7 Mandiri',
        'Tanggal 16/12/2026, 2026-12-16, 1 - 2 - 2026 dan 16 Desember 2026, bukan 45/13/2026 atau 1.2.3',
        'Tahun 2021 2022 2023 2024 total 1.250 ton, SPK 16-12-2026-001',
      ]]);
      const expected = {
        nik: ['3171234567890001', '62.7105.120390.0001', '3171 2345 6789 0004'],
        npwp: ['01.234.567.8-901.000'],
        email: ['budi.santoso@contoh.co.id'],
        telepon: ['0812-3456-7890', '+62 813 1111 2222', '(0536) 322-1234', '322-1235'],
        'kartu-kredit': ['4111 1111 1111 1111'],
        rekening: ['1234567890', '159-00-0123456-7'],
        tanggal: ['16/12/2026', '2026-12-16', '1 - 2 - 2026', '16 Desember 2026'],
      };
      for (const [preset, texts] of Object.entries(expected)) {
        const res = ok(await security.searchRedactMatches({ filePath: src, presets: [preset] }));
        assert.deepEqual(res.matches.map((m) => m.text), texts, preset);
        assert.ok(res.matches.every((m) => m.preset === preset && m.context.includes(m.text)));
      }
    });

    await test('Sensor: nomor yang bersebelahan, mirip jenis lain, atau hanya ditandai judul kolom tidak terlewat', async () => {
      const k = newPdf();
      const row = (cells, y) => cells.map((text, i) => line(text, [60, 160, 330, 450][i], y)).join('\n');
      k.page(
        [
          line('HP 0812345678 0813456789, 0812 3456 7890 0813 1111 2222', 60, 780),
          line('Transfer BCA 1234567890 1.250.000.000 dan BRI 0123 01 012345 50 3 16-12-2026', 60, 760),
          line('KTP 6107 1505 0988 4153 3171234567890001 3171234567890002', 60, 740), // yang pertama juga lolos hitungan nomor kartu
          line('Periode 01/02/2026-05/02/2026', 60, 720),
          row(['Nama', 'No. Rekening', 'Jumlah', 'Nomor bukti'], 680),
          row(['Ani', '9876543210', '1.250.000', '2026121600'], 664),
          row(['Cici', '0456 01 012345 50 3', '2.500.000', '2026121601'], 648),
        ].join('\n')
      );
      const src = save('bersebelahan.pdf', k);
      const texts = async (preset) => ok(await security.searchRedactMatches({ filePath: src, presets: [preset] })).matches.map((m) => m.text);
      assert.deepEqual(await texts('telepon'), ['0812345678', '0813456789', '0812 3456 7890', '0813 1111 2222']);
      assert.deepEqual(await texts('rekening'), ['1234567890', '0123 01 012345 50 3', '9876543210', '0456 01 012345 50 3']);
      assert.deepEqual(await texts('nik'), ['6107 1505 0988 4153', '3171234567890001', '3171234567890002']);
      assert.deepEqual(await texts('tanggal'), ['16-12-2026', '01/02/2026', '05/02/2026']);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, presets: ['rekening'], outputPath: p('bersebelahan-sensor.pdf') }));
      const text = pageText(res.outputPath);
      for (const keep of ['1.250.000.000', '2.500.000', '2026121601', 'No. Rekening']) assert.ok(text.includes(keep), keep);
      lacks(everything(res.outputPath), /1234567890(?!00)|9876543210|012345 50/);
    });

    // ===== sensor: penghapusan =======================================================================
    await test('Sensor: kata di lapisan OCR terhapus bersama gambarnya, tanpa mengosongkan seluruh pindaian', async () => {
      const k = newPdf();
      const scan = k.image(photo(1190, 1684), 1190, 1684);
      const resources = k.dict({ Font: k.dict({ F1: k.font }), XObject: k.dict({ Im: scan }) });
      k.page(`q 595 0 0 842 0 0 cm /Im Do Q\nBT 3 Tr /F1 14 Tf 150 600 Td (Nama ${NAME}, karyawan) Tj ET`, { resources });
      const src = save('ocr.pdf', k);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: [NAME], outputPath: p('ocr-sensor.pdf') }));
      const [before, after] = [render(src), render(res.outputPath)];
      assert.ok(worstDifference(before, after, [[175, 218, 305, 258]]) <= 40, 'pindaian di luar kata harus utuh');
      assert.equal(contrast(after, [200, 232, 270, 242]), 0, 'katanya tertutup');
      assert.match(pageText(res.outputPath), /Nama\s+karyawan/); // kotak lapisan OCR selalu selebar kata utuh, jadi komanya ikut
      assert.equal(leaks(res.outputPath), 0);
    });

    await test('Sensor: area di atas hasil pindaian hanya menghapus piksel di bawahnya', async () => {
      const k = newPdf();
      const scan = k.image(photo(1190, 1684), 1190, 1684);
      k.page('q 595 0 0 842 0 0 cm /Im Do Q', { resources: k.dict({ XObject: k.dict({ Im: scan }) }) });
      const src = save('pindaian.pdf', k);
      const search = ok(await security.searchRedactMatches({ filePath: src, patterns: ['apa saja'] }));
      assert.deepEqual(search.unsearchablePages, [1]);
      assert.match(search.warnings.join(' '), /OCR/);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, areas: [{ pageIndex: 0, xNorm: 0.25, yNorm: 0.25, wNorm: 0.3, hNorm: 0.1 }], fillColor: 'none', outputPath: p('pindaian-sensor.pdf') }));
      assert.equal(res.verified, true);
      const [before, after] = [render(src, 0, { scale: 2 }), render(res.outputPath, 0, { scale: 2 })];
      const box = [0.25, 0.25, 0.55, 0.35].map((v, i) => Math.round(v * (i % 2 ? before.height : before.width)));
      assert.ok(contrast(before, box) > 150);
      assert.ok(contrast(after, [box[0] + 4, box[1] + 4, box[2] - 4, box[3] - 4]) < 12, 'isi di bawah area harus polos');
      assert.ok(worstDifference(before, after, [[box[0] - 18, box[1] - 18, box[2] + 18, box[3] + 18]]) <= 40, 'gambar di luar area harus utuh');
      // Dibuktikan langsung pada gambar di dalam file, bukan hanya pada tampilannya.
      const doc = open(res.outputPath);
      const images = [];
      for (let n = 1; n < doc.countObjects(); n++) {
        const ref = doc.newIndirect(n);
        if (ref.isStream() && !ref.get('Subtype').isNull() && ref.get('Subtype').asName() === 'Image') images.push(ref);
      }
      assert.equal(images.length, 1, 'gambar asli tidak boleh tertinggal');
      const pixmap = doc.loadImage(images[0]).toPixmap();
      assert.deepEqual([pixmap.getWidth(), pixmap.getHeight()], [1190, 1684], 'resolusi harus tetap');
      const channels = pixmap.getNumberOfComponents();
      assert.ok(contrast({ data: pixmap.getPixels(), stride: pixmap.getStride() }, [box[0] + 4, box[1] + 4, box[2] - 4, box[3] - 4], channels) < 12);
      doc.destroy();
    });

    await test('Sensor: kata yang sama ikut hilang dari bookmark, komentar, formulir, metadata, tautan, dan lampiran', async () => {
      const src = await leakyPdf('bocor.pdf');
      assert.ok(leaks(src) > 10);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: [NAME], overlayText: 'DISENSOR', outputPath: p('bocor-sensor.pdf') }));
      assert.equal(leaks(res.outputPath), 0);
      assert.equal(res.verified, true);
      const found = ok(await security.searchRedactMatches({ filePath: src, patterns: [NAME] }));
      const sources = new Set(found.elsewhere.map((e) => e.source));
      for (const source of ['bookmark', 'comment', 'field', 'metadata', 'link', 'alt', 'attachment', 'javascript', 'name', 'drawing']) assert.ok(sources.has(source), source);
      assert.ok(found.matches.some((m) => m.hidden), 'teks di layer tersembunyi ditandai');

      const left = everything(res.outputPath);
      lacks(left, /Bunyi surat lengkap/, 'teks pengganti paragraf yang disensor ikut dibuang');
      for (const keep of ['Judul tetap', 'contoh.id/aman', 'Pupuk;1000', '<lain>tetap</lain>']) assert.ok(left.includes(keep), keep);
      const text = pageText(res.outputPath);
      for (const keep of ['Surat untuk', 'di Palangka Raya', 'Kop surat', 'cabang', 'Baris ini harus tetap ada', 'DISENSOR']) assert.ok(text.includes(keep), keep);
      assert.match(res.warnings.join(' '), /surat\.docx/);

      const doc = open(res.outputPath);
      const link = doc.loadPage(0).getLinks().find((l) => !/^https?:/.test(l.getURI()));
      assert.ok(link, 'tautan ke halaman lain tetap ada');
      assert.equal(doc.resolveLink(link.getURI()), 1, 'tujuannya tidak boleh putus');
      const check = doc.loadPage(0).getWidgets().find((w) => w.isCheckbox());
      assert.ok(check, 'kolom centang tetap ada');
      const state = check.getObject().get('AS').asName();
      assert.equal(check.getObject().get('AP', 'N', state).isNull(), false, 'kotak centang tetap tercentang');
      doc.destroy();

      // Tanpa pembersihan menyeluruh, hanya halaman yang disentuh dan hal itu diberitahukan.
      const pageOnly = ok(await security.applyPermanentRedaction({ filePath: src, patterns: [NAME], cleanEverywhere: false, outputPath: p('bocor-halaman.pdf') }));
      assert.ok(leaks(pageOnly.outputPath) > 0);
      assert.match(pageOnly.warnings.join(' '), /tidak ikut diperiksa/);
    });

    await test('Sensor: teks di pola latar, topeng, font Type 3, dan teks lama di bawah teks baru ikut terhapus', async () => {
      const k = newPdf();
      const { name, arr, dict } = k;
      const pattern = k.stream(line('POLA RAHASIA', 2, 4, 10), { PatternType: 1, PaintType: 1, TilingType: 1, BBox: arr(0, 0, 90, 16), XStep: 90, YStep: 16, Resources: k.fonts() });
      const mask = k.form(`1 g ${line('TOPENG RAHASIA', 60, 600, 30)}`, [0, 0, 595, 842], { Group: dict({ S: name('Transparency'), CS: name('DeviceGray') }) });
      const shape = (path) => k.stream(`600 0 0 0 500 700 d1 ${path} re f`);
      const type3 = k.obj({
        Type: name('Font'), Subtype: name('Type3'), FontBBox: arr(0, 0, 600, 800), FontMatrix: arr(0.001, 0, 0, 0.001, 0, 0), FirstChar: 65, LastChar: 67, Widths: arr(600, 600, 600), Resources: k.doc.newDictionary(),
        CharProcs: dict({ A: shape('0 0 400 700'), B: shape('0 0 400 300'), C: shape('0 0 400 100') }), Encoding: dict({ Type: name('Encoding'), Differences: arr(65, name('A'), name('B'), name('C')) }),
      });
      const resources = dict({ Font: dict({ F1: k.font, T3: type3 }), Pattern: dict({ P1: pattern }), ExtGState: dict({ G1: dict({ SMask: dict({ S: name('Luminosity'), G: mask }) }), G0: dict({ SMask: name('None') }) }) });
      k.page(
        [
          'q /G1 gs 0 0.4 0.8 rg 40 540 500 100 re f Q /G0 gs',
          '/Pattern cs /P1 scn 60 400 270 64 re f 0 g',
          line('Gaji RAHASIA sembilan juta', 60, 300),
          `1 g 55 295 250 18 re f 0 g ${line('Gaji pegawai sudah dibayar', 60, 300)}`,
          'BT /T3 20 Tf 60 200 Td (ABC) Tj 80 0 Td (CAB) Tj ET',
        ].join('\n'),
        { resources }
      );
      const src = save('terselubung.pdf', k);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: ['RAHASIA', 'ABC'], cleanEverywhere: false, fillColor: null, outputPath: p('terselubung-sensor.pdf') }));
      const left = everything(res.outputPath);
      lacks(left, /RAHASIA/);
      const text = pageText(res.outputPath);
      assert.match(text, /Gaji pegawai sudah dibayar/, 'teks baru yang tampak tidak boleh ikut terhapus');
      assert.match(text, /CAB/);
      assert.doesNotMatch(text, /ABC/);
      const [before, after] = [render(src), render(res.outputPath)];
      assert.deepEqual(pixelAt(after, 70, 628), [255, 255, 255], 'bentuk huruf Type 3 hilang dari halaman');
      assert.equal(worstDifference(before, after, [[55, 190, 560, 252], [55, 370, 340, 448], [55, 610, 120, 650]]) <= 8, true);

      // Area yang menutup seluruh bidang berpola membuang polanya juga.
      const area = ok(await security.applyPermanentRedaction({ filePath: src, areas: [{ pageIndex: 0, xNorm: 0.02, yNorm: 0.2, wNorm: 0.95, hNorm: 0.36 }], outputPath: p('terselubung-area.pdf') }));
      lacks(everything(area.outputPath), /POLA|TOPENG/);
    });

    await test('Sensor: teks pengganti dari gambar, bidang, form, dan halaman yang ditutup tidak tertinggal di file', async () => {
      const k = newPdf();
      const { name, str, arr, dict, obj, root } = k;
      const inner = k.form('/Span <</ActualText (RHS-DALAMFORM)>> BDC BT /F1 12 Tf 5 5 Td (nama) Tj ET EMC', [0, 0, 100, 20]);
      const resources = obj({
        Font: dict({ F1: k.font }), XObject: dict({ Im: k.image(photo(120, 64), 120, 64), X1: inner }),
        Properties: dict({ Bidang: dict({ Alt: str('RHS-BIDANG') }), Utuh: dict({ ActualText: str('RHS-HALAMANUTUH') }) }),
      });
      const first = k.page([
        '/Figure <</MCID 0 /Alt (RHS-GAMBAR)>> BDC q 120 0 0 64 60 700 cm /Im Do Q EMC',
        '/Span /Bidang BDC 0 0 1 rg 200 700 100 64 re f 0 g EMC',
        'q 1 0 0 1 320 720 cm /X1 Do Q',
        line('Baris yang tetap ada', 60, 400),
      ].join('\n'), { resources });
      k.page(`/Span /Utuh BDC ${line('isi', 60, 700)} EMC`, { resources });
      k.page(line('Halaman tiga', 60, 700), { resources });
      first.resolve().put('StructParents', 0);
      const tree = obj({ Type: name('StructTreeRoot') });
      const figure = obj({ Type: name('StructElem'), S: name('Figure'), P: tree, Pg: first, K: 0, Alt: str('RHS-STRUKTUR'), T: str('RHS-JUDULGAMBAR') });
      tree.resolve().put('K', arr(figure));
      tree.resolve().put('ParentTree', dict({ Nums: arr(0, arr(figure)) }));
      root.put('StructTreeRoot', tree);
      const src = save('pengganti.pdf', k);
      assert.equal(new Set(everything(src).match(/RHS-\w+/g)).size, 6);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, areas: [{ pageIndex: 0, xNorm: 0.05, yNorm: 0.05, wNorm: 0.75, hNorm: 0.15 }], pages: [1], outputPath: p('pengganti-sensor.pdf') }));
      lacks(everything(res.outputPath), /RHS-\w+/);
      assert.match(pageText(res.outputPath), /Baris yang tetap ada/);
      assert.match(pageText(res.outputPath, 2), /Halaman tiga/);
    });

    await test('Sensor: gradasi, warna bawaan, dan gambar yang dipinjam dari halaman tetap utuh saat hurufnya dihapus', async () => {
      const calibrated = ({ arr, name, dict }) => arr(name('CalRGB'), dict({ WhitePoint: arr(0.9505, 1, 1.089), Gamma: arr(1, 1, 1), Matrix: arr(0.4124, 0.2126, 0.0193, 0.3576, 0.7152, 0.1192, 0.1805, 0.0722, 0.9505) }));
      const gradient = ({ dict, name, arr, obj }) => obj({ ShadingType: 2, ColorSpace: name('DeviceRGB'), Coords: arr(60, 0, 260, 0), Function: dict({ FunctionType: 2, Domain: arr(0, 1), C0: arr(1, 0, 0), C1: arr(0, 0, 1), N: 1 }) });
      const blue = '0.2 0.5 0.8 rg 0 0 200 100 re f';
      const cases = {
        gradasi: (k) => [{ Shading: k.dict({ S1: gradient(k) }) }, 'q 60 600 200 100 re W n /S1 sh Q'],
        'DefaultRGB halaman': (k) => [{ ColorSpace: k.dict({ DefaultRGB: calibrated(k) }) }, `q 1 0 0 1 60 600 cm ${blue} Q`],
        'DefaultRGB form': (k) => [{ XObject: k.dict({ X1: k.form(blue, [0, 0, 200, 100], { Resources: k.dict({ ColorSpace: k.dict({ DefaultRGB: calibrated(k) }) }) }) }) }, 'q 1 0 0 1 60 600 cm /X1 Do Q'],
        'form meminjam gambar': (k) => {
          const form = k.form('q 200 0 0 100 0 0 cm /Im Do Q', [0, 0, 200, 100]);
          form.resolve().delete('Resources');
          return [{ XObject: k.dict({ X1: form, Im: k.image(photo(120, 64), 120, 64) }) }, 'q 1 0 0 1 60 600 cm /X1 Do Q'];
        },
        'warna khusus percetakan': (k) => {
          const tint = k.stream('{ pop pop }', { FunctionType: 4, Domain: k.arr(0, 1, 0, 1, 0, 1, 0, 1, 0, 1), Range: k.arr(0, 1, 0, 1, 0, 1) });
          const inks = k.arr(k.name('DeviceN'), k.arr(...['A', 'B', 'C', 'D', 'E'].map(k.name)), k.name('DeviceRGB'), tint);
          return [{ ColorSpace: k.dict({ C5: inks }) }, `/C5 cs 0.95 0.9 0.7 0 0 scn 60 600 200 100 re f 0.1 0.2 0.3 0 0 scn ${line('terbaca', 70, 630, 40)}`];
        },
        'font lewat gs': (k) => [{ ExtGState: k.dict({ G1: k.dict({ Font: k.arr(k.font, 40) }) }) }, 'BT /G1 gs 60 620 Td (huruf besar) Tj ET'],
      };
      for (const [label, make] of Object.entries(cases)) {
        const k = newPdf();
        const [extra, content] = make(k);
        k.page([line(`${NAME} menandatangani`, 60, 780), content].join('\n'), { resources: k.dict({ Font: k.dict({ F1: k.font }), ...extra }) });
        const src = save('pinjam.pdf', k);
        assert.equal(ok(await security.searchRedactMatches({ filePath: src, patterns: [NAME] })).totalMatches, 1, label);
        assert.equal(ok(await security.inspectHiddenData({ filePath: src })).counts.hiddenText, 0, `${label}: semua hurufnya tampak`);
        const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: [NAME], outputPath: p('pinjam-sensor.pdf') }));
        const before = render(src);
        assert.ok(contrast(before, [60, 142, 260, 242]) > 40, `${label}: dokumen uji harus bergambar`);
        assert.equal(worstDifference(before, render(res.outputPath), [[55, 45, 140, 70]]), 0, label);
        assert.match(pageText(res.outputPath), /menandatangani/);
        assert.equal(leaks(res.outputPath), 0);
      }
    });

    /** Huruf H dan O sebagai garis tepi, seperti tulisan yang sudah dijadikan kurva. */
    const outlined = (x) => `${[[0, 0], [7, 0], [7, 14], [17, 14], [17, 0], [24, 0], [24, 35], [17, 35], [17, 21], [7, 21], [7, 35], [0, 35]].map(([dx, dy], i) => `${x + dx} ${692.25 + dy} ${i ? 'l' : 'm'}`).join(' ')} h `
      + [[18, 17.5], [10, 9]].map(([rx, ry]) => {
        const at = (dx, dy) => `${+(x + 50 + dx * rx).toFixed(3)} ${+(709.75 + dy * ry).toFixed(3)}`;
        const c = 0.5523;
        return `${at(1, 0)} m ${at(1, c)} ${at(c, 1)} ${at(0, 1)} c ${at(-c, 1)} ${at(-1, c)} ${at(-1, 0)} c ${at(-1, -c)} ${at(-c, -1)} ${at(0, -1)} c ${at(c, -1)} ${at(1, -c)} ${at(1, 0)} c h`;
      }).join(' ');
    const gradient = (k, entries = {}) => k.dict({ ShadingType: 2, ColorSpace: k.name('DeviceRGB'), Coords: k.arr(100, 0, 400, 0), Extend: k.arr(true, true), Function: k.dict({ FunctionType: 2, Domain: k.arr(0, 1), C0: k.arr(0.8, 0, 0), C1: k.arr(0, 0, 0.8), N: 1 }), ...entries });
    /** Gradasi jala dari segitiga-segitiga satu warna; `box` = [x0, x1, y0, y1] yang dicatat di Decode. */
    const mesh = (k, triangles, [x0, x1, y0, y1]) => {
      const word = (v, low, high) => [0, 8].map((shift) => (Math.round(((v - low) / (high - low)) * 65535) >> (8 - shift)) & 255);
      const data = triangles.flatMap((points) => points.flatMap(([x, y]) => [0, ...word(x, x0, x1), ...word(y, y0, y1), 20, 60, 180]));
      return k.stream(Uint8Array.from(data), { ShadingType: 4, ColorSpace: k.name('DeviceRGB'), BitsPerCoordinate: 16, BitsPerComponent: 8, BitsPerFlag: 8, Decode: k.arr(x0, x1, y0, y1, 0, 1, 0, 1, 0, 1) });
    };
    /** Area (koordinat PDF halaman A4 tegak) sebagai pecahan halaman yang tampil setelah diputar, dan kotak pikselnya. */
    const areaOn = ([x, y, w, h], rotate = 0) => {
      const [xNorm, yNorm, wNorm, hNorm] = { 0: [x / 595, 1 - (y + h) / 842, w / 595, h / 842], 90: [y / 842, x / 595, h / 842, w / 595], 180: [1 - (x + w) / 595, y / 842, w / 595, h / 842], 270: [1 - (y + h) / 842, 1 - (x + w) / 595, h / 842, w / 595] }[rotate];
      return { area: { pageIndex: 0, xNorm, yNorm, wNorm, hNorm }, box: ({ width, height }, grow) => [Math.floor(xNorm * width) - grow, Math.floor(yNorm * height) - grow, Math.ceil((xNorm + wNorm) * width) + grow, Math.ceil((yNorm + hNorm) * height) + grow] };
    };

    await test('Sensor: tulisan yang dibentuk oleh klip ikut hilang, apa pun yang dilukis lewat klip itu', async () => {
      const both = `${outlined(110.375)} ${outlined(300)}`; // yang kedua di luar area
      const wide = '50 600 500 200 re';
      const picture = 'q 480 0 0 180 60 610 cm /Im Do Q';
      const cases = {
        gradasi: () => [`q ${both} W n /S sh Q`],
        'gradasi, semuanya di dalam area': () => [`q ${outlined(110.375)} W n /S sh Q`],
        'bidang besar': () => [`q ${both} W* n 0 0 0.6 rg ${wide} f Q`],
        gambar: () => [`q ${both} W n ${picture} Q`],
        'form di dalam klip': (k) => [`q ${both} W n /Fm Do Q`, { Fm: k.form(`0 0 0.6 rg ${wide} f`, [0, 0, 595, 842]) }],
        'klip di dalam form': (k) => ['q 2 0 0 2 0 0 cm /Fm Do Q', { Fm: k.form(`q ${both} W n /S sh Q`, [0, 0, 595, 842], { Matrix: k.arr(0.5, 0, 0, 0.5, 0, 0), Resources: k.dict({ Shading: k.dict({ S: gradient(k) }) }) }) }],
        'klip bersarang': () => [`q ${wide} W n q ${both} W n /S sh Q Q 0 0.5 0 rg 450 300 60 60 re f`],
        'klip genap-ganjil': () => [`q ${wide} ${both} W* n /S sh Q`],
        'klip yang juga diisi': () => [`q 0.7 g ${both} W f /S sh Q`],
        'bidang berpola': () => [`q ${both} W n /Pattern cs /P scn ${wide} f Q`],
        'bidang ubin': () => [`/Pattern cs /T scn ${wide} f`],
        'batang gradasi': () => ['q 150.5 650 30 77.25 re W n /S sh Q q 210 650 30 20 re W n /S sh Q'],
        'bingkai form': (k) => ['/Fm Do', { Fm: k.form('/S sh', [150.375, 692.25, 180, 727.25], { Resources: k.dict({ Shading: k.dict({ S: gradient(k) }) }) }) }],
      };
      Object.entries(cases).forEach(([, make], i) => (make.rotate = [0, 90, 180, 270][i % 4]));
      for (const [label, make] of Object.entries(cases)) {
        const k = newPdf();
        const [content, XObject = {}] = make(k);
        const tile = k.stream('0.1 0.1 0.6 rg 0 0 6 6 re f', { PatternType: 1, PaintType: 1, TilingType: 1, BBox: k.arr(0, 0, 10, 10), XStep: 10, YStep: 10, Resources: k.dict({}) });
        const Im = k.stream(Uint8Array.from({ length: 120 * 45 * 3 }, (_, i) => (i % 3 === 2 ? 150 : 40)), { Subtype: k.name('Image'), Width: 120, Height: 45, ColorSpace: k.name('DeviceRGB'), BitsPerComponent: 8 });
        k.page(`${content} 0 g ${line('teks lain', 60, 500)}`, {
          rotate: make.rotate,
          resources: k.dict({ Font: k.dict({ F1: k.font }), Shading: k.dict({ S: gradient(k) }), Pattern: k.dict({ P: k.dict({ PatternType: 2, Shading: gradient(k) }), T: tile }), XObject: k.dict({ Im, ...XObject }) }),
        });
        const src = save('klip.pdf', k);
        const before = render(src);
        const { area, box } = areaOn([100, 680, 100, 60], make.rotate);
        assert.ok(contrast(before, box(before, -2)) > 60, `${label}: dokumen uji harus bergambar`);
        const res = ok(await security.applyPermanentRedaction({ filePath: src, areas: [area], fillColor: 'none', outputPath: p('klip-sensor.pdf') }));
        const after = render(res.outputPath);
        assert.equal(contrast(after, box(after, -2)), 0, `${label}: area harus kosong`);
        assert.ok(worstDifference(before, after, [box(before, 1)]) <= 2, `${label}: di luar area tidak berubah`);
        const covered = ok(await security.applyPermanentRedaction({ filePath: src, areas: [area], outputPath: p('klip-sensor.pdf') }));
        lacks(everything(covered.outputPath), /\b1\d\d\.375\b/, `${label}: garis tepinya masih ada di file`);
        assert.equal(res.warnings, undefined, label);
      }

      // Huruf sebagai klip: bila semua hurufnya dihapus, yang dilukis sesudahnya tidak boleh membanjiri halaman.
      for (const mode of [4, 5, 6, 7]) {
        for (const [label, paint] of Object.entries({ gradasi: '/S sh', bidang: `0 0 0.6 rg ${wide} f`, gambar: picture })) {
          const k = newPdf();
          const Im = k.stream(Uint8Array.from({ length: 48 }, () => 90), { Subtype: k.name('Image'), Width: 4, Height: 4, ColorSpace: k.name('DeviceRGB'), BitsPerComponent: 8 });
          k.page(`q BT ${mode} Tr /F1 30 Tf 110 692 Td (${NAME}) Tj ET ${paint} Q 0 g BT 0 Tr /F1 12 Tf 60 500 Td (teks lain) Tj ET`, { resources: k.dict({ Font: k.dict({ F1: k.font }), Shading: k.dict({ S: gradient(k) }), XObject: k.dict({ Im }) }) });
          const src = save('klip-huruf.pdf', k);
          const { area, box } = areaOn([100, 680, 250, 45]);
          const res = ok(await security.applyPermanentRedaction({ filePath: src, areas: [area], fillColor: 'none', outputPath: p('klip-huruf-sensor.pdf') }));
          const [before, after] = [render(src), render(res.outputPath)];
          assert.ok(contrast(before, box(before, -2)) > 60);
          assert.equal(contrast(after, box(after, -2)), 0, `mode ${mode}, ${label}`);
          assert.equal(worstDifference(before, after, [box(before, 1)]), 0, `mode ${mode}, ${label}`);
          assert.equal(leaks(res.outputPath), 0);
        }
      }
    });

    await test('Sensor: gambar latar berupa pola ikut dihapus dari file walau sedikit berulang, dan pola atau gradasi yang hanya bisa dilubangi diberitahukan', async () => {
      // Peramban menulis gambar latar sebagai pola ubin yang hanya tampak satu petak.
      const pixels = Uint8Array.from({ length: 200 * 100 * 3 }, (_, i) => [((i / 3) | 0) % 200, ((i / 600) | 0) * 2, 77][i % 3]);
      const { area, box } = areaOn([100, 650, 120, 60]);
      // Salinan di petak lain yang tertimpa kotak putih atau terpotong klip lengkung atau klip huruf belum tentu terlihat.
      const covered = '1 g 0 0 595 648 re f 0 712 595 130 re f 0 648 98 64 re f 222 648 373 64 re f';
      const round = '250 520 m 350 520 430 600 430 700 c 430 800 350 880 250 880 c 150 880 70 800 70 700 c 70 600 150 520 250 520 c W n';
      for (const [label, steps, left, warned, before = '', after = ''] of [['satu petak', [400, 200], 0, 0], ['sedikit berulang', [396, 200], 0, 0], ['berulang', [100, 50], 1, 0], ['berulang, salinannya tertutup', [100, 50], 1, 1, '', covered], ['berulang, di dalam klip lengkung', [100, 50], 1, 1, `q ${round}`, 'Q'], ['berulang, lewat klip huruf', [100, 50], 1, 1, 'q BT 7 Tr /F1 70 Tf 60 730 Td (ABC) Tj ET', 'Q']]) {
        const k = newPdf();
        const Im = k.stream(pixels, { Subtype: k.name('Image'), Width: 200, Height: 100, ColorSpace: k.name('DeviceRGB'), BitsPerComponent: 8 });
        const T = k.stream(`q ${steps[0]} 0 0 ${steps[1]} 0 0 cm /Im Do Q`, { PatternType: 1, PaintType: 1, TilingType: 1, BBox: k.arr(0, 0, ...steps), XStep: steps[0], YStep: steps[1], Matrix: k.arr(1, 0, 0, 1, 50, 600), Resources: k.dict({ XObject: k.dict({ Im }) }) });
        k.page(`${before} /Pattern cs /T scn 50 600 400 200 re f ${after} 0 g ${line('teks lain', 60, 500)}`, { resources: k.dict({ Font: k.dict({ F1: k.font }), Pattern: k.dict({ T }) }) });
        const src = save('latar.pdf', k);
        const res = ok(await security.applyPermanentRedaction({ filePath: src, areas: [area], fillColor: 'none', outputPath: p('latar-sensor.pdf') }));
        const [shown, done] = [render(src), render(res.outputPath)];
        assert.equal(contrast(done, box(done, -2)), 0, label);
        assert.ok(worstDifference(shown, done, [box(shown, 2)]) <= 8, label);
        // Baris piksel asli di bawah area hanya boleh tersisa bila gambarnya memang tampak lagi di luar area. Bila tempat lain itu
        // belum tentu terlihat, pengguna diberi tahu.
        const row = Buffer.from(pixels.subarray((60 * 200 + 40) * 3, (60 * 200 + 70) * 3)).toString('latin1');
        assert.equal(Number(everything(res.outputPath).includes(row)), left, label);
        assert.equal((res.warnings || []).some((w) => /halaman 1.*pola latar.*masih ada di file/.test(w)), Boolean(warned), label);
        assert.equal((res.warnings || []).length, warned, label);
      }

      // Tekstur kertas dari gambar kecil yang diulang di seluruh halaman: bagian di bawah kotak tampak di ratusan petak lain.
      for (const size of [40, 16]) {
        const k = newPdf();
        const Im = k.stream(pixels, { Subtype: k.name('Image'), Width: 200, Height: 100, ColorSpace: k.name('DeviceRGB'), BitsPerComponent: 8 });
        const T = k.stream(`q ${size} 0 0 ${size} 0 0 cm /Im Do Q`, { PatternType: 1, PaintType: 1, TilingType: 1, BBox: k.arr(0, 0, size, size), XStep: size, YStep: size, Resources: k.dict({ XObject: k.dict({ Im }) }) });
        k.page(`/Pattern cs /T scn 0 0 595 842 re f 0 g ${line(`Nama: ${NAME}`, 60, 760)} ${line('NIK: 3174051203900001', 60, 740)}`, { resources: k.dict({ Font: k.dict({ F1: k.font }), Pattern: k.dict({ T }) }) });
        const res = ok(await security.applyPermanentRedaction({ filePath: save('tekstur.pdf', k), patterns: [NAME, '3174051203900001'], outputPath: p('tekstur-sensor.pdf') }));
        assert.deepEqual([res.totalRedacted, res.verified, res.warnings || []], [2, true, []], `petak ${size} pt`);
      }

      const letters = [0, 1, 2].map((i) => [[120 + i * 30, 655], [140 + i * 30, 655], [130 + i * 30, 700]]);
      for (const [label, box4, warned] of [['menonjol ke luar area', [0, 595, 0, 842], true], ['seluruhnya di dalam area', [110, 215, 652, 705], false]]) {
        const k = newPdf();
        k.page(`/M sh ${line('teks lain', 60, 500)}`, { resources: k.dict({ Font: k.dict({ F1: k.font }), Shading: k.dict({ M: mesh(k, letters, box4) }) }) });
        const src = save('jala.pdf', k);
        assert.ok(contrast(render(src), box(render(src), -2)) > 60);
        const res = ok(await security.applyPermanentRedaction({ filePath: src, areas: [area], fillColor: 'none', outputPath: p('jala-sensor.pdf') }));
        assert.equal(contrast(render(res.outputPath), box(render(res.outputPath), -2)), 0, label);
        assert.equal((res.warnings || []).some((w) => /halaman 1.*gradasi.*masih ada di file/.test(w)), warned, label);
        assert.equal(everything(res.outputPath).includes('/ShadingType 4'), warned, label);
      }
    });

    await test('Sensor: tekstur latar yang petaknya ratusan tidak memicu peringatan di bawah panel putih atau tanda blok, kecuali tidak ada salinan yang pasti terlihat', async () => {
      const pixels = Uint8Array.from({ length: 64 * 64 * 3 }, (_, i) => 200 + ((i * 7919) % 40));
      const block = areaOn([50, 600, 495, 110]);
      const textured = (cover) => {
        const k = newPdf();
        const Im = k.stream(pixels, { Subtype: k.name('Image'), Width: 64, Height: 64, ColorSpace: k.name('DeviceRGB'), BitsPerComponent: 8 });
        const T = k.stream('q 20 0 0 20 0 0 cm /Im Do Q', { PatternType: 1, PaintType: 1, TilingType: 1, BBox: k.arr(0, 0, 20, 20), XStep: 20, YStep: 20, Resources: k.dict({ XObject: k.dict({ Im }) }) });
        k.page(`/Pattern cs /T scn 0 0 595 842 re f ${cover} 0 g ${line(`Nama: ${NAME}`, 60, 760)} ${line('NIK: 3174051203900001', 60, 740)} ${line('Paragraf yang ditandai', 60, 650)}`, { resources: k.dict({ Font: k.dict({ F1: k.font }), Pattern: k.dict({ T }) }) });
        return save('tekstur-banyak.pdf', k);
      };
      const panel = ok(await security.applyPermanentRedaction({ filePath: textured('1 g 40 600 515 200 re f'), patterns: [NAME, '3174051203900001'], outputPath: p('tekstur-panel.pdf') }));
      assert.deepEqual([panel.totalRedacted, panel.verified, panel.warnings || []], [2, true, []], 'panel putih');
      const marked = ok(await security.applyPermanentRedaction({ filePath: textured(''), areas: [block.area], outputPath: p('tekstur-blok.pdf') }));
      assert.deepEqual([marked.verified, marked.warnings || []], [true, []], 'tanda blok');
      // Semua salinan lain tertutup kotak putih: bagian di bawah tanda tidak tampak di tempat yang pasti terlihat.
      const hidden = ok(await security.applyPermanentRedaction({ filePath: textured('1 g 0 0 595 598 re f 0 712 595 130 re f 0 598 48 114 re f 547 598 48 114 re f'), areas: [block.area], outputPath: p('tekstur-tertutup.pdf') }));
      assert.ok((hidden.warnings || []).some((w) => /halaman 1.*pola latar.*masih ada di file/.test(w)), 'salinan tertutup semua');
    });

    await test('Sensor: garis putus-putus yang terpotong kotak tetap sama polanya di luar kotak', async () => {
      const { area, box } = areaOn([200, 380, 60, 60]);
      const k = newPdf();
      k.page(['1.5 w [6 4] 3 d 50 400 m 500 400 l S', 'q 2 0 0 2 0 0 cm [5 3] 0 d 0.8 w 60 185 m 200 185 l 200 215 l 60 215 l h S Q'].join('\n'));
      const src = save('putus.pdf', k);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, areas: [area], fillColor: 'none', outputPath: p('putus-sensor.pdf') }));
      const [before, after] = [render(src, 0, { scale: 2 }), render(res.outputPath, 0, { scale: 2 })];
      assert.equal(contrast(after, box(after, -2)), 0);
      // Ujung putus boleh bergeser kurang dari sepersepuluh piksel karena pembulatan; pola yang mulai dari awal lagi bergeser jauh.
      assert.ok(worstDifference(before, after, [box(before, 2)]) <= 24);
    });

    await test('Sensor: pola putus-putus dari ExtGState atau yang diwarisi form juga tidak bergeser di luar kotak', async () => {
      const [upper, lower] = [areaOn([80, 560, 50, 60]), areaOn([80, 180, 50, 60])];
      const k = newPdf();
      const resources = k.fonts();
      resources.put('ExtGState', k.dict({ Putus: k.dict({ D: k.arr(k.arr(30, 10), 0) }) }));
      resources.put('XObject', k.dict({ Bingkai: k.form('8 w 100 100 400 250 re S', [0, 0, 595, 842]) }));
      k.page('q /Putus gs 8 w 100 480 400 250 re S Q\nq [30 10] 0 d /Bingkai Do Q', { resources });
      const src = save('putus-luar.pdf', k);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, areas: [upper.area, lower.area], fillColor: 'none', outputPath: p('putus-luar-sensor.pdf') }));
      const [before, after] = [render(src, 0, { scale: 2 }), render(res.outputPath, 0, { scale: 2 })];
      for (const { box } of [upper, lower]) assert.equal(contrast(after, box(after, -2)), 0);
      assert.ok(worstDifference(before, after, [upper.box(before, 2), lower.box(before, 2)]) <= 24);
    });

    await test('Sensor: pemeriksaan akhir menolak bentuk yang masih terbaca di bawah kotak, tetapi menerima latar polos', async () => {
      // Form bersarang lebih dalam daripada yang ditelusuri penghapus, jadi hanya pemeriksaan akhir yang bisa melihat isinya.
      const deep = (content) => {
        const k = newPdf();
        let form = k.form(content, [0, 0, 595, 842], { Resources: k.dict({ Shading: k.dict({ S: gradient(k) }) }) });
        for (let i = 0; i < 24; i++) form = k.form('/Fm Do', [0, 0, 595, 842], { Resources: k.dict({ XObject: k.dict({ Fm: form }) }) });
        k.page(`/Fm Do ${line('teks lain', 60, 500)}`, { resources: k.dict({ Font: k.dict({ F1: k.font }), XObject: k.dict({ Fm: form }) }) });
        return save('dalam.pdf', k);
      };
      const { area } = areaOn([100, 680, 100, 60]);
      const wide = '50 600 500 200 re';
      const leftovers = { 'klip gradasi': `${outlined(110)} W n /S sh`, 'klip bidang': `${outlined(110)} W n ${wide} f`, bidang: `${outlined(110)} f`, garis: `3 w ${outlined(110)} S` };
      for (const [label, content] of Object.entries(leftovers)) {
        for (const fillColor of ['none', '#000000']) {
          const res = fails(await security.applyPermanentRedaction({ filePath: deep(content), areas: [area], fillColor, outputPath: p('dalam-sensor.pdf') }), 'REDACTION_INCOMPLETE');
          assert.match(res.error, /halaman 1/, label);
        }
      }
      const plain = { bidang: `0.9 g ${wide} f`, gradasi: '/S sh', 'klip di luar area': `${outlined(300)} W n /S sh`, 'klip tanpa isi': `q ${outlined(110)} W n Q 0.9 g ${wide} f` };
      for (const [label, content] of Object.entries(plain)) {
        const res = await security.applyPermanentRedaction({ filePath: deep(content), areas: [area, areaOn([150, 660, 100, 60]).area], outputPath: p('dalam-sensor.pdf') });
        assert.equal(res.ok, true, `${label}: ${res.error}`);
      }
    });

    await test('Sensor: huruf berwarna gradasi atau ubin di dalam klip kotak tidak membuat hasil yang benar ditolak', async () => {
      // Logo di kop surat: huruf bergradasi dibatasi kotak kopnya, dan tanda di atas nama di bawahnya melewati tepi kotak itu.
      const tile = (k) => k.stream('0.1 0.1 0.6 rg 0 0 6 6 re f', { PatternType: 1, PaintType: 1, TilingType: 1, BBox: k.arr(0, 0, 10, 10), XStep: 10, YStep: 10, Resources: k.dict({}) });
      for (const ink of ['P', 'T']) {
        for (const [label, at] of [['melewati tepi klip', [148, 583, 80, 21]], ['menutup awal tulisan', [50, 590, 122, 70]]]) {
          const k = newPdf();
          const resources = k.dict({ Font: k.dict({ F1: k.font }), Pattern: k.dict({ P: k.obj({ PatternType: 2, Shading: gradient(k) }), T: tile(k) }) });
          k.page(`q 50 600 420 60 re W n /Pattern cs /${ink} scn BT /F1 30 Tf 60 622 Td (PT Maju Jaya) Tj ET Q 0 g ${line(`Nama pelanggan: ${NAME}, kontrak 12345`, 60, 588)}`, { resources });
          const src = save('kop.pdf', k);
          const { area, box } = areaOn(at);
          const res = await security.applyPermanentRedaction({ filePath: src, areas: [area], fillColor: 'none', outputPath: p('kop-sensor.pdf') });
          assert.equal(res.ok, true, `${ink}, ${label}: ${res.error}`);
          const after = render(res.outputPath);
          assert.equal(contrast(after, box(after, -2)), 0, `${ink}, ${label}`);
          assert.match(pageText(res.outputPath), /Jaya/);
        }
      }
    });

    await test('Sensor: latar berpola sebesar halaman di kotak lain tidak membuat hasil yang benar ditolak', async () => {
      // Chrome menyimpan latar CSS sebagai satu gambar sebesar halaman di dalam pola, lalu hanya mewarnai kotaknya.
      const k = newPdf();
      const Im = k.stream(Uint8Array.from({ length: 200 * 280 }, (_, i) => ((i % 200) >> 2) % 3 ? 240 : 60), { Subtype: k.name('Image'), Width: 200, Height: 280, ColorSpace: k.name('DeviceGray'), BitsPerComponent: 8 });
      const P = k.stream('595 0 0 842 0 0 cm /Im Do', { PatternType: 1, PaintType: 1, TilingType: 1, BBox: k.arr(0, 0, 595, 842), XStep: 595, YStep: 842, Resources: k.dict({ XObject: k.dict({ Im }) }) });
      k.page(`/Pattern cs /P scn 50 640 300 80 re f 0 g ${line(`Nama pelanggan: ${NAME}`, 60, 500)} ${line('Alamat: Jalan Melati 12', 60, 484)}`, { resources: k.dict({ Font: k.dict({ F1: k.font }), Pattern: k.dict({ P }) }) });
      const src = save('latar-web.pdf', k);
      const { area, box } = areaOn([55, 440, 220, 100]);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, areas: [area], fillColor: 'none', outputPath: p('latar-web-sensor.pdf') }));
      lacks(pageText(res.outputPath), /Budi|Melati/);
      const [before, after] = [render(src), render(res.outputPath)];
      assert.equal(worstDifference(before, after, [box(before, 2)]), 0);
    });

    /** Bookmark tunggal ke halaman pertama. */
    const bookmark = (k, title) => {
      const item = k.obj({ Title: k.str(title), Dest: k.arr(k.doc.findPage(0), k.name('Fit')) });
      const outlines = k.obj({ Type: k.name('Outlines'), First: item, Last: item, Count: 1 });
      item.resolve().put('Parent', outlines);
      k.root.put('Outlines', outlines);
    };

    await test('Sensor: kata yang hanya ada di luar halaman dihapus dari sana, dengan jumlah dan pesan yang benar', async () => {
      const k = newPdf();
      k.page(line('Surat biasa tanpa nama.', 60, 780));
      bookmark(k, `Data ${NAME}`);
      k.doc.getTrailer().put('Info', k.obj({ Title: k.str(`Kontrak ${NAME}`) }));
      const src = save('luar-halaman.pdf', k);
      const found = ok(await security.searchRedactMatches({ filePath: src, patterns: [NAME] }));
      assert.deepEqual([found.totalMatches, found.totalElsewhere], [0, 2]);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: [NAME], outputPath: p('luar-halaman-sensor.pdf') }));
      assert.deepEqual([res.totalRedacted, res.totalElsewhere, res.cleanedElsewhere], [0, 2, { bookmark: 1, metadata: 1 }]);
      assert.deepEqual(res.warnings, ['Kata yang dicari tidak ada di halaman, hanya di daftar isi (bookmark), properti dokumen, dan sudah dihapus dari sana.']);
      lacks(everything(res.outputPath), /Budi/);
      const pageOnly = fails(await security.applyPermanentRedaction({ filePath: src, patterns: [NAME], cleanEverywhere: false, outputPath: p('luar-halaman-sensor.pdf') }), 'NO_MATCH');
      assert.equal(pageOnly.error, 'Kata yang dicari tidak ada di halaman, hanya di daftar isi (bookmark), properti dokumen. Nyalakan pilihan Bersihkan juga di luar halaman untuk menghapusnya dari sana.');

      // Hanya sebagian halaman yang dicari, atau ada halaman yang tulisannya tidak bisa dicari: tidak boleh dikatakan tidak ada di halaman.
      const ranged = newPdf();
      ['Surat pengantar.', 'Ringkasan perkara.', `Pemohon: ${NAME}.`].forEach((text) => ranged.page(line(text, 60, 780)));
      bookmark(ranged, `Lampiran ${NAME}`);
      const rangedSrc = save('luar-halaman-rentang.pdf', ranged);
      const firstOnly = { filePath: rangedSrc, patterns: [NAME], pageRange: '1', outputPath: p('luar-halaman-rentang-hasil.pdf') };
      assert.deepEqual(ok(await security.applyPermanentRedaction(firstOnly)).warnings, ['Kata yang dicari tidak ditemukan di halaman 1, hanya di daftar isi (bookmark), dan sudah dihapus dari sana.', 'Kata yang dicari hanya dihapus di halaman 1. Halaman lain tidak diperiksa.']);
      assert.equal(fails(await security.applyPermanentRedaction({ ...firstOnly, cleanEverywhere: false }), 'NO_MATCH').error, 'Kata yang dicari tidak ditemukan di halaman 1, hanya di daftar isi (bookmark). Nyalakan pilihan Bersihkan juga di luar halaman untuk menghapusnya dari sana.');
      const typed = newPdf();
      typed.page(Array.from({ length: 20 }, (_, i) => line(`Baris ${i + 1}: ${NAME} menyerahkan berkas permohonan kepada petugas.`, 60, 780 - i * 20)).join('\n'));
      const draft = open(save('luar-halaman-asal.pdf', typed));
      const picture = draft.loadPage(0).toPixmap(Matrix.scale(2, 2), ColorSpace.DeviceGray, false, true);
      const scanned = newPdf();
      scanned.page(line('Surat pengantar.', 60, 780));
      const resources = scanned.fonts();
      resources.put('XObject', scanned.dict({ I0: scanned.image(Object.assign(Buffer.from(picture.asJPEG(85, false)), { gray: true }), picture.getWidth(), picture.getHeight()) }));
      scanned.page(`q 595 0 0 842 0 0 cm /I0 Do Q\n${line('Halaman 2', 60, 20, 9)}`, { resources });
      draft.destroy();
      bookmark(scanned, `Lampiran ${NAME}`);
      const unread = fails(await security.applyPermanentRedaction({ filePath: save('luar-halaman-pindaian.pdf', scanned), patterns: [NAME], cleanEverywhere: false, outputPath: p('luar-halaman-pindaian-hasil.pdf') }), 'NO_MATCH');
      assert.equal(unread.error, 'Kata yang dicari tidak ditemukan di halaman 1-2, hanya di daftar isi (bookmark). Nyalakan pilihan Bersihkan juga di luar halaman untuk menghapusnya dari sana.');
      assert.deepEqual(unread.warnings, ['Tulisan di dalam gambar di halaman 2 tidak bisa dicari. Jalankan OCR dulu, atau tandai areanya dengan tangan.']);
    });

    await test('Sensor: salinan isian kolom dan komentar yang ikut terhapus tidak tertinggal diam-diam', async () => {
      const { area } = areaOn([150, 684, 260, 32]);
      const build = (entries, { xfa = false, elsewhere = null } = {}) => {
        const k = newPdf();
        const page = k.page(line('Nama pegawai:', 60, 700));
        const ref = k.annot(page, { Rect: k.arr(160, 690, 400, 712), F: 4, ...entries(k) });
        if (entries(k).T) {
          const data = k.stream(`<xfa:datasets><xfa:data><f><nama>${NAME}</nama></f></xfa:data></xfa:datasets>`);
          k.root.put('AcroForm', k.obj({ Fields: k.arr(ref), ...(xfa ? { XFA: k.arr(k.str('datasets'), data) } : {}) }));
        }
        if (elsewhere) bookmark(k, elsewhere);
        return save('isian.pdf', k);
      };
      const text = (value) => (k) => ({ Subtype: k.name('Widget'), FT: k.name('Tx'), T: k.str('nama'), V: k.str(value) });
      const choice = (k) => ({ Subtype: k.name('Widget'), FT: k.name('Ch'), T: k.str('jabatan'), V: k.str('K7'), Opt: k.arr(k.arr(k.str('K7'), k.str(NAME)), k.arr(k.str('K8'), k.str('Orang lain'))) });
      const comment = (k) => ({ Subtype: k.name('FreeText'), DA: k.str('/Helv 12 Tf 0 g'), Contents: k.str(`Catatan rapat\r${NAME}`) });
      for (const [label, how] of [['area', { areas: [area] }], ['halaman utuh', { pages: [0] }]]) {
        const run = async (file) => ok(await security.applyPermanentRedaction({ filePath: file, outputPath: p('isian-sensor.pdf'), ...how }));
        const xfa = await run(build(text(NAME), { xfa: true }));
        lacks(everything(xfa.outputPath), new RegExp(NAME), `${label}: salinan di data XFA`);
        assert.ok(xfa.warnings.some((w) => /XFA ikut dihapus/.test(w)), label);
        for (const [kind, entries] of Object.entries({ kolom: text(NAME), pilihan: choice, komentar: comment })) {
          const res = await run(build(entries, { elsewhere: `Berkas ${NAME}` }));
          assert.ok((res.warnings || []).some((w) => /juga muncul di .*bookmark/.test(w)), `${label}, ${kind}`);
        }
        const short = await run(build(text('Ya'), { elsewhere: 'Ya, Bab 1' }));
        assert.equal((short.warnings || []).some((w) => /juga muncul|XFA/.test(w)), false, `${label}: isian yang terlalu umum`);
      }
      const apart = ok(await security.applyPermanentRedaction({ filePath: build(text(NAME), { xfa: true }), areas: [areaOn([50, 300, 100, 40]).area], outputPath: p('isian-sensor.pdf') }));
      assert.match(everything(apart.outputPath), /<nama>Budi Santoso<\/nama>/, 'formulir yang tidak tersentuh tetap utuh');
      assert.equal(apart.warnings, undefined);
    });

    await test('Sensor: teks halaman yang dikosongkan dan masih ada di tempat lain diberitahukan, sebanyak apa pun barisnya', async () => {
      const k = newPdf();
      const heading = `Gaji ${NAME} 2026`;
      k.page([...Array.from({ length: 260 }, (_, i) => line(`Rincian nomor ${1000 + i}`, 40 + (i % 5) * 100, 800 - Math.floor(i / 5) * 12, 8)), line(heading, 60, 60)].join('\n'));
      k.page(line('Lampiran umum', 60, 700));
      bookmark(k, heading);
      k.root.put('Names', k.dict({ EmbeddedFiles: k.dict({ Names: k.arr(k.str('a.txt'), k.file('a.txt', `Salinan: ${heading}`)) }) }));
      const src = save('kosong.pdf', k);
      const blank = ok(await security.applyPermanentRedaction({ filePath: src, pages: [0], outputPath: p('kosong-sensor.pdf') }));
      assert.equal(blank.warnings.length, 1);
      assert.match(blank.warnings[0], /^Teks di halaman yang dikosongkan juga muncul di (?=.*bookmark)(?=.*lampiran)/);
      const other = ok(await security.applyPermanentRedaction({ filePath: src, pages: [1], outputPath: p('kosong-sensor.pdf') }));
      assert.equal(other.warnings, undefined, 'teks yang tidak ada di tempat lain tidak perlu peringatan');
    });

    await test('Sensor: tulisan di dalam gambar besar diberitahukan walaupun ada teks lain, ketikan mesin tik, watermark, atau tulisan indah yang halus, latar tanpa tulisan tidak; foto berjudul pendek tetap diberitahukan', async () => {
    const kalimat = Array.from({ length: 24 }, (_, i) => `Baris ${i + 1}: Budi Santoso menyerahkan berkas permohonan kepada petugas loket.`);
    /** Gambar halaman berisi `lines`, dipotong mendatar menjadi `count` bagian seperti keluaran sebagian pemindai. */
    const scanOf = (lines, count = 1, family = 'Helvetica', { size = 12, zoom = 2 } = {}) => {
      const typed = newPdf();
      const font = family instanceof mupdf.Font ? family : new mupdf.Font(family);
      typed.page(lines.map((text, i) => line(text, 60, 780 - i * 20, size)).join('\n'), { resources: typed.dict({ Font: typed.dict({ F1: typed.doc.addSimpleFont(font) }) }) });
      const doc = open(save('asal-pindaian.pdf', typed));
      const whole = doc.loadPage(0).toPixmap(Matrix.scale(zoom, zoom), ColorSpace.DeviceGray, false, true);
      const [width, height, stride, pixels] = [whole.getWidth(), whole.getHeight() / count, whole.getStride(), whole.getPixels()];
      const parts = Array.from({ length: count }, (_, i) => {
        const part = new mupdf.Pixmap(ColorSpace.DeviceGray, [0, 0, width, height], false);
        for (let y = 0; y < height; y++) part.getPixels().set(pixels.subarray((i * height + y) * stride, (i * height + y) * stride + width), y * part.getStride());
        return { bytes: Buffer.from(part.asJPEG(85, false)), gray: true, width, height };
      });
      doc.destroy();
      return parts;
    };
    /** Gambar latar tanpa tulisan. */
    const painted = (color) => {
      const pixmap = new mupdf.Pixmap(ColorSpace.DeviceRGB, [0, 0, 595, 842], false);
      const [pixels, stride] = [pixmap.getPixels(), pixmap.getStride()];
      for (let y = 0; y < 842; y++) for (let x = 0; x < 595; x++) pixels.set(color(x, y).map((v) => Math.max(0, Math.min(255, v))), y * stride + x * 3);
      return [Object.assign(Buffer.from(pixmap.asJPEG(85, false)), { width: 595, height: 842 })];
    };
    const k = newPdf();
    /** `place(i)` = matriks gambar ke-i. */
    const sheet = (pictures, text, place = () => '595 0 0 842 0 0') => {
      const resources = k.fonts();
      resources.put('XObject', k.dict(Object.fromEntries(pictures.map((jpeg, i) => [`I${i}`, k.image(jpeg, jpeg.width, jpeg.height)]))));
      k.page(`${pictures.map((_, i) => `q ${place(i)} cm /I${i} Do Q`).join('\n')}\n${text}`, { resources });
    };
    const scan = scanOf(kalimat);
    const footer = line('Dipindai dengan CamScanner', 60, 20, 9);
    const body = kalimat.slice(0, 14).map((text, i) => line(text, 60, 680 - i * 20)).join('\n');
    sheet(scan, footer);
    sheet(scanOf(kalimat, 4), footer + line('PERKARA-2026-000123', 440, 815, 9), (i) => `595 0 0 210.5 0 ${842 - (i + 1) * 210.5}`);
    sheet(scan, ['Ditandatangani secara elektronik oleh', 'KEPALA DINAS KESEHATAN', 'dr. Siti Aminah, M.Kes.', 'NIP 197001011998032001'].map((text, i) => line(text, 330, 200 - i * 12, 9)).join('\n'), () => '0 842 -595 0 595 0');
    sheet(scan, body, () => '300 0 0 400 150 0');
    sheet(scan, `3 Tr ${line('Lisensi untuk Siti Aminah 2026', 60, 30, 9)} 0 Tr ${footer}`);
    // Surat ketikan mesin tik (huruf sama lebar) dengan nomor Bates, dan watermark miring berulang di bawah atau di atas pindaian.
    sheet(scanOf(kalimat.map((text) => text.slice(0, 58)), 1, 'Courier'), line('PERKARA-0012/PDT/2026  000147', 400, 20, 9));
    const watermark = Array.from({ length: 12 }, (_, i) => `BT /F1 30 Tf 0.707 0.707 -0.707 0.707 ${60 + (i % 3) * 180} ${80 + Math.floor(i / 3) * 190} Tm (RAHASIA) Tj ET`).join('\n');
    k.page(`q 0.85 g ${watermark} Q q 595 0 0 842 0 0 cm /I0 Do Q`, { resources: k.dict({ Font: k.dict({ F1: k.font }), XObject: k.dict({ I0: k.image(scan[0], scan[0].width, scan[0].height) }) }) });
    sheet(scan, `q 0.6 g ${watermark} Q`);
    sheet(scan, line('7', 290, 20, 9));
    // Undangan dalam tulisan indah yang halus, 14 pt: hurufnya pecah bila gambarnya hanya dilihat kecil.
    const indah = ['KUNSTLER.TTF', 'PALSCRI.TTF', 'ITCEDSCR.TTF'].map((name) => path.join(process.env.WINDIR || 'C:/Windows', 'Fonts', name)).find((file) => fs.existsSync(file));
    const undangan = ['Dengan memohon rahmat Tuhan Yang Maha Esa', 'kami bermaksud menyelenggarakan pernikahan', 'putra-putri kami', '', 'Budi Santoso', 'putra Bapak Slamet Riyadi dan Ibu Sri Wahyuni', '', 'dengan', '', 'Siti Aminah', 'putri Bapak Ahmad Fauzi dan Ibu Nur Hasanah', '', 'Sabtu, 14 Maret 2026 pukul 10.00', 'Gedung Serbaguna Jalan Melati 12 Bandung'];
    if (indah) sheet(scanOf(undangan, 1, new mupdf.Font('Indah', fs.readFileSync(indah)), { size: 14, zoom: 200 / 72 }), line('Arsip No. 0147/UND/2026', 60, 20, 8));
    // Mulai di sini semua tulisannya bisa dicari.
    const wave = (x, y) => Math.sin(x / 31) * Math.cos(y / 47) * 70 + ((x * 7919 + y * 104729) % 23);
    sheet(painted((x, y) => [120 + wave(x, y), 130 + wave(y, x), 90 + y / 8]), line('Gambar 3. Kegiatan penyuluhan di desa', 60, 60));
    // Gambar dengan judul pendek atau nomor halaman saja tidak dinilai: tulisan tangan bertinta muda pun bisa luput. Diberitahukan.
    sheet(painted((x, y) => [120 + wave(x, y), 130 + wave(y, x), 90 + y / 8]), line('Foto 1', 60, 60));
    sheet(painted((x, y) => {
      const [along, depth] = [x, Math.min(y, 842 - y)];
      const size = (Math.floor(along / 12) * 7) % 5;
      return depth > 28 - size && depth < 36 && Math.abs((along % 12) - 6) < 2 + size * 0.7 ? [150, 100, 20] : [255, 253, 246];
    }), line('Sertifikat untuk Budi Santoso', 150, 480, 20));
    sheet(scanOf(['PT SUMBER REJEKI MAKMUR', 'Jalan Raya Darmo 100, Surabaya 60241', 'Telepon 031 5551234', 'Surel kantor@contoh.co.id']), body);
    sheet(scan, `3 Tr ${kalimat.map((text, i) => line(text, 60, 780 - i * 20)).join('\n')} 0 Tr ${footer}`);
    const src = save('gambar-bertulisan.pdf', k);

    const last = indah ? 10 : 9;
    assert.deepEqual(ok(await security.searchRedactMatches({ filePath: src, patterns: ['Budi Santoso'] })).unsearchablePages, [...Array.from({ length: last }, (_, i) => i + 1), last + 2]);
    const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: ['Budi Santoso'], outputPath: p('gambar-bertulisan-hasil.pdf') }));
    assert.deepEqual(res.warnings.filter((w) => /Jalankan OCR/.test(w)), [`Tulisan di dalam gambar di halaman 1-${last}, ${last + 2} tidak bisa dicari. Jalankan OCR dulu, atau tandai areanya dengan tangan.`]);
  });

  /** Halaman berisi `lines` yang dipindai `dpi`, hurufnya dilukis dengan lebar aslinya. */
  const picture = (lines, font, size, dpi, [width, height] = [595, 842]) => {
    const s = dpi / 72;
    const pixmap = new mupdf.Pixmap(ColorSpace.DeviceRGB, [0, 0, Math.round(width * s), Math.round(height * s)], false);
    pixmap.clear(255);
    const device = new mupdf.DrawDevice(Matrix.identity, pixmap);
    const text = new mupdf.Text();
    lines.forEach((t, i) => t && text.showString(font, [size * s, 0, 0, -size * s, (width / 6) * s, (110 + i * size * 1.6) * s], t));
    device.fillText(text, Matrix.identity, ColorSpace.DeviceRGB, [0.25, 0.2, 0.1], 1);
    device.close();
    device.destroy();
    text.destroy();
    const jpeg = Object.assign(Buffer.from(pixmap.asJPEG(85, false)), { width: pixmap.getWidth(), height: pixmap.getHeight() });
    pixmap.destroy();
    return jpeg;
  };

  await test('Sensor: pindaian tulisan indah yang buram dengan nomor halaman saja, atau di kertas A5, tetap diberitahukan', async () => {
    const indah = ['KUNSTLER.TTF', 'PALSCRI.TTF'].map((name) => path.join(process.env.WINDIR || 'C:/Windows', 'Fonts', name)).filter((file) => fs.existsSync(file));
    const undangan = ['Dengan memohon rahmat Tuhan Yang Maha Esa', 'kami bermaksud menyelenggarakan pernikahan', 'putra-putri kami', '', 'Budi Santoso', 'putra Bapak Slamet Riyadi dan Ibu Sri Wahyuni', '', 'dengan', '', 'Siti Aminah', 'putri Bapak Ahmad Fauzi dan Ibu Nur Hasanah', '', 'Sabtu, 14 Maret 2026 pukul 10.00', 'Gedung Serbaguna Jalan Melati 12 Bandung'];
    for (const file of indah) {
      const k = newPdf();
      k.page(line('Lampiran: undangan pernikahan Budi Santoso.', 60, 760));
      const scan = picture(undangan, new mupdf.Font('Indah', fs.readFileSync(file)), 14, 120);
      const resources = k.fonts();
      resources.put('XObject', k.dict({ I0: k.image(scan, scan.width, scan.height) }));
      k.page(`q 595 0 0 842 0 0 cm /I0 Do Q\n${line('2', 290, 18, 9)}`, { resources });
      const src = save('undangan-bernomor.pdf', k);
      assert.deepEqual(ok(await security.searchRedactMatches({ filePath: src, patterns: ['Budi Santoso'] })).unsearchablePages, [2], path.basename(file));
      // Undangan A5 300 dpi dengan nomor arsip ketikan.
      const a5 = newPdf();
      a5.page(line('Lampiran: undangan pernikahan Budi Santoso.', 60, 760));
      const small = picture(undangan, new mupdf.Font('Indah', fs.readFileSync(file)), 14, 300, [420, 595]);
      const own = a5.fonts();
      own.put('XObject', a5.dict({ I0: a5.image(small, small.width, small.height) }));
      a5.page(`q 420 0 0 595 0 0 cm /I0 Do Q\n${line('Arsip No. 0147/UND/2026', 40, 20, 8)}`, { resources: own, box: [0, 0, 420, 595] });
      assert.deepEqual(ok(await security.searchRedactMatches({ filePath: save('undangan-a5.pdf', a5), patterns: ['Budi Santoso'] })).unsearchablePages, [2], `A5 ${path.basename(file)}`);
    }
  });

  await test('Sensor: arsip pindaian yang tiap halamannya bernomor ketikan secepat arsip yang sama tanpa nomor halaman', async () => {
    const scan = picture(Array.from({ length: 36 }, (_, i) => `Pasal ${i + 1} para pihak sepakat atas ketentuan yang berlaku dalam perjanjian ini.`), new mupdf.Font('Times-Roman'), 11, 150);
    const archive = (numbered) => {
      const k = newPdf();
      const resources = k.fonts();
      resources.put('XObject', k.dict({ I0: k.image(scan, scan.width, scan.height) }));
      k.page(line('Berkas perkara atas nama Budi Santoso.', 60, 760));
      for (let i = 2; i <= 60; i++) k.page(`q 595 0 0 842 0 0 cm /I0 Do Q${numbered ? `\n${line(String(i), 290, 18, 9)}` : ''}`, { resources });
      return save(`arsip-${numbered ? 'bernomor' : 'polos'}.pdf`, k);
    };
    const timed = async (numbered) => {
      const file = archive(numbered);
      const start = Date.now();
      const found = ok(await security.searchRedactMatches({ filePath: file, patterns: ['Budi Santoso'] }));
      return { ms: Date.now() - start, pages: found.unsearchablePages };
    };
    const [plain, numbered] = [await timed(false), await timed(true)];
    assert.deepEqual(numbered.pages, Array.from({ length: 59 }, (_, i) => i + 2));
    assert.deepEqual(plain.pages, numbered.pages);
    assert.ok(numbered.ms < Math.max(4 * plain.ms, 600), `${numbered.ms} ms dengan nomor halaman, ${plain.ms} ms tanpa`);
  });

  await test('Sensor: satu huruf yang tidak terbaca di dalam kata sudah diberitahukan apa pun nama fontnya, bulatan daftar dan ikon tidak', async () => {
    const k = newPdf();
    /** Font yang kode 1, 2, 3, … -nya bernama `names`; nama seperti "g1" tidak punya arti, "uniE041" kode pribadi. */
    const odd = (fontName, names) => k.obj({
      Type: k.name('Font'),
      Subtype: k.name('Type3'),
      Name: k.name(fontName),
      FontBBox: k.arr(0, 0, 600, 700),
      FontMatrix: k.arr(0.001, 0, 0, 0.001, 0, 0),
      CharProcs: k.dict(Object.fromEntries(names.map((name, i) => [name, k.stream(`600 0 0 0 500 700 d1 ${i * 40} 0 300 700 re f`)]))),
      Encoding: k.dict({ Type: k.name('Encoding'), Differences: k.arr(1, ...names.map((name) => k.name(name))) }),
      FirstChar: 1,
      LastChar: names.length,
      Widths: k.arr(...names.map(() => 600)),
      Resources: k.dict({}),
    });
    const fonts = {
      Sebagian: odd('HurufA', ['S', 'a', 'n', 'g1', 'o', 's']),
      Semua: odd('HurufB', ['g1', 'g2', 'g3', 'g4', 'g5', 'g6']),
      Pribadi: odd('HurufC', ['uniE041', 'uniE042', 'uniE043', 'uniE044']),
      Ikon: odd('Wingdings', ['uniE041', 'uniE042', 'uniE043', 'uniE044']),
      Judul: odd('TradingGothicLTStd-Bold', ['g1', 'g2', 'g3', 'g4']),
      Kepala: odd('SitkaHeading-Bold', ['uniE041', 'uniE042', 'uniE043', 'uniE044']),
    };
    const put = (font, codes, x, y) => `BT /${font} 12 Tf ${x} ${y} Td <${codes.map((code) => `0${code}`).join('')}> Tj ET`;
    const plain = Array.from({ length: 12 }, (_, i) => line(`Pasal ${i + 1}. Para pihak sepakat melaksanakan pekerjaan sesuai jadwal.`, 60, 780 - i * 20)).join('\n');
    const list = [1, 2, 3, 4].map((code, i) => put('Semua', [code], 60, 480 - i * 20) + line('Butir daftar', 78, 480 - i * 20)).join('\n');
    for (const extra of [
      put('Sebagian', [1, 2, 3, 4, 5, 6, 5], 60, 500),
      put('Semua', [1, 2], 60, 500),
      put('Pribadi', [1, 2, 3, 4], 60, 500),
      put('Judul', [1, 2, 3, 4], 60, 500), // nama font biasa yang kebetulan memuat "ding"
      put('Kepala', [1, 2, 3, 4], 60, 500),
      list,
      put('Semua', [5, 5, 5, 5, 5], 60, 500),
      put('Ikon', [1, 2, 3, 4], 60, 500) + line('Simpan Cetak Kirim Hapus', 120, 500),
    ]) k.page(`${plain}\n${extra}`, { resources: k.fonts(fonts) });
    const src = save('huruf-tak-terbaca.pdf', k);

    assert.deepEqual(ok(await security.searchRedactMatches({ filePath: src, patterns: ['Budi Santoso'] })).unsearchablePages, [1, 2, 3, 4, 5]);
    const res = ok(await security.applyPermanentRedaction({ filePath: src, patterns: ['jadwal'], outputPath: p('huruf-tak-terbaca-hasil.pdf') }));
    assert.ok(res.warnings.some((w) => /^Sebagian huruf di halaman 1-5 memakai kode font yang tidak terbaca/.test(w)), res.warnings.join(' | '));
  });

  await test('Sensor: halaman lain yang berbagi kamus Resources atau form yang sama tidak berubah sedikit pun', async () => {
      const k = newPdf();
      const { name, str, arr, dict, obj } = k;
      const tiling = (content) => k.stream(content, { PatternType: 1, PaintType: 1, TilingType: 1, BBox: arr(0, 0, 20, 20), XStep: 20, YStep: 20, Resources: dict({}) });
      const header = k.form('/Span <</ActualText (PT Contoh Abadi)>> BDC BT /F1 14 Tf 5 5 Td (PT CA) Tj ET EMC', [0, 0, 200, 24]);
      const resources = obj({
        Font: dict({ F1: k.font }), Pattern: dict({ P1: tiling('1 0 0 rg 0 0 10 10 re f'), P2: tiling('0 0.5 0 rg 5 5 10 10 re f') }), XObject: dict({ Kop: header }),
        ExtGState: dict({ G1: dict({ ca: 0.5 }), G2: dict({ ca: 0.3 }) }), Properties: dict({ Nama: dict({ ActualText: str('Nama lengkap') }) }),
      });
      for (const n of [1, 2]) k.page(`q 1 0 0 1 60 780 cm /Kop Do Q /Pattern cs /P${n} scn 60 600 200 100 re f 0 g /G${n} gs /Span /Nama BDC ${line('N. L.', 60, 740)} EMC ${line(`Halaman ${n}`, 60, 500)}`, { resources });
      const src = save('berbagi.pdf', k);
      const before = [render(src, 1), pageText(src, 1)];
      assert.match(before[1], /PT Contoh Abadi[\s\S]*Nama lengkap/);
      const choices = {
        'area kecil': { areas: [{ pageIndex: 0, xNorm: 0.1, yNorm: 0.17, wNorm: 0.2, hNorm: 0.1 }] },
        'area kop dan nama': { areas: [{ pageIndex: 0, xNorm: 0.05, yNorm: 0.03, wNorm: 0.5, hNorm: 0.12 }] },
        kata: { patterns: ['Halaman 1'] },
        'halaman utuh': { pages: [0] },
      };
      for (const [label, options] of Object.entries(choices)) {
        const res = ok(await security.applyPermanentRedaction({ filePath: src, outputPath: p('berbagi-sensor.pdf'), ...options }));
        assert.equal(worstDifference(before[0], render(res.outputPath, 1)), 0, label);
        assert.equal(pageText(res.outputPath, 1), before[1], label);
        if (label !== 'area kop dan nama') continue;
        lacks(pageText(res.outputPath, 0), /PT C|Abadi|Nama|N\. L/);
      }
    });

    await test('Sensor: hanya temuan terpilih, area, dan halaman utuh; tepat pada halaman diputar dan CropBox bergeser', async () => {
      const k = newPdf();
      const layout = { box: [20, 30, 620, 530], crop: [60, 70, 560, 500] };
      for (const rotate of [0, 90, 180, 270]) k.page([line(`${NAME} di baris satu`, 120, 400), line(`${NAME} di baris dua`, 120, 360), '0.2 0.6 0.3 rg 120 200 200 40 re f 0 g'].join('\n'), { ...layout, rotate });
      const src = save('putar.pdf', k);
      const found = ok(await security.searchRedactMatches({ filePath: src, patterns: [NAME] }));
      assert.equal(found.totalMatches, 8);
      const picked = found.matches.filter((m) => /satu/.test(m.after));
      assert.equal(picked.length, 4);
      const res = ok(await security.applyPermanentRedaction({ filePath: src, matches: picked, fillColor: '#ff0000', outputPath: p('putar-sensor.pdf') }));
      for (let i = 0; i < 4; i++) {
        const text = pageText(res.outputPath, i);
        assert.equal((text.match(/Budi Santoso/g) || []).length, 1, `halaman ${i + 1}`);
        assert.match(text, /Budi Santoso di baris dua/);
        const picture = render(res.outputPath, i);
        const [r] = picked[i].rects;
        assert.deepEqual(pixelAt(picture, Math.round((r.xNorm + r.wNorm / 2) * picture.width), Math.round((r.yNorm + r.hNorm / 2) * picture.height)), [255, 0, 0], `kotak di halaman ${i + 1}`);
        assert.ok(worstDifference(render(src, i), picture, [[Math.floor(r.xNorm * picture.width) - 1, Math.floor(r.yNorm * picture.height) - 1, Math.ceil((r.xNorm + r.wNorm) * picture.width) + 1, Math.ceil((r.yNorm + r.hNorm) * picture.height) + 1]]) <= 8);
      }

      const green = { pageIndex: 1, xNorm: 0, yNorm: 0, wNorm: 1, hNorm: 0.5 };
      const mixed = ok(await security.applyPermanentRedaction({ filePath: src, areas: [green], pages: [2], outputPath: p('putar-area.pdf') }));
      assert.deepEqual(mixed.perPageCounts, [{ pageNumber: 2, count: 1 }, { pageNumber: 3, count: 1 }]);
      assert.equal(pageText(mixed.outputPath, 2).trim(), '');
      assert.equal(contrast(render(mixed.outputPath, 2), [0, 0, 400, 400]), 0, 'halaman utuh tertutup');
      assert.equal((pageText(mixed.outputPath, 3).match(/Budi Santoso/g) || []).length, 2, 'halaman lain tidak berubah');
      const half = render(mixed.outputPath, 1);
      assert.deepEqual([pixelAt(half, half.width >> 1, 10), pixelAt(half, half.width >> 1, (half.height >> 1) - 4)], [[0, 0, 0], [0, 0, 0]]);
    });

    await test('Sensor: dokumen terkunci tetap terkunci, dan versi lama tidak ikut tersimpan', async () => {
      const locked = ok(await security.protectPdf({ filePath: textPdf('gaji.pdf', [[`Gaji ${NAME}`, 'Baris lain']]), userPassword: 'buka', ownerPassword: 'pemilik', permissions: { print: 'none' }, outputPath: p('gaji-kunci.pdf') })).outputPath;
      fails(await security.applyPermanentRedaction({ filePath: locked, patterns: [NAME], outputPath: p('x.pdf') }), 'PASSWORD_REQUIRED');
      const res = ok(await security.applyPermanentRedaction({ filePath: locked, password: 'buka', patterns: [NAME], outputPath: p('gaji-sensor.pdf') }));
      const doc = mupdf.Document.openDocument(fs.readFileSync(res.outputPath), 'application/pdf').asPDF();
      assert.equal(doc.needsPassword(), true);
      assert.equal(doc.authenticatePassword('buka'), 2);
      assert.equal(doc.hasPermission('print'), false);
      doc.destroy();
      assert.equal(leaks(res.outputPath, 'buka'), 0);
      assert.match(pageText(res.outputPath, 0, 'buka'), /Baris lain/);
      assert.equal((fs.readFileSync(res.outputPath, 'latin1').match(/startxref/g) || []).length, 1);
    });

    await test('Sensor: pola yang bisa cocok dengan teks kosong tetap selesai bila ada emoji', async () => {
      const src = ok(await security.editMetadata({ filePath: contract, metadata: { title: 'Rapat \u{1F600} 2026' }, outputPath: p('judul-emoji.pdf') })).outputPath;
      const res = ok(await security.searchRedactMatches({ filePath: src, patterns: ['(?:2026)*'], useRegex: true }));
      assert.ok(JSON.stringify(res).includes('2026'));
    });

    await test('Sensor: permintaan yang salah atau tanpa hasil memberi pesan jelas dan tidak menulis file', async () => {
      const bad = {
        NOTHING_SELECTED: {},
        NO_MATCH: { patterns: ['tidak ada di sini'] },
        INVALID_PATTERN: { patterns: ['(belum ditutup'], useRegex: true },
        INVALID_PRESET: { presets: ['sim'] },
        INVALID_RANGE: { patterns: ['Isi'], pageRange: '9' },
        INVALID_PAGE: { pages: [99] },
        INVALID_AREA: { areas: [{ pageIndex: 0, xNorm: 0.1, yNorm: 0.1, wNorm: 0, hNorm: 0.2 }] },
        INVALID_OVERLAY: { patterns: ['kontrak'], overlayText: 'kontrak disensor' },
      };
      for (const [code, options] of Object.entries(bad)) fails(await security.applyPermanentRedaction({ filePath: contract, outputPath: p('tidak-ditulis.pdf'), ...options }), code);
      fails(await security.searchRedactMatches({ filePath: contract }), 'NO_PATTERN');
      fs.writeFileSync(p('rusak.pdf'), 'ini bukan PDF');
      fails(await security.applyPermanentRedaction({ filePath: p('rusak.pdf'), patterns: ['a'], outputPath: p('tidak-ditulis.pdf') }), 'INVALID');
      fails(await security.applyPermanentRedaction({ filePath: p('hilang.pdf'), patterns: ['a'], outputPath: p('tidak-ditulis.pdf') }), 'NOT_FOUND');
      assert.equal(fs.existsSync(p('tidak-ditulis.pdf')), false);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian keamanan lolos.\n`);
  if (passed !== total) process.exitCode = 1;
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

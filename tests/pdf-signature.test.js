const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const forge = require('node-forge');
const core = require('../src/main/pdf-core');
const engine = require('../src/main/pdf-digital-sign-engine');
const session = require('../src/main/pdf-session-engine');

const PASSWORD = 'sandi-uji';

/** OpenSSL bawaan Git for Windows sebagai pemeriksa independen; pengujian terkait dilewati bila tidak ada. */
const OPENSSL = ['C:/Program Files/Git/ucrt64/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe', 'C:/Program Files/Git/usr/bin/openssl.exe', 'openssl'].find(
  (exe) => spawnSync(exe, ['version'], { encoding: 'utf8' }).status === 0
);

async function runTests() {
  const mupdf = await core.getMuPDF();
  const { Matrix, ColorSpace } = mupdf;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-ttd-test-'));
  const p = (name) => path.join(tmp, name);
  let passed = 0;
  let total = 0;
  let skipped = 0;
  // UJI_BAGIAN=2/4 menjalankan seperempat yang kedua saja, supaya keempat bagiannya bisa berjalan bersamaan.
  // Uji pertama membuat sertifikat untuk semua uji lain, jadi selalu dijalankan.
  const [part, parts] = (process.env.UJI_BAGIAN || '1/1').split('/').map(Number);
  let turn = 0;

  async function test(name, fn) {
    const nth = turn++;
    if (nth && nth % parts !== part - 1) return;
    total++;
    try {
      if ((await fn()) === 'lewati') {
        skipped++;
        console.log(`  [LEWATI] ${name} (OpenSSL tidak ada)`);
        return;
      }
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      console.error(`  [FAIL] ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  // --------------------------------------------------------------------------
  // Alat bantu
  // --------------------------------------------------------------------------
  const read = (file) => fs.readFileSync(file);
  const save = (name, bytes) => {
    fs.writeFileSync(p(name), bytes);
    return p(name);
  };
  const bufferOf = (doc, options) => Buffer.from(doc.saveToBuffer(options).asUint8Array());
  const open = (file, pw = '') => core.openAuthenticatedPdf(mupdf, file, pw);
  const rootOf = (doc) => doc.getTrailer().get('Root');
  const ok = (result) => {
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 600));
    return result;
  };
  const refused = (result, code) => {
    assert.equal(result.ok, false, 'seharusnya ditolak');
    assert.equal(result.code, code, JSON.stringify(result));
    assert.ok(result.error.length > 10 && !/undefined|null|Error:|at Object/.test(result.error), result.error);
    return result;
  };

  /** Buat PDF uji: [{ text, rotate, crop }]. `inherited` = Resources hanya ada di simpul /Pages. */
  function makePdf(name, pages, { after = null, inherited = false, save: saveOptions = 'compress' } = {}) {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    const resources = () => {
      const res = doc.newDictionary();
      const fonts = doc.newDictionary();
      fonts.put('F1', font);
      res.put('Font', fonts);
      return res;
    };
    for (const pg of pages) {
      const obj = doc.addPage([0, 0, 595, 842], pg.rotate || 0, resources(), `BT /F1 16 Tf 60 700 Td (${pg.text}) Tj ET`);
      if (pg.crop) obj.put('CropBox', pg.crop);
      if (inherited) obj.delete('Resources');
      doc.insertPage(-1, obj);
    }
    if (inherited) rootOf(doc).get('Pages').put('Resources', resources());
    if (after) after(doc, font);
    const file = save(name, bufferOf(doc, saveOptions));
    doc.destroy();
    return file;
  }

  /** Formulir dua kolom teks (nama, alamat) yang tampilannya sudah jadi. */
  const addForm = (doc, font) => {
    const form = doc.newDictionary();
    const fonts = doc.newDictionary();
    const dr = doc.newDictionary();
    fonts.put('Helv', font);
    dr.put('Font', fonts);
    form.put('Fields', doc.newArray());
    form.put('DR', dr);
    form.put('DA', doc.newString('/Helv 0 Tf 0 g'));
    rootOf(doc).put('AcroForm', doc.addObject(form));
    const page = doc.findPage(0);
    page.put('Annots', doc.newArray());
    ['nama', 'alamat'].forEach((name, i) => {
      const w = doc.newDictionary();
      w.put('Type', doc.newName('Annot'));
      w.put('Subtype', doc.newName('Widget'));
      w.put('FT', doc.newName('Tx'));
      w.put('T', doc.newString(name));
      w.put('Rect', [60, 600 - i * 40, 300, 620 - i * 40]);
      w.put('F', 4);
      w.put('P', page);
      w.put('DA', doc.newString('/Helv 12 Tf 0 g'));
      const ref = doc.addObject(w);
      page.get('Annots').push(ref);
      rootOf(doc).get('AcroForm', 'Fields').push(ref);
    });
    const loaded = doc.loadPage(0);
    for (const w of loaded.getWidgets()) {
      w.setTextValue('awal');
      w.update();
    }
    loaded.destroy();
  };

  /** Ubah PDF dengan aplikasi lain (MuPDF langsung) sebagai pembaruan inkremental. */
  function edit(file, name, change, pw = '') {
    const doc = open(file, pw);
    change(doc);
    const out = save(name, bufferOf(doc, 'incremental'));
    doc.destroy();
    return out;
  }
  const textWidget = (doc, name) => doc.loadPage(0).getWidgets().find((w) => w.getName() === name);
  const fill = (name, value) => (doc) => {
    const w = textWidget(doc, name);
    w.setTextValue(value);
    w.update();
  };
  const comment = (pageIndex) => (doc) => {
    const a = doc.loadPage(pageIndex).createAnnotation('FreeText');
    a.setRect([50, 50, 200, 90]);
    a.setContents('Setuju');
    a.update();
  };

  const pageText = (file, i = 0, pw = '') => {
    const doc = open(file, pw);
    const text = doc.loadPage(i).toStructuredText('preserve-whitespace').asText();
    doc.destroy();
    return text;
  };
  /** Teks di dalam tampilan kolom tanda tangan (bukan isi halaman). */
  const sealText = (file, fieldName, pw = '') => {
    const doc = open(file, pw);
    try {
      for (let i = 0; i < doc.countPages(); i++) {
        for (const w of doc.loadPage(i).getWidgets()) {
          if (w.getName() === fieldName) return w.toDisplayList().toStructuredText('preserve-whitespace').asText();
        }
      }
      return null;
    } finally {
      doc.destroy();
    }
  };
  function render(file, pageIndex = 0, scale = 1, pw = '') {
    const doc = open(file, pw);
    const px = doc.loadPage(pageIndex).toPixmap(Matrix.scale(scale, scale), ColorSpace.DeviceRGB, false, true);
    const [w, h, n, stride] = [px.getWidth(), px.getHeight(), px.getNumberOfComponents(), px.getStride()];
    const data = Buffer.from(px.getPixels());
    doc.destroy();
    const at = (x, y) => [...data.subarray(Math.floor(y) * stride + Math.floor(x) * n, Math.floor(y) * stride + Math.floor(x) * n + 3)];
    return { w, h, at, norm: (x, y) => at(Math.min(w - 1, x * w), Math.min(h - 1, y * h)) };
  }
  /** Kotak ternormalisasi yang memuat semua piksel bila `match`. */
  function boxOf(img, match) {
    let [x0, y0, x1, y1] = [img.w, img.h, -1, -1];
    for (let y = 0; y < img.h; y++) {
      for (let x = 0; x < img.w; x++) {
        if (!match(img.at(x, y))) continue;
        [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
      }
    }
    return [x0 / img.w, y0 / img.h, (x1 + 1) / img.w, (y1 + 1) / img.h];
  }
  const near = (actual, expected, tolerance, label) => {
    expected.forEach((v, i) => assert.ok(Math.abs(actual[i] - v) <= tolerance, `${label}: ${actual.map((n) => n.toFixed(3))} ≠ ${expected}`));
  };
  const colorName = ([r, g, b]) => (r > 180 && g < 90 && b < 90 ? 'merah' : r < 90 && g > 130 && b < 90 ? 'hijau' : r < 90 && g < 90 && b > 180 ? 'biru' : r > 200 && g > 180 && b < 100 ? 'kuning' : `${r},${g},${b}`);

  /** Gambar empat warna: merah kiri-atas, hijau kanan-atas, biru kiri-bawah, kuning kanan-bawah. */
  const QUADRANTS = [[[230, 20, 20], [20, 160, 20]], [[20, 20, 230], [240, 220, 20]]];
  function quadrantImage(type, width = 80, height = 40, exifTurn = false) {
    const [w, h] = exifTurn ? [height, width] : [width, height];
    const px = new mupdf.Pixmap(ColorSpace.DeviceRGB, [0, 0, w, h], false);
    const data = px.getPixels();
    const stride = px.getStride();
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        // Orientasi EXIF 6: baris pertama yang tersimpan adalah sisi kanan gambar sebenarnya.
        const [vx, vy] = exifTurn ? [width - 1 - y, x] : [x, y];
        QUADRANTS[Number(vy >= height / 2)][Number(vx >= width / 2)].forEach((v, i) => (data[y * stride + x * 3 + i] = v));
      }
    }
    if (type === 'png') return Buffer.from(px.asPNG());
    const jpeg = Buffer.from(px.asJPEG(95, false));
    if (!exifTurn) return jpeg;
    const tiff = Buffer.from('49492a00080000000100120103000100000006000000000000000000', 'hex');
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const header = Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255]);
    return Buffer.concat([jpeg.subarray(0, 2), header, body, jpeg.subarray(2)]);
  }

  // --------------------------------------------------------------------------
  // Identitas dan tanda tangan buatan aplikasi lain (node-forge / OpenSSL), tanpa memakai kode engine
  // --------------------------------------------------------------------------
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const foreign = { keyPem: rsa.privateKey, key: forge.pki.privateKeyFromPem(rsa.privateKey), cert: forge.pki.createCertificate() };
  {
    const { cert } = foreign;
    cert.publicKey = forge.pki.publicKeyFromPem(rsa.publicKey);
    cert.serialNumber = '4d2';
    cert.validity.notBefore = new Date(Date.now() - 86400000);
    cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
    const name = [{ name: 'commonName', value: 'Rina Aplikasi Lain' }, { name: 'organizationName', value: 'PT Luar' }];
    cert.setSubject(name);
    cert.setIssuer(name);
    cert.setExtensions([{ name: 'keyUsage', digitalSignature: true, nonRepudiation: true }]);
    cert.sign(foreign.key, forge.md.sha256.create());
    foreign.certPem = forge.pki.certificateToPem(cert);
  }

  /** Tambahkan tanda tangan dengan CMS dari `makeCms(byteYangDitandatangani)`. */
  function signForeign(file, name, makeCms, { subFilter = 'adbe.pkcs7.detached', extra = null } = {}) {
    const source = read(file);
    const doc = open(file);
    const sig = doc.newDictionary();
    sig.put('Type', doc.newName('Sig'));
    sig.put('Filter', doc.newName('Adobe.PPKLite'));
    sig.put('SubFilter', doc.newName(subFilter));
    sig.put('ByteRange', [0, 1234567890, 1234567890, 1234567890]);
    sig.put('Contents', doc.newByteString(new Uint8Array(8192)));
    sig.put('M', doc.newString('D:20260102030405+07\'00\''));
    if (extra) extra(doc, sig);
    const field = doc.newDictionary();
    field.put('Type', doc.newName('Annot'));
    field.put('Subtype', doc.newName('Widget'));
    field.put('FT', doc.newName('Sig'));
    field.put('T', doc.newString(`Luar${doc.countObjects()}`));
    field.put('F', 132);
    field.put('Rect', [0, 0, 0, 0]);
    field.put('P', doc.findPage(0));
    field.put('V', doc.addObject(sig));
    const ref = doc.addObject(field);
    const page = doc.findPage(0);
    if (!page.get('Annots').isArray()) page.put('Annots', doc.newArray());
    page.get('Annots').push(ref);
    if (!rootOf(doc).get('AcroForm').isDictionary()) {
      const form = doc.newDictionary();
      form.put('Fields', doc.newArray());
      rootOf(doc).put('AcroForm', doc.addObject(form));
    }
    rootOf(doc).get('AcroForm', 'Fields').push(ref);
    rootOf(doc).get('AcroForm').put('SigFlags', 3);
    const out = bufferOf(doc, 'incremental');
    doc.destroy();

    const slot = out.indexOf('/ByteRange[0 1234567890 1234567890 1234567890]', source.length, 'latin1');
    const start = out.indexOf('/Contents<', slot, 'latin1') + '/Contents'.length;
    const end = out.indexOf('>', start, 'latin1') + 1;
    out.write(`[0 ${start} ${end} ${out.length - end}]`.padEnd('[0 1234567890 1234567890 1234567890]'.length), slot + '/ByteRange'.length, 'latin1');
    const cms = makeCms(Buffer.concat([out.subarray(0, start), out.subarray(end)]));
    out.write(cms.toString('hex').padEnd(end - start - 2, '0'), start + 1, 'latin1');
    return save(name, out);
  }

  /** PKCS#7 detached buatan node-forge. */
  const forgeCms = (digest) => (data) => {
    const p7 = forge.pkcs7.createSignedData();
    p7.content = forge.util.createBuffer(data.toString('latin1'));
    p7.addCertificate(foreign.cert);
    p7.addSigner({
      key: foreign.key,
      certificate: foreign.cert,
      digestAlgorithm: forge.pki.oids[digest],
      authenticatedAttributes: [{ type: forge.pki.oids.contentType, value: forge.pki.oids.data }, { type: forge.pki.oids.messageDigest }, { type: forge.pki.oids.signingTime, value: new Date() }],
    });
    p7.sign({ detached: true });
    return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'latin1');
  };

  /** Bagian bertanda tangan terakhir dalam file: { start, end, contents, signed }. */
  function lastSignature(bytes) {
    const at = bytes.lastIndexOf('/ByteRange');
    const r = /\[([\d\s]+)\]/.exec(bytes.toString('latin1', at, at + 100))[1].trim().split(/\s+/).map(Number);
    const padded = Buffer.from(bytes.toString('latin1', r[1] + 1, r[2] - 1), 'hex');
    const length = 4 + padded.readUInt16BE(2);
    return { start: r[1], end: r[2], revision: r[2] + r[3], contents: padded.subarray(0, length), signed: Buffer.concat([bytes.subarray(0, r[1]), bytes.subarray(r[2], r[2] + r[3])]) };
  }
  /** Periksa tanda tangan terakhir dengan OpenSSL. */
  function opensslAccepts(file) {
    const s = lastSignature(read(file));
    const args = ['cms', '-verify', '-binary', '-inform', 'DER', '-in', save('x.der', s.contents), '-content', save('x.bin', s.signed), '-noverify', '-out', p('x.out')];
    const r = spawnSync(OPENSSL, args, { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }

  const identity = { certPath: p('andi.p12'), certPassword: 'andi1234' };
  const second = { certPath: p('budi.p12'), certPassword: 'budi1234' };
  const SEAL = { enabled: true, pageIndex: 0, xNorm: 0.5, yNorm: 0.7, wNorm: 0.4, hNorm: 0.1 };
  const sign = (file, name, extra = {}) => engine.signPdfWithCertificate({ filePath: file, ...identity, outputPath: p(name), visibleSeal: SEAL, ...extra });
  const verify = (file, extra = {}) => engine.verifyDigitalSignatures({ filePath: file, ...extra });

  console.log('\nMenjalankan pengujian tanda tangan digital...\n');
  try {
    // ------------------------------------------------------------------------
    // Sertifikat
    // ------------------------------------------------------------------------
    await test('Membuat sertifikat tidak membekukan aplikasi dan hasilnya bisa dibuka lagi', async () => {
      let ticks = 0;
      const timer = setInterval(() => ticks++, 1);
      const a = ok(await engine.generateSelfSignedP12({ commonName: 'Andi Wijaya', organization: 'PT Contoh Tbk.', organizationalUnit: 'Direksi', email: 'andi@contoh.co.id', password: 'andi1234', outputPath: identity.certPath, keyType: 'rsa4096' }));
      clearInterval(timer);
      ok(await engine.generateSelfSignedP12({ commonName: 'Budi Santoso', organization: 'PT Contoh Tbk.', password: 'budi1234', outputPath: second.certPath }));
      assert.ok(ticks > 0, `proses utama terkunci selama pembuatan kunci (${ticks} detak)`);
      assert.equal(a.certInfo.subjectCN, 'Andi Wijaya');

      const i = ok(await engine.inspectCertificate({ certPath: identity.certPath, password: identity.certPassword }));
      assert.equal(i.certInfo.organization, 'PT Contoh Tbk.');
      assert.equal(i.certInfo.email, 'andi@contoh.co.id');
      assert.equal(i.certInfo.isSelfSigned, true);
      assert.equal(i.certInfo.keyAlgorithm, 'RSA 4096 bit');
      assert.deepEqual([...i.certInfo.keyUsage].sort(), ['digitalSignature', 'nonRepudiation']);
      assert.equal(i.certInfo.canSign, true);
      assert.equal(i.chain.length, 1);
      assert.equal(i.trust.status, 'self-signed');
    });
    // Kunci dan sertifikat yang sama dibungkus ulang dengan hitungan password yang ringan: setiap tanda tangan di bawah membuka file
    // ini lagi, dan membuka bungkus 100.000 putaran memakan waktu terbesar rangkaian ini.
    for (const who of [identity, second]) {
      const { loadIdentity: load, buildPkcs12: pack } = engine._internal;
      const id = load(who.certPath, who.certPassword);
      fs.writeFileSync(who.certPath, pack({ privateKey: id.privateKey, certs: [id.cert], password: who.certPassword, friendlyName: id.info.subjectCN, iterations: 1000 }));
    }

    // ------------------------------------------------------------------------
    // Regresi: setiap kasus di bagian ini gagal pada engine lama
    // ------------------------------------------------------------------------
    await test('Teks halaman tetap tampil bila Resources-nya warisan dari simpul /Pages', async () => {
      const file = makePdf('warisan.pdf', [{ text: 'Nilai kontrak 1.000.000' }], { inherited: true });
      const r = ok(await sign(file, 'warisan-ttd.pdf'));
      assert.match(pageText(r.outputPath), /Nilai kontrak 1\.000\.000/);
      const [a, b] = [render(file), render(r.outputPath)];
      const dark = (c) => c[0] < 100;
      const top = (img) => boxOf({ ...img, h: Math.floor(img.h * 0.5) }, dark);
      near(top(b), top(a), 0.001, 'teks isi');
      assert.ok(top(a)[2] > 0.3, 'teks uji memang tergambar');
    });

    await test('Penanda tangan kedua tidak membatalkan yang pertama; byte lama tidak berubah', async () => {
      const file = makePdf('dua.pdf', [{ text: 'Perjanjian' }]);
      const one = ok(await sign(file, 'dua-1.pdf'));
      const two = ok(await sign(one.outputPath, 'dua-2.pdf', { ...second, visibleSeal: { ...SEAL, yNorm: 0.5 } }));
      assert.ok(read(one.outputPath).subarray(0, read(file).length).equals(read(file)), 'revisi pertama menulis ulang sumber');
      assert.ok(read(two.outputPath).subarray(0, read(one.outputPath).length).equals(read(one.outputPath)), 'revisi kedua menulis ulang yang pertama');
      const v = ok(await verify(two.outputPath));
      assert.deepEqual(v.signatures.map((s) => [s.certSubjectCN, s.intact, s.coversWholeDocument]), [['Andi Wijaya', true, false], ['Budi Santoso', true, true]]);
      assert.equal(v.allIntact, true);
      assert.match(v.signatures[0].statusText, /ditandatangani lagi oleh Budi Santoso/);
    });

    await test('File berpassword tetap berpassword setelah ditandatangani', async () => {
      const file = makePdf('rahasia.pdf', [{ text: 'Data gaji' }], { save: `compress,encrypt=aes-256,user-password=${PASSWORD},owner-password=pemilik` });
      const r = ok(await sign(file, 'rahasia-ttd.pdf', { pdfPassword: PASSWORD })); // nama kunci lama tetap diterima
      const locked = mupdf.Document.openDocument(read(r.outputPath), 'application/pdf');
      assert.equal(locked.needsPassword(), true);
      locked.destroy();
      assert.match(pageText(r.outputPath, 0, PASSWORD), /Data gaji/);
      refused(await verify(r.outputPath), 'PASSWORD_REQUIRED');
      refused(await verify(r.outputPath, { password: 'salah' }), 'PASSWORD_WRONG');
      refused(await sign(file, 'x.pdf'), 'PASSWORD_REQUIRED');
      const v = ok(await verify(r.outputPath, { password: PASSWORD }));
      assert.equal(v.allIntact, true);
      assert.equal(v.signatures[0].certSubjectCN, 'Andi Wijaya');
      assert.match(sealText(r.outputPath, r.fieldName, PASSWORD), /Andi Wijaya/);
    });

    await test('Isi yang ditambahkan setelah ditandatangani tidak lagi dilaporkan utuh', async () => {
      const file = ok(await sign(makePdf('tambah.pdf', [{ text: 'Total 500' }, { text: 'Lampiran' }]), 'tambah-ttd.pdf')).outputPath;
      assert.equal((await verify(file)).allIntact, true);

      const junk = ok(await verify(save('tambah-sampah.pdf', Buffer.concat([read(file), Buffer.from('\n% data yang diselipkan\n')]))));
      assert.equal(junk.allIntact, false);
      assert.equal(junk.signatures[0].coversWholeDocument, false);
      assert.equal(junk.status, 'invalid');

      const covered = edit(file, 'tambah-tutup.pdf', (doc) => core.appendOverlayStream(doc, doc.findPage(1), '1 1 1 rg 0 600 595 200 re f'));
      const v = ok(await verify(covered));
      assert.equal(v.allIntact, false);
      assert.equal(v.signatures[0].intact, false);
      assert.deepEqual(v.signatures[0].changesAfterSigning.filter((c) => !c.allowed).map((c) => [c.kind, c.pages]), [['page-content', [2]]]);
      assert.match(v.statusText, /^Tidak sah lagi\. Setelah ditandatangani, isi halaman 2 diubah/);
    });

    await test('Tanda tangan SHA-384 dan SHA-512 dari aplikasi lain dikenali sah', async () => {
      const file = makePdf('luar.pdf', [{ text: 'Dari aplikasi lain' }]);
      const results = [];
      for (const digest of ['sha256', 'sha384', 'sha512']) results.push(ok(await verify(signForeign(file, `luar-${digest}.pdf`, forgeCms(digest)))).signatures[0]);
      assert.deepEqual(results.map((s) => s.intact), [true, true, true]);
      assert.deepEqual(results.map((s) => s.digestAlgorithm), ['SHA-256', 'SHA-384', 'SHA-512']);
      assert.ok(results.every((s) => s.certSubjectCN === 'Rina Aplikasi Lain' && s.coversWholeDocument));
    });

    await test('Stempel adalah tampilan kolom tanda tangan, bukan isi halaman', async () => {
      const file = makePdf('stempel.pdf', [{ text: 'Isi asli' }]);
      const r = ok(await sign(file, 'stempel-ttd.pdf', { reason: 'Persetujuan anggaran', location: 'Jakarta' }));
      assert.equal(pageText(r.outputPath).trim(), 'Isi asli');
      const seal = sealText(r.outputPath, r.fieldName);
      for (const text of ['DITANDATANGANI SECARA DIGITAL', 'Andi Wijaya', 'PT Contoh Tbk.', 'Persetujuan anggaran', 'Jakarta']) assert.ok(seal.includes(text), `${text} tidak ada di stempel: ${seal}`);
      const doc = open(r.outputPath);
      const contents = (d) => Buffer.from(d.findPage(0).get('Contents').readStream().asUint8Array()).toString('latin1');
      const original = open(file);
      assert.equal(contents(doc), contents(original));
      const field = rootOf(doc).get('AcroForm', 'Fields').get(0);
      assert.equal(field.get('Subtype').asName(), 'Widget');
      assert.equal(field.get('AP', 'N').isStream(), true);
      doc.destroy();
      original.destroy();
      assert.ok(read(r.outputPath).includes('Jakarta'), 'lokasi tersimpan sebagai teks biasa di kamus tanda tangan');
    });

    await test('Nama, perusahaan, alasan, dan lokasi yang tidak diisi tidak dikarang', async () => {
      refused(await engine.generateSelfSignedP12({ password: 'polos1234', outputPath: p('tanpa-nama.p12') }), 'INVALID_INPUT');
      assert.equal(fs.existsSync(p('tanpa-nama.p12')), false);
      const plain = { certPath: p('polos.p12'), certPassword: 'polos1234' };
      const made = ok(await engine.generateSelfSignedP12({ commonName: 'Rina Polos', password: plain.certPassword, outputPath: plain.certPath, keyType: 'p256' }));
      assert.equal(made.certInfo.organization, '');
      const file = makePdf('polos.pdf', [{ text: 'Isi asli' }]);
      for (const given of [{}, { reason: '', location: ' ' }, { reason: null, location: null }]) {
        const r = ok(await sign(file, 'polos-ttd.pdf', { ...plain, ...given }));
        const [s] = r.verification.signatures;
        assert.deepEqual([s.reason, s.location, s.certOrganization], ['', '', '']);
        const seal = sealText(r.outputPath, r.fieldName);
        assert.match(seal, /Rina Polos/);
        assert.doesNotMatch(seal, /Alasan|Lokasi|Indonesia|Perusahaan|disetujui/i);
        const doc = open(r.outputPath);
        const value = rootOf(doc).get('AcroForm', 'Fields').get(0).get('V');
        assert.deepEqual(['Reason', 'Location'].map((key) => value.get(key).isNull()), [true, true]);
        doc.destroy();
      }
    });

    // ------------------------------------------------------------------------
    // Pemeriksaan silang dengan OpenSSL
    // ------------------------------------------------------------------------
    await test('OpenSSL menerima hasil RSA dan ECDSA, SHA-256/384/512, format PKCS#7 dan PAdES', async () => {
      if (!OPENSSL) return 'lewati';
      const file = makePdf('silang.pdf', [{ text: 'Silang' }]);
      const p384 = { certPath: p('p384.p12'), certPassword: 'uji1234' };
      const p256 = { certPath: p('p256.p12'), certPassword: 'uji1234' };
      ok(await engine.generateSelfSignedP12({ commonName: 'Kunci P-384', password: 'uji1234', outputPath: p384.certPath, keyType: 'p384' }));
      ok(await engine.generateSelfSignedP12({ commonName: 'Kunci P-256', password: 'uji1234', outputPath: p256.certPath, keyType: 'p256' }));
      const cases = [
        [second, 'SHA-256', 'pkcs7', 'RSA SHA-256'],
        [second, 'SHA-384', 'pades', 'RSA SHA-384'],
        [identity, 'SHA-512', 'pkcs7', 'RSA SHA-512'],
        [p256, '', 'pades', 'ECDSA SHA-256'],
        [p384, '', 'pkcs7', 'ECDSA SHA-384'],
        [p256, 'SHA-512', 'pkcs7', 'ECDSA SHA-512'],
      ];
      for (const [who, digestAlgorithm, signatureFormat, algorithm] of cases) {
        const r = ok(await sign(file, 'silang-ttd.pdf', { ...who, digestAlgorithm, signatureFormat }));
        opensslAccepts(r.outputPath);
        const s = r.verification.signatures[0];
        assert.equal(s.signatureAlgorithm, algorithm);
        assert.equal(s.subFilter, signatureFormat === 'pades' ? 'ETSI.CAdES.detached' : 'adbe.pkcs7.detached');
      }
    });

    await test('Tanda tangan OpenSSL (RSA-PSS, ECDSA, tanpa atribut) diverifikasi benar, dan yang diubah ditolak', async () => {
      if (!OPENSSL) return 'lewati';
      const file = makePdf('openssl.pdf', [{ text: 'OpenSSL' }]);
      const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
      save('rsa.key', foreign.keyPem);
      save('rsa.pem', foreign.certPem);
      save('ec.key', ec.privateKey);
      save('kosong.cnf', '[req]\ndistinguished_name=dn\n[dn]\n');
      const made = spawnSync(OPENSSL, ['req', '-x509', '-new', '-key', p('ec.key'), '-days', '30', '-subj', '/CN=Eka ECDSA', '-config', p('kosong.cnf'), '-out', p('ec.pem')], { encoding: 'utf8' });
      assert.equal(made.status, 0, made.stderr);
      const opensslCms = (key, ...more) => (data) => {
        const r = spawnSync(OPENSSL, ['cms', '-sign', '-binary', '-in', save('isi.bin', data), '-signer', p(`${key}.pem`), '-inkey', p(`${key}.key`), '-outform', 'DER', '-out', p('cms.der'), ...more], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        return read(p('cms.der'));
      };
      for (const [name, cms, algorithm, signer] of [
        ['pss', opensslCms('rsa', '-md', 'sha256', '-keyopt', 'rsa_padding_mode:pss'), 'RSA-PSS SHA-256', 'Rina Aplikasi Lain'],
        ['ecdsa', opensslCms('ec', '-md', 'sha384'), 'ECDSA SHA-384', 'Eka ECDSA'],
        ['polos', opensslCms('rsa', '-md', 'sha256', '-noattr'), 'RSA SHA-256', 'Rina Aplikasi Lain'],
      ]) {
        const out = signForeign(file, `openssl-${name}.pdf`, cms);
        const [s] = ok(await verify(out)).signatures;
        assert.deepEqual([s.intact, s.signatureAlgorithm, s.certSubjectCN], [true, algorithm, signer], s.statusText);
        const broken = read(out);
        broken[broken.indexOf('/MediaBox') + 12] ^= 1;
        const [t] = ok(await verify(save('openssl-rusak.pdf', broken))).signatures;
        assert.deepEqual([t.intact, t.signatureValid, t.status], [false, false, 'invalid'], name);
      }
    });

    // ------------------------------------------------------------------------
    // Stempel
    // ------------------------------------------------------------------------
    await test('Stempel tegak dan tepat letaknya pada rotasi 0/90/180/270 dengan CropBox bergeser', async () => {
      const png = quadrantImage('png');
      for (const rotate of [0, 90, 180, 270]) {
        const file = makePdf(`putar${rotate}.pdf`, [{ text: 'Putar', rotate, crop: [40, 100, 540, 800] }]);
        const seal = { ...SEAL, xNorm: 0.1, yNorm: 0.2, wNorm: 0.5, hNorm: 0.2 };
        const badge = ok(await sign(file, `putar${rotate}-a.pdf`, { visibleSeal: { ...seal, accentColor: '#ff0000' } }));
        const band = boxOf(render(badge.outputPath), ([r, g, b]) => r > 230 && g < 60 && b < 60);
        near(band, [0.1, 0.2, 0.6, 0.4], 0.006, `bingkai rotasi ${rotate}`);
        const img = render(badge.outputPath);
        const justInside = 2.5 / img.h;
        assert.equal(colorName(img.norm(0.35, 0.2 + justInside)), 'merah', `judul di sisi atas, rotasi ${rotate}`);
        assert.notEqual(colorName(img.norm(0.35, 0.4 - justInside * 2)), 'merah');

        const picture = ok(await sign(file, `putar${rotate}-b.pdf`, { visibleSeal: { ...seal, layout: 'image', imageDataUrl: `data:image/png;base64,${png.toString('base64')}` } }));
        const shown = render(picture.outputPath, 0, 2);
        const box = boxOf(shown, (c) => ['merah', 'hijau', 'biru', 'kuning'].includes(colorName(c)));
        const at = (fx, fy) => colorName(shown.norm(box[0] + (box[2] - box[0]) * fx, box[1] + (box[3] - box[1]) * fy));
        assert.deepEqual([at(0.25, 0.25), at(0.75, 0.25), at(0.25, 0.75), at(0.75, 0.75)], ['merah', 'hijau', 'biru', 'kuning'], `gambar rotasi ${rotate}`);
        assert.ok(box[0] >= 0.1 && box[1] >= 0.2 && box[2] <= 0.601 && box[3] <= 0.401, 'gambar keluar dari kotaknya');
      }
    });

    await test('Nama non-Latin, baris sendiri, dan foto JPEG miring (EXIF) tampil benar', async () => {
      const file = makePdf('gaya.pdf', [{ text: 'Gaya' }]);
      const many = { certPath: p('unicode.p12'), certPassword: 'sandi-é-密码' };
      ok(await engine.generateSelfSignedP12({ commonName: 'Nguyễn Văn 山田 Жуков', organization: 'CV Ñandú', password: many.certPassword, outputPath: many.certPath, keyType: 'p256' }));
      const a = ok(await sign(file, 'gaya-a.pdf', { ...many, reason: 'Sesuai “asli” – 100 €' }));
      assert.equal(a.certInfo.subjectCN, 'Nguyễn Văn 山田 Жуков');
      const text = sealText(a.outputPath, a.fieldName).normalize('NFC');
      for (const part of ['Nguyễn Văn', '山田', 'Жуков', 'CV Ñandú', '“asli” – 100 €']) assert.ok(text.includes(part), `${part} hilang: ${text}`);
      const v = ok(await verify(a.outputPath));
      assert.equal(v.signatures[0].reason, 'Sesuai “asli” – 100 €');

      const b = ok(await sign(file, 'gaya-b.pdf', { visibleSeal: { ...SEAL, title: 'DISETUJUI', lines: ['{nama}', 'Jabatan: {jabatan}', 'Nota 12/2026'] } }));
      assert.match(sealText(b.outputPath, b.fieldName), /DISETUJUI[\s\S]*Andi Wijaya[\s\S]*Jabatan: Direksi[\s\S]*Nota 12\/2026/);

      const c = ok(await sign(file, 'gaya-c.pdf', { visibleSeal: { ...SEAL, layout: 'image', imageDataUrl: `data:image/jpeg;base64,${quadrantImage('jpeg', 80, 40, true).toString('base64')}` } }));
      const shown = render(c.outputPath, 0, 2);
      const box = boxOf(shown, (px) => ['merah', 'hijau', 'biru', 'kuning'].includes(colorName(px)));
      const at = (fx, fy) => colorName(shown.norm(box[0] + (box[2] - box[0]) * fx, box[1] + (box[3] - box[1]) * fy));
      assert.deepEqual([at(0.2, 0.2), at(0.8, 0.2), at(0.2, 0.8), at(0.8, 0.8)], ['merah', 'hijau', 'biru', 'kuning']);
    });

    await test('Tanda tangan tak terlihat sah tanpa stempel; kotak sempit memberi peringatan, bukan diam', async () => {
      const file = makePdf('tanpa-stempel.pdf', [{ text: 'Tanpa stempel' }]);
      const r = ok(await sign(file, 'tanpa-stempel-ttd.pdf', { visibleSeal: { enabled: false } }));
      const [s] = ok(await verify(r.outputPath)).signatures;
      assert.deepEqual([s.visible, s.rect, s.intact], [false, null, true]);
      const small = ok(await sign(file, 'sempit.pdf', { reason: 'Persetujuan anggaran', location: 'Jakarta', visibleSeal: { ...SEAL, wNorm: 0.12, hNorm: 0.03 } }));
      assert.ok(small.warnings.some((w) => /Kotak stempel terlalu kecil/.test(w)), JSON.stringify(small.warnings));
      const odd = ok(await sign(file, 'huruf.pdf', { reason: 'Setuju \u{1F44D}\u{10ABCD}', visibleSeal: { ...SEAL, fontFamily: 'Font Yang Tidak Ada' } }));
      assert.ok(odd.warnings.some((w) => /Font "Font Yang Tidak Ada" tidak ada/.test(w)) && odd.warnings.some((w) => /Sebagian huruf pada stempel/.test(w)), JSON.stringify(odd.warnings));
      const cover = ok(await sign(file, 'menutupi.pdf', { visibleSeal: { ...SEAL, xNorm: 0, yNorm: 0, wNorm: 1, hNorm: 0.6 } }));
      assert.ok(cover.verification.signatures[0].notes.some((n) => /menutupi sebagian besar halaman 1/.test(n)));
    });

    await test('Teks stempel yang tidak tampil disebutkan, dan hanya diakui tersimpan bila memang tersimpan', async () => {
      const file = makePdf('teks-stempel.pdf', [{ text: 'Teks stempel' }]);
      const tiny = { ...SEAL, wNorm: 0.12, hNorm: 0.03 };
      const warned = (r, pattern) => r.warnings?.find((w) => pattern.test(w)) || assert.fail(`${pattern} tidak ada: ${JSON.stringify(r.warnings)}`);
      const usual = ok(await sign(file, 'teks-a.pdf', { reason: 'Persetujuan anggaran', location: 'Jakarta', visibleSeal: tiny }));
      assert.match(warned(usual, /Kotak stempel terlalu kecil/), /"Lokasi: Jakarta".*tetap tersimpan di tanda tangan digital/);
      const [s] = usual.verification.signatures;
      assert.deepEqual([s.reason, s.location, s.certOrganization], ['Persetujuan anggaran', 'Jakarta', 'PT Contoh Tbk.']);

      const own = ok(await sign(file, 'teks-b.pdf', { visibleSeal: { ...tiny, lines: ['{nama}', 'Direktur Utama', 'Ruang Arsip', 'Berlaku satu tahun', 'Nota 12/2026'] } }));
      const lost = warned(own, /Kotak stempel terlalu kecil/);
      assert.ok(lost.includes('"Nota 12/2026"') && !/tersimpan/.test(lost), lost);
      const odd = ok(await sign(file, 'teks-c.pdf', { visibleSeal: { ...SEAL, lines: ['{nama}', 'Kode \u{10ABCD}'] } }));
      assert.doesNotMatch(warned(odd, /Sebagian huruf pada stempel/), /tersimpan/);

      const picture = `data:image/png;base64,${quadrantImage('png').toString('base64')}`;
      const image = ok(await sign(file, 'teks-d.pdf', { visibleSeal: { ...SEAL, layout: 'image', imageDataUrl: picture, lines: ['Catatan'], title: 'DISETUJUI' } }));
      warned(image, /baris teks stempel tidak ditampilkan/);
      warned(image, /Judul stempel hanya tampil pada tata letak badge/);
      warned(ok(await sign(file, 'teks-e.pdf', { visibleSeal: { ...SEAL, wNorm: 0.05, hNorm: 0.3 } })), /judulnya terlalu kecil untuk dibaca/);
      assert.equal(ok(await sign(file, 'teks-f.pdf', { visibleSeal: { ...SEAL, layout: 'text' } })).warnings, undefined, 'tanpa judul buatan sendiri tidak perlu peringatan');
    });

    // ------------------------------------------------------------------------
    // Kolom tanda tangan, sertifikasi, dan penguncian
    // ------------------------------------------------------------------------
    await test('Kolom yang disiapkan bisa ditandatangani bergiliran; penguncian dihormati', async () => {
      const file = makePdf('kolom.pdf', [{ text: 'Kontrak' }, { text: 'Tanda tangan', rotate: 90 }]);
      const prepared = ok(
        await engine.addSignatureField({
          filePath: file,
          outputPath: p('kolom-siap.pdf'),
          fields: [
            { name: 'Direktur', pageIndex: 1, xNorm: 0.1, yNorm: 0.6, wNorm: 0.3, hNorm: 0.15, tooltip: 'Tanda tangan Direktur', required: true, lock: { mode: 'all' } },
            { name: 'Manajer', pageIndex: -1, xNorm: 0.55, yNorm: 0.6, wNorm: 0.3, hNorm: 0.15 },
          ],
        })
      );
      const list = ok(await engine.listSignatureFields({ filePath: prepared.outputPath }));
      assert.deepEqual(list.fields.map((f) => [f.name, f.signed, f.pageIndex, f.required, f.tooltip]), [['Direktur', false, 1, true, 'Tanda tangan Direktur'], ['Manajer', false, 1, false, '']]);
      near([list.fields[0].xNorm, list.fields[0].yNorm, list.fields[0].wNorm, list.fields[0].hNorm], [0.1, 0.6, 0.3, 0.15], 0.002, 'letak kolom');
      assert.equal((await verify(prepared.outputPath)).status, 'unsigned');

      const beside = ok(await sign(prepared.outputPath, 'kolom-baru.pdf'));
      assert.ok(beside.warnings.some((w) => /kolom tanda tangan yang masih kosong \("Direktur" dan "Manajer"\)/.test(w)));
      const one = ok(await sign(prepared.outputPath, 'kolom-1.pdf', { existingFieldName: 'Manajer' }));
      const two = ok(await sign(one.outputPath, 'kolom-2.pdf', { ...second, existingFieldName: 'Direktur' }));
      const after = ok(await engine.listSignatureFields({ filePath: two.outputPath }));
      assert.deepEqual(after.fields.map((f) => [f.name, f.signerName]), [['Direktur', 'Budi Santoso'], ['Manajer', 'Andi Wijaya']]);
      near([after.fields[0].xNorm, after.fields[0].yNorm], [0.1, 0.6], 0.002, 'kolom tidak bergeser');
      const v = ok(await verify(two.outputPath));
      assert.equal(v.allIntact, true, v.statusText);
      assert.equal(v.signatures[1].fieldLock.action, 'All');

      refused(await sign(two.outputPath, 'x.pdf', { existingFieldName: 'Direktur' }), 'ALREADY_SIGNED');
      refused(await sign(two.outputPath, 'x.pdf', { existingFieldName: 'Tidak Ada' }), 'FIELD_NOT_FOUND');
      refused(await engine.addSignatureField({ filePath: file, pageIndex: 9, outputPath: p('x.pdf') }), 'INVALID_INPUT');
      refused(await engine.addSignatureField({ filePath: prepared.outputPath, name: 'Manajer', outputPath: p('x.pdf') }), 'FIELD_EXISTS');
    });

    const formFile = makePdf('formulir.pdf', [{ text: 'Formulir' }, { text: 'Halaman dua' }], { after: addForm });
    await test('Sertifikasi tingkat 1, 2, dan 3 menentukan perubahan yang boleh menyusul', async () => {
      const certified = {};
      for (const level of [1, 2, 3]) {
        const r = ok(await sign(formFile, `sertifikasi-${level}.pdf`, { certify: { level } }));
        assert.equal(r.verification.certificationLevel, level);
        assert.match(r.verification.certificationText, /^Dokumen disertifikasi/);
        const doc = open(r.outputPath);
        assert.equal(rootOf(doc).get('Perms', 'DocMDP', 'Type').asName(), 'Sig');
        doc.destroy();
        certified[level] = r.outputPath;
      }
      const statusAfter = async (level, change) => (await verify(edit(certified[level], 'sertifikasi-ubah.pdf', change))).status;
      assert.deepEqual([await statusAfter(1, fill('nama', 'Baru')), await statusAfter(2, fill('nama', 'Baru')), await statusAfter(3, fill('nama', 'Baru'))], ['invalid', 'valid-changed', 'valid-changed']);
      assert.deepEqual([await statusAfter(1, comment(1)), await statusAfter(2, comment(1)), await statusAfter(3, comment(1))], ['invalid', 'invalid', 'valid-changed']);
      const v = ok(await verify(edit(certified[2], 'sertifikasi-komentar.pdf', comment(1))));
      assert.match(v.statusText, /komentar atau anotasi ditambahkan di halaman 2\. Perubahan itu dilarang oleh sertifikasi/);

      refused(await sign(certified[1], 'x.pdf', second), 'DOCUMENT_LOCKED');
      refused(await sign(certified[2], 'x.pdf', { ...second, certify: 2 }), 'ALREADY_SIGNED');
      const next = ok(await sign(certified[2], 'sertifikasi-lanjut.pdf', { ...second, visibleSeal: { ...SEAL, yNorm: 0.5 } }));
      assert.equal(next.verification.allIntact, true);
      refused(await sign(formFile, 'x.pdf', { certify: 5 }), 'INVALID_INPUT');
    });

    await test('Status keseluruhan menyebut perubahan yang sebenarnya dan identitas yang belum terpercaya', async () => {
      const first = ok(await sign(makePdf('status.pdf', [{ text: 'Status' }]), 'status-1.pdf'));
      const both = ok(await sign(first.outputPath, 'status-2.pdf', { ...second, visibleSeal: { ...SEAL, yNorm: 0.5 } }));
      const noted = edit(both.outputPath, 'status-komentar.pdf', comment(0));
      const v = ok(await verify(noted));
      assert.deepEqual([v.status, v.allIntact, v.allTrusted], ['valid-changed', false, false]);
      assert.match(v.statusText, /Setelah tanda tangan "Andi Wijaya", komentar atau anotasi ditambahkan di halaman 1; perubahan seperti ini diizinkan\./);
      assert.match(v.statusText, /Identitas penanda tangan belum terpercaya \("Andi Wijaya" dan "Budi Santoso"\)\./);
      const known = ok(await verify(noted, { trustedFingerprints: [first, both].map((r) => r.certInfo.fingerprintSha256) }));
      assert.deepEqual([known.status, known.allTrusted], ['valid-changed', true]);
      assert.doesNotMatch(known.statusText, /belum terpercaya/);
    });

    await test('Kolom formulir yang dikunci tidak boleh berubah, yang lain boleh', async () => {
      const r = ok(await sign(formFile, 'kunci.pdf', { lock: { mode: 'include', fields: ['nama'] } }));
      const doc = open(r.outputPath);
      assert.equal(textWidget(doc, 'nama').getObject().get('Ff').asNumber() & 1, 1, 'kolom terkunci menjadi hanya-baca');
      doc.destroy();
      const bad = ok(await verify(edit(r.outputPath, 'kunci-nama.pdf', fill('nama', 'Diganti')))).signatures[0];
      assert.deepEqual([bad.status, bad.changesAfterSigning.find((c) => !c.allowed).kind], ['invalid', 'locked-field']);
      const good = ok(await verify(edit(r.outputPath, 'kunci-alamat.pdf', fill('alamat', 'Medan')))).signatures[0];
      assert.deepEqual([good.status, good.intact], ['valid-changed', false]);
      assert.match(good.statusText, /isi formulir diubah \(kolom alamat\)/);
      refused(await sign(formFile, 'x.pdf', { lock: { mode: 'include', fields: [] } }), 'INVALID_INPUT');
    });

    // ------------------------------------------------------------------------
    // Perubahan dan pemalsuan setelah ditandatangani
    // ------------------------------------------------------------------------
    await test('Perubahan halaman, stempel, kolom, skrip, dan lampiran setelah ditandatangani ketahuan', async () => {
      const signed = ok(await sign(formFile, 'ubah-dasar.pdf')).outputPath;
      const sigField = (doc) => rootOf(doc).get('AcroForm', 'Fields').get(2);
      const swapKids = (doc) => {
        const kids = rootOf(doc).get('Pages', 'Kids');
        const [a, b] = [kids.get(0), kids.get(1)];
        kids.put(0, b);
        kids.put(1, a);
      };
      const script = (doc) => {
        const action = doc.newDictionary();
        action.put('S', doc.newName('JavaScript'));
        action.put('JS', doc.newString('app.alert(1)'));
        return action;
      };
      const cases = {
        'isi stream ditimpa': [(d) => d.findPage(1).get('Contents').writeStream('BT /F1 16 Tf 60 700 Td (Halaman palsu) Tj ET'), 'page-content'],
        'font ditukar': [(d) => d.findPage(1).get('Resources', 'Font', 'F1').put('BaseFont', d.newName('Courier')), 'page-content'],
        'halaman dipotong': [(d) => d.findPage(1).put('CropBox', [0, 0, 300, 400]), 'page-content'],
        'halaman ditambah': [(d) => d.insertPage(-1, d.addPage([0, 0, 200, 200], 0, d.newDictionary(), '')), 'page-structure'],
        'urutan halaman ditukar': [swapKids, 'page-structure'],
        'stempel dipindah': [(d) => sigField(d).put('Rect', [10, 10, 100, 50]), 'signature-appearance'],
        'stempel dicopot dari halaman': [(d) => d.findPage(0).get('Annots').delete(2), 'signature-appearance'],
        'kotak isian dicopot dari halaman': [(d) => d.findPage(0).get('Annots').delete(0), 'form-structure'],
        'kolom digeser': [(d) => rootOf(d).get('AcroForm', 'Fields').get(0).put('Rect', [60, 300, 300, 320]), 'form-structure'],
        'alasan diganti': [(d) => sigField(d).get('V').put('Reason', d.newString('Disetujui penuh')), 'signature-removed'],
        'skrip pembuka': [(d) => rootOf(d).put('OpenAction', script(d)), 'script'],
        'kunci tak dikenal': [(d) => rootOf(d).put('Aneh', 1), 'unknown'],
      };
      for (const [name, [change, kind]] of Object.entries(cases)) {
        const [s] = ok(await verify(edit(signed, 'ubah.pdf', change))).signatures;
        assert.equal(s.status, 'invalid', `${name}: ${s.statusText}`);
        assert.deepEqual([s.intact, s.signatureValid], [false, true], name);
        assert.ok(s.changesAfterSigning.some((c) => c.kind === kind && !c.allowed), `${name}: ${JSON.stringify(s.changesAfterSigning)}`);
      }
      const title = ok(await verify(edit(signed, 'ubah.pdf', (d) => d.setMetaData('info:Title', 'Judul baru')))).signatures[0];
      assert.deepEqual([title.intact, title.changesAfterSigning.map((c) => c.kind)], [true, ['metadata']]);
    });

    await test('Pengisian formulir dan komentar yang wajar tidak dituduh mengubah dokumen', async () => {
      const file = makePdf('wajar.pdf', [{ text: 'Wajar' }, { text: 'Dua' }], {
        after: (doc, font) => {
          addForm(doc, font);
          const form = rootOf(doc).get('AcroForm');
          form.put('CO', [form.get('Fields').get(0), form.get('Fields').get(1)]);
        },
      });
      const signed = ok(await sign(file, 'wajar-ttd.pdf')).outputPath;
      const kinds = async (change) => {
        const [s] = ok(await verify(edit(signed, 'wajar-ubah.pdf', change))).signatures;
        assert.equal(s.status, 'valid-changed', s.statusText);
        return s.changesAfterSigning.filter((c) => c.kind !== 'support').map((c) => c.kind);
      };
      // Aplikasi lain ikut mengganti font isian (DA) dan kolomnya terdaftar di urutan hitung (CO).
      assert.deepEqual(
        await kinds((doc) => {
          fill('nama', 'Budi')(doc);
          textWidget(doc, 'nama').getObject().put('DA', doc.newString('/Helv 9 Tf 0 g'));
        }),
        ['form-fill']
      );
      // Acrobat menyimpan ikon stempel komentarnya di Names/AP.
      assert.deepEqual(
        await kinds((doc) => {
          comment(1)(doc);
          const names = doc.newDictionary();
          names.put('AP', doc.newDictionary());
          rootOf(doc).put('Names', names);
        }),
        ['annotation']
      );
      const field = ok(await engine.addSignatureField({ filePath: signed, name: 'Menyusul', pageIndex: 1, outputPath: p('wajar-kolom.pdf') }));
      const [s] = ok(await verify(field.outputPath)).signatures;
      assert.deepEqual([s.status, s.intact], ['valid-changed', false]);
      assert.match(s.statusText, /kolom tanda tangan disiapkan \(kolom Menyusul\)/);
    });

    await test('Teks pengganti pada tag aksesibilitas tidak bisa diubah diam-diam bersama tanda tangan baru', async () => {
      const file = makePdf('tag.pdf', [{ text: 'Harga 100' }], {
        after: (doc) => {
          const element = doc.newDictionary();
          element.put('Type', doc.newName('StructElem'));
          element.put('S', doc.newName('P'));
          element.put('ActualText', doc.newString('Harga 100'));
          const tree = doc.newDictionary();
          tree.put('Type', doc.newName('StructTreeRoot'));
          tree.put('K', doc.addObject(element));
          rootOf(doc).put('StructTreeRoot', doc.addObject(tree));
        },
      });
      const signed = ok(await sign(file, 'tag-ttd.pdf')).outputPath;
      const altered = edit(signed, 'tag-ubah.pdf', (doc) => rootOf(doc).get('StructTreeRoot', 'K').put('ActualText', doc.newString('Harga 900')));
      const again = ok(await sign(altered, 'tag-lagi.pdf', { ...second, visibleSeal: { enabled: false } }));
      const [first] = ok(await verify(again.outputPath)).signatures;
      assert.deepEqual([first.status, first.changesAfterSigning.find((c) => !c.allowed).kind], ['invalid', 'tag-text'], first.statusText);
      assert.ok(again.warnings.some((w) => /sudah bermasalah sebelum Anda menandatangani/.test(w)));
    });

    await test('Font formulir yang ditukar bersama tanda tangan baru ketahuan, font yang ditambahkan tidak dituduh', async () => {
      const signed = ok(await sign(formFile, 'font-ttd.pdf')).outputPath;
      const firstAfter = async (change) => {
        const next = ok(await sign(edit(signed, 'font-ubah.pdf', (doc) => change(doc, rootOf(doc).get('AcroForm', 'DR', 'Font'))), 'font-lagi.pdf', { ...second, visibleSeal: { enabled: false } }));
        return next.verification.signatures[0];
      };
      const swapped = await firstAfter((doc, fonts) => fonts.put('Helv', doc.addSimpleFont(new mupdf.Font('Symbol'))));
      assert.deepEqual([swapped.status, swapped.changesAfterSigning.find((c) => !c.allowed)?.kind], ['invalid', 'form-structure'], swapped.statusText);
      const added = await firstAfter((doc, fonts) => fonts.put('ZaDb', doc.addSimpleFont(new mupdf.Font('ZapfDingbats'))));
      assert.deepEqual([added.status, added.intact], ['valid-untrusted', true], added.statusText);
    });

    await test('Revisi yang rusak tidak disebut utuh maupun dituduh palsu; data besar tidak memperlambat', async () => {
      const signed = ok(await sign(makePdf('rusak.pdf', [{ text: 'Rusak' }]), 'rusak-ttd.pdf')).outputPath;
      const bytes = read(edit(signed, 'rusak-ubah.pdf', comment(0)));
      const at = bytes.lastIndexOf('/Prev ') + 6;
      const digits = /^\d+/.exec(bytes.toString('latin1', at, at + 12))[0].length;
      bytes.write('0'.repeat(digits), at, 'latin1');
      const v = ok(await verify(save('rusak-prev.pdf', bytes)));
      assert.deepEqual([v.status, v.allIntact], ['unverifiable', false]);
      assert.match(v.statusText, /struktur file ini rusak sesudahnya/);

      const heavy = signForeign(makePdf('berat.pdf', [{ text: 'Berat' }]), 'berat-ttd.pdf', forgeCms('sha256'), { extra: (doc, sig) => sig.put('Isi', doc.newByteString(new Uint8Array(150000))) });
      const started = Date.now();
      assert.equal((await verify(edit(heavy, 'berat-ubah.pdf', comment(0)))).status, 'valid-changed');
      assert.ok(Date.now() - started < 10000, `pemeriksaan memakan ${Date.now() - started} ms`);
    });

    await test('Katalog tersembunyi yang diaktifkan belakangan ketahuan walau tidak ada objek yang berubah', async () => {
      let hidden = 0;
      const file = makePdf('dua-katalog.pdf', [{ text: 'Harga 100 juta' }], {
        after: (doc, font) => {
          addForm(doc, font);
          const page = doc.addPage([0, 0, 595, 842], 0, doc.findPage(0).get('Resources'), 'BT /F1 16 Tf 60 700 Td (Harga 900 juta) Tj ET');
          const pages = doc.newDictionary();
          pages.put('Type', doc.newName('Pages'));
          pages.put('Kids', [page]);
          pages.put('Count', 1);
          const pagesRef = doc.addObject(pages);
          page.put('Parent', pagesRef);
          const catalog = doc.newDictionary();
          catalog.put('Type', doc.newName('Catalog'));
          catalog.put('Pages', pagesRef);
          catalog.put('AcroForm', rootOf(doc).get('AcroForm'));
          hidden = doc.addObject(catalog).asIndirect();
        },
      });
      const bytes = read(ok(await sign(file, 'dua-katalog-ttd.pdf')).outputPath);
      const tail = bytes.toString('latin1', bytes.length - 60);
      const previous = /startxref\s+(\d+)/.exec(tail)[1];
      const doc = open(p('dua-katalog-ttd.pdf'));
      const size = doc.countObjects();
      doc.destroy();
      const extra = `xref\n0 1\n0000000000 65535 f \ntrailer\n<</Size ${size}/Root ${hidden} 0 R/Prev ${previous}>>\nstartxref\n${bytes.length}\n%%EOF\n`;
      const attacked = save('dua-katalog-serang.pdf', Buffer.concat([bytes, Buffer.from(extra, 'latin1')]));
      assert.match(pageText(attacked), /900 juta/, 'serangan uji memang mengganti isi yang tampil');
      const [s] = ok(await verify(attacked)).signatures;
      assert.deepEqual([s.intact, s.status], [false, 'invalid'], s.statusText);
    });

    await test('ByteRange dan Contents yang dimanipulasi ditolak', async () => {
      const file = ok(await sign(makePdf('palsu.pdf', [{ text: 'Asli' }]), 'palsu-ttd.pdf')).outputPath;
      const bytes = read(file);
      const s = lastSignature(bytes);
      const statusOf = async (change) => {
        const copy = Buffer.from(bytes);
        change(copy);
        const v = ok(await verify(save('palsu-ubah.pdf', copy)));
        assert.equal(v.allIntact, false, v.statusText);
        return v.signatures[0].statusText;
      };
      const rangeAt = bytes.lastIndexOf('/ByteRange');
      const writeRange = (copy, range) => copy.write(range.padEnd(s.start - '/Contents'.length - rangeAt - '/ByteRange'.length), rangeAt + '/ByteRange'.length, 'latin1');
      assert.match(await statusOf((c) => c.write('>/Sisip(x)/B<', s.end - 40, 'latin1')), /Ada data lain yang disisipkan/);
      assert.match(await statusOf((c) => writeRange(c, `[10 ${s.start - 10} ${s.end} ${bytes.length - s.end}]`)), /tidak mencakup seluruh isi dokumen/);
      assert.match(await statusOf((c) => writeRange(c, `[0 ${s.start} ${s.end} ${bytes.length}]`)), /File terpotong/);
      assert.match(await statusOf((c) => c.fill('0', s.start + 1, s.end - 1, 'latin1')), /belum pernah diisi/);
      assert.match(await statusOf((c) => (c[c.indexOf('/MediaBox') + 12] ^= 1)), /Isi dokumen sudah diubah atau rusak/);

      const other = lastSignature(read(ok(await sign(makePdf('lain.pdf', [{ text: 'Dokumen lain' }]), 'lain-ttd.pdf')).outputPath));
      assert.match(await statusOf((c) => c.write(other.contents.toString('hex').padEnd(s.end - s.start - 2, '0'), s.start + 1, 'latin1')), /Isi dokumen sudah diubah atau rusak/);
      const weak = Buffer.from(s.contents);
      weak[weak.length - 5] ^= 1;
      assert.match(await statusOf((c) => c.write(weak.toString('hex'), s.start + 1, 'latin1')), /Nilai tanda tangan tidak cocok/);
    });

    await test('Format lama adbe.pkcs7.sha1 dan x509.rsa_sha1 dibaca, dengan catatan algoritme lemah', async () => {
      const { der, OID, DIGEST_OID, attribute } = engine._internal;
      const file = makePdf('lama.pdf', [{ text: 'Format lama' }]);
      const certDer = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(foreign.cert)).getBytes(), 'latin1');
      const issuer = Buffer.from(forge.asn1.toDer(forge.pki.distinguishedNameToAsn1(foreign.cert.issuer)).getBytes(), 'latin1');
      const sha1Cms = (data) => {
        const content = crypto.createHash('sha1').update(data).digest();
        const attrs = der.setOf(attribute(OID.contentType, der.oid(OID.data)), attribute(OID.messageDigest, der.octets(crypto.createHash('sha1').update(content).digest())));
        const implicit = Buffer.from(attrs);
        implicit[0] = 0xa0;
        const signer = der.seq(der.int(1), der.seq(issuer, der.int(0x4d2)), der.alg(DIGEST_OID.sha1), implicit, der.alg(OID.rsa, der.null()), der.octets(crypto.sign('sha1', attrs, foreign.keyPem)));
        const signedData = der.seq(der.int(1), der.setOf(der.alg(DIGEST_OID.sha1)), der.seq(der.oid(OID.data), der.ctx(0, der.octets(content))), der.ctx(0, certDer), der.setOf(signer));
        return der.seq(der.oid(OID.signedData), der.ctx(0, signedData));
      };
      const old = signForeign(file, 'lama-sha1.pdf', sha1Cms, { subFilter: 'adbe.pkcs7.sha1' });
      const raw = signForeign(file, 'lama-x509.pdf', (data) => der.octets(crypto.sign('sha1', data, foreign.keyPem)), {
        subFilter: 'adbe.x509.rsa_sha1',
        extra: (doc, sig) => sig.put('Cert', doc.newByteString(certDer)),
      });
      for (const out of [old, raw]) {
        const [s] = ok(await verify(out)).signatures;
        assert.deepEqual([s.intact, s.certSubjectCN, s.digestAlgorithm], [true, 'Rina Aplikasi Lain', 'SHA-1'], s.statusText);
        assert.ok(s.notes.some((n) => /SHA-1, algoritme lama/.test(n)));
        const broken = read(out);
        broken[broken.indexOf('/MediaBox') + 12] ^= 1;
        assert.equal((await verify(save('lama-rusak.pdf', broken))).allIntact, false);
      }
    });

    await test('Waktu tanda tangan tanpa zona dibaca sebagai waktu setempat, sama seperti tanggal dokumennya', async () => {
      const { der } = engine._internal;
      const certDer = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(foreign.cert)).getBytes(), 'latin1');
      const file = makePdf('zona.pdf', [{ text: 'Zona waktu' }]);
      const { TZ } = process.env;
      process.env.TZ = 'Asia/Jakarta'; // di komputer ber-UTC kedua cara membaca tampak sama
      try {
        const written = { 'D:20260102030405': '2026-01-01T20:04:05.000Z', "D:20260102030405+09'00'": '2026-01-01T18:04:05.000Z', "D:20260102030405 -01'30'": '2026-01-02T04:34:05.000Z', 'D:20260102030405Z': '2026-01-02T03:04:05.000Z' };
        for (const [text, expected] of Object.entries(written)) {
          const signed = signForeign(file, 'zona-ttd.pdf', (data) => der.octets(crypto.sign('sha1', data, foreign.keyPem)), {
            subFilter: 'adbe.x509.rsa_sha1', // tanpa waktu di dalam tanda tangannya, jadi /M yang dipakai
            extra: (doc, sig) => {
              sig.put('Cert', doc.newByteString(certDer));
              sig.put('M', doc.newString(text));
              doc.setMetaData('info:CreationDate', text);
            },
          });
          const [s] = ok(await verify(signed)).signatures;
          assert.deepEqual([s.signedAt, s.signedAtSource], [expected, 'signer-clock'], text);
          const doc = open(signed);
          assert.equal(core.parsePdfDate(doc.getMetaData('info:CreationDate')).toISOString(), expected, text);
          doc.destroy();
        }
      } finally {
        if (TZ === undefined) delete process.env.TZ;
        else process.env.TZ = TZ;
      }
    });

    await test('CMS tanpa sidik jari isi atau beratribut kembar tidak dianggap sah', async () => {
      const { der, OID, DIGEST_OID, attribute } = engine._internal;
      const file = makePdf('cms.pdf', [{ text: 'CMS' }]);
      const certDer = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(foreign.cert)).getBytes(), 'latin1');
      const issuer = Buffer.from(forge.asn1.toDer(forge.pki.distinguishedNameToAsn1(foreign.cert.issuer)).getBytes(), 'latin1');
      const cms = (makeAttributes) => (data) => {
        const attrs = der.setOf(...makeAttributes(crypto.createHash('sha256').update(data).digest()));
        const implicit = Buffer.from(attrs);
        implicit[0] = 0xa0;
        const signer = der.seq(der.int(1), der.seq(issuer, der.int(0x4d2)), der.alg(DIGEST_OID.sha256), implicit, der.alg(OID.rsa, der.null()), der.octets(crypto.sign('sha256', attrs, foreign.keyPem)));
        return der.seq(der.oid(OID.signedData), der.ctx(0, der.seq(der.int(1), der.setOf(der.alg(DIGEST_OID.sha256)), der.seq(der.oid(OID.data)), der.ctx(0, certDer), der.setOf(signer))));
      };
      const type = attribute(OID.contentType, der.oid(OID.data));
      const good = (digest) => attribute(OID.messageDigest, der.octets(digest));
      const bad = attribute(OID.messageDigest, der.octets(Buffer.alloc(32, 7)));
      const intact = async (name, attributes) => ok(await verify(signForeign(file, `cms-${name}.pdf`, cms(attributes)))).signatures[0].intact;
      assert.equal(await intact('lengkap', (d) => [type, good(d)]), true);
      assert.equal(await intact('tanpa', () => [type]), false);
      assert.equal(await intact('kembar', (d) => [type, good(d), bad]), false);
      assert.equal(await intact('salah', () => [type, bad]), false);
    });

    // ------------------------------------------------------------------------
    // Kepercayaan, stempel waktu
    // ------------------------------------------------------------------------
    const { issueCertificate, buildPkcs12, buildCms, localSigner, loadIdentity, DAY_MS } = engine._internal;
    const newKey = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const days = (n) => new Date(Date.now() + n * DAY_MS);
    const caKey = newKey();
    const ca = issueCertificate({ subject: { commonName: 'CA Uji Induk', organization: 'Otoritas Uji' }, publicKey: caKey.publicKey, signerKey: caKey.privateKey, notBefore: days(-3000), notAfter: days(3000), ca: true });
    const issue = (name, { from = -10, to = 365, eku = null } = {}) => {
      const key = newKey();
      const cert = issueCertificate({ subject: { commonName: name }, publicKey: key.publicKey, signerKey: caKey.privateKey, issuer: ca, notBefore: days(from), notAfter: days(to), extKeyUsage: eku });
      save(`${name}.p12`, buildPkcs12({ privateKey: key.privateKey, certs: [cert, ca], password: 'uji1234', friendlyName: name }));
      return { certPath: p(`${name}.p12`), certPassword: 'uji1234' };
    };
    const caPath = save('ca.pem', `-----BEGIN CERTIFICATE-----\n${ca.der.toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END CERTIFICATE-----\n`);

    await test('Status identitas jujur: buatan sendiri, penerbit tak dikenal, terpercaya, kedaluwarsa, salah guna', async () => {
      const file = makePdf('percaya.pdf', [{ text: 'Percaya' }]);
      const own = ok(await verify(ok(await sign(file, 'percaya-1.pdf')).outputPath));
      assert.equal(own.status, 'valid-untrusted');
      assert.equal(own.signatures[0].trust.status, 'self-signed');
      assert.match(own.statusText, /^Sah tetapi identitas penanda tangan belum terpercaya/);
      assert.deepEqual([own.allIntact, own.allTrusted], [true, false]);

      const leaf = issue('Citra Pegawai');
      const chained = ok(await sign(file, 'percaya-2.pdf', leaf)).outputPath;
      const unknown = ok(await verify(chained)).signatures[0];
      assert.equal(unknown.trust.status, 'untrusted-issuer');
      assert.deepEqual(unknown.chain.map((c) => c.subjectCN), ['Citra Pegawai', 'CA Uji Induk']);
      const trusted = ok(await verify(chained, { trustedCertPaths: [caPath] }));
      assert.deepEqual([trusted.status, trusted.allTrusted, trusted.signatures[0].trust.status], ['valid', true, 'trusted']);
      assert.match(trusted.statusText, /^Sah\. Isi dokumen tidak berubah .* Identitas penanda tangan terpercaya/);
      const pinned = ok(await verify(chained, { trustedFingerprints: [unknown.certInfo.fingerprintSha256] }));
      assert.equal(pinned.status, 'valid');

      const expired = issue('Dodi Kedaluwarsa', { from: -400, to: -5 });
      assert.match(refused(await sign(file, 'x.pdf', expired), 'CERT_EXPIRED').error, /kedaluwarsa sejak/);
      const forced = ok(await sign(file, 'percaya-3.pdf', { ...expired, allowExpiredCertificate: true }));
      const late = ok(await verify(forced.outputPath, { trustedCertPaths: [caPath] }));
      assert.deepEqual([late.status, late.signatures[0].trust.status], ['valid-untrusted', 'expired']);

      const web = ok(await sign(file, 'percaya-4.pdf', issue('situs.contoh.id', { eku: ['1.3.6.1.5.5.7.3.1'] })));
      assert.ok(web.warnings.some((w) => /tidak diterbitkan untuk menandatangani dokumen/.test(w)));
      assert.equal(ok(await verify(web.outputPath, { trustedCertPaths: [caPath] })).signatures[0].trust.status, 'wrong-usage');
    });

    await test('Stempel waktu RFC 3161: dipakai, diverifikasi, dan kegagalan server tidak menghasilkan file', async () => {
      const { der, DIGEST_OID, OID, readAsn1 } = engine._internal;
      const tsa = issue('TSA Uji', { eku: ['1.3.6.1.5.5.7.3.8'] });
      const tsaIdentity = loadIdentity(tsa.certPath, tsa.certPassword);
      const plain = issue('Bukan Pembuat Stempel');
      const plainIdentity = loadIdentity(plain.certPath, plain.certPassword);
      const stampTime = new Date(Math.floor(Date.now() / 1000) * 1000 - 3600000);
      let mode = 'ok';
      let requests = 0;
      const logins = [];
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          requests++;
          if (mode.startsWith('alih')) {
            const host = req.headers.host.split(':')[0];
            logins.push([host, Boolean(req.headers.authorization)]);
            if (host === '127.0.0.1') {
              res.statusCode = 307;
              res.setHeader('Location', mode === 'alih' ? `http://localhost:${server.address().port}/lain` : 'http://[salah');
              res.end();
              return;
            }
          }
          if (mode === 'galat') {
            res.statusCode = 500;
            res.end();
            return;
          }
          if (mode === 'sampah') return void res.end('bukan stempel waktu');
          const query = readAsn1(Buffer.concat(chunks)).children;
          const imprint = mode === 'data-lain' ? der.seq(der.alg(DIGEST_OID.sha256), der.octets(Buffer.alloc(32, 1))) : query[1].raw;
          const time = Buffer.from(stampTime.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z', 'latin1');
          const info = der.seq(der.int(1), der.oid('1.2.3.4'), imprint, der.int(7), Buffer.concat([Buffer.from([0x18, time.length]), time]), query.find((n) => n.isUniversal(2) && n.body.length > 1).raw);
          const digest = crypto.createHash('sha256').update(info).digest();
          const by = mode === 'tanpa-izin' ? plainIdentity : tsaIdentity;
          const { assemble } = await buildCms({ identity: by, hash: 'sha256', contentDigest: digest, signingTime: stampTime, cades: false, sign: localSigner(by), contentType: OID.tstInfo, content: info });
          res.end(der.seq(der.seq(der.int(0)), assemble()));
        });
      });
      let connections = 0;
      server.on('connection', () => connections++);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${server.address().port}/tsr`;
      const file = makePdf('waktu.pdf', [{ text: 'Waktu' }]);
      try {
        ok(await sign(file, 'waktu-tanpa.pdf'));
        assert.equal(requests, 0, 'jaringan tidak disentuh tanpa alamat server');
        for (const signatureFormat of ['pkcs7', 'pades']) {
          const r = ok(await sign(file, `waktu-${signatureFormat}.pdf`, { signatureFormat, timestamp: { url } }));
          const [s] = ok(await verify(r.outputPath, { trustedCertPaths: [caPath] })).signatures;
          assert.deepEqual([s.timestamp.valid, s.timestamp.trusted, s.timestamp.authority], [true, true, 'TSA Uji']);
          assert.deepEqual([s.signedAt, s.signedAtSource], [stampTime.toISOString(), 'timestamp']);
          assert.equal(s.intact, true);
          if (OPENSSL) opensslAccepts(r.outputPath);
        }
        mode = 'alih';
        ok(await sign(file, 'waktu-alih.pdf', { timestamp: { url, username: 'kantor', password: 'rahasia' } }));
        assert.deepEqual(logins, [['127.0.0.1', true], ['localhost', false]], 'password TSA hanya untuk server yang dipilih pengguna');
        for (const bad of ['galat', 'sampah', 'data-lain', 'alih-rusak']) {
          mode = bad;
          refused(await sign(file, 'waktu-gagal.pdf', { timestamp: { url, timeoutMs: 3000 } }), 'TIMESTAMP_FAILED');
        }
        mode = 'tanpa-izin';
        assert.match(refused(await sign(file, 'waktu-gagal.pdf', { timestamp: { url } }), 'TIMESTAMP_FAILED').error, /tidak diterbitkan untuk membuat stempel waktu/);
        refused(await sign(file, 'waktu-gagal.pdf', { timestamp: { url: 'ftp://contoh/x' } }), 'TIMESTAMP_FAILED');
        assert.equal(fs.existsSync(p('waktu-gagal.pdf')), false);
        assert.equal(connections, requests, 'sambungan lama dipakai ulang, padahal server bisa sudah menutupnya');
      } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
      refused(await sign(file, 'waktu-gagal.pdf', { timestamp: { url, timeoutMs: 3000 } }), 'TIMESTAMP_FAILED');
    });

    // ------------------------------------------------------------------------
    // Langkah lanjutan yang wajar, dan perubahan yang bersembunyi di baliknya
    // ------------------------------------------------------------------------
    const tsa = issue('Penyedia Waktu', { eku: ['1.3.6.1.5.5.7.3.8'] });
    const formOf = (doc) => rootOf(doc).get('AcroForm');
    const fieldAt = (doc, i) => formOf(doc).get('Fields').get(i);

    /** Stempel waktu untuk sidik jari SHA-256, dibuat dengan identitas `by`. */
    async function timestampToken(by, imprint) {
      const { der, DIGEST_OID, OID } = engine._internal;
      const signer = loadIdentity(by.certPath, by.certPassword);
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      const time = Buffer.from(`${now.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`, 'latin1');
      const info = der.seq(der.int(1), der.oid('1.2.3.4'), der.seq(der.alg(DIGEST_OID.sha256), der.octets(imprint)), der.int(7), Buffer.concat([Buffer.from([0x18, time.length]), time]));
      const { assemble } = await buildCms({ identity: signer, hash: 'sha256', contentDigest: crypto.createHash('sha256').update(info).digest(), signingTime: now, cades: false, sign: localSigner(signer), contentType: OID.tstInfo, content: info });
      return assemble();
    }

    /**
     * Stempel waktu dokumen (atau, dengan `signer`, tanda tangan biasa yang membawa stempel waktu) seperti buatan aplikasi lain.
     * `look` = isi tampilannya bila kotaknya digambar di atas tulisan halaman pertama.
     */
    async function stampDocument(file, name, { by = tsa, signer = null, look = null } = {}) {
      const { OID, attribute, writeSignedRevision, newSignatureField, newSignatureDictionary, markSignaturesExist } = engine._internal;
      const bytes = await writeSignedRevision(mupdf, {
        source: read(file),
        password: '',
        size: 8192,
        build: (doc, { byteRange, size }) => {
          const field = newSignatureField(doc, { name: `Waktu${doc.countObjects()}`, pageIndex: 0, rect: look ? [60, 690, 300, 720] : [0, 0, 0, 0], flags: 132 });
          if (look) field.put('AP', { N: doc.addStream(look, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 240, 30] }) });
          markSignaturesExist(doc);
          const sig = doc.addObject(newSignatureDictionary(doc, { type: signer ? 'Sig' : 'DocTimeStamp', subFilter: signer ? 'adbe.pkcs7.detached' : 'ETSI.RFC3161', byteRange, size }));
          field.put('V', sig);
          return sig;
        },
        makeContents: async (digestOf) => {
          if (!signer) return timestampToken(by, digestOf('sha256'));
          const owner = loadIdentity(signer.certPath, signer.certPassword);
          const { signature, assemble } = await buildCms({ identity: owner, hash: 'sha256', contentDigest: digestOf('sha256'), signingTime: new Date(), cades: false, sign: localSigner(owner) });
          return assemble(attribute(OID.timeStampToken, await timestampToken(by, crypto.createHash('sha256').update(signature).digest())));
        },
      });
      return save(name, bytes);
    }

    /** Data validasi jangka panjang (DSS). */
    const addStore = (doc) => rootOf(doc).put('DSS', doc.addObject({ Certs: [doc.addStream('abc', {})] }));

    /** Ubah lewat pembaca di aplikasi ini, yaitu sesi yang disimpan sebagai pembaruan. */
    async function viaSession(file, name, action, payload) {
      const { sessionId } = ok(await session.sessionOpen({ filePath: file }));
      ok(await session[action]({ sessionId, ...payload }));
      ok(await session.sessionSave({ sessionId, outputPath: p(name) }));
      await session.sessionClose({ sessionId });
      return p(name);
    }

    await test('Langkah lanjutan yang wajar tidak pernah disebut pelanggaran', async () => {
      for (const certify of [null, 3]) {
        const one = ok(await sign(formFile, 'lanjut-1.pdf', { certify })).outputPath;
        const two = ok(await sign(one, 'lanjut-2.pdf', { ...second, visibleSeal: { ...SEAL, yNorm: 0.5 } })).outputPath;
        const quiet = ok(await verify(edit(await stampDocument(two, 'lanjut-3.pdf'), 'lanjut-4.pdf', addStore)));
        assert.deepEqual([quiet.status, quiet.allIntact], ['valid-untrusted', true], quiet.statusText);

        const filled = await viaSession(p('lanjut-4.pdf'), 'lanjut-5.pdf', 'sessionSetField', { pageIndex: 0, widgetIndex: 1, value: 'Medan' });
        const note = { type: 'note', pageIndex: 1, xNorm: 0.1, yNorm: 0.4, wNorm: 0.03, hNorm: 0.02, author: 'Budi', contents: 'Setuju' };
        const v = ok(await verify(await viaSession(filled, 'lanjut-6.pdf', 'sessionAnnotate', { actions: [{ action: 'create', spec: note }] })));
        assert.deepEqual([v.status, v.signatures[0].status], ['valid-changed', 'valid-changed'], v.statusText);
        assert.deepEqual(v.signatures[0].changesAfterSigning.map((c) => [c.kind, c.allowed]).sort(), [['annotation', true], ['form-fill', true], ['signature', true], ['validation', true]]);
      }
    });

    await test('Stempel waktu dan data validasi boleh menyusul di dokumen yang disertifikasi tanpa izin perubahan', async () => {
      const locked = ok(await sign(formFile, 'arsip-1.pdf', { certify: 1 })).outputPath;
      const stamped = await stampDocument(locked, 'arsip-2.pdf');
      for (const file of [stamped, edit(stamped, 'arsip-3.pdf', addStore), edit(locked, 'arsip-4.pdf', addStore)]) {
        const v = ok(await verify(file));
        assert.deepEqual([v.status, v.allIntact, v.signatures[0].status], ['valid-untrusted', true, 'valid-untrusted'], v.statusText);
        assert.match(v.signatures[0].statusText, /Isi dokumen tidak berubah/);
      }
      const drawn = await stampDocument(locked, 'arsip-5.pdf', { look: '1 g 0 0 240 30 re f' });
      for (const file of [drawn, edit(stamped, 'arsip-6.pdf', fill('nama', 'Baru')), edit(stamped, 'arsip-7.pdf', comment(1))]) {
        const v = ok(await verify(file));
        assert.deepEqual([v.status, v.signatures[0].status], ['invalid', 'invalid'], v.statusText);
      }
    });

    await test('Kotak isian yang berganti jenis dan perubahan yang tidak dikenali tidak pernah disebut utuh', async () => {
      for (const certify of [null, 1, 2, 3]) {
        const signed = ok(await sign(formFile, 'jenis-1.pdf', { certify })).outputPath;
        const v = ok(await verify(edit(signed, 'jenis-2.pdf', (doc) => fieldAt(doc, 0).put('Subtype', 'Square'))));
        assert.deepEqual([v.status, v.allIntact], ['invalid', false], `${certify}: ${v.statusText}`);
      }

      const file = makePdf('asing.pdf', [{ text: 'Asing' }], {
        after: (doc, font) => {
          addForm(doc, font);
          fieldAt(doc, 0).put('P', doc.addObject({ Isi: 1 })); // objek yang tidak dikenal pembanding mana pun
        },
      });
      const signed = ok(await sign(file, 'asing-1.pdf')).outputPath;
      const odd = ok(await verify(edit(signed, 'asing-2.pdf', (doc) => fieldAt(doc, 0).get('P').put('Isi', 2))));
      assert.deepEqual([odd.status, odd.signatures[0].changesAfterSigning.map((c) => c.kind)], ['invalid', ['unknown']], odd.statusText);
      const idle = ok(
        await verify(
          edit(signed, 'asing-3.pdf', (doc) => {
            doc.addObject({ Sisa: [doc.addStream('tidak dirujuk siapa pun', {})] });
            doc.getTrailer().put('Info', doc.addObject({ Title: '(Judul baru)' }));
            rootOf(doc).put('Metadata', doc.addStream('<x/>', { Type: 'Metadata', Subtype: 'XML' }));
          })
        )
      );
      assert.deepEqual([idle.status, idle.allIntact], ['valid-untrusted', true], idle.statusText);
    });

    await test('Gambar, font, dan stempel yang diubah lewat kamusnya saja ketahuan', async () => {
      const file = makePdf('kamus.pdf', [{ text: 'Kamus' }], {
        after: (doc) => {
          const page = doc.findPage(0);
          const image = doc.addStream(Buffer.alloc(100, 40), { Type: 'XObject', Subtype: 'Image', Width: 10, Height: 10, BitsPerComponent: 8, ColorSpace: 'DeviceGray' });
          const price = doc.addStream('BT /F2 20 Tf 0 10 Td (Rp 100 juta) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 40], Resources: { Font: { F2: doc.addSimpleFont(new mupdf.Font('Courier')) } } });
          page.get('Resources').put('XObject', { Foto: image, Harga: price });
          page.get('Contents').writeStream('q 80 0 0 80 60 500 cm /Foto Do Q q 1 0 0 1 60 400 cm /Harga Do Q');
        },
      });
      const signed = ok(await sign(file, 'kamus-1.pdf')).outputPath;
      const drawing = (doc, name) => doc.findPage(0).get('Resources', 'XObject', name);
      const cases = {
        'gambar dibalik': [(d) => drawing(d, 'Foto').put('Decode', [1, 0]), 'page-content'],
        'isi digeser': [(d) => drawing(d, 'Harga').put('Matrix', [1, 0, 0, 1, 0, 300]), 'page-content'],
        'font di dalamnya ditukar': [(d) => drawing(d, 'Harga').get('Resources', 'Font', 'F2').put('BaseFont', 'Symbol'), 'page-content'],
        'stempel digeser': [(d) => fieldAt(d, 0).get('AP', 'N').put('BBox', [0, 0, 5, 5]), 'signature-appearance'],
      };
      for (const [label, [change, kind]] of Object.entries(cases)) {
        const v = ok(await verify(edit(signed, 'kamus-2.pdf', change)));
        assert.deepEqual([v.status, v.signatures[0].changesAfterSigning.map((c) => c.kind)], ['invalid', [kind]], `${label}: ${v.statusText}`);
      }
    });

    await test('Stempel berikutnya yang menutupi isi lama disebut beserta halamannya, yang di tempat kosong tidak', async () => {
      const file = makePdf('tutup.pdf', [{ text: 'Harga Rp 100 juta' }, { text: 'Halaman dua', rotate: 90 }], {
        after: (doc, font) => {
          addForm(doc, font);
          comment(0)(doc);
          // Debu hasil pindai di tempat kosong yang nanti distempel.
          const dust = Array.from({ length: 12 }, (_, i) => `${65 + i * 9} ${380 + (i % 4) * 9} 1.2 1.2 re f`).join(' ');
          doc.findPage(0).get('Contents').writeStream(`BT /F1 16 Tf 60 700 Td (Harga Rp 100 juta) Tj ET ${dust}`);
        },
      });
      const first = ok(await sign(file, 'tutup-1.pdf')).outputPath;
      const check = async (path, label, pattern) => {
        const v = ok(await verify(path));
        assert.deepEqual([v.status, v.allIntact, v.signatures[0].status, v.signatures[0].intact], ['valid-changed', false, 'valid-changed', false], `${label}: ${v.statusText}`);
        for (const text of [v.statusText, v.signatures[0].statusText]) {
          assert.match(text, pattern, label);
          assert.doesNotMatch(text, /Isi dokumen tidak berubah/, label);
        }
      };
      const place = (xNorm, yNorm, pageIndex = 0) => ({ ...SEAL, pageIndex, xNorm, yNorm, wNorm: 0.2, hNorm: 0.06 });
      const spots = { tulisan: place(0.1, 0.14), 'kolom isian': place(0.1, 0.25), komentar: place(0.1, 0.05), 'stempel lama': place(0.6, 0.72), 'halaman yang diputar': place(0.75, 0.1, 1) };
      for (const [label, visibleSeal] of Object.entries(spots)) {
        const r = ok(await sign(first, 'tutup-2.pdf', { ...second, visibleSeal }));
        assert.match(JSON.stringify(r.warnings || []), /Stempel Anda menutupi sebagian isi dokumen/, label);
        await check(r.outputPath, label, new RegExp(`stempel tanda tangan Budi Santoso menutupi sebagian isi di halaman ${visibleSeal.pageIndex + 1}`));
      }
      for (const visibleSeal of [place(0.1, 0.5), place(0.1, 0.5, 1), { enabled: false }]) {
        const r = ok(await sign(first, 'tutup-3.pdf', { ...second, visibleSeal }));
        assert.doesNotMatch(JSON.stringify(r.warnings || []), /menutupi sebagian isi/);
        const v = ok(await verify(r.outputPath));
        assert.deepEqual([v.status, v.allIntact], ['valid-untrusted', true], v.statusText);
        assert.match(v.signatures[0].statusText, /Isi dokumen tidak berubah/);
      }

      // Komentar lama yang dijadikan kotak tanda tangan, lalu kolom dengan dua kotak yang salah satunya menimpa tulisan.
      const turned = edit(first, 'tutup-4.pdf', (doc) => {
        const note = doc.findPage(0).get('Annots').get(2);
        assert.equal(note.get('Subtype').asName(), 'FreeText');
        for (const [key, value] of Object.entries({ Subtype: 'Widget', FT: 'Sig', T: '(Persetujuan)' })) note.put(key, value);
        formOf(doc).get('Fields').push(note);
      });
      await check(ok(await sign(turned, 'tutup-5.pdf', { ...second, existingFieldName: 'Persetujuan' })).outputPath, 'komentar menjadi kotak', /komentar atau anotasi diubah di halaman 1/);
      const twin = edit(first, 'tutup-6.pdf', (doc) => {
        const field = doc.addObject({ FT: 'Sig', T: '(Ganda)' });
        const box = (Rect) => doc.addObject({ Type: 'Annot', Subtype: 'Widget', F: 4, Parent: field, Rect, AP: { N: doc.addStream('1 g 0 0 240 30 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 240, 30] }) } });
        field.put('Kids', [box([60, 300, 200, 340]), box([60, 690, 300, 720])]);
        for (const i of [0, 1]) doc.findPage(0).get('Annots').push(field.get('Kids').get(i));
        formOf(doc).get('Fields').push(field);
      });
      await check(ok(await sign(twin, 'tutup-7.pdf', { ...second, existingFieldName: 'Ganda' })).outputPath, 'kotak kedua', /menutupi sebagian isi di halaman 1/);
      await check(await stampDocument(first, 'tutup-8.pdf', { look: '1 g 0 0 240 30 re f' }), 'stempel waktu yang digambar', /stempel waktu dokumen digambar di halaman 1/);
    });

    await test('Data validasi yang menyusul tidak menutupi perubahan lain', async () => {
      const signed = ok(await sign(formFile, 'selubung-1.pdf')).outputPath;
      const cases = {
        'pembaca diminta menggambar ulang isian': (doc) => formOf(doc).put('NeedAppearances', true),
        'huruf isian menjadi putih': (doc) => formOf(doc).put('DA', doc.newString('/Helv 0 Tf 1 g')),
        'font formulir ditambah': (doc) => formOf(doc).get('DR', 'Font').put('Lain', doc.addSimpleFont(new mupdf.Font('Courier'))),
        'tag diganti': (doc) => rootOf(doc).put('StructTreeRoot', doc.addObject({ Type: 'StructTreeRoot' })),
      };
      for (const [label, change] of Object.entries(cases)) {
        const v = ok(
          await verify(
            edit(signed, 'selubung-2.pdf', (doc) => {
              change(doc);
              addStore(doc);
            })
          )
        );
        assert.deepEqual([v.status, v.allIntact], ['invalid', false], `${label}: ${v.statusText}`);
      }

      // Kolom tanda tangan yang sekaligus menjadi sumber daya halaman: font halaman bisa ditukar lewat kolom itu.
      const ready = ok(await engine.addSignatureField({ filePath: makePdf('rangkap.pdf', [{ text: 'Rangkap' }]), name: 'Resmi', outputPath: p('rangkap-1.pdf') })).outputPath;
      const shared = edit(ready, 'rangkap-2.pdf', (doc) => {
        fieldAt(doc, 0).put('Font', { F1: doc.findPage(0).get('Resources', 'Font', 'F1') });
        doc.findPage(0).put('Resources', fieldAt(doc, 0));
      });
      const borrowed = ok(await sign(shared, 'rangkap-3.pdf', { existingFieldName: 'Resmi' })).outputPath;
      const swapped = edit(borrowed, 'rangkap-4.pdf', (doc) => {
        fieldAt(doc, 0).get('Font').put('F1', doc.addSimpleFont(new mupdf.Font('Symbol')));
        addStore(doc);
      });
      const v = ok(await verify(swapped));
      assert.deepEqual([v.status, v.allIntact], ['invalid', false], v.statusText);

      // Permintaan gambar ulang yang dipadamkan wajar setelah isian dirapikan, tetapi yang terlihat bisa lain.
      const asking = signForeign(makePdf('padam.pdf', [{ text: 'Padam' }], { after: (doc, font) => (addForm(doc, font), formOf(doc).put('NeedAppearances', true)) }), 'padam-1.pdf', forgeCms('sha256'));
      const calm = ok(await verify(edit(asking, 'padam-2.pdf', (doc) => formOf(doc).delete('NeedAppearances'))));
      assert.equal(calm.status, 'valid-changed', calm.statusText);
      assert.match(calm.statusText, /tampilan isian formulir diubah/);
    });

    await test('Tanda tangan berikutnya tidak menjadi alasan untuk mengganti tag atau memindahkan kolom kosong', async () => {
      const file = makePdf('tag.pdf', [{ text: 'Tag' }, { text: 'Halaman dua' }], {
        after: (doc) => {
          const page = doc.findPage(0);
          page.get('Contents').writeStream('/P <</MCID 0>> BDC BT /F1 16 Tf 60 700 Td (Rp 100 juta) Tj ET EMC');
          const tree = doc.addObject({ Type: 'StructTreeRoot' });
          tree.put('K', [doc.addObject({ Type: 'StructElem', S: 'P', P: tree, Pg: page, K: 0 })]);
          rootOf(doc).put('StructTreeRoot', tree);
        },
      });
      const waiting = ok(await engine.addSignatureField({ filePath: file, name: 'Direktur', pageIndex: 0, xNorm: 0.1, yNorm: 0.5, wNorm: 0.3, hNorm: 0.1, outputPath: p('tag-0.pdf') })).outputPath;
      const first = ok(await sign(waiting, 'tag-1.pdf')).outputPath;
      const addTag = (entries) => (doc) => {
        const tree = rootOf(doc).get('StructTreeRoot');
        tree.get('K').push(doc.addObject({ Type: 'StructElem', P: tree, Pg: doc.findPage(0), ...entries(doc) }));
      };
      const move = (doc) => {
        doc.findPage(0).get('Annots').delete(0);
        doc.findPage(1).put('Annots', [fieldAt(doc, 0)]);
      };
      const steps = {
        'teks pengganti baru': [addTag(() => ({ S: 'P', K: 0, ActualText: '(Rp 900 juta)' })), 'tag-text'],
        'kolom kosong dipindah': [move, 'form-structure'],
        'tag untuk kolom': [addTag((doc) => ({ S: 'Form', K: { Type: 'OBJR', Obj: fieldAt(doc, 0) } })), null],
      };
      for (const [label, [change, kind]] of Object.entries(steps)) {
        const again = ok(await sign(edit(first, 'tag-2.pdf', change), 'tag-3.pdf', { ...second, visibleSeal: { enabled: false } }));
        const [s] = ok(await verify(again.outputPath)).signatures;
        assert.deepEqual([s.status, s.intact], kind ? ['invalid', false] : ['valid-untrusted', true], `${label}: ${s.statusText}`);
        if (kind) assert.ok(s.changesAfterSigning.some((c) => c.kind === kind), label);
      }
    });

    await test('Baris teratas kotak daftar termasuk isi formulir saat ditambah, diubah, atau dihapus', async () => {
      const file = makePdf('daftar.pdf', [{ text: 'Daftar' }], {
        after: (doc, font) => {
          addForm(doc, font);
          for (const i of [0, 1]) {
            for (const [key, value] of Object.entries({ FT: 'Ch', Opt: ['(Satu)', '(Dua)', '(Tiga)'], V: '(Dua)' })) fieldAt(doc, i).put(key, value);
          }
          fieldAt(doc, 0).put('TI', 1);
        },
      });
      const steps = { diubah: (doc) => fieldAt(doc, 0).put('TI', 2), dihapus: (doc) => fieldAt(doc, 0).delete('TI'), ditambah: (doc) => fieldAt(doc, 1).put('TI', 1) };
      for (const certify of [null, 1, 2, 3]) {
        const signed = ok(await sign(file, 'daftar-1.pdf', { certify })).outputPath;
        for (const [label, change] of Object.entries(steps)) {
          const v = ok(await verify(edit(signed, 'daftar-2.pdf', change)));
          assert.equal(v.status, certify === 1 ? 'invalid' : 'valid-changed', `${label}, tingkat ${certify}: ${v.statusText}`);
          assert.match(v.statusText, /isi formulir diubah \(kolom (nama|alamat)\)/);
        }
      }
    });

    await test('Menandatangani dan menyiapkan kolom tidak mengganti isian yang tampil di formulir', async () => {
      const file = makePdf('tampil.pdf', [{ text: 'Tampil' }], {
        after: (doc, font) => {
          addForm(doc, font);
          const look = (text) => ({ N: doc.addStream(`/Tx BMC BT /Helv 12 Tf 2 5 Td (${text}) Tj ET EMC`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 240, 20], Resources: { Font: { Helv: font } } }) });
          const script = { S: 'JavaScript', JS: doc.newString('AFNumber_Format(2, 2, 0, 0, "Rp ", true);') };
          const city = { FT: 'Ch', Ff: 1 << 17, Opt: [['(JKT)', '(Jakarta)'], ['(MDN)', '(Medan)']], V: '(JKT)', AP: look('Jakarta') };
          const price = { V: '(1500000)', AA: { F: script }, AP: look('Rp 1.500.000,00') };
          [city, price].forEach((keys, i) => Object.entries(keys).forEach(([key, value]) => fieldAt(doc, i).put(key, value)));
          formOf(doc).put('NeedAppearances', true);
        },
      });
      const stored = (path) => {
        const doc = open(path);
        const looks = [0, 1].map((i) => Buffer.from(fieldAt(doc, i).get('AP', 'N').readStream().asUint8Array()).toString('latin1'));
        doc.destroy();
        return looks;
      };
      const signed = ok(await sign(file, 'tampil-1.pdf'));
      assert.equal(signed.warnings, undefined);
      assert.deepEqual(['nama', 'alamat'].map((name) => sealText(signed.outputPath, name).trim()), ['Jakarta', 'Rp 1.500.000,00']);
      const prepared = ok(await engine.addSignatureField({ filePath: file, name: 'Direktur', outputPath: p('tampil-2.pdf') })).outputPath;
      assert.deepEqual(stored(prepared), stored(file));

      const other = signForeign(file, 'tampil-3.pdf', forgeCms('sha256'));
      const next = ok(await sign(other, 'tampil-4.pdf'));
      assert.deepEqual(stored(next.outputPath), stored(file));
      assert.equal(next.verification.allIntact, true, next.verification.statusText);
    });

    await test('Stempel waktu dari sertifikat yang tidak diterbitkan untuk itu tidak dipakai', async () => {
      const file = makePdf('izin.pdf', [{ text: 'Izin' }]);
      const plain = issue('Tanpa Izin Waktu');
      const [good] = ok(await verify(await stampDocument(file, 'izin-1.pdf', { signer: identity }), { trustedCertPaths: [caPath] })).signatures;
      assert.deepEqual([good.intact, good.timestamp.valid, good.timestamp.trusted, good.signedAtSource], [true, true, true, 'timestamp']);
      const [bad] = ok(await verify(await stampDocument(file, 'izin-2.pdf', { signer: identity, by: plain }), { trustedCertPaths: [caPath] })).signatures;
      assert.deepEqual([bad.intact, bad.timestamp.valid, bad.timestamp.trusted], [true, false, false]);
      assert.notEqual(bad.signedAtSource, 'timestamp');
      const [alone] = ok(await verify(await stampDocument(file, 'izin-3.pdf', { by: plain }), { trustedCertPaths: [caPath] })).signatures;
      assert.deepEqual([alone.status, alone.trust.status], ['valid-untrusted', 'wrong-usage']);
      const [proper] = ok(await verify(await stampDocument(file, 'izin-4.pdf'), { trustedCertPaths: [caPath] })).signatures;
      assert.deepEqual([proper.status, proper.trust.status], ['valid', 'trusted']);
    });

    // ------------------------------------------------------------------------
    // Menghapus tanda tangan dan mengambil versi yang ditandatangani
    // ------------------------------------------------------------------------
    await test('Kolom yang sudah disiapkan ikut dibuang bila diminta, kecuali itu membatalkan tanda tangan lain', async () => {
      const ready = ok(await engine.addSignatureField({ filePath: makePdf('buang.pdf', [{ text: 'Buang' }]), name: 'Direktur', outputPath: p('buang-siap.pdf') })).outputPath;
      const filled = ok(await sign(ready, 'buang-ttd.pdf', { existingFieldName: 'Direktur' })).outputPath;
      const names = async (r) => ok(await engine.listSignatureFields({ filePath: r.outputPath })).fields.map((f) => f.name);
      const kept = ok(await engine.removeSignature({ filePath: filled, outputPath: p('buang-a.pdf') }));
      assert.deepEqual([kept.mode, await names(kept)], ['revert', ['Direktur']]);
      assert.ok(read(kept.outputPath).equals(read(ready)), 'kembali persis ke versi sebelumnya');
      const gone = ok(await engine.removeSignature({ filePath: filled, removeField: true, outputPath: p('buang-b.pdf') }));
      assert.deepEqual([gone.signatureCount, await names(gone)], [0, []]);
      assert.equal(pageText(gone.outputPath).trim(), 'Buang');
      assert.equal(ok(await verify(gone.outputPath)).status, 'unsigned');
      const witness = ok(await sign(ready, 'buang-saksi.pdf', second));
      const both = ok(await sign(witness.outputPath, 'buang-dua.pdf', { existingFieldName: 'Direktur' }));
      refused(await engine.removeSignature({ filePath: both.outputPath, fieldName: 'Direktur', removeField: true, outputPath: p('x.pdf') }), 'WOULD_BREAK');
      assert.equal(fs.existsSync(p('x.pdf')), false);
    });

    await test('Menghapus tanda tangan mengembalikan versi sebelumnya dan tidak diam-diam membatalkan yang lain', async () => {
      const file = makePdf('hapus.pdf', [{ text: 'Hapus' }]);
      const one = ok(await sign(file, 'hapus-1.pdf', { fieldName: 'Pertama' })).outputPath;
      const two = ok(await sign(one, 'hapus-2.pdf', { ...second, fieldName: 'Kedua', visibleSeal: { ...SEAL, yNorm: 0.5 } })).outputPath;
      refused(await engine.removeSignature({ filePath: two, outputPath: p('x.pdf') }), 'CHOOSE_SIGNATURE');
      refused(await engine.removeSignature({ filePath: file, outputPath: p('x.pdf') }), 'NOT_SIGNED');

      const last = ok(await engine.removeSignature({ filePath: two, fieldName: 'Kedua', outputPath: p('hapus-a.pdf') }));
      assert.equal(last.mode, 'revert');
      assert.ok(read(last.outputPath).equals(read(one)), 'kembali persis ke versi sebelum ditandatangani');

      assert.match(refused(await engine.removeSignature({ filePath: two, fieldName: 'Pertama', outputPath: p('hapus-b.pdf') }), 'WOULD_BREAK').error, /"Budi Santoso"/);
      assert.equal(fs.existsSync(p('hapus-b.pdf')), false);
      const forced = ok(await engine.removeSignature({ filePath: two, fieldName: 'Pertama', force: true, outputPath: p('hapus-b.pdf') }));
      assert.ok(forced.warnings.some((w) => /"Budi Santoso" tidak berlaku lagi/.test(w)));
      const remains = ok(await verify(forced.outputPath));
      assert.deepEqual([remains.allIntact, remains.signatures.length, remains.detachedSignatures], [false, 1, 1]);
      assert.equal(ok(await verify(two)).detachedSignatures, 0);
      // Hanya sisa tanda tangan yang dilepas: layar periksa memakai jumlahnya untuk memberi tahu pengguna.
      const loose = edit(one, 'hapus-lepas.pdf', (doc) => {
        rootOf(doc).get('AcroForm').put('Fields', doc.newArray());
        doc.findPage(0).delete('Annots');
      });
      const leftover = ok(await verify(loose));
      assert.deepEqual([leftover.status, leftover.hasSignatures, leftover.detachedSignatures], ['unsigned', false, 1]);
      assert.match(leftover.statusText, /sisa tanda tangan digital/);

      const all = ok(await engine.removeSignature({ filePath: two, all: true, outputPath: p('hapus-c.pdf') }));
      assert.ok(read(all.outputPath).equals(read(file)));

      const changed = edit(two, 'hapus-ubah.pdf', comment(0));
      const version = ok(await engine.extractSignedRevision({ filePath: changed, signatureIndex: 1, outputPath: p('hapus-versi.pdf') }));
      assert.ok(read(version.outputPath).equals(read(one)));
      assert.equal(version.signerName, 'Andi Wijaya');

      const prepared = ok(await engine.addSignatureField({ filePath: file, name: 'Nanti', outputPath: p('hapus-d.pdf') })).outputPath;
      const flat = p('hapus-e.pdf');
      fs.writeFileSync(flat, read(ok(await sign(prepared, 'hapus-e0.pdf', { existingFieldName: 'Nanti' })).outputPath));
      const cleared = ok(await engine.removeSignature({ filePath: flat, removeField: true, outputPath: p('hapus-f.pdf') }));
      assert.equal((await verify(cleared.outputPath)).hasSignatures, false);
    });

    // ------------------------------------------------------------------------
    // Dokumen dan sertifikat yang tidak biasa
    // ------------------------------------------------------------------------
    await test('File rusak, ber-awalan sampah, ber-xref stream, dan ber-XFA ditangani tanpa kehilangan isi', async () => {
      const file = makePdf('aneh.pdf', [{ text: 'Isi penting' }]);
      const good = read(file);
      const cut = ok(await sign(save('aneh-potong.pdf', good.subarray(0, good.lastIndexOf('xref\n0'))), 'aneh-potong-ttd.pdf'));
      assert.ok(cut.warnings.some((w) => /rusak dan diperbaiki/.test(w)));
      assert.match(pageText(cut.outputPath), /Isi penting/);
      assert.equal(cut.verification.allIntact, true);

      // File rusak yang kehilangan halaman tidak boleh disahkan; bila sudah bertanda tangan, hasil pemeriksaannya tetap keluar.
      const withoutThirdPage = (bytes) => {
        const at = bytes.lastIndexOf('/MediaBox', bytes.indexOf('xref\n0'));
        return Buffer.concat([bytes.subarray(0, bytes.lastIndexOf('endobj', at) + 7), bytes.subarray(bytes.indexOf('endobj', at) + 7)]);
      };
      const three = makePdf('aneh-tiga.pdf', [{ text: 'Satu' }, { text: 'Dua' }, { text: 'Tiga' }]);
      assert.match(refused(await sign(save('aneh-hilang.pdf', withoutThirdPage(read(three))), 'x.pdf'), 'DOCUMENT_DAMAGED').error, /halaman di file ini hilang/);
      const lost = ok(await verify(save('aneh-hilang-ttd.pdf', withoutThirdPage(read(ok(await sign(three, 'aneh-tiga-ttd.pdf')).outputPath)))));
      assert.deepEqual([lost.status, lost.signatures.length], ['invalid', 1]);
      // Halaman bisa hilang tanpa strukturnya dianggap rusak oleh MuPDF.
      const doc = open(three);
      doc.deleteObject(rootOf(doc).get('Pages', 'Kids').get(1));
      const holed = save('aneh-lubang.pdf', bufferOf(doc, ''));
      doc.destroy();
      const probe = open(holed);
      assert.deepEqual([probe.countPages(), core.lostPages(probe)], [2, 1]);
      probe.destroy();
      assert.match(refused(await sign(holed, 'x.pdf'), 'DOCUMENT_DAMAGED').error, /^Sebagian halaman di file ini hilang/);

      // Susunan halaman yang ceroboh tidak menghalangi tanda tangan berikutnya.
      const careless = open(three);
      rootOf(careless).get('Pages', 'Kids').get(1).put('Parent', careless.addObject({ Type: 'Pages', Kids: [], Count: 0 }));
      const once = await stampDocument(save('aneh-ceroboh.pdf', bufferOf(careless, '')), 'aneh-ceroboh-1.pdf', { signer: identity });
      careless.destroy();
      const twice = ok(await sign(once, 'aneh-ceroboh-2.pdf', second));
      assert.equal(twice.verification.allIntact, true, twice.verification.statusText);

      const junk = ok(await sign(save('aneh-awal.pdf', Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\n\r\n'), good])), 'aneh-awal-ttd.pdf'));
      assert.equal(read(junk.outputPath).toString('latin1', 0, 5), '%PDF-');
      assert.match(pageText(junk.outputPath), /Isi penting/);

      const streamed = ok(await sign(makePdf('aneh-xref.pdf', [{ text: 'Isi penting' }], { save: 'compress,objstms' }), 'aneh-xref-ttd.pdf'));
      assert.ok(!read(streamed.outputPath).includes('\nxref\n'), 'tetap memakai xref stream');
      assert.equal(streamed.verification.allIntact, true);

      const xfa = makePdf('aneh-xfa.pdf', [{ text: 'XFA' }], {
        after: (doc, font) => {
          addForm(doc, font);
          rootOf(doc).get('AcroForm').put('XFA', doc.newString('<xdp/>'));
        },
      });
      refused(await sign(xfa, 'x.pdf'), 'XFA_FORM');
      refused(await engine.addSignatureField({ filePath: xfa, outputPath: p('x.pdf') }), 'XFA_FORM');
    });

    await test('Tampilan formulir ditetapkan dan hak pakai Reader dilepas sebelum tanda tangan pertama', async () => {
      const file = makePdf('lunak.pdf', [{ text: 'Formulir' }], {
        after: (doc, font) => {
          addForm(doc, font);
          const form = rootOf(doc).get('AcroForm');
          form.put('NeedAppearances', true);
          form.get('Fields').get(0).delete('AP');
          form.get('Fields').get(0).put('V', doc.newString('Nilai penting'));
          const perms = doc.newDictionary();
          perms.put('UR3', doc.addObject(doc.newDictionary()));
          rootOf(doc).put('Perms', perms);
        },
      });
      const r = ok(await sign(file, 'lunak-ttd.pdf'));
      assert.ok(r.warnings.some((w) => /Hak pakai tambahan untuk Adobe Reader/.test(w)));
      const doc = open(r.outputPath);
      const form = rootOf(doc).get('AcroForm');
      assert.equal(form.get('NeedAppearances').isNull(), true);
      assert.equal(rootOf(doc).get('Perms', 'UR3').isNull(), true);
      doc.destroy();
      assert.equal(sealText(r.outputPath, 'nama').trim(), 'Nilai penting');
      assert.equal(r.verification.allIntact, true);
    });

    await test('Syarat pembuat kolom (seed value) dipenuhi atau ditolak dengan jelas', async () => {
      const base = ok(await engine.addSignatureField({ filePath: makePdf('syarat.pdf', [{ text: 'Syarat' }]), name: 'Resmi', outputPath: p('syarat-kolom.pdf') })).outputPath;
      const withRules = edit(base, 'syarat-aturan.pdf', (doc) => {
        const sv = doc.newDictionary();
        sv.put('Type', doc.newName('SV'));
        sv.put('SubFilter', [doc.newName('ETSI.CAdES.detached')]);
        sv.put('DigestMethod', [doc.newString('SHA512')]);
        sv.put('Reasons', [doc.newString('Saya menyetujui dokumen ini')]);
        sv.put('Ff', 2 + 8 + 64);
        rootOf(doc).get('AcroForm', 'Fields').get(0).put('SV', sv);
      });
      assert.match(refused(await sign(withRules, 'x.pdf', { existingFieldName: 'Resmi', reason: 'Lain' }), 'SEED_VALUE').error, /Saya menyetujui dokumen ini/);
      refused(await sign(withRules, 'x.pdf', { existingFieldName: 'Resmi', reason: 'Saya menyetujui dokumen ini', signatureFormat: 'pkcs7' }), 'SEED_VALUE');
      const r = ok(await sign(withRules, 'syarat-ttd.pdf', { existingFieldName: 'Resmi', reason: 'Saya menyetujui dokumen ini' }));
      assert.deepEqual([r.verification.signatures[0].subFilter, r.verification.signatures[0].digestAlgorithm], ['ETSI.CAdES.detached', 'SHA-512']);

      const forCertifying = edit(base, 'syarat-sertifikasi.pdf', (doc) => {
        const mdp = doc.newDictionary();
        mdp.put('P', 2);
        const sv = doc.newDictionary();
        sv.put('MDP', mdp);
        rootOf(doc).get('AcroForm', 'Fields').get(0).put('SV', sv);
      });
      refused(await sign(forCertifying, 'x.pdf', { existingFieldName: 'Resmi', certify: 1 }), 'SEED_VALUE');
      assert.equal(ok(await sign(forCertifying, 'syarat-sertifikat.pdf', { existingFieldName: 'Resmi' })).certificationLevel, 2);
    });

    await test('Kehabisan memori disebut apa adanya, bukan dituduh dokumen rusak atau berubah', async () => {
      const one = ok(await sign(makePdf('memori.pdf', [{ text: 'Memori' }]), 'memori-1.pdf')).outputPath;
      const two = ok(await sign(one, 'memori-2.pdf', { ...second, visibleSeal: { ...SEAL, yNorm: 0.4 } })).outputPath;
      for (const [owner, method] of [[mupdf.PDFObject.prototype, 'readRawStream'], [mupdf.PDFDocument.prototype, 'findPage']]) {
        const original = owner[method];
        owner[method] = () => {
          throw new Error('malloc (4096 bytes) failed');
        };
        try {
          assert.match(refused(await verify(two), 'OUT_OF_MEMORY').error, /Memori tidak cukup/);
        } finally {
          owner[method] = original;
        }
      }
      assert.equal(ok(await verify(two)).allIntact, true);
    });

    await test('Offset di atas 16 MB tetap persis', async () => {
      const file = makePdf('besar.pdf', [{ text: 'Besar' }], { after: (doc) => rootOf(doc).put('Beban', doc.addRawStream(crypto.randomBytes(18 * 1024 * 1024), {})) });
      const r = ok(await sign(file, 'besar-ttd.pdf'));
      assert.ok(lastSignature(read(r.outputPath)).start > 2 ** 24);
      const v = ok(await verify(r.outputPath));
      assert.equal(v.allIntact, true, v.statusText);
    });

    await test('Berbagai file identitas: 3DES, PEM, password salah, tanpa kunci, dan bukan sertifikat', async () => {
      const old = save('lama.p12', Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(foreign.key, [foreign.cert], 'kuno12', { algorithm: '3des' })).getBytes(), 'latin1'));
      const r = ok(await sign(makePdf('identitas.pdf', [{ text: 'Identitas' }]), 'identitas-ttd.pdf', { certPath: old, certPassword: 'kuno12' }));
      assert.equal(r.certInfo.subjectCN, 'Rina Aplikasi Lain');
      const legacy = ok(await engine.generateSelfSignedP12({ commonName: 'Lama', password: 'uji1234', outputPath: p('buatan-3des.p12'), keyType: 'p256', encryption: '3des' }));
      const asn1 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(read(legacy.outputPath).toString('latin1')), false, 'uji1234');
      assert.ok(asn1.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag].length === 1, 'node-forge bisa membuka .p12 3DES');
      const pem = save('gabung.pem', foreign.keyPem + foreign.certPem);
      assert.equal(ok(await engine.inspectCertificate({ certPath: pem })).certInfo.subjectCN, 'Rina Aplikasi Lain');
      refused(await engine.inspectCertificate({ certPath: identity.certPath, password: 'salah' }), 'CERT_PASSWORD_WRONG');
      refused(await engine.inspectCertificate({ certPath: p('tidak-ada.p12') }), 'CERT_NOT_FOUND');
      refused(await engine.inspectCertificate({ certPath: save('acak.p12', crypto.randomBytes(200)), password: 'x' }), 'CERT_INVALID');
      refused(await engine.inspectCertificate({ certPath: save('tanpa-kunci.pem', foreign.certPem) }), 'CERT_NO_KEY');
      refused(await engine.generateSelfSignedP12({ commonName: 'X', password: '123', outputPath: p('x.p12') }), 'INVALID_INPUT');
    });

    await test('Kunci di Windows dipakai tanpa diekspor; daftar sertifikatnya hanya dibaca', async () => {
      if (process.platform !== 'win32') return;
      const { windowsSigner } = engine._internal;
      assert.ok(Array.isArray(ok(await engine.listWindowsCertificates()).certificates));
      const missing = await engine.signPdfWithCertificate({ filePath: makePdf('windows.pdf', [{ text: 'Windows' }]), windowsCertificate: '00'.repeat(20), outputPath: p('x.pdf') });
      refused(missing, 'CERT_NOT_FOUND');
      // Penyimpanan sertifikat pengguna tidak disentuh: .NET memuat kunci uji dari file hanya di memori (32 = EphemeralKeySet).
      for (const keyType of ['rsa2048', 'p384']) {
        const certPath = p(`windows-${keyType}.p12`);
        ok(await engine.generateSelfSignedP12({ commonName: 'Uji Windows', password: 'uji1234', outputPath: certPath, keyType }));
        const signer = { ...loadIdentity(certPath, 'uji1234'), privateKey: null };
        signer.sign = windowsSigner(`$c = New-Object Security.Cryptography.X509Certificates.X509Certificate2('${certPath.replace(/'/g, "''")}', 'uji1234', 32)`);
        const isi = crypto.randomBytes(500);
        const { assemble } = await buildCms({ identity: signer, hash: 'sha256', contentDigest: crypto.createHash('sha256').update(isi).digest(), signingTime: new Date(), cades: false, sign: localSigner(signer) });
        const cms = assemble();
        const key = crypto.createPublicKey(loadIdentity(certPath, 'uji1234').privateKey);
        const info = engine._internal.readAsn1(cms).children[1].children[0].children.at(-1).children[0].children;
        const attributes = Buffer.from(info[3].raw);
        attributes[0] = 0x31;
        assert.equal(crypto.verify('sha256', attributes, key, info[5].octets()), true, keyType);
      }
    });

    await test('Gagal membaca atau menyimpan berkas disebut apa adanya, bukan dituduh dokumen rusak', async () => {
      const file = makePdf('simpan.pdf', [{ text: 'Simpan' }]);
      const signed = ok(await sign(file, 'simpan-ttd.pdf')).outputPath;
      const honest = (result, code) => assert.doesNotMatch(refused(result, code).error, /rusak|bukan dokumen|tidak bisa diproses|penerbit/);

      fs.mkdirSync(p('berupa-folder.pdf'));
      save('bukan-folder', 'x');
      const targets = [p('berupa-folder.pdf'), p('bukan-folder/hasil.pdf'), p(`${'n'.repeat(300)}.pdf`)];
      if (process.platform === 'win32') {
        fs.chmodSync(save('hanya-baca.pdf', 'lama'), 0o444);
        targets.push(p('hanya-baca.pdf'), p('a?b.pdf'));
        const free = [...'ZYXWVUTSRQ'].find((drive) => !fs.existsSync(`${drive}:/`));
        if (free) targets.push(`${free}:/hasil.pdf`);
      }
      const before = fs.readdirSync(tmp).sort();
      for (const outputPath of targets) {
        honest(await sign(file, '', { outputPath }), 'WRITE_FAILED');
        honest(await engine.addSignatureField({ filePath: file, outputPath }), 'WRITE_FAILED');
        honest(await engine.removeSignature({ filePath: signed, outputPath }), 'WRITE_FAILED');
        honest(await engine.extractSignedRevision({ filePath: signed, outputPath }), 'WRITE_FAILED');
        honest(await engine.generateSelfSignedP12({ commonName: 'X', password: 'uji1234', keyType: 'p256', outputPath }), 'WRITE_FAILED');
      }
      assert.deepEqual(fs.readdirSync(tmp).sort(), before, 'tidak ada file sisa');
      if (process.platform === 'win32') {
        assert.equal(read(p('hanya-baca.pdf')).toString(), 'lama');
        fs.chmodSync(p('hanya-baca.pdf'), 0o666);
      }

      honest(await engine.inspectCertificate({ certPath: p('berupa-folder.pdf'), password: 'x' }), 'CERT_UNREADABLE');
      honest(await sign(file, 'x.pdf', { certPath: p('berupa-folder.pdf') }), 'CERT_UNREADABLE');
      honest(await verify(p('berupa-folder.pdf')), 'INVALID');
      const { readFileSync, fstatSync } = fs;
      fs.fstatSync = (fd) => Object.assign(fstatSync(fd), { size: 2306867200 }); // file yang dibaca sepotong-sepotong dari disk
      fs.readFileSync = (target, ...rest) => {
        if (target === file) throw Object.assign(new Error('File size (2306867200) is greater than 2 GiB'), { code: 'ERR_FS_FILE_TOO_LARGE' });
        return readFileSync(target, ...rest);
      };
      try {
        for (const r of [await verify(file), await sign(file, 'x.pdf'), await engine.listSignatureFields({ filePath: file })]) assert.match(refused(r, 'TOO_LARGE').error, /2 GB/);
      } finally {
        Object.assign(fs, { readFileSync, fstatSync });
      }

      // Algoritme yang tidak dikenal berarti tidak bisa diperiksa, bukan rusak. Data CMS berada di luar byte yang ditandatangani.
      const alien = save('asing.pdf', Buffer.from(read(signed).toString('latin1').replace(/608648016503040201/gi, '60864801650304020f'), 'latin1'));
      assert.equal((await verify(alien)).status, 'unverifiable');
      assert.match(refused(await engine.extractSignedRevision({ filePath: alien, outputPath: p('x.pdf') }), 'NOT_INTACT').error, /tidak bisa dipastikan\. Tidak bisa diperiksa\. Algoritme/);
      assert.equal(fs.existsSync(p('x.pdf')), false);
    });

    await test('Permintaan yang tidak bisa dipenuhi dilaporkan, bukan diabaikan diam-diam', async () => {
      const file = makePdf('permintaan.pdf', [{ text: 'Permintaan' }], { after: addForm });
      const signed = ok(await sign(file, 'permintaan-ttd.pdf')).outputPath;
      const said = (result, pattern) => assert.ok(ok(result).warnings?.some((w) => pattern.test(w)), `${pattern}: ${JSON.stringify(result.warnings)}`);

      const lists = { trustedCertPaths: [save('catatan.txt', 'bukan sertifikat'), p('hilang.cer')], trustedFingerprints: ['11:22'] };
      for (const r of [await verify(signed, lists), await engine.inspectCertificate({ certPath: identity.certPath, password: identity.certPassword, ...lists })]) {
        for (const pattern of [/"catatan\.txt" tidak berisi sertifikat/, /"hilang\.cer" tidak bisa dibaca/, /"11:22" bukan SHA-256/]) said(r, pattern);
      }

      assert.match(refused(await sign(file, 'x.pdf', { lock: { mode: 'include', fields: ['nama', 'salah ketik'] } }), 'FIELD_NOT_FOUND').error, /"salah ketik"/);
      const partly = ok(await sign(file, 'kunci-sebagian.pdf', { lock: { fields: ['nama'] } })).verification.signatures[0].fieldLock;
      assert.deepEqual([partly.action, partly.fields], ['Include', ['nama']], 'daftar kolom tanpa mode berarti hanya kolom itu');
      ok(await sign(file, 'kunci-satu.pdf', { lock: { mode: 'include', fields: 'nama' } }));
      said(await verify(signed, { trustedCertPaths: p('hilang.cer') }), /"hilang\.cer" tidak bisa dibaca/);
      said(await engine.addSignatureField({ filePath: file, name: 'Nanti', lock: { mode: 'include', fields: ['lampiran'] }, outputPath: p('nanti.pdf') }), /"lampiran" yang akan dikunci belum ada/);

      for (const timestamp of [true, { username: 'a', password: 'b' }]) refused(await sign(file, 'x.pdf', { timestamp }), 'INVALID_INPUT');
      assert.equal(ok(await sign(file, 'tanpa-tsa.pdf', { timestamp: { url: ' ', username: '', password: '' } })).timestamp, undefined);

      const week = { commonName: 'Sepekan', password: 'uji1234', keyType: 'p256', outputPath: p('sepekan.p12') };
      const { certInfo } = ok(await engine.generateSelfSignedP12({ ...week, validityDays: 7 }));
      assert.equal(Math.round((new Date(certInfo.validTo) - Date.now()) / 86400000), 7);
      for (const validityDays of [0, -5, 20000]) refused(await engine.generateSelfSignedP12({ ...week, validityDays, outputPath: p('x.p12') }), 'INVALID_INPUT');

      said(await sign(file, 'huruf-besar.pdf', { visibleSeal: { ...SEAL, fontSize: 40 } }), /Huruf stempel dikecilkan dari 40 pt menjadi [\d.]+ pt/);
      const { enabled, ...place } = SEAL;
      const visible = async (name, visibleSeal) => ok(await sign(file, name, { visibleSeal })).verification.signatures[0].visible;
      assert.deepEqual([await visible('letak.pdf', place), await visible('tanpa.pdf', null), enabled], [true, false, true], 'letak stempel tanpa "enabled" berarti stempelnya diminta');
    });

    await test('Pratinjau stempel sama persis dengan stempel yang dipasang', async () => {
      const file = makePdf('pratinjau.pdf', [{ text: 'Kontrak' }]);
      const { certInfo } = ok(await engine.inspectCertificate({ certPath: identity.certPath, password: identity.certPassword }));
      const facts = { reason: 'Saya setuju', location: 'Medan' };
      for (const look of [{}, { layout: 'classic' }, { layout: 'text', title: 'DISETUJUI', lines: ['{nama}', 'No. A-12'] }]) {
        // Tanpa tanggal: pergantian menit di antara dua pembuatan tidak boleh menggagalkan uji ini.
        const visibleSeal = { ...SEAL, ...look, showDate: false };
        const signed = ok(await sign(file, 'berstempel.pdf', { visibleSeal, ...facts }));
        const doc = open(signed.outputPath);
        const widget = doc.loadPage(0).getWidgets()[0];
        const [x0, y0, x1, y1] = widget.getBounds();
        const preview = ok(await engine.previewSeal({ width: x1 - x0, height: y1 - y0, visibleSeal, certInfo, ...facts }));
        const k = preview.pixelWidth / (x1 - x0);
        const real = new mupdf.Pixmap(ColorSpace.DeviceRGB, [0, 0, preview.pixelWidth, preview.pixelHeight], true);
        real.clear();
        const device = new mupdf.DrawDevice(Matrix.identity, real);
        widget.toDisplayList().run(device, [k, 0, 0, k, -x0 * k, -y0 * k]);
        device.close();
        const shown = new mupdf.Image(Buffer.from(preview.dataUrl.split(',')[1], 'base64')).toPixmap();
        assert.deepEqual([shown.getWidth(), shown.getHeight()], [preview.pixelWidth, preview.pixelHeight]);
        const [a, b] = [Buffer.from(real.getPixels()), Buffer.from(shown.getPixels())];
        assert.equal(a.length, b.length);
        let inked = 0;
        let different = 0;
        for (let i = 0; i < a.length; i += 4) {
          if (a[i + 3] > 128) inked++;
          if ([0, 1, 2, 3].some((c) => Math.abs(a[i + c] - b[i + c]) > 24)) different++;
        }
        assert.ok(inked > 2000, `stempel kosong: ${JSON.stringify(look)}`);
        assert.ok(different < a.length / 4 / 1000, `${different} piksel berbeda: ${JSON.stringify(look)}`);
        doc.destroy();
      }
      refused(await engine.previewSeal({ width: 200, height: 70 }), 'INVALID_INPUT');
    });

    /** Revisi bertanda tangan dari aplikasi lain; `prepare(doc, sig)` memasang kolom dan kotaknya sendiri. */
    async function appendSigned(file, name, prepare, { stamp = false } = {}) {
      const { writeSignedRevision, newSignatureDictionary, markSignaturesExist } = engine._internal;
      const bytes = await writeSignedRevision(mupdf, {
        source: read(file),
        password: '',
        size: 8192,
        build: (doc, { byteRange, size }) => {
          const sig = doc.addObject(newSignatureDictionary(doc, { type: stamp ? 'DocTimeStamp' : 'Sig', subFilter: stamp ? 'ETSI.RFC3161' : 'adbe.pkcs7.detached', byteRange, size }));
          markSignaturesExist(doc);
          prepare(doc, sig);
          return sig;
        },
        makeContents: async (digestOf) => {
          if (stamp) return timestampToken(tsa, digestOf('sha256'));
          const owner = loadIdentity(second.certPath, second.certPassword);
          return (await buildCms({ identity: owner, hash: 'sha256', contentDigest: digestOf('sha256'), signingTime: new Date(), cades: false, sign: localSigner(owner) })).assemble();
        },
      });
      return save(name, bytes);
    }
    const boldLook = (doc, w, h, text) => {
      const font = doc.addSimpleFont(new mupdf.Font('Helvetica-Bold'));
      return doc.addStream(`1 g 0 0 ${w} ${h} re f BT 0 g /F1 16 Tf 2 6 Td (${text}) Tj ET`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h], Resources: { Font: { F1: font } } });
    };
    /** Kolom tanda tangan baru: kamusnya sendiri bisa menjadi kotak, `boxes` menjadi anak-anaknya. */
    const sigField = (doc, sig, { self = null, boxes = [], page = 0 }) => {
      const form = formOf(doc);
      const field = doc.addObject({ FT: 'Sig', T: doc.newString(`lain${doc.countObjects()}`), V: sig });
      const put = (dict, { rect, look = null, flags = 132 }) => {
        for (const [key, value] of Object.entries({ Type: 'Annot', Subtype: 'Widget', Rect: rect, F: flags, P: doc.findPage(page) })) dict.put(key, value);
        if (look) dict.put('AP', { N: look });
        if (!doc.findPage(page).get('Annots').isArray()) doc.findPage(page).put('Annots', doc.newArray());
        doc.findPage(page).get('Annots').push(dict);
      };
      if (self) put(field, self);
      field.put('Kids', boxes.map((box) => {
        const kid = doc.addObject({ Parent: field });
        put(kid, box);
        return kid;
      }));
      form.get('Fields').push(field);
      return field;
    };
    const verdictOf = async (file) => {
      const v = ok(await verify(file));
      return { v, andi: v.signatures.find((s) => s.certSubjectCN === 'Andi Wijaya') };
    };
    const unchanged = (s) => ['valid', 'valid-untrusted'].includes(s.status);

    await test('Isi yang tampil di halaman tidak bisa berubah lewat kotak yang didaftarkan ulang, data validasi, atau objek ganda', async () => {
      const textBox = (doc, font, name, rect, value, onPage = true) => {
        const w = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: doc.newString(name), V: doc.newString(value), DA: doc.newString('/Helv 14 Tf 0 g'), Rect: rect, F: 4 });
        w.put('AP', { N: boldLook(doc, rect[2] - rect[0], rect[3] - rect[1], value) });
        if (onPage) doc.findPage(0).get('Annots').push(w);
        formOf(doc).get('Fields').push(w);
        return w;
      };
      const file = makePdf('ganda.pdf', [{ text: 'Harga 100 juta' }, { text: 'Halaman dua' }], {
        after: (doc, font) => {
          addForm(doc, font);
          textBox(doc, font, 'nilai', [60, 450, 300, 480], 'Rp 900 juta');
          textBox(doc, font, 'cadangan', [55, 690, 300, 720], 'Harga 900 juta', false);
          // Objek halaman 2 sekaligus gambar yang ikut membentuk halaman 1.
          const second = doc.findPage(1);
          for (const [key, value] of Object.entries({ Subtype: 'Form', BBox: [0, 0, 595, 842] })) second.put(key, value);
          second.writeStream('BT /F1 10 Tf 60 100 Td (Catatan 100) Tj ET');
          doc.findPage(0).get('Resources').put('XObject', { Dua: second });
          doc.findPage(0).get('Contents').writeStream('BT /F1 16 Tf 60 700 Td (Harga 100 juta) Tj ET /Dua Do');
        },
      });
      const { outputPath: signed, fieldName: seal } = ok(await sign(file, 'ganda-ttd.pdf'));
      const fieldNamed = (doc, name) => {
        const list = formOf(doc).get('Fields');
        for (let i = 0; i < list.length; i++) if (list.get(i).get('T').asString() === name) return { ref: list.get(i), index: i, list };
        return null;
      };
      const renumber = (doc, name) => {
        const { ref, index, list } = fieldNamed(doc, name);
        const copy = doc.addObject({});
        ref.forEach((value, key) => copy.put(key, value));
        list.put(index, copy);
        return [ref, copy];
      };
      const unlink = (doc, ref) => {
        const old = doc.findPage(0).get('Annots');
        doc.findPage(0).put('Annots', Array.from({ length: old.length }, (_, i) => old.get(i)).filter((r) => r.asIndirect() !== ref.asIndirect()));
      };
      const tricks = {
        'isian hilang': (doc) => unlink(doc, renumber(doc, 'nilai')[0]),
        'kotak tersembunyi muncul': (doc) => doc.findPage(0).get('Annots').push(renumber(doc, 'cadangan')[1]),
        'stempel penanda tangan hilang': (doc) => unlink(doc, renumber(doc, seal)[0]),
        'kotak di halaman diganti, data validasi menunjuknya': (doc) => {
          const [old] = renumber(doc, 'nilai');
          old.put('AP', { N: boldLook(doc, 240, 30, 'Rp 100 juta') });
          old.put('V', doc.newString('Rp 100 juta'));
          rootOf(doc).put('DSS', doc.addObject({ VRI: { A1: old } }));
        },
        'gambar dari objek halaman lain diganti': (doc) => doc.findPage(1).writeStream('BT /F1 10 Tf 60 100 Td (Catatan 900) Tj ET'),
      };
      for (const [label, change] of Object.entries(tricks)) {
        const { v, andi } = await verdictOf(edit(signed, 'ganda-ubah.pdf', change));
        assert.equal(v.allIntact, false, `${label}: ${andi.statusText}`);
        assert.equal(unchanged(andi), false, `${label}: ${andi.statusText}`);
      }
      // Kolom kosong yang sekaligus menjadi pengaturan transparansi halaman: tanda tangan berikutnya tidak boleh mengubah kuncinya yang lain.
      const veiled = makePdf('selubung.pdf', [{ text: 'Harga 100 juta' }], {
        after: (doc, font) => {
          addForm(doc, font);
          const field = doc.addObject({ FT: 'Sig', T: '(pihak2)', ca: 0 });
          const box = doc.addObject({ Type: 'Annot', Subtype: 'Widget', Rect: [300, 100, 500, 150], F: 132, Parent: field, P: doc.findPage(0) });
          field.put('Kids', [box]);
          doc.findPage(0).get('Annots').push(box);
          formOf(doc).get('Fields').push(field);
          doc.findPage(0).get('Resources').put('ExtGState', { T: field });
          doc.findPage(0).get('Contents').writeStream('BT /F1 16 Tf 60 700 Td (Harga 100 juta) Tj ET q /T gs 1 g 55 690 245 30 re f 0 g BT /F1 16 Tf 60 700 Td (Harga 900 juta) Tj ET Q');
        },
      });
      const first = ok(await sign(veiled, 'selubung-1.pdf', { visibleSeal: { enabled: false } })).outputPath;
      const shown = await appendSigned(first, 'selubung-2.pdf', (doc, sig) => {
        const { ref } = fieldNamed(doc, 'pihak2');
        ref.put('V', sig);
        ref.put('ca', 1);
      });
      const { andi } = await verdictOf(shown);
      assert.equal(unchanged(andi), false, andi.statusText);
    });

    await test('Stempel berikutnya yang menutupi isi ketahuan dari gambar halamannya; stempel waktu tidak boleh menggambar apa pun', async () => {
      const PRICE = { text: 'Harga 100 juta' };
      const tricks = {
        'kamus kolomnya sendiri menjadi kotak': (doc, sig) => sigField(doc, sig, { self: { rect: [55, 690, 300, 720], look: boldLook(doc, 245, 30, 'Harga 900 juta') }, boxes: [{ rect: [0, 0, 0, 0] }] }),
        'dipecah menjadi lajur 0,9 titik': (doc, sig) => {
          const whole = boldLook(doc, 120, 18, 'Harga 900 juta');
          const boxes = [];
          for (let x = 0; x < 120; x += 0.9) boxes.push({ rect: [58 + x, 694, 58.9 + x, 712], look: doc.addStream('/P Do', { Type: 'XObject', Subtype: 'Form', BBox: [x, 0, x + 0.9, 18], Resources: { XObject: { P: whole } } }) });
          sigField(doc, sig, { boxes });
        },
        'BBox berisi lima angka': (doc, sig) => {
          const font = doc.addSimpleFont(new mupdf.Font('Helvetica-Bold'));
          const look = doc.addStream('1 g 1000 1000 245 30 re f BT 0 g /F1 16 Tf 1002 1006 Td (Harga 900 juta) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [1000, 1000, 1245, 1030, 0], Resources: { Font: { F1: font } } });
          sigField(doc, sig, { boxes: [{ rect: [55, 690, 300, 720], look }] });
        },
      };
      for (const [label, put] of Object.entries(tricks)) {
        for (const certify of [0, 2]) {
          const signed = ok(await sign(makePdf('tutup-a.pdf', [PRICE]), 'tutup-a1.pdf', { certify, visibleSeal: { enabled: false } })).outputPath;
          const { v, andi } = await verdictOf(await appendSigned(signed, 'tutup-a2.pdf', put));
          assert.equal(v.allIntact, false, `${label}, tingkat ${certify}: ${andi.statusText}`);
          assert.match(andi.statusText, /menutupi sebagian isi di halaman 1|isi halaman 1 diubah/, label);
        }
        const certified = ok(await sign(makePdf('tutup-b.pdf', [PRICE]), 'tutup-b1.pdf', { certify: 1, visibleSeal: { enabled: false } })).outputPath;
        const { andi } = await verdictOf(await appendSigned(certified, 'tutup-b2.pdf', put, { stamp: true }));
        assert.equal(andi.status, 'invalid', `stempel waktu, ${label}: ${andi.statusText}`);
      }
      // Stempel NoRotate di halaman mendatar tampil di luar kotaknya, tepat di atas harga.
      const upright = makePdf('tutup-c.pdf', [{ text: '', rotate: 90 }], { after: (doc) => doc.findPage(0).get('Contents').writeStream('BT /F1 16 Tf 0 1 -1 0 160 300 Tm (Harga 100 juta) Tj ET') });
      const turned = ok(await sign(upright, 'tutup-c1.pdf', { visibleSeal: { enabled: false } })).outputPath;
      const font = (doc) => doc.addSimpleFont(new mupdf.Font('Helvetica-Bold'));
      const { andi } = await verdictOf(
        await appendSigned(turned, 'tutup-c2.pdf', (doc, sig) =>
          sigField(doc, sig, { boxes: [{ rect: [138, 55, 388, 295], flags: 132 | 16, look: doc.addStream('1 g 0 210 250 30 re f BT 0 g /F1 16 Tf 5 219 Td (Harga 900 juta) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 250, 240], Resources: { Font: { F1: font(doc) } } }) }] })
        )
      );
      assert.equal(unchanged(andi), false, andi.statusText);
      // Stempel waktu yang benar-benar tak terlihat tetap diterima pada sertifikasi tingkat 1.
      const plain = ok(await sign(makePdf('tutup-d.pdf', [PRICE]), 'tutup-d1.pdf', { certify: 1, visibleSeal: { enabled: false } })).outputPath;
      const calm = await verdictOf(await appendSigned(plain, 'tutup-d2.pdf', (doc, sig) => sigField(doc, sig, { boxes: [{ rect: [0, 0, 0, 0] }] }), { stamp: true }));
      assert.equal(unchanged(calm.andi), true, calm.andi.statusText);
    });

    const kindsOf = (s) => s.changesAfterSigning.map((c) => c.kind);
    const PRICE = { text: 'Harga 100 juta' };
    const OVER = [55, 690, 300, 720];
    const BLANK = [55, 300, 300, 330];

    await test('Stempel tanda tangan berikutnya yang hanya tercetak dinilai seperti yang tampil di layar', async () => {
      for (const certify of [0, 2]) {
        const signed = ok(await sign(makePdf('cetak-a.pdf', [PRICE]), 'cetak-a1.pdf', { certify, visibleSeal: { enabled: false } })).outputPath;
        // Tampil di kertas saja (Print + NoView): di layar tidak ada yang berubah, di kertas harganya tertutup.
        const printed = await verdictOf(await appendSigned(signed, 'cetak-a2.pdf', (doc, sig) => sigField(doc, sig, { boxes: [{ rect: OVER, flags: 36, look: boldLook(doc, 245, 30, 'Harga 900 juta') }] })));
        assert.ok(kindsOf(printed.andi).includes('signature-overlay'), `tingkat ${certify}: ${printed.andi.statusText}`);
        assert.match(printed.andi.statusText, /menutupi sebagian isi di halaman 1/);
        const elsewhere = await verdictOf(await appendSigned(signed, 'cetak-a3.pdf', (doc, sig) => sigField(doc, sig, { boxes: [{ rect: BLANK, flags: 36, look: boldLook(doc, 245, 30, 'Budi') }] })));
        assert.ok(unchanged(elsewhere.andi), elsewhere.andi.statusText);
      }
    });

    await test('Kolom tanda tangan kosong yang menutupi isi ketahuan, juga yang hanya tergambar di pembaca lain', async () => {
      /** Kolom tanda tangan kosong; `look` = tampilan tersimpannya, `white` = latar putih yang digambar aplikasi ini, `states` = tampilan dipilih lewat /AS. */
      const emptyField = (rect, { look = '', white = false, flags = 4, states = false } = {}) => (doc) => {
        if (!formOf(doc).isDictionary()) rootOf(doc).put('AcroForm', doc.addObject({ Fields: [] }));
        const w = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig', T: doc.newString('pihak3'), Rect: rect, F: flags, P: doc.findPage(0) });
        const shown = look && boldLook(doc, rect[2] - rect[0], rect[3] - rect[1], look);
        if (look) w.put('AP', { N: states ? { Off: shown } : shown });
        if (states) w.put('AS', 'Off');
        if (white) w.put('MK', { BG: [1] });
        if (!doc.findPage(0).get('Annots').isArray()) doc.findPage(0).put('Annots', doc.newArray());
        doc.findPage(0).get('Annots').push(w);
        formOf(doc).get('Fields').push(w);
      };
      /** Ganti isi tampilan tersimpan kolom pihak3 dengan `content` (tanpa latar); /F1 tebal, /F2 biasa. */
      const markLook = (doc, content) => {
        const w = formOf(doc).get('Fields').get(formOf(doc).get('Fields').length - 1);
        w.get('AP', 'N').get('Resources', 'Font').put('F2', doc.addSimpleFont(new mupdf.Font('Helvetica')));
        w.get('AP', 'N').writeStream(content);
      };
      for (const certify of [0, 2]) {
        const signed = ok(await sign(makePdf('kosong-a.pdf', [PRICE]), 'kosong-a1.pdf', { certify, visibleSeal: { enabled: false } })).outputPath;
        // Kolom kosong: latar putih yang digambar aplikasi ini, atau tampilan tersimpan yang digambar pembaca lain.
        const covers = [['cetak-k1.pdf', { white: true }], ['cetak-k2.pdf', { look: 'Harga 900 juta' }], ['cetak-k3.pdf', { look: 'Harga 900 juta', flags: 36 }], ['cetak-k5.pdf', { look: 'Harga 900 juta', states: true }]];
        for (const [name, options] of covers) {
          const { andi } = await verdictOf(edit(signed, name, emptyField(OVER, options)));
          assert.deepEqual(kindsOf(andi), ['signature-field', 'field-overlay'], `${name}, tingkat ${certify}`);
          assert.equal(andi.status, certify === 2 ? 'invalid' : 'valid-changed', andi.statusText);
          assert.match(andi.statusText, /kolom tanda tangan pihak3 menutupi sebagian isi di halaman 1/);
        }
        // Kolom kosong di tempat kosong: latar putih saja tidak mengubah apa pun. Tampilan dari program lain yang menulis sesuatu di tempat
        // kosong menambah isi yang tampak seperti isi dokumen (misalnya lampiran palsu), jadi disebut.
        const aside = await verdictOf(edit(signed, 'cetak-k4.pdf', emptyField(BLANK, { white: true })));
        assert.deepEqual([aside.andi.status, kindsOf(aside.andi)], ['valid-changed', ['signature-field']], aside.andi.statusText);
        const written = await verdictOf(edit(signed, 'cetak-k6.pdf', emptyField(BLANK, { look: 'Denda: TIDAK ADA', white: true })));
        assert.deepEqual([written.andi.status, kindsOf(written.andi)], [certify === 2 ? 'invalid' : 'valid-changed', ['signature-field', 'field-overlay']], written.andi.statusText);
        assert.match(written.andi.statusText, /kolom tanda tangan pihak3 menggambar tulisan atau gambar baru di halaman 1/);
      }
      // Kotak biru tua di atas harga yang tebal, dan angka 8 hitam tepat di atas angka 3: isinya menjadi segelap tinta, bukan dilintasi
      // garis tipis, jadi tetap disebut menutupi. Juga di slide biru dan di pita biru tua bertulisan putih (kotak sewarna latar dengan
      // harga baru), goresan yang mengubah 3 menjadi 8 di halaman abu-abu, tanda minus yang dihapus, dan tampilan yang meniru bentuk
      // tampilan kolom buatan aplikasi ini tetapi labelnya diperbesar menjadi angka 8 di atas angka 3.
      const SLIDE = '0.267 0.447 0.769 rg 0 0 595 842 re f 1 g ';
      const BAND = '0 0 0.5 rg 40 680 320 50 re f 1 g ';
      const GREY = '0.5 g 0 0 595 842 re f 0 g ';
      const OWN_FRAME = 'q 0.58 0.64 0.72 RG 0.6 w [3 2] 0 d 0.5 0.5 49 31 re S Q q 0.3922 0.4549 0.5451 rg 0.3922 0.4549 0.5451 RG ';
      const darker = [
        ['gelap', 'BT /F1 16 Tf 2 Tr 0.8 w 60 700 Td (Harga 100 juta) Tj ET', [55, 694, 200, 736], '0 0 0.5 rg 0 0 145 42 re f BT 1 g /F1 16 Tf 5 24 Td (Harga 900 juta) Tj ET'],
        ['angka', 'BT /F1 16 Tf 60 700 Td (Harga 300 juta) Tj ET', [100, 690, 150, 722], 'BT 0 g /F1 16 Tf 8 10 Td (8) Tj ET'],
        ['slide', `${SLIDE}BT /F1 16 Tf 60 700 Td (Harga 300 juta) Tj ET`, [50, 692, 240, 718], '0.267 0.447 0.769 rg 6 2 140 18 re f BT 1 g /F2 16 Tf 10 8 Td (Harga 900 juta) Tj ET'],
        ['abu-terang', `${GREY}BT /F1 16 Tf 60 700 Td (Harga 300 juta) Tj ET`, [50, 692, 240, 718], '0.62 g 6 2 140 18 re f BT 0 g /F2 16 Tf 10 8 Td (Harga 900 juta) Tj ET'],
        ['pita', `${BAND}BT /F1 16 Tf 60 700 Td (Harga 300 juta) Tj ET`, [50, 692, 240, 718], '0 0 0.5 rg 6 2 140 18 re f'],
        ['pita-ganti', `${BAND}BT /F1 16 Tf 60 700 Td (Harga 300 juta) Tj ET`, [50, 692, 240, 718], '0 0 0.5 rg 6 2 140 18 re f BT 1 g /F2 16 Tf 10 8 Td (Harga 900 juta) Tj ET'],
        ['goresan', `${GREY}BT /F1 16 Tf 60 700 Td (Harga 300 juta) Tj ET`, [100, 690, 150, 722], 'BT 0 g /F2 16 Tf 8 10 Td (8) Tj ET'],
        ['minus', `${GREY}BT /F1 16 Tf 60 700 Td (Selisih -50 juta) Tj ET`, [100, 690, 150, 722], '0.5 g 11.2 13 6 2.8 re f'],
        ['tiru', 'BT /F1 16 Tf 60 700 Td (Harga 300 juta) Tj ET', [100, 690, 150, 722], `${OWN_FRAME}BT /F2 5.76 Tf 0 Tr 2.7778 0 0 2.7778 8 10 Tm (8) Tj ET Q`],
      ];
      for (const [name, price, rect, content] of darker) {
        const base = makePdf(`${name}.pdf`, [PRICE], { after: (doc) => doc.findPage(0).get('Contents').writeStream(price) });
        const signed = ok(await sign(base, `${name}-1.pdf`, { certify: 2, visibleSeal: { enabled: false } })).outputPath;
        const drawn = (doc) => {
          emptyField(rect, { look: ' ' })(doc);
          markLook(doc, content);
        };
        const { andi } = await verdictOf(edit(signed, `${name}-2.pdf`, drawn));
        assert.deepEqual([andi.status, kindsOf(andi)], ['invalid', ['signature-field', 'field-overlay']], `${name}: ${andi.statusText}`);
      }
      // Kolom yang disiapkan sebelum ditandatangani, yang tampilannya di pembaca lain menutupi harga, lalu ditandatangani tanpa stempel.
      const prepared = ok(await sign(makePdf('cetak-b.pdf', [PRICE], { after: emptyField(OVER, { look: 'Harga 900 juta' }) }), 'cetak-b1.pdf', { visibleSeal: { enabled: false } })).outputPath;
      const later = ok(await engine.signPdfWithCertificate({ filePath: prepared, ...second, existingFieldName: 'pihak3', outputPath: p('cetak-b2.pdf'), visibleSeal: false }));
      const first = later.verification.signatures.find((s) => s.certSubjectCN === 'Andi Wijaya');
      assert.equal(unchanged(first), false, first.statusText);
      // Tanda tangan tanpa stempel tidak menutupi apa pun; yang hilang adalah tampilan lama kolomnya.
      assert.match(first.statusText, /tampilan lama kolom tanda tangan pihak3, yang di pembaca PDF lain menutupi sebagian isi di halaman 1, kini hilang/);
      assert.match(JSON.stringify(later.warnings), /Tampilan lama kolom ini, yang di pembaca PDF lain menutupi sebagian isi, kini hilang/);
      assert.doesNotMatch(JSON.stringify(later.warnings) + first.statusText, /[Ss]tempel/);
    });

    /** Kontrak dengan blok "Pihak Kedua,"; `shade` = latar halaman yang gelap. */
    const contract = (name, shade = null) =>
      makePdf(name, [PRICE], {
        after: (doc) => {
          const block = 'BT /F1 11 Tf 350 300 Td (Pihak Kedua,) Tj ET 0.5 w 350 228 m 510 228 l S BT /F1 11 Tf 350 215 Td (\\(Budi Uji\\)) Tj ET';
          // `shade`: abu-abu dengan tulisan hitam, atau perintah latar berwarna yang diakhiri warna tulisannya (mis. slide biru Office, tulisan putih).
          const backdrop = shade === null ? '' : typeof shade === 'number' ? `${shade} g 0 0 595 842 re f 0 g ` : `${shade} g 1 G `;
          doc.findPage(0).get('Contents').writeStream(`${backdrop}BT /F1 16 Tf 60 700 Td (Harga 100 juta) Tj ET ${block}`);
        },
      });
    // Kolom buatan aplikasi ini (garis putus-putus dan label abu-abu): tepi atasnya menyentuh "Pihak Kedua,", labelnya menyentuh "(Budi Uji)".
    const BUDI_BOX = { pageIndex: 0, xNorm: 345 / 595, yNorm: (842 - 306) / 842, wNorm: 175 / 595, hNorm: 96 / 842 };

    await test('Garis dan label kolom buatan aplikasi ini yang menyentuh tulisan tidak disebut menutupi isi', async () => {
      // Menyiapkan kolom pada dokumen bersertifikat tingkat 2 diizinkan, juga di atas latar yang segelap warna garisnya.
      // Juga di slide biru Office bertulisan putih, dan di blok biru atau pita gelap bertulisan putih di halaman putih.
      for (const shade of [null, 0.6, '0.27 0.45 0.77 rg 0 0 595 842 re f 1', '0.27 0.45 0.77 rg 330 190 220 140 re f 1', '0.28 g 330 190 220 140 re f 1']) {
        const signed = ok(await sign(contract('garis-a.pdf', shade), 'garis-a1.pdf', { certify: 2, visibleSeal: { enabled: false } })).outputPath;
        const added = ok(await engine.addSignatureField({ filePath: signed, outputPath: p('garis-a2.pdf'), ...BUDI_BOX, fieldName: 'budi' }));
        const { andi } = await verdictOf(added.outputPath);
        assert.deepEqual(kindsOf(andi), ['signature-field'], `latar ${shade}: ${andi.statusText}`);
      }
    });

    await test('Kolom buatan aplikasi ini tetap dikenali di halaman abu-abu, dengan label Arab, Ibrani, atau Mandarin', async () => {
      // Halaman berlatar abu-abu 50% dengan tulisan hitam rapat: garis bingkai bisa berimpit dengan batang huruf tanpa menghapusnya.
      const rows = Array.from({ length: 48 }, (_, i) => `BT /F1 12 Tf 40 ${780 - i * 16} Td (Baris ${i + 1}: nilai Rp ${(i + 7) * 1111}.000 disetujui para pihak.) Tj ET`).join(' ');
      const grey = makePdf('abu-k.pdf', [PRICE], { after: (doc) => doc.findPage(0).get('Contents').writeStream(`0.5 g 0 0 595 842 re f 0 g ${rows}`) });
      const signed = ok(await sign(grey, 'abu-k1.pdf', { certify: 2, visibleSeal: { enabled: false } })).outputPath;
      // Label kanan-ke-kiri terbaca terbalik oleh MuPDF; labelnya diambil dari keterangan kolom.
      for (const tooltip of ['', 'توقيع المدير', 'חתימת המנהל']) {
        const added = await engine.addSignatureField({ filePath: signed, outputPath: p('abu-k2.pdf'), pageIndex: 0, xNorm: 0.1, yNorm: 0.3, wNorm: 0.35, hNorm: 0.07, tooltip, fieldName: 'budi' });
        assert.equal(added.ok, true, `label ${JSON.stringify(tooltip)}: ${added.error}`);
        const { andi } = await verdictOf(added.outputPath);
        assert.deepEqual([andi.status, kindsOf(andi)], ['valid-changed', ['signature-field']], `label ${JSON.stringify(tooltip)}: ${andi.statusText}`);
      }
      // Label yang memakai huruf cadangan besar (Mandarin): dua puluh kolom diperiksa berulang kali tanpa kehabisan memori.
      let file = signed;
      for (let i = 0; i < 20; i++) {
        const spot = { pageIndex: 0, xNorm: i % 2 ? 0.55 : 0.05, yNorm: 0.04 + Math.floor(i / 2) * 0.09, wNorm: 0.35, hNorm: 0.07 };
        file = ok(await engine.addSignatureField({ filePath: file, outputPath: p(`cjk-${i}.pdf`), ...spot, tooltip: `请在此签名 ${i + 1}`, fieldName: `pihak${i + 1}` })).outputPath;
      }
      for (let round = 0; round < 4; round++) {
        const { andi } = await verdictOf(file);
        assert.deepEqual([andi.status, kindsOf(andi)], ['valid-changed', ['signature-field']], `putaran ${round + 1}: ${andi.statusText}`);
      }
    });

    await test('Tanda tangan tanpa stempel di kolom yang disiapkan tidak disebut menutupi isi', async () => {
      // Tanda tangan tanpa stempel tidak menggambar apa pun; garis dan label kolom kosongnya yang hilang tidak menutupi apa pun.
      const prepared = ok(await engine.addSignatureField({ filePath: contract('garis-b.pdf'), outputPath: p('garis-b1.pdf'), ...BUDI_BOX, fieldName: 'budi' })).outputPath;
      const signed = ok(await sign(prepared, 'garis-b2.pdf', { visibleSeal: { enabled: false } })).outputPath;
      const later = ok(await engine.signPdfWithCertificate({ filePath: signed, ...second, existingFieldName: 'budi', outputPath: p('garis-b3.pdf'), visibleSeal: false }));
      const first = later.verification.signatures.find((s) => s.certSubjectCN === 'Andi Wijaya');
      assert.deepEqual(kindsOf(first), ['signature'], first.statusText);
      assert.doesNotMatch(JSON.stringify(later.warnings || []), /menutupi/);
    });

    await test('Bila pembaca diminta menggambar ulang isian, setiap kolom yang tampilannya berubah disebut', async () => {
      const form = (shown) =>
        makePdf('ulang.pdf', [{ text: 'Perjanjian' }], {
          after: (doc, font) => {
            addForm(doc, font);
            const nilai = fieldAt(doc, 0);
            nilai.put('V', doc.newString('Rp 900 juta'));
            nilai.put('AP', { N: boldLook(doc, 240, 20, shown) });
          },
        });
      const fillNote = (doc) => {
        fill('alamat', 'oke ya')(doc);
        formOf(doc).put('NeedAppearances', true);
      };
      for (const certify of [0, 2]) {
        const tricked = await verdictOf(edit(ok(await sign(form('Rp 100 juta'), 'ulang-1.pdf', { certify })).outputPath, 'ulang-2.pdf', fillNote));
        assert.match(tricked.andi.statusText, /tampilan isian formulir diubah \(kolom nama\)/, tricked.andi.statusText);
        assert.equal(unchanged(tricked.andi), false);
      }
      const honest = await verdictOf(edit(ok(await sign(form('Rp 900 juta'), 'ulang-3.pdf')).outputPath, 'ulang-4.pdf', fillNote));
      assert.equal(honest.andi.status, 'valid-changed', honest.andi.statusText);
    });

    await test('Bookmark dan pohon halaman yang dibetulkan pembaca lain tidak disebut perubahan', async () => {
      const file = makePdf('bab.pdf', [{ text: 'Bab satu' }, { text: 'Bab dua' }], {
        after: (doc) => {
          // Bookmark tanpa /Parent dan /Last yang keliru, seperti buatan sebagian aplikasi kantor.
          const outlines = doc.addObject({ Type: 'Outlines' });
          const items = ['Satu', 'Dua'].map((title, i) => doc.addObject({ Title: doc.newString(title), Dest: [doc.findPage(i), 'Fit'] }));
          items[0].put('Next', items[1]);
          outlines.put('First', items[0]);
          outlines.put('Last', items[0]);
          outlines.put('Count', 2);
          rootOf(doc).put('Outlines', outlines);
        },
      });
      const signed = ok(await sign(file, 'bab-1.pdf')).outputPath;
      const repaired = edit(signed, 'bab-2.pdf', (doc) => {
        doc.loadOutline();
        comment(0)(doc);
      });
      assert.notEqual(read(repaired).length, read(signed).length);
      const { andi } = await verdictOf(repaired);
      assert.equal(andi.status, 'valid-changed', andi.statusText);
      assert.deepEqual(andi.changesAfterSigning.map((c) => c.kind), ['annotation']);
      // Judul bookmark yang diganti tetap ketahuan.
      const renamed = await verdictOf(edit(signed, 'bab-3.pdf', (doc) => rootOf(doc).get('Outlines', 'First').put('Title', doc.newString('Lain'))));
      assert.equal(renamed.andi.status, 'invalid', renamed.andi.statusText);
      // Pohon halaman yang jumlahnya tercatat keliru lalu dibetulkan: halamannya tetap sama.
      const { writeSignedRevision, newSignatureField, newSignatureDictionary, markSignaturesExist } = engine._internal;
      const owner = loadIdentity(identity.certPath, identity.certPassword);
      const careless = edit(makePdf('hitung.pdf', [{ text: 'Satu' }, { text: 'Dua' }]), 'hitung-0.pdf', (doc) => rootOf(doc).get('Pages').put('Count', 1));
      const counted = save(
        'hitung-1.pdf',
        await writeSignedRevision(mupdf, {
          source: read(careless),
          password: '',
          size: 8192,
          build: (doc, { byteRange, size }) => {
            const field = newSignatureField(doc, { name: 'ttd', pageIndex: 0, rect: [0, 0, 0, 0], flags: 132 });
            markSignaturesExist(doc);
            const sig = doc.addObject(newSignatureDictionary(doc, { subFilter: 'adbe.pkcs7.detached', byteRange, size }));
            field.put('V', sig);
            return sig;
          },
          makeContents: async (digestOf) => (await buildCms({ identity: owner, hash: 'sha256', contentDigest: digestOf('sha256'), signingTime: new Date(), cades: false, sign: localSigner(owner) })).assemble(),
        })
      );
      const healed = await verdictOf(
        edit(counted, 'hitung-2.pdf', (doc) => {
          rootOf(doc).get('Pages').put('Count', 2);
          comment(0)(doc);
        })
      );
      assert.equal(healed.andi.status, 'valid-changed', healed.andi.statusText);
    });

    /** Ditandatangani Andi dengan aplikasi lain: susunan halamannya dibiarkan apa adanya. */
    const signOther = async (source, name) => {
      const { writeSignedRevision, newSignatureField, newSignatureDictionary, markSignaturesExist } = engine._internal;
      const owner = loadIdentity(identity.certPath, identity.certPassword);
      const bytes = await writeSignedRevision(mupdf, {
        source,
        password: '',
        size: 8192,
        build: (doc, { byteRange, size }) => {
          const field = newSignatureField(doc, { name: 'ttd', pageIndex: 0, rect: [0, 0, 0, 0], flags: 132 });
          markSignaturesExist(doc);
          const sig = doc.addObject(newSignatureDictionary(doc, { subFilter: 'adbe.pkcs7.detached', byteRange, size }));
          field.put('V', sig);
          return sig;
        },
        makeContents: async (digestOf) => (await buildCms({ identity: owner, hash: 'sha256', contentDigest: digestOf('sha256'), signingTime: new Date(), cades: false, sign: localSigner(owner) })).assemble(),
      });
      return save(name, bytes);
    };

    await test('Halaman yang tidak terhitung tetap diperiksa', async () => {
      // Tiga halaman di /Kids, jumlah tercatat 2: halaman ketiga ikut ditandatangani walau aplikasi ini hanya menampilkan dua.
      const careless = edit(makePdf('lampiran.pdf', [{ text: 'Satu' }, { text: 'Dua' }, { text: 'Harga 100 juta' }]), 'lampiran-0.pdf', (doc) => rootOf(doc).get('Pages').put('Count', 2));
      const signed = await signOther(read(careless), 'lampiran-1.pdf');
      const third = (doc) => rootOf(doc).get('Pages').get('Kids').get(2);
      const rewrite = (doc) => third(doc).put('Contents', doc.addStream('BT /F1 16 Tf 60 700 Td (Harga 900 juta) Tj ET', doc.newDictionary()));
      for (const [name, change] of [
        ['lampiran-2.pdf', rewrite],
        ['lampiran-3.pdf', (doc) => third(doc).put('MediaBox', [0, 0, 300, 300])],
        ['lampiran-4.pdf', (doc) => (rewrite(doc), rootOf(doc).get('Pages').put('Count', 3))],
      ]) {
        const { andi } = await verdictOf(edit(signed, name, change));
        assert.equal(andi.status, 'invalid', `${name}: ${andi.statusText}`);
        assert.deepEqual(kindsOf(andi), ['page-content'], name);
        assert.match(andi.statusText, /isi halaman 3 diubah/);
      }
      // Jumlah yang diturunkan menyembunyikan halaman yang ditandatangani.
      const hidden = await verdictOf(edit(signed, 'lampiran-5.pdf', (doc) => rootOf(doc).get('Pages').put('Count', 1)));
      assert.equal(hidden.andi.status, 'invalid', hidden.andi.statusText);
      // Komentar di halaman itu dan catatan dari pembaca aplikasi ini tetap diizinkan.
      const noted = await verdictOf(edit(signed, 'lampiran-6.pdf', comment(1)));
      assert.deepEqual(kindsOf(noted.andi), ['annotation'], noted.andi.statusText);
    });

    await test('Halaman yang ditulis langsung di daftar halaman tetap diperiksa dan disebut sekali', async () => {
      /** Susunan halaman diubah langsung, tanpa pembetulan oleh aplikasi ini. */
      const rebuild = (file, name, change) => {
        const doc = mupdf.Document.openDocument(read(file), 'application/pdf').asPDF();
        change(doc, rootOf(doc).get('Pages'));
        const out = save(name, bufferOf(doc, 'compress'));
        doc.destroy();
        return out;
      };
      const inline = (doc, i) => {
        const copy = doc.newDictionary();
        doc.findPage(i).forEach((value, key) => copy.put(key, value));
        return copy;
      };
      const kidsOf = (doc, list) => {
        const kids = doc.newArray();
        list.forEach((kid) => kids.push(kid));
        return kids;
      };
      // Halaman ketiga berupa kamus langsung di /Kids, bukan objek tersendiri, dan tidak terhitung.
      const careless = rebuild(makePdf('langsung.pdf', [{ text: 'Satu' }, { text: 'Dua' }, { text: 'Harga 100 juta' }]), 'langsung-0.pdf', (doc, pages) => {
        pages.put('Kids', kidsOf(doc, [doc.findPage(0), doc.findPage(1), inline(doc, 2)]));
        pages.put('Count', 2);
      });
      const signed = await signOther(read(careless), 'langsung-1.pdf');
      const rewrite = (doc) => rootOf(doc).get('Pages').get('Kids').get(2).put('Contents', doc.addStream('BT /F1 16 Tf 60 700 Td (Harga 900 juta) Tj ET', doc.newDictionary()));
      for (const [name, change] of [['langsung-2.pdf', rewrite], ['langsung-3.pdf', (doc) => (rewrite(doc), rootOf(doc).get('Pages').put('Count', 3))]]) {
        const { andi } = await verdictOf(edit(signed, name, change));
        assert.equal(andi.status, 'invalid', `${name}: ${andi.statusText}`);
        assert.match(andi.statusText, /isi halaman 3 diubah/);
      }
      const noted = await verdictOf(edit(signed, 'langsung-4.pdf', comment(0)));
      assert.deepEqual(kindsOf(noted.andi), ['annotation'], noted.andi.statusText);
      // Halaman langsung yang terhitung sesudah simpul yang jumlahnya keliru disebut dengan nomornya di aplikasi ini saja.
      const nested = rebuild(makePdf('sarang.pdf', [{ text: 'Satu' }, { text: 'Tersembunyi' }, { text: 'Harga 100 juta' }]), 'sarang-0.pdf', (doc, pages) => {
        const [a, b] = [doc.findPage(0), doc.findPage(1)];
        const node = doc.addObject({ Type: 'Pages', Count: 1, Kids: [a, b], Parent: pages });
        a.put('Parent', node);
        b.put('Parent', node);
        pages.put('Kids', kidsOf(doc, [node, inline(doc, 2)]));
        pages.put('Count', 2);
      });
      const nestedSigned = await signOther(read(nested), 'sarang-1.pdf');
      const moved = await verdictOf(edit(nestedSigned, 'sarang-2.pdf', (doc) => rootOf(doc).get('Pages').get('Kids').get(1).put('Contents', doc.addStream('BT /F1 16 Tf 60 700 Td (Harga 900 juta) Tj ET', doc.newDictionary()))));
      assert.deepEqual(moved.andi.changesAfterSigning.map((c) => c.description), ['isi halaman 2 diubah'], moved.andi.statusText);
      // /Count yang digeser: halaman langsung "Harga 100 juta" di simpul yang tidak terhitung diganti salinan halaman "Harga 900 juta".
      // Aplikasi ini tetap menampilkan satu halaman yang sama, tetapi menurut /Kids halaman bertanda tangan itu berubah.
      const shifted = rebuild(makePdf('geser.pdf', [{ text: 'Harga 900 juta' }, { text: 'Harga 100 juta' }]), 'geser-0.pdf', (doc, pages) => {
        const [shown, hidden] = [inline(doc, 0), inline(doc, 1)];
        const node = doc.addObject({ Type: 'Pages', Count: 0, Kids: [], Parent: pages });
        hidden.put('Parent', node);
        node.get('Kids').push(hidden);
        shown.put('Parent', pages);
        pages.put('Kids', kidsOf(doc, [node, shown]));
        pages.put('Count', 1);
      });
      const shiftedSigned = await signOther(read(shifted), 'geser-1.pdf');
      const swapped = await verdictOf(
        edit(shiftedSigned, 'geser-2.pdf', (doc) => {
          const [node, shown] = [0, 1].map((i) => rootOf(doc).get('Pages').get('Kids').get(i));
          const twin = doc.newDictionary();
          shown.forEach((value, key) => twin.put(key, value));
          twin.put('Parent', node);
          node.put('Kids', kidsOf(doc, [twin]));
          node.put('Count', 1);
        })
      );
      assert.equal(swapped.andi.status, 'invalid', swapped.andi.statusText);
      assert.ok(kindsOf(swapped.andi).includes('page-content'), swapped.andi.statusText);
    });

    await test('Entri kosong di anak kolom tanda tangan tidak menghalangi tanda tangan berikutnya dan catatan', async () => {
      const prepared = edit(makePdf('anak-kosong.pdf', [{ text: 'Perjanjian' }]), 'anak-kosong-0.pdf', (doc) => {
        const field = doc.addObject({ FT: 'Sig', T: doc.newString('budi') });
        const box = doc.addObject({ Type: 'Annot', Subtype: 'Widget', Rect: [300, 100, 500, 160], F: 4, P: doc.findPage(0), Parent: field });
        field.put('Kids', [box]);
        field.get('Kids').push(null);
        doc.findPage(0).put('Annots', [box]);
        rootOf(doc).put('AcroForm', doc.addObject({ Fields: [field] }));
      });
      const signed = await signOther(read(prepared), 'anak-kosong-1.pdf');
      const later = ok(await engine.signPdfWithCertificate({ filePath: signed, ...second, existingFieldName: 'budi', outputPath: p('anak-kosong-2.pdf'), visibleSeal: false }));
      const first = later.verification.signatures.find((s) => s.certSubjectCN === 'Andi Wijaya');
      assert.deepEqual([first.status, kindsOf(first)], ['valid-untrusted', ['signature']], first.statusText);
      const noted = await verdictOf(edit(signed, 'anak-kosong-3.pdf', comment(0)));
      assert.deepEqual([noted.andi.status, kindsOf(noted.andi)], ['valid-changed', ['annotation']], noted.andi.statusText);
    });

    await test('Entri kosong di daftar halaman tidak menghalangi tanda tangan kedua dan catatan di pembaca', async () => {
      // Entri kosong di /Kids (jumlahnya tetap benar).
      const gap = edit(makePdf('celah.pdf', [{ text: 'Satu' }, { text: 'Dua' }]), 'celah-0.pdf', (doc) => rootOf(doc).get('Pages').get('Kids').push(null));
      const gapSigned = await signOther(read(gap), 'celah-1.pdf');
      const again = ok(await engine.signPdfWithCertificate({ filePath: gapSigned, ...second, outputPath: p('celah-2.pdf'), visibleSeal: false }));
      const first = again.verification.signatures.find((s) => s.certSubjectCN === 'Andi Wijaya');
      assert.ok(unchanged(first), first.statusText);
      assert.deepEqual(kindsOf(first), ['signature']);
      const { sessionId } = ok(await session.sessionOpen({ filePath: gapSigned }));
      ok(await session.sessionAnnotate({ sessionId, actions: [{ action: 'create', spec: { pageIndex: 0, type: 'note', author: 'Budi', contents: 'Setuju', xNorm: 0.5, yNorm: 0.2, wNorm: 0.03, hNorm: 0.02 } }] }));
      ok(await session.sessionSave({ sessionId, outputPath: p('celah-3.pdf') }));
      await session.sessionClose({ sessionId });
      const note = await verdictOf(p('celah-3.pdf'));
      assert.equal(note.andi.status, 'valid-changed', note.andi.statusText);
      assert.deepEqual(kindsOf(note.andi), ['annotation']);
    });

    await test('Sertifikat berkunci jenis yang belum didukung ditolak saat diperiksa, bukan dituduh PDF-nya rusak', async () => {
      const key = crypto.generateKeyPairSync('ed25519');
      const cert = issueCertificate({ subject: { commonName: 'Kunci Lain' }, publicKey: key.publicKey, signerKey: caKey.privateKey, issuer: ca, notBefore: days(-1), notAfter: days(365) });
      const certPath = save('ed25519.p12', buildPkcs12({ privateKey: key.privateKey, certs: [cert, ca], password: 'uji1234', friendlyName: 'Kunci Lain' }));
      const checked = await engine.inspectCertificate({ certPath, password: 'uji1234' });
      assert.deepEqual([checked.ok, checked.code], [false, 'UNSUPPORTED_KEY'], JSON.stringify(checked));
      assert.match(checked.error, /ED25519.*RSA atau ECDSA/);
      const signed = await engine.signPdfWithCertificate({ filePath: makePdf('ed.pdf', [{ text: 'Ed' }]), certPath, certPassword: 'uji1234', outputPath: p('ed-ttd.pdf') });
      assert.deepEqual([signed.ok, signed.code, signed.error], [false, 'UNSUPPORTED_KEY', checked.error]);
    });

    await test('Masukan kosong atau salah selalu dijawab kalimat jelas, sumber tidak pernah berubah', async () => {
      const file = makePdf('salah.pdf', [{ text: 'Salah' }]);
      const before = crypto.createHash('sha256').update(read(file)).digest('hex');
      for (const [name, fn] of Object.entries(engine)) {
        if (typeof fn !== 'function' || name === 'listWindowsCertificates') continue;
        for (const payload of [undefined, {}, { filePath: p('tidak-ada.pdf') }, { filePath: save('teks.pdf', 'bukan pdf') }]) {
          const r = await fn(payload);
          assert.equal(r.ok, false, `${name} menerima masukan salah`);
          assert.ok(/[a-z]{3,} [a-z]{2,}/i.test(r.error) && !/undefined|cannot|invalid|expected|Error/.test(r.error), `${name}: ${r.error}`);
        }
      }
      refused(await sign(file, 'x.pdf', { visibleSeal: { ...SEAL, pageIndex: 5 } }), 'INVALID_INPUT');
      refused(await sign(file, 'x.pdf', { visibleSeal: { ...SEAL, layout: 'aneh' } }), 'INVALID_INPUT');
      refused(await sign(file, 'x.pdf', { visibleSeal: { ...SEAL, layout: 'image' } }), 'IMAGE_INVALID');
      refused(await sign(file, 'x.pdf', { digestAlgorithm: 'MD5' }), 'INVALID_INPUT');
      assert.equal((await verify(file)).statusText, 'Dokumen ini belum ditandatangani secara digital.');
      assert.equal(crypto.createHash('sha256').update(read(file)).digest('hex'), before);
      assert.equal(fs.existsSync(p('x.pdf')), false, 'proses yang gagal tidak meninggalkan file');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian tanda tangan digital lolos${skipped ? `, ${skipped} dilewati` : ''}.\n`);
  if (passed + skipped !== total) process.exitCode = 1;
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

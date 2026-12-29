// Lampiran yang disimpan dari PDF unduhan: tanda "dari internet" ikut, dan yang bisa menjalankan program ditanyakan dulu.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const session = require('../src/main/pdf-session-engine');
const pages = require('../src/main/pdf-pages-engine');
const { readMark, writeMark, programType, programWarning } = require('../src/main/zone-mark');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zone-mark-test-'));
const p = (...names) => path.join(tmp, ...names);
const streamOf = (file) => `${file}:Zone.Identifier`;
const markOf = (file) => {
  try {
    return fs.readFileSync(streamOf(file), 'utf8');
  } catch {
    return null;
  }
};
const ok = (res) => {
  assert.equal(res.ok, true, res.error);
  return res;
};

async function run() {
  const mupdf = await core.getMuPDF();
  let failed = 0;
  let total = 0;
  async function test(name, fn) {
    total++;
    try {
      await fn();
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      failed++;
      console.error(`  [FAIL] ${name}`);
      console.error(err);
    }
  }
  function makePdf(name, attachments, mark = null) {
    const doc = new mupdf.PDFDocument();
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.newDictionary(), ''));
    attachments.forEach((file, i) => doc.insertEmbeddedFile(`k${i}`, doc.addEmbeddedFile(file, 'application/octet-stream', Buffer.from(`isi ${i}`), new Date(0), new Date(0), false)));
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer('').asUint8Array()));
    doc.destroy();
    if (mark) fs.writeFileSync(streamOf(p(name)), mark);
    return p(name);
  }
  async function open(filePath) {
    const { sessionId } = ok(await session.sessionOpen({ filePath }));
    return {
      save: (name, output, extra) => session.sessionAttachment({ sessionId, name, outputPath: p(output), ...extra }),
      call: (fn, payload = {}) => session[fn]({ sessionId, ...payload }),
      close: () => session.sessionClose({ sessionId }),
    };
  }

  console.log('\n=== Menjalankan Pengujian File dari Dokumen Unduhan ===\n');
  fs.writeFileSync(p('coba.txt'), 'x');
  try {
    fs.writeFileSync(streamOf(p('coba.txt')), 'x');
  } catch {
    // disk tanpa aliran NTFS: hanya penyimpanan dan pertanyaannya yang bisa diperiksa
  }
  const streams = process.platform === 'win32' && markOf(p('coba.txt')) === 'x';

  const FULL = '[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://contoh.test/masuk?kunci=rahasia\r\nHostUrl=https://contoh.test/laporan.pdf\r\n';
  const WITH_SOURCE = '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://contoh.test/laporan.pdf\r\n';
  const PLAIN = '[ZoneTransfer]\r\nZoneId=3\r\n';

  await test('Tanda disalin seperlunya: zona, dan alamat asal hanya bila PDF-nya mencatatnya', () => {
    if (!streams) return;
    const copyOf = (mark) => {
      fs.writeFileSync(streamOf(p('coba.txt')), mark);
      return readMark(p('coba.txt'));
    };
    assert.equal(copyOf(FULL), WITH_SOURCE, 'alamat halaman sebelumnya tidak ikut');
    assert.equal(copyOf('[ZoneTransfer]\r\nZoneId=3'), PLAIN);
    assert.equal(copyOf('[ZoneTransfer]\nzoneid = 4\nHostUrl=about:internet\n'), '[ZoneTransfer]\r\nZoneId=4\r\nHostUrl=about:internet\r\n');
    for (const trusted of ['[ZoneTransfer]\r\nZoneId=0\r\n', '[ZoneTransfer]\r\nZoneId=2\r\nHostUrl=https://contoh.test/a\r\n', 'bukan tanda', '']) assert.equal(copyOf(trusted), null, trusted);
    assert.equal(copyOf(`[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=${'x'.repeat(5000)}\r\n`), PLAIN, 'alamat yang tidak wajar tidak ikut');
    fs.unlinkSync(streamOf(p('coba.txt')));
    assert.equal(readMark(p('coba.txt')), null);
    assert.equal(readMark(p('tidak-ada.pdf')), null);
  });

  await test('Lampiran dari PDF unduhan ikut bertanda, juga sesudah PDF-nya disimpan; dari PDF biasa tidak', async () => {
    if (!streams) return;
    const file = makePdf('unduhan.pdf', ['catatan.txt'], FULL);
    fs.writeFileSync(p('foto.txt'), 'di halaman');
    const s = await open(file);
    ok(await s.save('k0', 'catatan.txt'));
    assert.deepEqual([fs.readFileSync(p('catatan.txt'), 'utf8'), markOf(p('catatan.txt'))], ['isi 0', WITH_SOURCE]);
    const [id] = ok(await s.call('sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'attachment', pageIndex: 0, xNorm: 0.1, yNorm: 0.1, wNorm: 0.03, hNorm: 0.03, filePath: p('foto.txt') } }] })).ids;
    ok(await s.call('sessionSave'));
    assert.equal(ok(await s.call('sessionInfo')).dirty, false);
    ok(await s.save('k0', 'sesudah.txt'));
    const { annotations } = ok(await s.call('sessionPageObjects', { pageIndex: 0 }));
    ok(await s.call('sessionAttachment', { pageIndex: 0, id: annotations.find((a) => a.type === 'attachment').id ?? id, outputPath: p('jepit.txt') }));
    assert.deepEqual([markOf(p('sesudah.txt')), markOf(p('jepit.txt'))], [WITH_SOURCE, WITH_SOURCE]);
    ok(await s.call('sessionSave')); // tanda itu tidak membuat PDF-nya dianggap diubah aplikasi lain
    await s.close();

    const own = await open(makePdf('sendiri.pdf', ['catatan.txt']));
    ok(await own.save('k0', 'biasa.txt'));
    assert.equal(markOf(p('biasa.txt')), null);
    ok(await own.save('k0', 'catatan.txt'));
    assert.equal(markOf(p('catatan.txt')), null, 'menimpa file bertanda dengan lampiran dari dokumen sendiri');
    await own.close();
  });

  await test('Semua lampiran sekaligus diperlakukan sama', async () => {
    const file = makePdf('banyak.pdf', ['satu.txt', 'dua.pdf'], streams ? PLAIN : null);
    const { files } = ok(await pages.extractAttachment({ filePath: file, outputDir: p('semua') }));
    assert.equal(files.length, 2);
    if (streams) for (const { outputPath } of files) assert.equal(markOf(outputPath), PLAIN);
    ok(await pages.extractAttachment({ filePath: file, name: 'k0', outputPath: p('satu.txt') }));
    if (streams) assert.equal(markOf(p('satu.txt')), PLAIN);

    const mixed = makePdf('campur.pdf', ['satu.txt', 'alat.exe', 'b.cmd', 'c.vbs', 'd.lnk'], streams ? PLAIN : null);
    const refused = await pages.extractAttachment({ filePath: mixed, outputDir: p('campur') });
    assert.deepEqual([refused.ok, refused.code, fs.existsSync(p('campur'))], [false, 'RISKY_FILE', false]);
    assert.match(refused.error, /"alat\.exe", "b\.cmd", "c\.vbs", dan 1 lainnya bukan dokumen biasa/);
    assert.equal((await pages.extractAttachment({ filePath: mixed, name: 'k1', outputPath: p('alat.txt') })).code, 'RISKY_FILE');
    ok(await pages.extractAttachment({ filePath: mixed, name: 'k0', outputPath: p('aman.txt') }));
    assert.equal(ok(await pages.extractAttachment({ filePath: mixed, outputDir: p('campur'), confirmed: true })).fileCount, 5);
    if (streams) assert.equal(markOf(p('campur', 'alat.exe')), PLAIN);

    // Nama aslinya bukan program, tetapi file yang ditulis iya.
    for (const [i, name] of ['laporan.exe/', `laporan.exe${' '.repeat(22)}pdf`].entries()) {
      const tidied = await pages.extractAttachment({ filePath: makePdf(`rapi${i}.pdf`, [name]), outputDir: p(`rapi${i}`) });
      assert.deepEqual([tidied.code, fs.existsSync(p(`rapi${i}`))], ['RISKY_FILE', false], name);
      assert.match(tidied.error, /"laporan\.exe" bukan dokumen biasa/);
    }
  });

  await test('Disk yang tidak bisa menyimpan tanda tidak menggagalkan penyimpanan', async () => {
    writeMark(p('folder-yang-tidak-ada', 'a.txt'), PLAIN);
    const s = await open(makePdf('ke-flashdisk.pdf', ['catatan.txt'], streams ? FULL : null));
    const { writeFileSync } = fs;
    let tried = 0;
    fs.writeFileSync = (target, ...rest) => {
      if (!String(target).endsWith(':Zone.Identifier')) return writeFileSync(target, ...rest);
      tried++;
      throw Object.assign(new Error('EINVAL: invalid argument'), { code: 'EINVAL' });
    };
    try {
      const res = ok(await s.save('k0', 'flashdisk.txt'));
      assert.equal(res.warnings, undefined);
    } finally {
      fs.writeFileSync = writeFileSync;
    }
    if (streams) assert.equal(tried, 1);
    assert.equal(fs.readFileSync(p('flashdisk.txt'), 'utf8'), 'isi 0');
    assert.equal(markOf(p('flashdisk.txt')), null);
    await s.close();
  });

  await test('Jenis file yang menjalankan program dikenali walau namanya disamarkan', () => {
    for (const type of ['exe', 'bat', 'cmd', 'js', 'vbs', 'ps1', 'lnk', 'scr', 'msi', 'hta', 'iso', 'com', 'jar', 'reg', 'url', 'chm', 'img', 'mde', 'vsto']) assert.equal(programType(`berkas.${type}`), type);
    for (const [name, type] of [
      ['LAPORAN.EXE', 'exe'],
      ['laporan.pdf.exe', 'exe'],
      ['laporan.pdf                                   .scr', 'scr'],
      ['laporan.exe.', 'exe'],
      ['laporan.exe . . ', 'exe'],
      ['laporan.exe::$DATA', 'exe'],
      ['laporan.ex\u200be', 'exe'],
      ['gaji\u202Efdp.exe', 'exe'],
      ['laporan. exe', 'exe'],
      ['.bat', 'bat'],
    ]) assert.equal(programType(name), type, JSON.stringify(name));
    for (const name of ['laporan.pdf', 'exe', 'laporan.exe.pdf', 'data.xlsx', 'makro.docm', 'catatan', 'situs.html', 'foto.jpg', 'arsip.zip', 'sertifikat.cer', '', null]) assert.equal(programType(name), '', String(name));

    assert.equal(programWarning(['a.pdf', 'b.txt']), null);
    assert.doesNotMatch(programWarning(['pasang.exe']), /mirip dokumen/);
    for (const name of ['laporan.pdf.exe', 'laporan.pdf      .scr', 'gaji\u202Efdp.exe', 'laporan      .exe']) assert.match(programWarning([name]), /Namanya dibuat mirip dokumen, padahal bukan\./, name);
    assert.match(programWarning(['gaji\u202Efdp.exe']), /^"gajifdp\.exe" bukan dokumen biasa\. File jenis \.exe /, 'huruf pembalik arah tidak ikut tampil');
    assert.match(programWarning([`${'panjang '.repeat(30)}.pdf.exe`]), /^"panjang [^"]{1,70}\.pdf\.exe" /, 'akhiran nama yang panjang tetap terbaca');
  });

  await test('Lampiran berupa program tidak ditulis sebelum disetujui, juga bila nama simpannya yang diganti menjadi program', async () => {
    const s = await open(makePdf('program.pdf', ['laporan.pdf.exe', 'catatan.txt'], streams ? PLAIN : null));
    const refused = await s.save('k0', 'laporan.pdf.exe');
    assert.deepEqual([refused.ok, refused.code], [false, 'RISKY_FILE']);
    assert.match(refused.error, /"laporan\.pdf\.exe" bukan dokumen biasa/);
    assert.equal((await s.save('k0', 'laporan.txt')).code, 'RISKY_FILE', 'nama aslinya tetap program');
    assert.equal((await s.save('k1', 'jalan.bat')).code, 'RISKY_FILE');
    for (const name of ['laporan.pdf.exe', 'laporan.txt', 'jalan.bat']) assert.ok(!fs.existsSync(p(name)), name);
    ok(await s.save('k0', 'laporan.pdf.exe', { confirmed: true }));
    assert.equal(fs.readFileSync(p('laporan.pdf.exe'), 'utf8'), 'isi 0');
    if (streams) assert.equal(markOf(p('laporan.pdf.exe')), PLAIN, 'program yang tetap disimpan diperiksa Windows saat dibuka');
    ok(await s.save('k1', 'catatan-biasa.txt'));
    await s.close();
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${total - failed}/${total} pengujian lolos.${streams ? '' : ' Disk ini tidak mengenal aliran NTFS, jadi penyalinan tandanya tidak diperiksa.'}`);
  if (failed) process.exitCode = 1;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

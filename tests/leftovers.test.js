// Aplikasi yang mati di tengah menulis hasil: file sementaranya dibuang saat dibuka lagi, dan tidak ada file lain yang tersentuh.
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-sisa-test-'));
const at = (...names) => path.join(tmp, ...names);
const notes = at('catatan');
process.env.PDFPRO_LEFTOVERS_DIR = notes;
const main = (name) => path.join(__dirname, '../src/main', name);
const { clearLeftovers, noteLeftover, tempBeside } = require('../src/main/leftovers');
const core = require('../src/main/pdf-core');

/** Proses yang mematikan dirinya sendiri di tengah pekerjaan `job`, seperti listrik yang padam. */
const VICTIM = `
const fs = require('node:fs');
const path = require('node:path');
const [, , job, from, target] = process.argv;
const core = require(${JSON.stringify(main('pdf-core.js'))});
const die = () => { process.kill(process.pid, 'SIGKILL'); for (;;); };
const { writeFileSync } = fs;
if (job === 'memori') fs.writeFileSync = (to, data) => (typeof to === 'number' ? (fs.writeSync(to, data, 0, 1000), die()) : writeFileSync(to, data));
else if (job === 'ganti') fs.renameSync = die;
else (function look() {
  if (fs.readdirSync(path.dirname(target)).some((name) => name.endsWith('.tmp'))) die();
  setImmediate(look);
})();
const jobs = {
  memori: () => core.writeFileAtomically(target, Buffer.alloc(16 << 20, 1)),
  ganti: () => core.writeFileAtomically(target, Buffer.alloc(16 << 20, 1)),
  salin: () => core.copyFileAtomically(from, target),
  massal: () => require(${JSON.stringify(main('batch-service.js'))}).publish(from, target, () => target),
  arsip: () => require(${JSON.stringify(main('create-service.js'))}).zipFiles([from], target),
  gambar: () => require(${JSON.stringify(main('pdf-optimize-engine.js'))}).pdfToImages({ filePath: from, outputMode: 'zip', zipPath: target, dpi: 72 }),
};
Promise.resolve(jobs[job]()).then(() => process.exit(7), (err) => { console.error(err); process.exit(8); });
`;

async function runTests() {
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

  fs.writeFileSync(at('korban.js'), VICTIM);
  fs.writeFileSync(at('sumber.bin'), Buffer.alloc(64 << 20, 7));
  const pages = at('sumber.pdf');
  assert.ok((await require('../src/main/pdf-pages-engine').createBlankPdf({ outputPath: pages, pageCount: 40 })).ok);

  /** Jalankan pekerjaan yang mati di tengah jalan di foldernya sendiri. */
  const interrupt = async (job, from = at('sumber.bin')) => {
    const folder = at(job);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'hasil.zip'), 'hasil lama');
    const child = fork(at('korban.js'), [job, from, path.join(folder, 'hasil.zip')], { stdio: 'inherit' });
    const code = await new Promise((resolve) => child.once('exit', resolve));
    assert.ok(![7, 8].includes(code), `${job} tidak terputus (${code})`);
    const [left, ...more] = fs.readdirSync(folder).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual([Boolean(left), more], [true, []], job);
    return { folder, left: path.join(folder, left), pid: child.pid };
  };
  const listed = () => (fs.existsSync(notes) ? fs.readdirSync(notes) : []);

  await test('Setiap cara menulis hasil besar meninggalkan catatan, dan yang terputus dibuang saat aplikasi dibuka lagi', async () => {
    const cut = [];
    for (const [job, from] of [['memori'], ['salin'], ['massal'], ['arsip'], ['gambar', pages]]) {
      const one = await interrupt(job, from);
      assert.deepEqual(listed().filter((name) => name === `${path.basename(one.left)}.sisa`).length, 1, `${job}: tidak dicatat`);
      cut.push(one);
    }
    // Tidak dicatat, jadi bukan milik kita untuk dihapus, walau namanya mirip
    const stranger = path.join(cut[0].folder, '.pdfpro-1-2-abc.tmp');
    fs.writeFileSync(stranger, 'milik pengguna');
    await clearLeftovers({ pid: cut[1].pid });
    assert.deepEqual(cut.map((c) => fs.existsSync(c.left)), [true, false, true, true, true], 'mesin yang berhenti hanya membuang miliknya');
    await clearLeftovers();
    for (const { folder } of cut) assert.deepEqual(fs.readdirSync(folder).filter((name) => name !== path.basename(stranger)), ['hasil.zip'], folder);
    assert.equal(fs.readFileSync(path.join(cut[0].folder, 'hasil.zip'), 'utf8'), 'hasil lama');
    assert.deepEqual([fs.readFileSync(stranger, 'utf8'), listed()], ['milik pengguna', []]);
  });

  await test('File sementara yang sudah lengkap dan sedang menggantikan tujuannya tidak pernah dibuang', async () => {
    const { left } = await interrupt('ganti');
    assert.deepEqual(listed(), []);
    await clearLeftovers();
    assert.equal(fs.statSync(left).size, 16 << 20);
  });

  await test('Catatan yang menunjuk file lain, drive yang tidak terpasang, dan yang baru dibuat', async () => {
    const mine = at('laporan.pdf');
    fs.writeFileSync(mine, 'laporan');
    const note = (name, target) => fs.writeFileSync(path.join(notes, `${name}.sisa`), target);
    const away = `.pdfpro-1-${Date.now() - 1000}-abc.tmp`;
    note('.pdfpro-1-2-abc.tmp', mine);
    note('.pdfpro-1-3-abc.tmp', '');
    note(away, at('tidak ada', away));
    note('.pdfpro-1-4-abc.tmp', at('tidak ada', '.pdfpro-1-4-abc.tmp')); // sudah puluhan tahun: tidak ditunggu lagi
    const writing = tempBeside(at('baru.pdf'));
    fs.writeFileSync(writing, 'sedang ditulis');
    const forget = noteLeftover(writing);
    await clearLeftovers({ before: Number(path.basename(writing).split('-')[2]) });
    assert.deepEqual(listed().sort(), [`${away}.sisa`, `${path.basename(writing)}.sisa`].sort());
    assert.deepEqual([mine, writing].map((file) => fs.existsSync(file)), [true, true]);
    forget();
    fs.rmSync(writing);
    assert.deepEqual(listed(), [`${away}.sisa`]);
  });

  await test('Hasil yang selesai tidak meninggalkan catatan; tanpa folder catatan, menyimpan tetap berjalan', async () => {
    fs.rmSync(notes, { recursive: true });
    core.writeFileAtomically(at('selesai.bin'), Buffer.alloc(16 << 20, 2));
    await core.copyFileAtomically(at('selesai.bin'), at('salinan.bin'));
    assert.deepEqual([fs.statSync(at('salinan.bin')).size, listed()], [16 << 20, []]);
    fs.rmSync(notes, { recursive: true });
    fs.writeFileSync(notes, 'bukan folder');
    core.writeFileAtomically(at('selesai.bin'), Buffer.alloc(9 << 20, 3));
    assert.equal(fs.statSync(at('selesai.bin')).size, 9 << 20);
    await clearLeftovers();
  });

  await test('Menyalin file yang ditandai hanya-baca atau yang hilang di tengah jalan', async () => {
    const from = at('terkunci.pdf');
    fs.writeFileSync(from, 'isi');
    fs.chmodSync(from, 0o444);
    await core.copyFileAtomically(from, at('bebas.pdf'));
    fs.writeFileSync(at('bebas.pdf'), 'bisa ditulis lagi');
    fs.chmodSync(from, 0o666);
    fs.writeFileSync(at('tetap.pdf'), 'isi lama');
    await assert.rejects(core.copyFileAtomically(at('tidak-ada.pdf'), at('tetap.pdf')), { code: 'ENOENT' });
    assert.equal(fs.readFileSync(at('tetap.pdf'), 'utf8'), 'isi lama');
    assert.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith('.pdfpro-')), []);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed}/${total} pengujian sisa penulisan lolos.`);
}

runTests();

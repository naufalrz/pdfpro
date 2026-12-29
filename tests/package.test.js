// Isi paket rilis. electron-builder diminta melewati banyak file bawaan pustaka yang tidak dipakai (package.json, build.files).
// Kalau salah satunya ternyata dibutuhkan, rusaknya baru terlihat setelah aplikasi dipasang, jadi di sini dicatat file mana
// yang benar-benar dimuat saat mesin bekerja.
//
// Catatan OCR: tesseract.js memilih inti "-lstm" berdasarkan nomor mode, tetapi yang diterimanya true/false. Karena itu yang
// dimuat selalu inti lengkap, walaupun hanya bagian LSTM-nya yang dipakai, dan file "-lstm" tidak ikut dibungkus.
const fs = require('node:fs');
const path = require('node:path');

/** Dimuat lebih dulu (--require) di proses keliling dan di thread pekerjanya: tulis setiap file node_modules yang dibaca. */
function recordLoads(output) {
  const { registerHooks } = require('node:module');
  const { fileURLToPath } = require('node:url');
  const { isMainThread } = require('node:worker_threads');
  const append = fs.appendFileSync;
  const note = (file) => {
    const full = String(file).startsWith('file:') ? fileURLToPath(file) : String(file);
    const inside = path.resolve(full).replace(/\\/g, '/').split('/node_modules/').slice(1);
    if (inside.length) append(output, `${isMainThread ? 'utama' : 'pekerja'} node_modules/${inside.join('/node_modules/')}\n`);
  };
  registerHooks({
    load(url, context, next) {
      if (url.startsWith('file:')) note(url);
      return next(url, context);
    },
  });
  // File yang dibaca sebagai data, misalnya .wasm.
  for (const [target, name] of [[fs, 'readFileSync'], [fs, 'readFile'], [fs, 'openSync'], [fs, 'open'], [fs.promises, 'readFile']]) {
    const original = target[name];
    target[name] = function (file, ...rest) {
      if (typeof file === 'string' || file instanceof URL) note(file);
      return original.call(this, file, ...rest);
    };
  }
}

if (process.env.CATAT_MUATAN) {
  recordLoads(process.env.CATAT_MUATAN);
} else {
  runTests().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

async function runTests() {
  const assert = require('node:assert/strict');
  const { spawnSync } = require('node:child_process');
  const os = require('node:os');
  const { usedPackages, REPO } = require('./engine-tour');
  const { dependencies, devDependencies, build } = require('../package.json');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-paket-test-'));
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
  const matches = (file, patterns) => patterns.filter((pattern) => path.matchesGlob(file, pattern));

  const output = path.join(tmp, 'muatan.txt');
  const tour = spawnSync(process.execPath, ['--require', __filename, path.join(__dirname, 'engine-tour.js'), REPO], {
    env: { ...process.env, CATAT_MUATAN: output },
    encoding: 'utf8',
    windowsHide: true,
  });
  const loads = [...new Set(fs.existsSync(output) ? fs.readFileSync(output, 'utf8').trim().split('\n') : [])].map((line) => line.split(/ (.*)/));
  const loaded = [...new Set(loads.map(([, file]) => file))];

  await test('semua mesin bekerja, dan muatannya tercatat', () => {
    assert.equal(tour.status, 0, tour.stderr);
    for (const file of ['mupdf/dist/mupdf-wasm.wasm', 'docx/dist/index.cjs', 'exceljs/excel.js', 'pptxgenjs/dist/pptxgen.cjs.js', 'node-forge/lib/index.js', 'zxing-wasm/dist/reader/zxing_reader.wasm', 'zxing-wasm/dist/writer/zxing_writer.wasm']) {
      assert.ok(loaded.includes(`node_modules/${file}`), `${file} tidak tercatat`);
    }
    assert.ok(loaded.some((file) => /tesseract\.js-core\/.*\.wasm$/.test(file)), 'inti OCR tidak tercatat');
  });

  await test('file yang tidak ikut dibungkus memang tidak pernah dimuat', () => {
    const skipped = build.files.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1));
    assert.ok(skipped.length > 5);
    assert.deepEqual(loaded.filter((file) => matches(file, skipped).length), []);
    // Setiap aturan masih mengenai file yang ada; aturan basi berarti nama filenya berubah dan paketnya membengkak lagi.
    const files = fs.globSync(skipped.map((pattern) => pattern.replace(/\/\*\*$/, '/**/*')), { cwd: REPO }).map((file) => file.replace(/\\/g, '/'));
    assert.deepEqual(skipped.filter((pattern) => !files.some((file) => path.matchesGlob(file, pattern))), []);
    // Di komputer ini hanya satu inti OCR yang dimuat; prosesor lain memakai yang lainnya.
    const cores = ['', '-simd', '-relaxedsimd'].flatMap((kind) => ['js', 'wasm'].map((ext) => `node_modules/tesseract.js-core/tesseract-core${kind}.${ext}`));
    for (const file of cores) assert.ok(fs.existsSync(path.join(REPO, file)) && !matches(file, skipped).length, file);
  });

  await test('yang dimuat thread pekerja OCR dikeluarkan dari app.asar', () => {
    const worker = loads.filter(([thread]) => thread === 'pekerja').map(([, file]) => file);
    assert.ok(worker.length > 5);
    assert.deepEqual(worker.filter((file) => !matches(file, build.asarUnpack).length), []);
  });

  // Bawaannya zxing-wasm mengunduh file .wasm dari internet, jadi di sini dijalankan dari app.asar tanpa jaringan.
  await test('kode QR: hanya bagian yang dipakai yang dibungkus, dan bekerja dari app.asar tanpa internet', async () => {
    const skipped = build.files.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1));
    const packed = fs
      .globSync('node_modules/zxing-wasm/**/*', { cwd: REPO })
      .filter((file) => fs.statSync(path.join(REPO, file)).isFile())
      .map((file) => file.replace(/\\/g, '/'))
      .filter((file) => !matches(file, skipped).length && !/\.d\.ts$|\/README\.md$/.test(file)); // dua yang terakhir selalu dilewati electron-builder
    assert.deepEqual(packed.map((file) => file.slice('node_modules/zxing-wasm/'.length)).sort(), ['LICENSE', 'dist/cjs/package.json', 'dist/cjs/reader/index.js', 'dist/cjs/share.js', 'dist/cjs/writer/index.js', 'dist/reader/zxing_reader.wasm', 'dist/writer/zxing_writer.wasm', 'package.json']);
    if (!process.versions.electron) return; // Node biasa tidak bisa membaca app.asar

    const app = path.join(tmp, 'isi');
    for (const file of ['src/main/qr-codes.js', ...packed]) {
      fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
      fs.writeFileSync(path.join(app, file), fs.readFileSync(path.join(REPO, file))); // copyFile membawa tanda "hanya baca"
    }
    const asar = path.join(tmp, 'app.asar');
    process.noAsar = true; // di proses ini cukup sebagai file biasa, supaya bisa dihapus lagi
    await require('@electron/asar').createPackage(app, asar);
    await new Promise((resolve) => setTimeout(resolve, 100)); // filenya baru ditutup sesudah janjinya selesai
    const script = path.join(tmp, 'coba-kode.js');
    fs.writeFileSync(
      script,
      `globalThis.fetch = () => { throw new Error('jaringan dipakai'); };
      const loaded = (part) => Object.keys(require.cache).some((file) => file.includes('app.asar') && file.includes(part));
      const { makeCode, readCodes } = require(process.argv[2]);
      (async () => {
        const before = [loaded('writer'), loaded('reader')];
        const code = await makeCode('nomor 12/ABC/2026');
        const onlyWriter = [loaded('writer'), loaded('reader')];
        const side = (code.modules + 8) * 3;
        const data = new Uint8ClampedArray(side * side * 4).fill(255);
        for (let y = 12; y < side - 12; y++) for (let x = 12; x < side - 12; x++) if (code.isDark(Math.floor(y / 3) - 4, Math.floor(x / 3) - 4)) data.fill(0, (y * side + x) * 4, (y * side + x) * 4 + 3);
        const [found] = await readCodes({ data, width: side, height: side });
        console.log(JSON.stringify({ before, onlyWriter, text: found.text }));
      })();`
    );
    const run = spawnSync(process.execPath, [script, path.join(asar, 'src', 'main', 'qr-codes.js')], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { before: [false, false], onlyWriter: [true, false], text: 'nomor 12/ABC/2026' });
  });

  await test('paket yang dipakai aplikasi tercatat di dependencies, sisanya tidak ikut dibungkus', () => {
    const own = Object.keys(dependencies);
    assert.deepEqual(usedPackages(REPO).filter((name) => !own.includes(name)), []);
    // tesseract.js tidak dipanggil dengan require: skrip pekerjanya dijalankan langsung.
    assert.deepEqual(own.filter((name) => name !== 'tesseract.js' && !usedPackages(REPO).includes(name)), []);
    assert.ok(devDependencies.mammoth);
  });

  await test('bahasa bawaan Chromium yang dibungkus: Indonesia, dengan Inggris sebagai cadangan wajib', () => {
    assert.deepEqual(build.electronLanguages, ['id', 'en-US']);
  });

  await test('Jalankan-Aplikasi.bat memasang ulang hanya bila pustaka untuk menjalankan aplikasi berbeda', () => {
    const { outdated } = require('../build/cek-pustaka');
    assert.deepEqual(outdated(REPO), [], 'node_modules di sini tidak sesuai package-lock.json');
    const root = path.join(tmp, 'pustaka');
    fs.mkdirSync(path.join(root, 'node_modules', 'electron', 'dist'), { recursive: true });
    const put = (file, packages) => fs.writeFileSync(path.join(root, file), JSON.stringify({ packages }));
    const lock = { '': { version: '1.0.0' }, 'node_modules/electron': { version: '45.8.2', dev: true }, 'node_modules/mupdf': { version: '1.28.6' }, 'node_modules/alat': { version: '2.0.0', dev: true }, 'node_modules/mac': { version: '1.0.0', optional: true } };
    const { '': own, 'node_modules/mac': mac, ...installed } = lock;
    const program = path.join(root, 'node_modules', 'electron', 'dist', 'version');
    fs.writeFileSync(program, '45.8.2');
    put('node_modules/.package-lock.json', installed);
    put('package-lock.json', { ...lock, '': { version: '1.1.0' }, 'node_modules/alat': { version: '3.0.0', dev: true } });
    assert.deepEqual(outdated(root), [], 'versi aplikasi dan alat pembuat installer tidak dihitung');
    put('package-lock.json', { ...lock, 'node_modules/mupdf': { version: '1.29.0' }, 'node_modules/baru': { version: '1.0.0' } });
    assert.deepEqual(outdated(root), ['node_modules/mupdf', 'node_modules/baru']);
    put('package-lock.json', lock);
    fs.writeFileSync(program, 'v35.7.5');
    assert.deepEqual(outdated(root), ['node_modules/electron']);
    fs.rmSync(program); // unduhannya terputus
    assert.throws(() => outdated(root));
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed}/${total} pengujian isi paket lolos.`);
}

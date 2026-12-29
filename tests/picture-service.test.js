// Uji pengubah gambar: jenis dikenali dari isinya, foto ditegakkan tepat sekali, dan kegagalannya dijelaskan.
// Skrip Windows-nya dijalankan sungguhan. Pembaca HEIC belum tentu terpasang, jadi keadaan tanpa pembaca ditiru.
// Bagian WebP memakai Chromium, jadi diuji di tests/ui/pictures.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const core = require('../src/main/pdf-core');
const { setReportSink } = require('../src/main/error-report');
const { convertPicture, preparePicture, previewPicture, closePictures, pictureKind, readWebp } = require('../src/main/picture-service');
const { webp, webpHeader, exifOf, HEIC: PHOTO } = require('./ui/files');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-gambar-'));
const at = (name) => path.join(root, name);
const makeTempDir = (name) => fs.mkdtempSync(path.join(root, `${name} é `));

const BROKEN = Buffer.concat([Buffer.from('000000186674797068656963000000006d69663168656963', 'hex'), Buffer.alloc(200, 120)]);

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
  } finally {
    closePictures();
  }
}

/** Warna di titik (x, y), dalam pecahan lebar dan tinggi. */
async function pictureAt(filePath) {
  const mupdf = await core.getMuPDF();
  const image = new mupdf.Image(fs.readFileSync(filePath));
  const pixmap = image.toPixmap();
  const [width, height, step] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getNumberOfComponents()];
  const pixels = Buffer.from(pixmap.getPixels());
  const color = (x, y) => {
    const p = (Math.floor(y * height) * width + Math.floor(x * width)) * step;
    const [r, g, b] = pixels.subarray(p, p + 3);
    return r > 200 && g > 200 && b > 200 ? 'putih' : r > 180 && b < 90 ? 'merah' : b > 180 && r < 90 ? 'biru' : `${r},${g},${b}`;
  };
  return { width, height, corners: [color(0.1, 0.1), color(0.9, 0.1), color(0.9, 0.9), color(0.1, 0.9)] };
}

/** Pembaca tiruan: `answer` menerima pekerjaannya dan menghasilkan jawaban, atau null bila tidak pernah menjawab. */
function fakeReader(answer) {
  const jobs = [];
  const code = `const answer = ${answer}; require('readline').createInterface({ input: process.stdin }).on('line', (line) => { const job = JSON.parse(line); const back = answer(job); if (back) console.log('WARNING: abaikan\\n' + JSON.stringify({ id: job.id, ...back })); })`;
  const spawnProcess = (_exe, args, options) => {
    jobs.push(args);
    return spawn(process.execPath, ['-e', code], { ...options, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  };
  return { spawnProcess, makeTempDir, jobs };
}

/** Jalankan skrip Windows yang asli untuk pekerjaan-pekerjaan ini. */
function runScript(jobs) {
  return new Promise((resolve, reject) => {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.resolve(__dirname, '../src/main/picture-decode.ps1')], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (text) => (out += text));
    child.on('error', reject);
    child.on('close', () => resolve(out.trim().split(/\r?\n/).map((line) => JSON.parse(line))));
    child.stdin.end(jobs.map((job, i) => `${JSON.stringify({ maxEdge: 0, maxPixels: 1e8, ...job, id: i + 1 })}\n`).join(''));
  });
}

(async () => {
  console.log('Menguji pengubah gambar...');
  const mupdf = await core.getMuPDF();

  await test('Jenis dikenali dari isi, bukan dari nama', () => {
    const ftyp = (...brands) => Buffer.concat([Buffer.from([0, 0, 0, 8 + brands.length * 4]), Buffer.from(`ftyp${brands.join('')}`, 'latin1'), Buffer.from('avif____')]);
    assert.equal(pictureKind(ftyp('heic', '\0\0\0\0', 'mif1', 'heic')), 'heic');
    assert.equal(pictureKind(ftyp('mif1', '\0\0\0\0', 'mif1', 'heic')), 'heic');
    assert.equal(pictureKind(ftyp('mif1', '\0\0\0\0', 'mif1', 'avif')), null, 'AVIF bukan HEIC');
    assert.equal(pictureKind(ftyp('isom', '\0\0\0\0', 'mp42')), null, 'video bukan foto');
    assert.equal(pictureKind(webp([webpHeader(0, 4, 4)])), 'webp');
    assert.equal(pictureKind(Buffer.from('RIFF\0\0\0\0WAVEfmt ', 'latin1')), null);
  });

  await test('Kepala WebP: ukuran, arah foto, dan tanda arahnya dihapus supaya tidak diputar dua kali', () => {
    const photo = webp([webpHeader(8, 4000, 3000), ['VP8 ', Buffer.alloc(11)], ['EXIF', Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifOf(6)])]]);
    assert.deepEqual([readWebp(photo), readWebp(photo)].map((i) => [i.width, i.height, i.orientation]), [[4000, 3000, 6], [4000, 3000, 1]]);
    const big = exifOf(8);
    Buffer.from('4d4d002a00000008000101120003000000010008', 'hex').copy(big);
    assert.equal(readWebp(webp([webpHeader(8, 10, 10), ['EXIF', big]])).orientation, 8, 'urutan byte Motorola');
    const lossless = Buffer.from([0x2f, ...Buffer.from(new Uint32Array([99 | (49 << 14)]).buffer), 0]);
    assert.deepEqual(readWebp(webp([['VP8L', lossless]])), { width: 100, height: 50, orientation: 1, lossless: true });
    for (const size of [12, 20, 25, 40]) assert.doesNotThrow(() => readWebp(photo.subarray(0, size)), 'file terpotong');
  });

  await test('Gambar biasa tidak disentuh; yang salah nama disalin dengan nama yang benar', async () => {
    fs.writeFileSync(at('foto.png'), 'bukan gambar');
    assert.deepEqual(await convertPicture(at('foto.png'), { folder: at('a') }), { ok: true, filePath: at('foto.png') });
    assert.deepEqual(await convertPicture(at('tidak ada.jpg'), { folder: at('a') }), { ok: true, filePath: at('tidak ada.jpg') });
    fs.writeFileSync(at('Kiriman.HEIC'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]));
    const r = await convertPicture(at('Kiriman.HEIC'), { folder: at('a') });
    assert.deepEqual([r.ok, r.filePath], [true, path.join(at('a'), 'Kiriman.jpg')]);
    assert.deepEqual(fs.readFileSync(r.filePath), fs.readFileSync(at('Kiriman.HEIC')));
  });

  await test('File kosong, hilang, dan yang isinya bukan gambar dijelaskan', async () => {
    fs.writeFileSync(at('kosong.webp'), '');
    fs.writeFileSync(at('teks.heic'), 'ini hanya tulisan biasa');
    const why = async (name) => (await convertPicture(at(name), { folder: at('b') })).error;
    assert.match(await why('kosong.webp'), /File kosong/);
    assert.match(await why('hilang.webp'), /tidak ditemukan/);
    assert.match(await why('teks.heic'), /rusak/);
  });

  fs.writeFileSync(at('IMG 0001.heic'), PHOTO);
  fs.writeFileSync(at('diganti nama.jpg'), PHOTO);

  await test('Tanpa pembaca HEIC: pesannya menyebut apa yang perlu dipasang dan jalan lainnya', async () => {
    const none = fakeReader('() => ({ code: "0x88982F50", heif: false, hevc: false })');
    const r = await convertPicture(at('IMG 0001.heic'), { ...none, folder: at('c') });
    assert.deepEqual([r.ok, r.code], [false, 'NO_DECODER']);
    assert.match(r.error, /"HEIF Image Extensions" dan "HEVC Video Extensions" dari Microsoft Store, atau kirim ulang fotonya dari ponsel sebagai JPG/);
    closePictures();
    const half = fakeReader('() => ({ code: "0xC00D5212", heif: true, hevc: true })');
    const s = await convertPicture(at('diganti nama.jpg'), { ...half, folder: at('c') });
    assert.match(s.error, /Pasang "HEVC Video Extensions" dari/);
    closePictures();
    const damaged = fakeReader('() => ({ code: "0xC00D36BE", heif: true, hevc: true })');
    assert.equal((await convertPicture(at('IMG 0001.heic'), { ...damaged, folder: at('c') })).code, 'BROKEN');
    // Disk penuh atau file terkunci bukan berarti fotonya rusak
    for (const [code, why] of [['0x80070070', /penyimpanan penuh/], ['0x80070020', /terkunci/]]) {
      closePictures();
      assert.match((await convertPicture(at('IMG 0001.heic'), { ...fakeReader(`() => ({ code: "${code}", heif: true, hevc: true })`), folder: at('c') })).error, why);
    }
  });

  await test('PowerShell diblokir, foto terlalu besar, dan dibatalkan', async () => {
    const logged = [];
    setReportSink((_source, text) => logged.push(text));
    try {
      const blocked = await convertPicture(at('IMG 0001.heic'), { ...fakeReader('() => process.exit(1)'), folder: at('d') });
      assert.deepEqual([blocked.ok, blocked.code], [false, 'NO_READER']);
    } finally {
      setReportSink(null);
    }
    // Tanpa sebabnya, log hanya mengulang kalimat di layar dan komputer yang memblokirnya tidak bisa dibantu.
    assert.match(logged.join('\n'), /PowerShell berhenti, kode 1/);
    assert.doesNotMatch(logged.join('\n'), /IMG 0001/);
    const large = await convertPicture(at('IMG 0001.heic'), { ...fakeReader('() => ({ large: true, width: 30000, height: 30000 })'), folder: at('d') });
    assert.match(large.error, /terlalu besar/);
    closePictures();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const r = await convertPicture(at('IMG 0001.heic'), { ...fakeReader('() => null'), folder: at('d'), signal: controller.signal });
    assert.deepEqual([r.ok, r.cancelled], [false, true]);
  });

  await test('Beberapa foto memakai satu PowerShell; lokasi file dikirim sebagai data, bukan bagian perintah', async () => {
    const reader = fakeReader('(job) => { require("fs").writeFileSync(job.to + ".jpg", job.from); return { path: job.to + ".jpg", width: 3, height: 4 }; }');
    fs.writeFileSync(at("a'; exit #é.heic"), PHOTO);
    const made = await Promise.all(["a'; exit #é.heic", 'IMG 0001.heic', 'diganti nama.jpg'].map((name) => convertPicture(at(name), { ...reader, folder: makeTempDir('e') })));
    assert.deepEqual(made.map((r) => r.ok && fs.readFileSync(r.filePath, 'utf8')), [at("a'; exit #é.heic"), at('IMG 0001.heic'), at('diganti nama.jpg')]);
    assert.equal(reader.jobs.length, 1);
    assert.ok(!reader.jobs[0].some((arg) => arg.includes('exit')));
    const [first, again] = [await preparePicture({ filePath: at('IMG 0001.heic') }, null, reader), await preparePicture({ filePath: at('IMG 0001.heic') }, null, reader)];
    assert.equal(first.filePath, again.filePath, 'foto yang sama tidak diubah dua kali');
    fs.writeFileSync(at('IMG 0001.heic'), Buffer.concat([PHOTO, Buffer.alloc(4)]));
    assert.notEqual((await preparePicture({ filePath: at('IMG 0001.heic') }, null, reader)).filePath, first.filePath, 'isi baru diubah lagi');
    const seen = await previewPicture({ filePath: at('IMG 0001.heic') }, null, reader);
    assert.deepEqual([seen.width, seen.height, seen.dataUrl.slice(0, 23)], [3, 4, 'data:image/jpeg;base64,']);
  });

  if (process.platform === 'win32') {
    await test('Skrip Windows: foto bertanda arah ditegakkan tepat sekali, diperkecil, dan batas ukurannya dijaga', async () => {
      // Pembaca JPG selalu ada di Windows, dan arah fotonya melewati jalur yang sama.
      const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 400, 300], false);
      const pixels = pixmap.getPixels();
      for (let i = 0; i < pixels.length; i += 3) {
        const [x, y] = [(i / 3) % 400, Math.floor(i / 3 / 400)];
        pixels.set(x < 100 && y < 100 ? [255, 0, 0] : x >= 300 && y >= 200 ? [0, 0, 255] : [255, 255, 255], i);
      }
      const jpeg = Buffer.from(pixmap.asJPEG(95, false));
      const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifOf(6)]);
      fs.writeFileSync(at('putar é.jpg'), Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, exif.length + 2]), exif, jpeg.subarray(2)]));
      const from = at('putar é.jpg');
      const answers = await runScript([{ from, to: at('tegak') }, { from, to: at('kecil'), maxEdge: 80 }, { from, to: at('besar'), maxPixels: 1000 }, { from: at('hilang.heic'), to: at('hilang') }]);
      assert.deepEqual(answers.map((a) => [a.id, a.width, a.height]), [[1, 300, 400], [2, 300, 400], [3, 300, 400], [4, undefined, undefined]]);
      assert.deepEqual(await pictureAt(answers[0].path), { width: 300, height: 400, corners: ['putih', 'merah', 'putih', 'biru'] });
      assert.deepEqual(await pictureAt(answers[1].path), { width: 60, height: 80, corners: ['putih', 'merah', 'putih', 'biru'] });
      assert.equal(answers[2].large, true);
      assert.match(answers[3].code, /^0x[0-9A-F]{8}$/);
      assert.deepEqual([typeof answers[3].heif, typeof answers[3].hevc], ['boolean', 'boolean']);
    });

    await test('Foto HEIC sungguhan: tegak sekali saja, atau dijelaskan bila Windows-nya belum bisa', async () => {
      const r = await convertPicture(at('IMG 0001.heic'), { folder: at('nyata'), makeTempDir });
      if (r.code === 'NO_DECODER') {
        console.log('         (pembaca HEIC tidak terpasang di komputer ini)');
        return;
      }
      assert.ok(r.ok, r.error);
      assert.deepEqual([path.basename(r.filePath), r.width, r.height], ['IMG 0001.jpg', 300, 400]);
      assert.deepEqual((await pictureAt(r.filePath)).corners, ['putih', 'merah', 'putih', 'biru']);
      // Lokasi yang lebih panjang dari 260 huruf, asalnya maupun tujuannya
      const deep = path.join(root, 'folder panjang é '.repeat(8).trim(), 'lagi '.repeat(25).trim());
      fs.mkdirSync(deep, { recursive: true });
      fs.copyFileSync(at('IMG 0001.heic'), path.join(deep, 'foto.heic'));
      const far = await convertPicture(path.join(deep, 'foto.heic'), { folder: path.join(deep, 'hasil'), makeTempDir });
      assert.deepEqual([far.ok, far.filePath, far.width], [true, path.join(deep, 'hasil', 'foto.jpg'), 300], far.error);
      fs.writeFileSync(at('rusak.heic'), BROKEN);
      const bad = await convertPicture(at('rusak.heic'), { folder: at('nyata'), makeTempDir });
      assert.deepEqual([bad.ok, bad.code], [false, 'BROKEN']);
    });
  }

  await new Promise((done) => setTimeout(done, 200));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  console.log(`\n${passed} pengujian pengubah gambar lolos.`);
})();

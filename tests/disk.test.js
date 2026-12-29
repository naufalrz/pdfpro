// Mengumpulkan PDF dari folder, dan memeriksa file di tempat yang lambat atau mati, tanpa menahan aplikasi.
// Server yang mati ditiru; tidak ada yang ditanyakan ke jaringan.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDiskCheck, QUICK_MS } = require('../src/main/disk-check');
const { findPdfs } = require('../src/main/folder-scan');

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
  }
}
const gone = (code = 'ENOENT') => Object.assign(new Error(code), { code });
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FILE = { size: 7, mtimeMs: 5, isDirectory: () => false };

/** Pencarian PDF sampai versi 1.x, apa adanya. Gabungkan File bergantung pada urutannya. */
function collectBefore(inputPaths) {
  const results = [];
  const seen = new Set();
  const add = (filePath) => {
    const key = path.resolve(filePath).toLowerCase();
    if (!filePath.toLowerCase().endsWith('.pdf') || seen.has(key)) return;
    seen.add(key);
    results.push(path.resolve(filePath));
  };
  const walk = (target, depth) => {
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      return;
    }
    if (stat.isFile()) add(target);
    if (!stat.isDirectory() || depth > 12) return;
    let entries = [];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return; // folder tanpa izin baca
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'id', { numeric: true }))) {
      if (entry.isDirectory()) walk(path.join(target, entry.name), depth + 1);
      else if (entry.isFile()) add(path.join(target, entry.name));
    }
  };
  (inputPaths || []).filter(Boolean).forEach((p) => walk(p, 0));
  return results;
}

(async () => {
  process.exitCode = 1; // Node keluar diam-diam bila ada janji yang tidak pernah selesai; itu juga kegagalan
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-folder-'));
  const put = (...parts) => {
    const full = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'x');
    return full;
  };
  const { check } = createDiskCheck();
  const find = (places, options = {}) => findPdfs(places, { check, ...options });
  const names = (files) => files.map((f) => path.relative(root, f));

  console.log('Menguji pencarian PDF di folder dan pemeriksaan disk...');

  // ---- Isi folder ----
  const buku = path.join(root, 'buku');
  for (const name of ['Bab 10.pdf', 'Bab 2.pdf', 'bab 2.PDF.txt', 'Bab 1/isi.pdf', 'Bab 1/2.pdf', 'Bab 1/10.pdf', 'Bab 2/a.pdf', 'Bab 3.pdf', 'Émile.pdf', 'emas.PDF', 'Zebra/satu/dua/tiga.pdf', '_awal.pdf', '(1).pdf', '1.pdf', '01.pdf', 'lampiran-a.pdf', 'lampiran a.pdf', 'gambar.png', 'Bab 2 (salinan).pdf']) put('buku', name);
  let deep = 'dalam';
  for (let i = 1; i <= 15; i++) put('buku', (deep = `${deep}/${i}`), 'x.pdf');

  await test('urutan dan isinya sama persis dengan sebelumnya: angka, aksen, folder di sela file, dan batas kedalaman', async () => {
    const single = path.join(buku, 'Bab 3.pdf');
    for (const places of [[buku], [single, buku], [path.join(buku, 'Zebra'), path.join(root, 'tidak-ada'), buku, single], [path.join(buku, 'gambar.png')], [], undefined, [buku.toUpperCase()], [`${buku}\\`]]) {
      const before = collectBefore(places);
      assert.deepEqual(await find(places), { ok: true, files: before, tooMany: false, away: [] }, JSON.stringify(places));
    }
    const all = names((await find([buku])).files);
    assert.ok(all.indexOf('buku\\Bab 1\\2.pdf') < all.indexOf('buku\\Bab 1\\10.pdf') && all.indexOf('buku\\Bab 1\\10.pdf') < all.indexOf('buku\\Bab 2.pdf'), all.join('\n'));
    assert.equal(all.filter((name) => name.endsWith('x.pdf')).length, 11);
  });

  await test('folder sistem dilewati, dan tautan yang menunjuk ke induknya tidak membuatnya berputar', async () => {
    for (const name of ['a.pdf', 'node_modules/x.pdf', '.git/y.pdf', '$RECYCLE.BIN/z.pdf', 'System Volume Information/w.pdf', 'isi/b.pdf']) put('kerja', name);
    const kerja = path.join(root, 'kerja');
    const links = [path.join(kerja, 'isi', 'putar'), path.join(kerja, 'tautan')];
    fs.symlinkSync(kerja, links[0], 'junction');
    fs.symlinkSync(buku, links[1], 'junction');
    assert.deepEqual(names((await find([kerja])).files), ['kerja\\a.pdf', 'kerja\\isi\\b.pdf']);
    assert.deepEqual(names((await find([path.join(kerja, 'node_modules')])).files), ['kerja\\node_modules\\x.pdf'], 'yang dipilih sendiri tetap dibuka');
    const through = await find([links[1]]);
    assert.equal(through.files.length, collectBefore([buku]).length, 'tautan yang dipilih sendiri tetap dibuka');
    links.forEach((link) => fs.rmdirSync(link)); // rmSync di akhir tidak bisa menghapus folder yang tautannya berputar
  });

  await test('jumlah file dibatasi: yang pertama menurut urutan yang diambil, dan keadaannya disampaikan', async () => {
    const all = (await find([buku])).files;
    assert.deepEqual(await find([buku], { maxFiles: 5 }), { ok: true, files: all.slice(0, 5), tooMany: true, away: [] });
    assert.equal((await find([buku], { maxFiles: all.length })).tooMany, false, 'tepat di batas bukan kelebihan');
  });

  await test('selama mencari, jumlahnya dikabarkan dan disk tidak pernah dibaca dengan cara yang menahan proses utama', async () => {
    const { readdirSync, statSync } = fs;
    const { now } = performance;
    const refuse = () => {
      throw new Error('membaca disk dengan cara yang menahan proses utama');
    };
    const steps = [];
    let clock = 1000;
    Object.assign(fs, { readdirSync: refuse, statSync: refuse });
    performance.now = () => (clock += 60);
    try {
      await find([buku], { onProgress: (step) => steps.push(step.message) });
    } finally {
      Object.assign(fs, { readdirSync, statSync });
      performance.now = now;
    }
    assert.ok(steps.length > 3, `${steps.length} kabar`);
    assert.match(steps[0], /^\d+ PDF ditemukan\. Sekarang di /);
    const counts = steps.map((text) => Number.parseInt(text, 10));
    assert.deepEqual(counts, [...counts].sort((a, b) => a - b));
  });

  await test('Batal menghentikannya, juga selagi folder jaringan tidak menjawab', async () => {
    const { readdir } = fs.promises;
    const controller = new AbortController();
    let asked = 0;
    fs.promises.readdir = (...args) => {
      asked++;
      if (asked < 3) return readdir(...args);
      setTimeout(() => controller.abort(), 20);
      return new Promise(() => {});
    };
    try {
      assert.deepEqual(await find([buku], { signal: controller.signal }), { ok: false, cancelled: true, error: 'Dibatalkan.' });
      assert.equal((await find([buku], { signal: controller.signal })).cancelled, true);
    } finally {
      fs.promises.readdir = readdir;
    }
    assert.equal(asked, 3);
  });

  await test('tempat yang tidak terjangkau disebut, dan folder lainnya tetap terkumpul', async () => {
    const away = '\\\\mati\\arsip';
    const res = await find([away, buku], { check: async (p) => (p === away ? { ok: false, away: true } : check(p)) });
    assert.deepEqual([res.away, res.files.length], [[away], collectBefore([buku]).length]);
  });

  // ---- Pemeriksaan file ----
  /** Disk tiruan: '\\mati…' tidak menjawab sampai dijawab dari tes, selain itu selalu ada. */
  function fakeDisk({ dead = /^\\\\mati/i } = {}) {
    const asked = [];
    const waiting = [];
    const stat = (target) => {
      asked.push(target);
      return dead.test(target) ? new Promise((resolve, reject) => waiting.push({ target, resolve, reject })) : Promise.resolve(FILE);
    };
    return { asked, waiting, disk: createDiskCheck({ stat }) };
  }

  await test('file di disk ini: ukuran, waktu, folder, dan yang tidak ada', async () => {
    const file = path.join(buku, 'Bab 2.pdf');
    const st = fs.statSync(file);
    assert.deepEqual(await check(file), { ok: true, size: 1, mtimeMs: st.mtimeMs, isDirectory: false });
    assert.equal((await check(buku)).isDirectory, true);
    for (const missing of [path.join(buku, 'hilang.pdf'), '', null, undefined]) {
      const res = await check(missing);
      assert.deepEqual([res.ok, res.away, res.error], [false, undefined, 'File tidak ditemukan.'], String(missing));
    }
  });

  await test('server yang mati ditanya sekali untuk semua filenya, dan tidak menahan file di tempat lain', async () => {
    const { disk, asked } = fakeDisk();
    const items = [...Array.from({ length: 30 }, (_, i) => ({ path: `\\\\mati\\arsip\\${i}.pdf`, size: 9, pinned: i === 3 })), { path: 'C:\\ada.pdf', size: 1 }];
    const started = Date.now();
    const list = await disk.checkAll(items);
    assert.ok(Date.now() - started < QUICK_MS * 3);
    assert.equal(asked.filter((p) => p.startsWith('\\\\')).length, 1);
    assert.deepEqual(list[3], { path: '\\\\mati\\arsip\\3.pdf', size: 9, pinned: true, exists: false, away: true });
    assert.deepEqual(list.at(-1), { path: 'C:\\ada.pdf', size: 7, exists: true, away: false });
    await disk.checkAll(items);
    assert.equal(asked.filter((p) => p.startsWith('\\\\')).length, 1, 'ditanya lagi padahal belum menjawab');
  });

  await test('drive yang tertidur ditunggu bila filenya diminta pengguna, dan sesudah bangun dipercaya lagi', async () => {
    const { disk, asked, waiting } = fakeDisk();
    assert.equal((await disk.check('\\\\mati\\arsip\\a.pdf', 20)).away, true);
    setTimeout(() => waiting[0].resolve(FILE), 60);
    const opening = disk.check('\\\\mati\\arsip\\a.pdf', 3000);
    await later(90);
    assert.deepEqual(asked, ['\\\\mati\\arsip\\', '\\\\mati\\arsip\\a.pdf']);
    waiting[1].resolve(FILE);
    assert.equal((await opening).ok, true);
  });

  await test('drive yang dicabut dan server yang menolak disebut tidak terjangkau, bukan hilang', async () => {
    const answers = { 'e:\\': gone(), 'e:\\a.pdf': gone(), '\\\\kantor\\pribadi\\': gone('EPERM'), 'c:\\': FILE, 'c:\\hilang.pdf': gone() };
    const disk = createDiskCheck({ stat: async (target) => {
      const answer = answers[target.toLowerCase()] ?? FILE;
      if (answer instanceof Error) throw answer;
      return answer;
    } });
    assert.equal((await disk.check('E:\\a.pdf')).away, true);
    assert.deepEqual(await disk.check('C:\\hilang.pdf'), { ok: false, error: 'File tidak ditemukan.' });
    assert.equal((await disk.check('\\\\kantor\\pribadi\\bagian\\a.pdf')).ok, true, 'induknya terlarang, filenya boleh');
  });

  await test('server yang mendadak diam di tengah jalan tidak ditanya beramai-ramai', async () => {
    let dead = false;
    let asked = 0;
    const disk = createDiskCheck({ stat: () => (asked++, dead ? new Promise(() => {}) : Promise.resolve(FILE)) });
    assert.equal((await disk.check('\\\\kantor\\a\\1.pdf')).ok, true);
    dead = true;
    assert.equal((await disk.check('\\\\kantor\\a\\2.pdf', 30)).away, true);
    const before = asked;
    const rest = await Promise.all(Array.from({ length: 10 }, (_, i) => disk.check(`\\\\kantor\\a\\${i}.pdf`, 30)));
    assert.deepEqual([rest.every((r) => r.away), asked - before], [true, 0]);
  });

  await test('satu file yang macet tidak membuat file lain di drive yang sama disebut tidak terjangkau', async () => {
    const { disk, asked } = fakeDisk({ dead: /tautan/i });
    for (let i = 0; i < 3; i++) assert.equal((await disk.check('C:\\tautan\\a.pdf', 30)).away, true);
    assert.equal((await disk.check('C:\\dokumen\\surat.pdf', 30)).ok, true);
    assert.equal(asked.filter((p) => /tautan/.test(p)).length, 1, 'yang belum menjawab tidak ditanya lagi: setiap pertanyaan menahan satu utas');
  });

  await test('jawaban yang tiba selagi aplikasinya sibuk tetap dipakai, walau batas waktunya sudah lewat', async () => {
    const busy = () => {
      for (const end = Date.now() + 200; Date.now() < end; );
    };
    const stat = () => {
      setImmediate(busy);
      return new Promise((resolve) => crypto.pbkdf2('uji', 'garam', 40000, 32, 'sha256', () => resolve(FILE))); // seperti disk: dikerjakan utas lain
    };
    assert.equal((await createDiskCheck({ stat }).check('C:\\surat.pdf', 100)).ok, true);
  });

  await test('banyak server yang mati tidak menghabiskan utas baca-tulis: paling banyak dua yang ditunggu', async () => {
    const { disk, asked, waiting } = fakeDisk();
    const all = Promise.all([1, 2, 3, 4, 5].map((n) => disk.check(`\\\\mati${n}\\arsip\\a.pdf`, 60)));
    assert.equal((await disk.check('D:\\ada.pdf', 60)).ok, true);
    assert.ok((await all).every((r) => r.away));
    assert.equal(asked.filter((p) => p.startsWith('\\\\')).length, 2);
    waiting[0].reject(gone());
    await later(10);
    assert.equal(asked.filter((p) => p.startsWith('\\\\')).length, 3, 'giliran berikutnya setelah satu menjawab');
  });

  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n${passed}/${total} pengujian folder dan disk lolos.`);
  process.exit(passed === total ? 0 : 1); // janji tiruan yang tidak pernah dijawab tidak perlu ditunggu
})();

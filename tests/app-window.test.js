// Ukuran jendela di berbagai layar, dan pengaturan yang rusak atau berasal dari versi lain.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { windowBounds } = require('../src/main/window-bounds');
const { createSettingsStore } = require('../src/main/settings-store');
const { scalesFor, scaleFor, themeOf, backgroundOf } = require('../src/main/appearance');

let passed = 0;
let total = 0;
function test(name, fn) {
  total++;
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

const area = (width, height, x = 0, y = 0) => ({ x, y, width, height });
const FULL_HD = area(1920, 1032);
const LAPTOP = area(1366, 720);
const LAPTOP_125 = area(1093, 566);

test('layar besar: jendela pertama memakai ukuran biasa dan tidak dimaksimalkan', () => {
  assert.deepEqual(windowBounds(null, [FULL_HD]), { width: 1320, height: 860, minWidth: 960, minHeight: 660, maximized: false });
});

test('layar kecil: jendela pertama memenuhi layar, dan batas terkecilnya tidak melebihi layar', () => {
  assert.deepEqual(windowBounds(null, [LAPTOP]), { width: 1320, height: 720, minWidth: 960, minHeight: 660, maximized: true });
  assert.deepEqual(windowBounds(null, [LAPTOP_125]), { width: 1093, height: 566, minWidth: 960, minHeight: 566, maximized: true });
});

test('ukuran dan letak terakhir dipakai lagi, juga jendela yang menempel di tepi layar', () => {
  const free = { x: 200, y: 90, width: 1200, height: 800, maximized: false };
  assert.deepEqual(windowBounds(free, [FULL_HD]), { ...free, minWidth: 960, minHeight: 660 });
  const snapped = { x: -7, y: 0, width: 974, height: 1039, maximized: false };
  assert.deepEqual(windowBounds(snapped, [FULL_HD]), { ...snapped, minWidth: 960, minHeight: 660 });
  assert.equal(windowBounds({ ...free, maximized: true }, [FULL_HD]).maximized, true);
});

test('jendela dari layar besar dikecilkan dan digeser sampai seluruhnya terlihat di layar kecil', () => {
  const got = windowBounds({ x: 500, y: 150, width: 1320, height: 860, maximized: false }, [LAPTOP]);
  assert.ok(got.x >= -8 && got.y >= -8, JSON.stringify(got));
  assert.ok(got.x + got.width <= LAPTOP.width + 8 && got.y + got.height <= LAPTOP.height + 8, JSON.stringify(got));
});

test('jendela di layar kedua tetap di sana; bila layar itu dicabut, kembali ke layar utama', () => {
  const second = area(1920, 1032, 1920, 0);
  const saved = { x: 2100, y: 100, width: 1200, height: 800, maximized: false };
  assert.equal(windowBounds(saved, [FULL_HD, second]).x, 2100);
  const alone = windowBounds(saved, [FULL_HD]);
  assert.equal(alone.x, undefined);
  assert.equal(alone.width, 1200);
});

test('catatan ukuran yang rusak diabaikan', () => {
  for (const bad of [undefined, {}, { width: 'lebar', height: 800, x: 0, y: 0 }, { width: NaN, height: 5, x: 1, y: 1 }, 'x', []]) assert.equal(windowBounds(bad, [FULL_HD]).width, 1320);
  assert.equal(windowBounds({ x: 10, y: 10, width: 30, height: 20 }, [FULL_HD]).width, 960);
});

test('ukuran tampilan: hanya yang menyisakan jendela yang bisa dipakai di layar itu', () => {
  assert.deepEqual(scalesFor(FULL_HD), [1, 1.15, 1.3, 1.5]);
  assert.deepEqual(scalesFor(LAPTOP), [1, 1.15, 1.3, 1.5]);
  assert.deepEqual(scalesFor(LAPTOP_125), [1, 1.15, 1.3]);
  assert.deepEqual(scalesFor(area(800, 440)), [1], '100% selalu ada, sekecil apa pun layarnya');
  assert.equal(scaleFor(1.5, FULL_HD), 1.5);
  assert.equal(scaleFor(1.5, LAPTOP_125), 1.3, 'yang terbesar yang masih muat');
});

test('ukuran tampilan dan tema yang rusak kembali ke bawaan', () => {
  for (const bad of [undefined, null, 'besar', NaN, 0, -2, {}]) assert.equal(scaleFor(bad, FULL_HD), 1, String(bad));
  assert.equal(scaleFor(9, FULL_HD), 1.5);
  assert.equal(scaleFor(1.2, FULL_HD), 1.15);
  assert.deepEqual(['light', 'dark', 'system', undefined, 'merah', 5].map(themeOf), ['light', 'dark', 'system', 'system', 'system', 'system']);
});

test('latar jendela sebelum halamannya tampil sewarna dengan temanya', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
  const [light, dark] = css.match(/--bg-app: #[0-9a-f]{6}/g).map((line) => line.slice(-7));
  assert.deepEqual([backgroundOf(false), backgroundOf(true)], [light, dark]);
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-window-test-'));
try {
  const file = path.join(dir, 'settings.json');
  const open = (content) => {
    fs.writeFileSync(file, content);
    return createSettingsStore(file);
  };

  test('file pengaturan yang rusak, kosong, atau salah isi tidak menggagalkan aplikasi', () => {
    for (const content of ['', '{"recent": [', 'null', '[]', '"teks"']) {
      const store = open(content);
      assert.deepEqual(store.get().recent, [], content);
      assert.deepEqual(store.get().openTabs, [], content);
      assert.equal(store.get().reopenTabs, true, content);
    }
    const store = open('{"recent": [null, 5, {"path": 7}, {"path": "C:/a.pdf"}], "openTabs": [{"page": 2}, {"path": "C:/b.pdf", "page": 3}], "reopenTabs": false}');
    assert.deepEqual(store.listRecent().map((r) => r.path), ['C:/a.pdf']);
    assert.deepEqual(store.get().openTabs, [{ path: 'C:/b.pdf', page: 3 }]);
    assert.equal(store.get().reopenTabs, false);
  });

  test('pengaturan sampai di disk dulu, baru menggantikan file lama', () => {
    const store = open('{"authorName": "Lama"}');
    const { fsyncSync, renameSync } = fs;
    const steps = [];
    fs.fsyncSync = (fd) => (steps.push('disk'), fsyncSync(fd));
    fs.renameSync = (from, to) => (steps.push('ganti'), renameSync(from, to));
    try {
      store.set({ authorName: 'Baru' });
      store.flush();
    } finally {
      Object.assign(fs, { fsyncSync, renameSync });
    }
    assert.deepEqual(steps, ['disk', 'ganti']);
    assert.equal(createSettingsStore(file).get().authorName, 'Baru');
    assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('proses utama hanya membaca bagian package.json yang ikut terbawa ke dalam paket aplikasi', () => {
  // electron-builder membuang build, scripts, dan devDependencies dari package.json di dalam app.asar. Bila proses utama membacanya,
  // aplikasi yang terpasang gagal sebelum jendelanya muncul, walau semua uji lain lolos.
  const main = path.join(__dirname, '..', 'src', 'main');
  for (const name of fs.readdirSync(main).filter((n) => n.endsWith('.js'))) {
    const code = fs.readFileSync(path.join(main, name), 'utf8');
    assert.doesNotMatch(code, /package\.json['"]\)\s*\.\s*(build|scripts|devDependencies)\b/, name);
  }
  const pkg = require('../package.json');
  assert.match(String(pkg.repository?.url || ''), /^(git\+)?https:\/\/github\.com\/[^/]+\/[^/]+?(\.git)?$/, 'alamat kode sumber untuk dialog Tentang');
});

console.log(`\n${passed}/${total} pengujian jendela dan pengaturan lolos.`);

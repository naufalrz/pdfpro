// Pengujian pemindaian tanpa scanner sungguhan: skrip aslinya dijalankan, hanya objek WIA milik Windows yang ditiru.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const { scanPages } = require('../src/main/scan-service');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-pindai-'));
let passed = 0;
let runs = 0;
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

/**
 * Scanner tiruan. `plan`: apa yang terjadi di setiap permintaan halaman, mis. ['warna', 'hitam', '80210003'];
 * `feeder`: kertas diambil dari pengumpan; `choose`: kode kesalahan saat memilih scanner.
 */
function fakeScanner(plan, { feeder = false, choose = '' } = {}) {
  const script = path.join(root, `tiruan-${++runs}.ps1`);
  fs.writeFileSync(
    script,
    `param([string]$OutDir)
$script:Rencana = [System.Collections.Queue]::new(@(${plan.map((p) => `'${p}'`).join(',')}))
function Gagal([string]$kode) { throw [System.Runtime.InteropServices.COMException]::new('tiruan', [Convert]::ToInt32($kode, 16)) }
function New-Object {
  param([string]$ComObject)
  if ($ComObject -ne 'WIA.CommonDialog') { throw "tidak ditiru: $ComObject" }
  $d = [pscustomobject]@{}
  $d | Add-Member ScriptMethod ShowSelectDevice { param($jenis, $selalu, $batal)
    if ('${choose}') { Gagal '${choose}' }
    [pscustomobject]@{ Properties = @([pscustomobject]@{ PropertyID = 3088; Value = ${feeder ? 1 : 2} }) }
  }
  $d | Add-Member ScriptMethod ShowSelectItems { param($alat, $maksud, $mutu, $satu, $umum, $batal)
    $l = [pscustomobject]@{ Count = 1 }
    $l | Add-Member ScriptMethod Item { param($n) 'butir' }
    $l
  }
  $d | Add-Member ScriptMethod ShowTransfer { param($butir, $format, $batal)
    if ($script:Rencana.Count -eq 0) { Gagal '80210003' }
    $langkah = $script:Rencana.Dequeue()
    if ($langkah -match '^80') { Gagal $langkah }
    $g = [pscustomobject]@{ HorizontalResolution = 200.0; VerticalResolution = 200.0; Isi = $langkah }
    $g | Add-Member ScriptMethod SaveFile { param($ke)
      $hitam = $this.Isi -eq 'hitam'
      $jenis = if ($hitam) { [System.Drawing.Imaging.PixelFormat]::Format1bppIndexed } else { [System.Drawing.Imaging.PixelFormat]::Format24bppRgb }
      $b = [System.Drawing.Bitmap]::new(1654, 2339, $jenis)
      if (-not $hitam) { $k = [System.Drawing.Graphics]::FromImage($b); $k.Clear([System.Drawing.Color]::Bisque); $k.Dispose() }
      $b.Save($ke, [System.Drawing.Imaging.ImageFormat]::Bmp)
      $b.Dispose()
    }
    $g
  }
  $d
}
. '${path.resolve(__dirname, '..', 'src', 'main', 'scan-acquire.ps1')}' -OutDir $OutDir
`
  );
  return script;
}
const scan = (plan, options = {}, context = {}) => {
  const messages = [];
  const made = [];
  const makeTempDir = (name) => {
    const dir = fs.mkdtempSync(path.join(root, `${name} `));
    made.push(dir);
    return dir;
  };
  return scanPages({}, (p) => messages.push(p.message), { makeTempDir, script: fakeScanner(plan, options), ...context }).then((r) => ({ ...r, messages, folder: made[0] }));
};

(async () => {
  if (process.platform !== 'win32') return;
  const mupdf = await core.getMuPDF();
  console.log('Menguji pemindaian...');

  await test('Pengumpan kertas: semua lembar diambil sampai habis, hitam-putih tetap PNG, ukuran kertasnya terbaca', async () => {
    const r = await scan(['warna', 'hitam', 'warna'], { feeder: true });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.files.map((f) => path.basename(f)), ['Halaman 1.jpg', 'Halaman 2.png', 'Halaman 3.jpg']);
    assert.equal(r.warnings, undefined);
    assert.deepEqual(r.messages.slice(1), ['1 halaman dipindai', '2 halaman dipindai', '3 halaman dipindai']);
    for (const file of r.files) {
      const image = new mupdf.Image(fs.readFileSync(file));
      const inches = [image.getWidth() / image.getXResolution(), image.getHeight() / image.getYResolution()];
      assert.ok(Math.abs(inches[0] - 8.27) < 0.02 && Math.abs(inches[1] - 11.69) < 0.02, `${path.basename(file)}: ${inches}`);
    }
    assert.deepEqual(fs.readdirSync(r.folder).sort(), ['Halaman 1.jpg', 'Halaman 2.png', 'Halaman 3.jpg'], 'gambar mentah tidak tertinggal');
  });

  await test('Kaca scanner: satu halaman saja', async () => {
    const r = await scan(['warna', 'warna']);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.files.length, 1);
  });

  await test('Scanner yang masih sibuk ditunggu', async () => {
    const r = await scan(['80210006', 'warna', '80210007', 'warna'], { feeder: true });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.files.length, 2);
  });

  await test('Macet di tengah: halaman yang sudah jadi tidak hilang, dan sebabnya dijelaskan', async () => {
    const r = await scan(['warna', 'warna', '80210002'], { feeder: true });
    assert.deepEqual([r.ok, r.files.length], [true, 2]);
    assert.match(r.warnings[0], /berhenti setelah 2 halaman\. Kertas macet/);
  });

  await test('Tanpa scanner, pengumpan kosong, kesalahan lain, dan dibatalkan dari jendela Windows', async () => {
    const none = await scan([], { choose: '80210015' });
    assert.deepEqual([none.ok, none.code], [false, 'NO_SCANNER']);
    assert.match(none.error, /tidak menemukan scanner/);
    assert.match((await scan([], { feeder: true })).error, /Tidak ada kertas/);
    assert.match((await scan(['80211234'])).error, /0x80211234/);
    const closed = await scan([], { choose: '80210064' });
    assert.deepEqual([closed.ok, closed.cancelled], [false, true]);
  });

  await test('Dibatalkan dari aplikasi: prosesnya dihentikan', async () => {
    const controller = new AbortController();
    const started = performance.now();
    const waiting = scan(Array.from({ length: 12 }, () => '80210006'), { feeder: true }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 1500);
    const r = await waiting;
    assert.deepEqual([r.ok, r.cancelled], [false, true]);
    assert.ok(performance.now() - started < 6000);
  });

  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n${passed} pengujian pemindaian lolos.`);
})();

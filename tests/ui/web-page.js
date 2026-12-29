// ============================================================================
// Halaman web menjadi PDF, diuji dengan server di komputer ini sendiri. Tidak ada permintaan ke internet.
// Jalankan: npx electron tests/ui/web-page.js
// ============================================================================
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, nativeTheme } = require('electron');
const core = require('../../src/main/pdf-core');
const { setReportSink } = require('../../src/main/error-report');
const pages = require('../../src/main/pdf-pages-engine');
const { captureWebPage, addressesOf } = require('../../src/main/web-capture');

const WORK = 'pdfpro-uji-web-';
function tidy(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // masih dipakai Chromium; dibersihkan saat uji berikutnya
  }
}
for (const name of fs.readdirSync(os.tmpdir())) if (name.startsWith(WORK)) tidy(path.join(os.tmpdir(), name));
const work = fs.mkdtempSync(path.join(os.tmpdir(), WORK));
app.setPath('userData', path.join(work, 'data'));
app.on('window-all-closed', () => {});

const paragraphs = (n) => '<p>Kebun ini berada di Riau dan produksinya naik untuk tahun ini dengan mutu yang lebih baik dari tahun lalu.</p>'.repeat(n);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
const asked = [];
const SITE = {
  '/berita': () => `<title>Harga: TBS/Pekan Ini?</title><h1>Judul Berita</h1>${paragraphs(60)}<a href="/lain">Tautan</a>`,
  '/malas': () => `<title>Malas</title>${paragraphs(120)}<img loading="lazy" src="/gambar.png?malas" width="90" height="90"><div id="x" style="height:90px"></div>
    <script>new IntersectionObserver((seen) => { if (seen[0].isIntersecting) x.textContent = 'DIMUAT BELAKANGAN'; }).observe(x)</script>`,
  '/melayang': () => `<title>Melayang</title><header style="position:fixed;top:0;left:0;right:0;height:50px">KEPALA SITUS</header><div style="height:60px"></div>${paragraphs(120)}
    <div style="position:fixed;bottom:0;left:0;right:0">SETUJUI COOKIE</div>`,
  '/usil': () => `<title>Usil</title><p>Isi utama</p><script>alert('halo'); confirm('yakin?'); window.open('/berita'); document.cookie = 'lacak=1';
    navigator.geolocation.getCurrentPosition(() => document.body.append('LOKASI BOCOR')); setTimeout(() => { location.href = 'file:///C:/Windows/win.ini'; }, 50); document.body.append(navigator.userAgent)</script>`,
  '/rupa': () => '<title>Rupa</title><style>@media print{.layar{display:none}}@media screen{.kertas{display:none}}@media(max-width:900px){.lebar{display:none}}</style><p class="layar">RUPA LAYAR <b class="lebar">SUSUNAN LEBAR</b></p><p class="kertas">RUPA CETAK</p>',
  '/tema': () => '<title>Tema</title><p id="x"></p><script>x.textContent = matchMedia("(prefers-color-scheme: dark)").matches ? "SITUS GELAP" : "SITUS TERANG"</script>',
  '/tajam': () => '<title>Tajam</title><p>Isi utama</p><img srcset="/gambar.png?kecil 1x, /gambar.png?sedang 1.5x, /gambar.png?besar 2x" width="90" height="90">',
  '/pindah': () => '<title>Pindah</title><script>location.replace("/berita")</script>',
  '/menggantung': () => '<title>Menggantung</title><p>Isi utama</p><img src="/diam">',
};

function serve(request, response) {
  const route = request.url.split('?')[0];
  asked.push({ url: request.url, cookie: request.headers.cookie || '' });
  const reply = (status, type, body) => {
    response.writeHead(status, { 'content-type': type });
    response.end(body);
  };
  if (route === '/diam') return; // tidak pernah dijawab
  if (SITE[route]) reply(200, 'text/html; charset=utf-8', `<!doctype html>${SITE[route]()}`);
  else if (route === '/gambar.png') reply(200, 'image/png', PNG);
  else if (route === '/dokumen.pdf') reply(200, 'application/pdf', documentPdf);
  else if (route === '/arsip.zip') reply(200, 'application/zip', 'PK');
  else if (route === '/masuk') reply(401, 'text/html', 'perlu login');
  else reply(404, 'text/html', 'tidak ada');
}

let documentPdf = null;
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

app.whenReady().then(async () => {
  const mupdf = await core.getMuPDF();
  const blank = await pages.createBlankPdf({ size: 'A4', pageCount: 3, outputPath: path.join(work, 'kosong.pdf') });
  documentPdf = fs.readFileSync(blank.outputPath);
  const server = http.createServer(serve);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = `127.0.0.1:${server.address().port}`;

  let shown = 0;
  app.on('browser-window-created', (_event, win) => win.on('show', () => shown++));
  const capture = (payload, context = {}) =>
    captureWebPage(payload, () => {}, { BrowserWindow, makeTempDir: (name) => fs.mkdtempSync(path.join(work, `${name}-`)), callJob: (api, request) => pages[api](request), ...context });
  const ok = (result) => {
    assert.equal(result.ok, true, result.error);
    return result;
  };
  const textOf = (file) => {
    const doc = core.openPdfBytes(mupdf, fs.readFileSync(file));
    const out = Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).toStructuredText().asText());
    const [, , width, height] = doc.loadPage(0).getBounds();
    doc.destroy();
    return { pages: out, all: out.join('\n'), size: [width, height] };
  };

  /** Chromium membulatkan ukuran kertas ke titik penuh berikutnya. */
  const sized = (size, [width, height]) => assert.ok(Math.abs(size[0] - width) < 1 && Math.abs(size[1] - height) < 1, `ukurannya ${size.join(' × ')}`);

  console.log('\nHalaman web menjadi PDF...\n');

  await test('Alamat dilengkapi, dan yang bukan alamat web ditolak sebelum dibuka', () => {
    assert.deepEqual(addressesOf(' www.contoh.co.id/a b'.replace(' b', '')), ['https://www.contoh.co.id/a', 'http://www.contoh.co.id/a']);
    assert.deepEqual(addressesOf('localhost:8080/x'), ['https://localhost:8080/x', 'http://localhost:8080/x']);
    assert.deepEqual(addressesOf('"http://contoh.id/?a=1"'), ['http://contoh.id/?a=1']);
    for (const bad of ['', 'file:///C:/Windows/win.ini', 'javascript:alert(1)', 'data:text/html,x', 'dua kata', 'http://']) assert.throws(() => addressesOf(bad), { code: 'INVALID_ADDRESS' }, bad);
  });

  await test('Halaman menjadi PDF: nama dari judulnya, alamat dan nomor di kaki, kertas sesuai pilihan', async () => {
    const r = ok(await capture({ url: host + '/berita' })); // tanpa http: https dicoba dulu, lalu http
    assert.equal(path.basename(r.filePath), 'Harga_ TBS_Pekan Ini_.pdf');
    const t = textOf(r.filePath);
    assert.equal(t.pages.length, r.pageCount);
    assert.ok(r.pageCount > 1);
    assert.match(t.pages[0], /Judul Berita/);
    assert.match(t.pages.at(-1), new RegExp(`http://${host}/berita[\\s\\S]*Diambil[\\s\\S]*${r.pageCount}/${r.pageCount}`));
    sized(t.size, [595.3, 841.9]);
    const wide = textOf(ok(await capture({ url: `http://${host}/berita`, pageSize: 'A3', landscape: true, footer: false })).filePath);
    sized(wide.size, [1190.6, 841.9]);
    assert.doesNotMatch(wide.all, /Diambil/);
  });

  await test('Isi yang dimuat belakangan ikut; kepala situs tidak berulang dan bilah cookie tidak menutupi', async () => {
    assert.match(textOf(ok(await capture({ url: `http://${host}/malas` })).filePath).all, /DIMUAT BELAKANGAN/);
    assert.ok(asked.some((a) => a.url === '/gambar.png?malas'), 'gambar di bawah tidak pernah diminta');
    const r = ok(await capture({ url: `http://${host}/melayang` }));
    const { pages: list, all } = textOf(r.filePath);
    assert.ok(list.length > 2);
    assert.deepEqual(list.flatMap((text, i) => (text.includes('KEPALA SITUS') ? [i] : [])), [0]);
    assert.doesNotMatch(all, /SETUJUI COOKIE/);
    assert.match(r.warnings.join(' '), /melayang/);
  });

  await test('Rupa cetak atau rupa layar komputer, sesuai pilihan', async () => {
    assert.match(textOf(ok(await capture({ url: `http://${host}/rupa` })).filePath).all, /RUPA CETAK/);
    const screen = textOf(ok(await capture({ url: `http://${host}/rupa`, look: 'screen' })).filePath);
    assert.match(screen.all, /RUPA LAYAR SUSUNAN LEBAR/);
    sized(screen.size, [595.3, 841.9]);
  });

  await test('Situs tetap terang di kertas walaupun aplikasinya bertema gelap', async () => {
    nativeTheme.themeSource = 'dark';
    for (const look of ['print', 'screen']) assert.match(textOf(ok(await capture({ url: `http://${host}/tema`, look })).filePath).all, /SITUS TERANG/, look);
    nativeTheme.themeSource = 'system';
  });

  await test('Gambar diambil versi tajamnya, apa pun layar komputer ini', async () => {
    for (const look of ['print', 'screen']) {
      asked.length = 0;
      ok(await capture({ url: `http://${host}/tajam`, look }));
      assert.deepEqual(asked.filter((a) => a.url.includes('gambar')).map((a) => a.url), ['/gambar.png?besar'], look);
    }
  });

  await test('Halaman usil tidak bisa membuka jendela, kotak pesan, file, atau lokasi, dan cookie-nya tidak tersisa', async () => {
    const before = BrowserWindow.getAllWindows().length;
    const { all } = textOf(ok(await capture({ url: `http://${host}/usil` })).filePath);
    assert.match(all, /Isi utama/);
    assert.doesNotMatch(all, /BOCOR|fonts|Electron/);
    asked.length = 0;
    ok(await capture({ url: `http://${host}/usil` }));
    assert.equal(asked.find((a) => a.url === '/usil').cookie, '');
    assert.equal(fs.existsSync(path.join(app.getPath('userData'), 'Partitions')), false, 'data situsnya tertulis ke disk');
    assert.equal(BrowserWindow.getAllWindows().length, before);
    assert.equal(shown, 0, 'jendelanya sempat tampil di layar');
  });

  await test('Halaman yang berpindah sendiri dan yang tidak pernah selesai dimuat', async () => {
    const moved = ok(await capture({ url: `http://${host}/pindah` }));
    assert.equal(moved.url, `http://${host}/berita`);
    assert.match(textOf(moved.filePath).all, /Judul Berita/);
    const slow = ok(await capture({ url: `http://${host}/menggantung` }, { loadLimit: 1500 }));
    assert.match(textOf(slow.filePath).all, /Isi utama/);
    assert.match(slow.warnings.join(' '), /belum selesai dimuat/);
  });

  await test('Alamat berisi PDF diambil apa adanya; file lain dan kegagalan dijelaskan', async () => {
    const file = ok(await capture({ url: `http://${host}/dokumen.pdf` }));
    assert.equal(file.pageCount, 3);
    assert.equal(path.basename(file.filePath), 'dokumen.pdf');
    assert.deepEqual(fs.readFileSync(file.filePath), documentPdf);
    const why = async (url, context) => (await capture({ url }, context)).error;
    assert.match(await why(`http://${host}/arsip.zip`), /berisi file "arsip\.zip"/);
    assert.match(await why(`http://${host}/tiada`), /tidak ada di situsnya \(kode 404\)/);
    assert.match(await why(`http://${host}/masuk`), /sesudah login/);
    assert.match(await why(`http://${host}/diam`, { loadLimit: 1200 }), /terlalu lama menjawab/);
    const closed = http.createServer();
    await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const { port } = closed.address();
    await new Promise((resolve) => closed.close(resolve));
    const logged = [];
    setReportSink((source, text) => logged.push(`${source}: ${text}`));
    assert.match(await why(`http://127.0.0.1:${port}/surat-rahasia`), /tidak menjawab/);
    setReportSink(null);
    assert.deepEqual(logged, ['web-capture: halaman tidak terbuka: ERR_CONNECTION_REFUSED']); // kodenya, tanpa alamatnya
  });

  await test('Dibatalkan di tengah jalan: jendelanya ditutup', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const r = await capture({ url: `http://${host}/diam` }, { signal: controller.signal });
    assert.deepEqual([r.ok, r.cancelled], [false, true]);
    assert.equal(BrowserWindow.getAllWindows().length, 0);
  });

  server.closeAllConnections();
  server.close();
  console.log(`\n${passed}/${total} uji halaman web lolos.\n`);
  tidy(work);
  app.exit(passed === total ? 0 : 1);
}).catch((err) => {
  console.error(err);
  app.exit(1);
});

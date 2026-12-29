// Uji layar untuk kode QR: dibaca di pembaca (satu halaman, klik kanan, area), dan dipasang lewat alat Watermark serta Proses Banyak File.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start, ROOT } = require('./app');
const { makePdf, textsOf } = require('./files');
const main = (name) => require(path.join(ROOT, 'src', 'main', name));
const stamp = main('pdf-stamp-engine.js');
const session = main('pdf-session-engine.js');
const { decodeCodes } = main('qr-codes.js');
const { readPageCodes } = main('qr-service.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-qr-'));
const at = (...name) => path.join(tmp, ...name);
const q = JSON.stringify;

/** File yang sudah diberi kode-kode ini lebih dulu. */
async function withCodes(filePath, codes) {
  let source = filePath;
  for (const [i, code] of codes.entries()) {
    const outputPath = filePath.replace(/\.pdf$/, `-${i}.pdf`);
    const res = await stamp.applyQrCode({ filePath: source, outputPath, ...code });
    assert.ok(res.ok, res.error);
    source = outputPath;
  }
  return source;
}
/** Isi kode di setiap halaman sebuah hasil. */
async function codesIn(filePath) {
  const { sessionId, pageCount } = await session.sessionOpen({ filePath });
  const context = { callView: (api, request) => session[api](request), callJob: (_api, request) => decodeCodes(request) };
  const pages = [];
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) pages.push((await readPageCodes({ sessionId, pageIndex }, null, context)).codes.map((c) => c.text));
  await session.sessionClose({ sessionId });
  return pages;
}

async function run() {
  const plain = await makePdf(at('polos.pdf'), ['Halaman satu', 'Halaman dua', 'Halaman tiga']);
  // "a" pertama di nama situsnya huruf Sirilik, dan alamatnya memuat pembalik arah tulisan.
  const fake = 'https://b\u0430nk.contoh.id/masuk?a=1';
  const hidden = 'https://contoh.go.id/\u202Efdp.exe';
  const coded = await withCodes(await makePdf(at('surat.pdf'), ['Surat', 'Kosong']), [
    { text: fake, position: 'top-left', pageRange: '1', margin: 25 },
    { text: 'WIFI:T:WPA;S:Kantor;P:rahasia;;', position: 'bottom-right', pageRange: '1' },
  ]);
  const tricky = await withCodes(await makePdf(at('jebakan.pdf'), ['Surat']), [{ text: hidden }]);
  // Nama bank di depan hanyalah nama pengguna; situs yang sebenarnya berada jauh di belakang.
  const disguised = await withCodes(await makePdf(at('menyamar.pdf'), ['Surat']), [{ text: `https://bank.co.id-${'a'.repeat(450)}@jahat.example/masuk` }]);

  const { page, until, menu, step, finish, sleep, answers, asked, opened, clipboard } = await start();
  const toast = (words) => until(`${words}.test(document.getElementById('toast-container').textContent)`, `pesan ${words}`);
  const read = async (file) => {
    await page(`await S.reader.open(${q(file)})`);
    await until(`S.reader.current()?.filePath === ${q(file)} && document.querySelector('#view-reader.active .dv-page.ready')`, 'dokumen di pembaca');
  };
  const dialogShown = () => until(`document.querySelector('.modal.dlg')`, 'dialog');
  const dialogText = () => page(`return document.querySelector('.modal.dlg').innerText`);
  const press = async (text, within) => {
    const find = `[...document.querySelectorAll(${q(`${within} button`)})].find((b) => b.offsetParent && !b.disabled && b.textContent.trim() === ${q(text)})`;
    await until(find, `tombol ${text}`);
    await page(`${find}.click()`);
  };
  /** Seret kotak di halaman pertama, dalam pecahan lebar dan tinggi halamannya. */
  const drag = ([x0, y0], [x1, y1]) =>
    page(`const r = S.reader.current().view.mounted.get(0).overlay.getBoundingClientRect(); const spot = (x, y) => ({ clientX: r.left + r.width * x, clientY: r.top + r.height * y });
      const target = document.elementFromPoint(spot(${x0}, ${y0}).clientX, spot(${x0}, ${y0}).clientY);
      for (const [kind, x, y] of [['pointerdown', ${x0}, ${y0}], ['pointermove', ${(x0 + x1) / 2}, ${(y0 + y1) / 2}], ['pointermove', ${x1}, ${y1}], ['pointerup', ${x1}, ${y1}]]) target.dispatchEvent(new PointerEvent(kind, { ...spot(x, y), bubbles: true, button: kind === 'pointermove' ? -1 : 0, buttons: kind === 'pointerup' ? 0 : 1, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))`);

  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');

  await step('kode di halaman dibaca dari menu: isi, nama situs, dan bentuk ASCII-nya terlihat, tanpa ada yang dibuka sendiri', async () => {
    await read(coded);
    menu('read-qr');
    await dialogShown();
    const text = await dialogText();
    assert.match(text, /2 kode di halaman 1/);
    assert.match(text, /Alamat situs · kiri atas/);
    assert.match(text, /Jaringan Wi-Fi · kanan bawah/);
    assert.ok(text.includes('WIFI:T:WPA;S:Kantor;P:rahasia;;'));
    assert.deepEqual(await page(`return [...document.querySelectorAll('.qc-site bdi')].map((n) => n.textContent)`), ['b\u0430nk.contoh.id', 'xn--bnk-6cd.contoh.id']);
    assert.match(text, /tidak membuktikan surat ini asli/);
    assert.match(text, /Periksa Keaslian/);
    assert.equal(await page(`return document.querySelectorAll('.modal.dlg a, .modal.dlg img, .modal.dlg iframe').length`), 0, 'tidak ada tautan atau gambar yang bisa dimuat sendiri');
    assert.equal(asked.length, 0);
    assert.equal(await page(`return document.activeElement.textContent`), 'Tutup', 'Enter tidak membuka apa pun');
  });

  await step('alamatnya disalin utuh, dan dibuka hanya setelah dikonfirmasi; Wi-Fi tidak punya tombol buka', async () => {
    await page(`document.querySelectorAll('.qc')[0].querySelector('button').click()`);
    await toast('/Isi kode disalin/');
    const [item] = await clipboard.read();
    assert.equal(await (await item.getType('text/plain')).text(), fake);
    assert.deepEqual(await page(`return [...document.querySelectorAll('.qc')].map((n) => [...n.querySelectorAll('button')].map((b) => b.textContent))`), [['Salin', 'Buka Alamat'], ['Salin']]);
    answers.message.push(1);
    await press('Buka Alamat', '.qc');
    await sleep(150);
    assert.equal(asked.length, 1);
    assert.match(asked[0].detail, /^Situs: xn--bnk-6cd\.contoh\.id\n/, 'konfirmasinya menyebut alamat yang sebenarnya');
    assert.deepEqual(opened, [], 'dibatalkan');
    answers.message.push(0);
    await press('Buka Alamat', '.qc');
    await sleep(150);
    assert.deepEqual(opened.splice(0), ['https://xn--bnk-6cd.contoh.id/masuk?a=1']);
    await press('Tutup', '.modal.dlg');
  });

  await step('alamat panjang yang diawali nama situs lain: situs yang sebenarnya disebut di dialog dan di konfirmasinya', async () => {
    await read(disguised);
    menu('read-qr');
    await dialogShown();
    assert.match(await dialogText(), /Situs yang dibuka adalah jahat\.example/);
    asked.length = 0;
    answers.message.push(1);
    await press('Buka Alamat', '.qc');
    await sleep(150);
    assert.match(asked[0].detail, /^Situs: jahat\.example\n/);
    assert.match(asked[0].detail, /…\n\nMasih ada \d+ huruf lagi/, 'alamat yang terpotong diakui terpotong');
    assert.deepEqual(opened, []);
    await press('Tutup', '.modal.dlg');
  });

  await step('dokumen yang ditutup atau dimuat ulang selagi kodenya dicari tidak dianggap kerusakan mesin', async () => {
    await read(tricky);
    const alive = await page(`const tab = S.reader.current(); const search = S.reader.readCodes(); await S.reader.close(tab); await search; return (await window.pdfApi.sessionInfo({ sessionId: tab.sessionId })).ok`);
    assert.equal(alive, false, 'sesi dokumen yang sudah ditutup dibuka lagi');
    await read(coded);
    await page(`S.reader.readCodes(); await S.refreshReaderIfOpen(${q(coded)})`);
    await dialogShown();
    assert.match(await dialogText(), /2 kode di halaman 1/);
    assert.doesNotMatch(await page(`return document.getElementById('toast-container').textContent`), /dimulai ulang/);
    await press('Tutup', '.modal.dlg');
  });

  await step('permintaan baru menggantikan pencarian yang masih berjalan di dokumen lain', async () => {
    await read(disguised);
    await read(coded);
    await page(`const [other, tab] = [${q(disguised)}, ${q(coded)}].map((file) => S.reader.tabs.find((t) => t.filePath === file)); await S.reader.activate(other); S.reader.readCodes(); await S.reader.activate(tab); S.reader.readCodes();`);
    await dialogShown();
    assert.match(await dialogText(), /2 kode di halaman 1/);
    await press('Tutup', '.modal.dlg');
    await sleep(300);
    assert.equal(await page(`return document.querySelectorAll('.modal.dlg').length`), 0, 'hasil pencarian lama tidak menyusul');
  });

  await step('karakter tersembunyi terlihat, dan alamat yang memuatnya tidak bisa dibuka', async () => {
    await read(tricky);
    menu('read-qr');
    await dialogShown();
    assert.deepEqual(await page(`return [...document.querySelectorAll('.qc-hidden')].map((n) => [n.textContent, n.title])`), [['U+202E', 'pengubah arah tulisan']]);
    assert.match(await dialogText(), /membalik arah tulisan/);
    assert.deepEqual(await page(`return [...document.querySelectorAll('.qc button')].map((b) => b.textContent)`), ['Salin']);
    await press('Tutup', '.modal.dlg');
  });

  await step('klik kanan memeriksa halaman yang diklik, dan tanpa temuan pengguna diarahkan menandai area', async () => {
    await read(coded);
    await page(`S.reader.setZoomMode('page'); S.reader.current().view.goTo(1)`);
    await until(`S.reader.current().view.mounted.get(1)?.baseKey`, 'halaman kedua');
    await page(`const r = S.reader.current().view.mounted.get(1).overlay.getBoundingClientRect(); const x = r.left + r.width / 2; const y = Math.min(innerHeight - 60, r.top + r.height / 2);
      document.elementFromPoint(x, y).dispatchEvent(new MouseEvent('contextmenu', { clientX: x, clientY: y, bubbles: true, cancelable: true }))`);
    await press('Baca Kode QR di Halaman Ini', '.pop-menu');
    await dialogShown();
    assert.match(await dialogText(), /Tidak ada kode yang terbaca di halaman 2/);
    await press('Tandai Area', '.modal.dlg');
    assert.equal(await page(`return S.reader.tool`), 'qr');
    await page(`S.reader.current().view.goTo(0)`);
    await until(`S.reader.current().view.mounted.get(0)?.baseKey`, 'halaman pertama');
    await sleep(200);
    await drag([0.6, 0.72], [0.97, 0.98]);
    await dialogShown();
    const text = await dialogText();
    assert.match(text, /Isi kode di halaman 1/);
    assert.match(text, /WIFI:/);
    assert.doesNotMatch(text, /contoh\.id/, 'kode di luar area ikut terbaca');
    assert.equal(await page(`return S.reader.tool`), 'select', 'penunjuknya kembali seperti biasa');
    await press('Tutup', '.modal.dlg');
  });

  await step('tampilan yang diputar: letak disebut menurut yang terlihat, dan area yang ditandai tetap yang dimaksud', async () => {
    await page(`S.reader.rotateView(90)`);
    await until(`S.reader.current().view.mounted.get(0)?.baseKey`, 'halaman yang diputar');
    menu('read-qr');
    await dialogShown();
    const text = await dialogText();
    assert.match(text, /Alamat situs · kanan atas/);
    assert.match(text, /Jaringan Wi-Fi · kiri bawah/);
    await press('Tandai Area', '.modal.dlg');
    await sleep(200);
    await drag([0.02, 0.6], [0.3, 0.97]);
    await dialogShown();
    assert.deepEqual(await page(`return [...document.querySelectorAll('.qc-text')].map((n) => n.textContent)`), ['WIFI:T:WPA;S:Kantor;P:rahasia;;']);
    await press('Tutup', '.modal.dlg');
    await page(`S.reader.rotateView(-90)`);
  });

  await step('dokumen yang melarang penyalinan: isinya terlihat, tetapi tidak bisa disalin', async () => {
    await page(`S.reader.current().info.permissions.copy = false`);
    await clipboard.writeText('sebelumnya');
    menu('read-qr');
    await dialogShown();
    await press('Salin', '.qc');
    await toast('/melarang penyalinan/');
    const [item] = await clipboard.read();
    assert.equal(await (await item.getType('text/plain')).text(), 'sebelumnya');
    await press('Periksa Keaslian', '.modal.dlg');
    await until(`document.querySelector('#view-digisign.active') && S.tools.digisign.tool.mode === 'check'`, 'alat Periksa Keaslian');
  });

  // ---------------------------------------------------------------------------
  // Memasang
  // ---------------------------------------------------------------------------
  const tool = `S.tools.watermark.tool`;
  const fill = (code) => page(`const t = ${tool}; const f = t.qr; const isi = (control, value) => { control.value = value; for (const kind of ['input', 'change']) (control.input || control).dispatchEvent(new Event(kind, { bubbles: true })); }; ${code}`);

  await step('Kode QR dipasang di halaman terakhir, terlihat di pratinjau, dan terbaca di hasilnya', async () => {
    await page(`S.switchView('watermark'); const t = ${tool}; await t.take(${q([plain])}); t.setMode('qr')`);
    await until(`${tool}.state === 'ready' && ${tool}.viewer.mounted.get(0)?.baseKey`, 'dokumen di alat');
    assert.match(await page(`return ${tool}.problem`), /Isi alamat atau teks/);
    await fill(`isi(f.text, 'www.contoh.go.id/cek?no=12')`);
    assert.equal(await page(`return ${tool}.qr.bare.hidden`), false, 'saran memakai https://');
    await fill(`isi(f.text, 'https://contoh.go.id/cek?no=12&hal={n}'); isi(f.caption, 'Pindai untuk memeriksa'); const pages = f.pages.mode; pages.value = 'last'; pages.dispatchEvent(new Event('change', { bubbles: true }))`);
    assert.equal(await page(`return ${tool}.qr.bare.hidden`), true);
    await until(`/Lebarnya \\d+ mm.*paling kecil \\d+ mm/.test(${tool}.qr.about.textContent)`, 'keterangan ukuran');
    assert.match(await page(`return ${tool}.dom.note.innerText`), /1 dari 3 halaman/);
    answers.save.push(at('berkode.pdf'));
    await page(`const t = ${tool}; const show = t.showProgress; window.kemajuan = []; t.showProgress = function (p) { show.call(this, p); window.kemajuan.push([p.message || '', Boolean(this.dom.note.querySelector('button')?.checkVisibility())]); }; t.dom.run.click()`);
    await until(`!${tool}.busy && !${tool}.dom.result.hidden`, 'hasil');
    assert.match(await page(`return ${tool}.dom.result.innerText`), /Terpasang di 1 halaman, dan sudah dicoba dibaca kembali/);
    const seen = await page(`delete ${tool}.showProgress; return window.kemajuan`);
    assert.ok(seen.some(([text, canCancel]) => /^Memasang/.test(text) && canCancel), JSON.stringify(seen));
    assert.ok(seen.some(([text]) => /^Membaca ulang/.test(text)) && !seen.some(([text, canCancel]) => /^Membaca ulang/.test(text) && canCancel), 'filenya sudah tertulis, jadi tidak bisa lagi dibatalkan');
    assert.deepEqual(await codesIn(at('berkode.pdf')), [[], [], ['https://contoh.go.id/cek?no=12&hal=3']]);
    assert.match((await textsOf(at('berkode.pdf')))[2], /Pindai untuk memeriksa/);
  });

  await step('ukuran yang terlalu kecil diperingatkan sebelum disimpan', async () => {
    await fill(`isi(f.isAuto, false); isi(f.size, 8)`);
    await until(`/terlalu kecil/.test(${tool}.previewError)`, 'peringatan di pratinjau');
    assert.equal(await page(`return ${tool}.qr.size.hidden`), false);
  });

  await step('kode yang sudah dipasang ada di daftar Hapus Stempel dan bisa dicabut', async () => {
    await page(`const t = ${tool}; await t.take(${q([at('berkode.pdf')])}); t.setMode('remove')`);
    await until(`${tool}.found?.items.length === 1`, 'daftar stempel');
    assert.match(await page(`return ${tool}.found.list.innerText`), /^Kode QR: https:\/\/contoh\.go\.id/);
    answers.save.push(at('dicabut.pdf'));
    await page(`${tool}.dom.run.click()`);
    await until(`!${tool}.busy && !${tool}.dom.result.hidden && ${tool}.dom.result.innerText.includes('dicabut.pdf')`, 'hasil');
    assert.deepEqual(await codesIn(at('dicabut.pdf')), [[], [], []]);
  });

  await step('dokumen panjang: hasilnya menyebut berapa halaman yang dicoba dibaca kembali, bukan seolah semuanya', async () => {
    const many = await makePdf(at('panjang.pdf'), Array.from({ length: 45 }, (_, i) => `Halaman ${i + 1}`));
    await page(`const t = ${tool}; await t.take(${q([many])}); t.setMode('qr')`);
    await until(`${tool}.state === 'ready' && ${tool}.viewer.mounted.get(0)?.baseKey`, 'dokumen panjang di alat');
    await fill(`isi(f.isAuto, true); isi(f.text, 'https://contoh.go.id/cek?hal={n}'); const pages = f.pages.mode; pages.value = 'all'; pages.dispatchEvent(new Event('change', { bubbles: true }))`);
    answers.save.push(at('panjang-berkode.pdf'));
    await page(`${tool}.dom.run.click()`);
    await until(`!${tool}.busy && !${tool}.dom.result.hidden && ${tool}.dom.result.innerText.includes('panjang-berkode.pdf')`, 'hasil dokumen panjang');
    assert.match(await page(`return ${tool}.dom.result.innerText`), /Terpasang di 45 halaman, dan 40 di antaranya sudah dicoba dibaca kembali/);
  });

  await step('Proses Banyak File memasang kode QR menurut nama setiap file', async () => {
    const batch = `S.tools.batch.tool`;
    fs.mkdirSync(at('massal'));
    await page(`S.switchView('batch'); const t = ${batch}; await t.take(${q([plain, coded])}); t.config.prepare?.(t, ['qr'])`);
    await until(`${batch}.steps.length === 1 && ${batch}.files.items.every((i) => i.state !== 'reading')`, 'langkah dan daftar file');
    assert.match(await page(`return ${batch}.problem`), /Isi alamat atau teks/);
    await page(`const input = ${batch}.steps[0].node.querySelector('input'); input.value = 'Dokumen {nama_file}'; input.dispatchEvent(new Event('input', { bubbles: true }))`);
    answers.open.push(at('massal'));
    await page(`${batch}.form.output.querySelector('[data-key=folder]').click()`);
    await until(`${batch}.form.output.innerText.includes('massal')`, 'folder tujuan');
    await page(`${batch}.dom.run.click()`);
    await until(`!${batch}.busy && !${batch}.dom.result.hidden`, 'hasil', 60000);
    const made = fs.readdirSync(at('massal')).sort();
    assert.equal(made.length, 2, made.join());
    assert.deepEqual((await codesIn(at('massal', made[0])))[0], ['Dokumen polos']);
    assert.deepEqual((await codesIn(at('massal', made[1])))[0], ['Dokumen surat-1'], 'kode lama dari aplikasi ini diganti');
  });

  await sleep(100);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

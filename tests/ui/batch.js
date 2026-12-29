// Uji layar untuk pekerjaan panjang: mengompres sampai ukuran tertentu, proses banyak file dengan hasil langsung per file,
// pembatalan, dan pertanyaan untuk dokumen bertanda tangan digital, serta pengenalan teks yang dilanjutkan.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { start } = require('./app');
const { makePdf, textsOf } = require('./files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-massal-layar-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;
const KB = 1024;

/** Foto dengan bentuk besar sampai halus, jadi ukurannya turun berangsur saat resolusi atau mutunya diturunkan. */
function photo(width, height, seed) {
  const data = Buffer.alloc(width * height * 4, 255);
  const waves = Array.from({ length: 7 }, (_, k) => ({ size: 42 / 1.55 ** k, x: (2 ** k * (3 + (seed % 5))) / width, y: (2 ** k * (4 + k + seed)) / height }));
  for (let y = 0, o = 0; y < height; y++) {
    for (let x = 0; x < width; x++, o += 4) {
      for (let c = 0; c < 3; c++) data[o + c] = 128 + waves.reduce((sum, w, k) => sum + w.size * Math.sin(x * w.x * 6.28 + c + k) * Math.cos(y * w.y * 6.28 + seed), 0);
    }
  }
  return electron.nativeImage.createFromBitmap(data, { width, height }).toJPEG(92);
}

/** Dokumen dengan satu foto selebar halaman di setiap halamannya. */
function makePhotos(name, count) {
  const [width, height] = [1500, 1100];
  return makePdf(at(name), Array.from({ length: count }, (_, i) => [`Foto ${i + 1}`]), (_mupdf, doc) => {
    for (let i = 0; i < count; i++) {
      const image = doc.addRawStream(photo(width, height, i + 1), { Type: 'XObject', Subtype: 'Image', Width: width, Height: height, BitsPerComponent: 8, ColorSpace: 'DeviceRGB', Filter: 'DCTDecode' });
      const page = doc.findPage(i);
      page.get('Resources').put('XObject', { Foto: image });
      page.put('Contents', [page.get('Contents'), doc.addStream('q 500 0 0 367 48 200 cm /Foto Do Q', {})]);
    }
  });
}

/** Dokumen hasil pindai: setiap halaman hanya gambar bertulisan. */
async function makeScan(name, count) {
  const mupdf = await require('../../src/main/pdf-core').getMuPDF();
  const draft = new mupdf.PDFDocument(fs.readFileSync(await makePdf(at('draf.pdf'), Array.from({ length: count }, (_, i) => [`Laporan panen ${i + 1}`, ...Array(14).fill('Hasil kebun naik dibanding tahun lalu karena hujan merata')]))));
  await makePdf(at(name), Array(count).fill([]), (_mupdf, doc) => {
    for (let i = 0; i < count; i++) {
      const page = doc.findPage(i);
      const image = doc.addImage(new mupdf.Image(draft.loadPage(i).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceGray, false).asPNG()));
      page.get('Resources').put('XObject', { Lembar: image });
      page.put('Contents', doc.addStream('q 595 0 0 842 0 0 cm /Lembar Do Q', {}));
    }
  });
  draft.destroy();
  return at(name);
}

async function makeSigned(name) {
  const signing = require('../../src/main/pdf-digital-sign-engine');
  const identity = { certPath: at('uji.p12'), certPassword: 'uji12345' };
  assert.ok((await signing.generateSelfSignedP12({ commonName: 'Penanda Uji', password: identity.certPassword, outputPath: identity.certPath })).ok);
  const res = await signing.signPdfWithCertificate({ filePath: await makePdf(at('polos.pdf'), [['Kontrak']]), ...identity, outputPath: at(name) });
  assert.ok(res.ok, res.error);
  return at(name);
}

async function run() {
  const one = await makePhotos('foto.pdf', 1);
  const heavy = [];
  for (let i = 1; i <= 5; i++) heavy.push(fs.existsSync(at('berat-1.pdf')) ? (fs.copyFileSync(at('berat-1.pdf'), at(`berat-${i}.pdf`)), at(`berat-${i}.pdf`)) : await makePhotos('berat-1.pdf', 4));
  const small = await makePdf(at('surat.pdf'), [['Surat pendek']]);
  const signed = await makeSigned('kontrak.pdf');
  const scan = await makeScan('pindaian.pdf', 24);
  const { win, page, until, step, finish, sleep, answers } = await start();

  const click = async ([x, y]) => {
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
    await sleep(200);
  };
  /** Klik tombol, pilihan, atau baris menu yang tulisannya diawali teks ini. */
  const tap = async (text, within = 'body') => {
    const spot = await page(`const n = [...document.querySelectorAll(${q(within)})].flatMap((w) => [...w.querySelectorAll('button, label')]).find((n) => n.offsetParent && n.textContent.trim().startsWith(${q(text)}));
      if (!n) return null; n.scrollIntoView({ block: 'nearest' }); const r = n.getBoundingClientRect(); return [r.x + r.width / 2, r.y + Math.min(r.height / 2, 14)]`);
    assert.ok(spot, `tidak ada tombol "${text}" di ${within}`);
    await click(spot);
  };
  const result = (view) => page(`const r = document.querySelector('#view-${view} .tl-result'); return r.hidden ? '' : r.innerText`);
  const rows = () => page(`return [...document.querySelectorAll('#view-batch .fl-row')].map((r) => r.querySelector('.fl-good, .fl-bad, .fl-info:not([title])')?.textContent || '')`);
  const dialogText = () => page(`return document.querySelector('.modal')?.innerText || ''`);
  /** Isi pertanyaan yang muncul sesudah sebuah klik; di komputer yang sibuk jendelanya baru terbuka beberapa saat kemudian. */
  const question = async () => {
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    return dialogText();
  };
  const setSize = (view, bytes) => page(`const t = S.tools.${view}.tool; const f = t.form.size || t.steps.find((s) => s.action === 'compress').node.children[2]; f.value = ${bytes}; t.changed()`);
  const others = (known) => fs.readdirSync(tmp).filter((n) => !known.includes(n)).sort();
  const held = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('pdfpro-kecil-'));
  const batch = 'S.tools.batch.tool';
  const fill = async (files) => {
    await page(`S.switchView('batch'); ${batch}.hideResult(); ${batch}.files?.clear(); await ${batch}.take(${q(files)})`);
    await until(`${batch}.files.items.length === ${files.length} && ${batch}.files.items.every((i) => i.state === 'ok')`, 'daftar file');
  };
  const done = (what) => until(`!${batch}.busy`, what, 90000);

  await step('Kompres: ukuran tujuan tercapai, dan hasilnya benar-benar muat', async () => {
    await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
    await page(`S.switchView('compress'); await S.tools.compress.tool.open(${q(one)}, { force: true })`);
    await until(`S.tools.compress.tool.state === 'ready'`, 'dokumen');
    await tap('Sampai ukuran tertentu', '#view-compress');
    await tap('200 KB', '#view-compress');
    answers.save.push(at('foto_kecil.pdf'));
    await tap('Kompres', '#view-compress .tl-foot');
    await until(`!S.tools.compress.tool.busy && !document.querySelector('#view-compress .tl-result').hidden`, 'kompresi', 60000);
    const { size } = fs.statSync(at('foto_kecil.pdf'));
    assert.ok(size <= 200 * KB && size > 100 * KB, `${Math.round(size / KB)} KB`);
    assert.match(await result('compress'), /foto_kecil\.pdf[\s\S]*Dari .* menjadi/);
  });

  await step('Kompres: ukuran yang tidak tercapai ditanyakan dulu, dan menolaknya tidak meninggalkan apa pun', async () => {
    const before = held();
    await setSize('compress', 10 * KB);
    for (const [answer, name] of [['Batal', 'batal.pdf'], ['Simpan yang Terkecil', 'terkecil.pdf']]) {
      answers.save.push(at(name));
      page(`await S.tools.compress.run()`).catch(() => {});
      await until(`document.querySelector('.modal')`, 'pertanyaan', 60000);
      assert.match(await dialogText(), /foto\.pdf: Ukuran 10 KB tidak tercapai[\s\S]*Yang terkecil/, 'nama filenya disebut, karena pertanyaannya bisa muncul saat tampilan lain terbuka');
      assert.ok(!fs.existsSync(at(name)), 'belum boleh ada yang disimpan');
      assert.equal(await page(`return document.querySelector('#view-compress .tl-note').innerText.trim()`), 'Menunggu pilihan Anda');
      await tap(answer, '.modal');
      await until(`!S.tools.compress.tool.busy`, 'selesai');
      assert.equal(fs.existsSync(at(name)), answer !== 'Batal');
      assert.deepEqual(held(), before, 'hasil yang ditahan sudah dibersihkan');
    }
    assert.ok(fs.statSync(at('terkecil.pdf')).size < fs.statSync(one).size);
  });

  await step('Proses banyak file: tanda tangan digital ditanyakan dulu, dan filenya bisa dilewati', async () => {
    const known = fs.readdirSync(tmp);
    await fill([one, signed, small]);
    await tap('Tambah Langkah', '#view-batch');
    await tap('Kompres', '.pop-menu');
    await page(`const s = document.querySelector('#view-batch .bt-step select'); s.value = 'target'; s.dispatchEvent(new Event('change', { bubbles: true }))`);
    await tap('200 KB', '#view-batch .bt-step');
    await tap('Proses Semua', '#view-batch .tl-foot');
    assert.match(await question(), /1 dari 3 file bertanda tangan digital[\s\S]*kontrak\.pdf[\s\S]*tidak berlaku lagi/);
    await tap('Batal', '.modal');
    await done('batal');
    assert.deepEqual(others(known), []);
    await tap('Proses Semua', '#view-batch .tl-foot');
    await question();
    await tap('Lewati File Itu', '.modal');
    await done('proses massal');
    const [first, second, third] = await rows();
    assert.match(first, /^Selesai: foto_hasil\.pdf/);
    assert.match(second, /^Dilewati karena bertanda tangan digital/);
    assert.match(third, /surat_hasil\.pdf\. Kompres: sudah di bawah ukuran/);
    assert.match(await result('batch'), /2 file selesai[\s\S]*1 file bertanda tangan digital dilewati/);
    assert.deepEqual(others(known), ['foto_hasil.pdf', 'surat_hasil.pdf']);
    assert.ok(fs.statSync(at('foto_hasil.pdf')).size <= 200 * KB);
    assert.deepEqual(await textsOf(at('surat_hasil.pdf')), ['Surat pendek']);
  });

  await step('Proses banyak file: dokumen bertanda tangan tetap diproses bila pengguna mau, dan aslinya tidak berubah', async () => {
    const original = fs.readFileSync(signed);
    await fill([signed]);
    await tap('Proses Semua', '#view-batch .tl-foot');
    assert.match(await question(), /File ini bertanda tangan digital/);
    await tap('Tetap Proses', '.modal');
    await done('proses massal');
    assert.ok(fs.existsSync(at('kontrak_hasil.pdf')), await result('batch'));
    assert.ok(original.equals(fs.readFileSync(signed)));
    // Hasil selain PDF tidak membawa tanda tangan sama sekali, jadi tidak perlu ditanyakan
    await page(`const f = ${batch}.form.format; f.value = 'txt'; ${batch}.changed()`);
    await tap('Proses Semua', '#view-batch .tl-foot');
    assert.equal(await dialogText(), '');
    await done('ubah ke teks');
    await page(`const f = ${batch}.form.format; f.value = 'pdf'; ${batch}.changed()`);
  });

  await step('Proses banyak file: arsip ZIP lama yang sedang dibuka tidak menghilangkan hasilnya, dan nama barunya disebutkan', async () => {
    fs.writeFileSync(at('arsip.zip'), 'lama');
    await fill([small]);
    await tap('Satu ZIP', '#view-batch');
    answers.save.push(at('arsip.zip'));
    const lock = fs.openSync(at('arsip.zip'), fs.constants.O_RDWR | 0x10000000); // tanpa berbagi, seperti dipakai aplikasi lain
    try {
      await tap('Proses Semua', '#view-batch .tl-foot');
      await done('arsip ZIP');
    } finally {
      fs.closeSync(lock);
    }
    assert.match(await result('batch'), /"arsip\.zip" yang lama tidak bisa diganti[\s\S]*"arsip \(2\)\.zip"/);
    assert.ok(fs.existsSync(at('arsip (2).zip')));
    await tap('Folder asal', '#view-batch');
  });

  await step('Proses banyak file: hasil muncul satu per satu, alat lain tetap jalan, dan membatalkan menyimpan yang sudah selesai', async () => {
    const known = fs.readdirSync(tmp);
    await fill([small, ...heavy]);
    await tap('Proses Semua', '#view-batch .tl-foot');
    await until(`document.querySelector('#view-batch .fl-row .fl-good') && ${batch}.busy`, 'hasil pertama selagi yang lain dikerjakan');
    assert.ok(await page(`return Boolean(document.querySelector('#view-batch .fl-row .fl-out button'))`), 'yang sudah selesai langsung bisa dibuka');
    const other = await page(`return window.pdfApi.createBlankPdf({ outputPath: ${q(at('alat-lain.pdf'))}, pageCount: 1 })`);
    assert.equal(other.ok, true, other.error);
    assert.equal(await page(`return ${batch}.busy`), true, 'alat lain tidak menunggu proses massal selesai');
    await tap('Batalkan', '#view-batch .tl-foot');
    await done('pembatalan');
    assert.match(await result('batch'), /^Dihentikan\. \d dari 6 file sudah selesai/);
    const texts = await rows();
    assert.match(texts[0], /^Selesai: surat_hasil/);
    assert.equal(texts.at(-1), 'Belum diproses');
    const finished = texts.filter((t) => t.startsWith('Selesai')).length;
    assert.equal(others(known).filter((n) => n !== 'alat-lain.pdf').length, finished, others(known).join());
  });

  /** Tombol yang terlihat tetapi tertutup sesuatu di titik tengahnya. */
  const covered = (selector) => page(`return [...document.querySelectorAll(${q(selector)})].filter((n) => n.offsetParent).filter((n) => { const r = n.getBoundingClientRect(); return !n.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }).map((n) => n.textContent)`);
  await step('selagi proses massal berjalan, pemberitahuan dan daftar pekerjaan tidak menutupi tombol di kaki alat', async () => {
    await page(`S.switchView('compress'); await S.tools.compress.tool.open(${q(one)}, { force: true })`);
    await fill([small, ...heavy]);
    await tap('Proses Semua', '#view-batch .tl-foot');
    await until(`document.querySelector('#view-batch .fl-row .fl-good') && ${batch}.busy`, 'hasil pertama');
    const notice = `document.querySelector('#toast-container').replaceChildren(); S.showToast('6 file dikeluarkan dari daftar. File aslinya tidak dihapus.', 'info', { action: ['Urungkan', () => {}] })`;
    for (const width of [1320, 960]) {
      win.setSize(width, 880);
      await until(`Math.abs(innerWidth - ${width}) < 40`, `lebar ${width}`);
      await page(`S.switchView('batch'); ${notice}`);
      await sleep(300);
      assert.deepEqual(await covered('#view-batch .tl-foot button, #view-batch .tl-foot .tl-progress'), [], `kaki Proses Banyak File pada ${width}`);
      for (const result of ['hideResult()', `fail('Contoh hasil.')`]) {
        await page(`S.switchView('compress'); S.tools.compress.tool.${result}; ${notice}`);
        await until(`[...document.querySelectorAll('.job')].some((n) => n.checkVisibility())`, 'daftar pekerjaan');
        await sleep(300);
        assert.deepEqual(await covered('#view-compress .tl-foot button, #view-compress .tl-result button, .job button, .toast button'), [], `kaki Kompres PDF pada ${width}, ${result}`);
      }
    }
    await page(`S.tools.compress.tool.hideResult()`);
    win.setSize(1320, 880);
    assert.equal(await page(`return ${batch}.busy`), true, 'diperiksa selagi masih berjalan');
    await page(`S.switchView('batch'); document.querySelector('#toast-container').replaceChildren()`);
  });

  await step('file yang ditambahkan selagi proses massal berjalan tidak disebut dilewati', async () => {
    assert.equal(await page(`return ${batch}.busy`), true);
    await page(`await ${batch}.take([${q(one)}])`);
    await tap('Batalkan', '#view-batch .tl-foot');
    await done('pembatalan');
    assert.match(await result('batch'), /^Dihentikan\. \d dari 6 file sudah selesai/);
    assert.doesNotMatch(await result('batch'), /dilewati/);
    assert.equal((await rows()).at(-1), '');
  });

  await step('daftar yang dikosongkan selagi proses massal berjalan tetap menyisakan kemajuan dan tombol Batalkan', async () => {
    await fill([small, ...heavy]);
    await tap('Proses Semua', '#view-batch .tl-foot');
    await until(`document.querySelector('#view-batch .fl-row .fl-good') && ${batch}.busy`, 'hasil pertama');
    await page(`document.querySelector('#view-batch [aria-label="Kosongkan daftar"]').click()`);
    assert.equal(await page(`return Boolean(document.querySelector('#view-batch .tl-start')?.offsetParent)`), false, 'belum waktunya memilih file baru');
    await tap('Batalkan', '#view-batch .tl-foot');
    await done('pembatalan');
    assert.match(await result('batch'), /^Dihentikan\. \d dari 6 file sudah selesai/);
    assert.deepEqual(await page(`return [${batch}.state, ['.tl-start', '.tl-result'].every((s) => document.querySelector('#view-batch ' + s).offsetParent)]`), ['empty', true]);
    await page(`document.querySelector('#toast-container').replaceChildren()`);
  });

  await step('Kenali Teks: yang dibatalkan dilanjutkan dari halaman terakhir, dan catatannya dihapus sesudah selesai', async () => {
    const ocr = 'S.tools.ocr.tool';
    const notes = path.join(electron.app.getPath('userData'), 'ocr-progress');
    await page(`S.switchView('ocr'); await ${ocr}.open(${q(scan)}, { force: true })`);
    await until(`${ocr}.state === 'ready' && ${ocr}.kinds`, 'dokumen');
    answers.save.push(at('batal_ocr.pdf'), at('jadi_ocr.pdf'));
    await tap('Kenali Teks', '#view-ocr .tl-foot');
    await until(`${ocr}.recognized`, 'halaman pertama', 60000);
    await tap('Batalkan', '#view-ocr .tl-foot');
    await until(`!${ocr}.busy`, 'pembatalan');
    assert.match(await page(`return document.querySelector('.toast')?.innerText || ''`), /bisa dilanjutkan/);
    assert.ok(!fs.existsSync(at('batal_ocr.pdf')));
    assert.equal(fs.readdirSync(notes).length, 1);
    await tap('Kenali Teks', '#view-ocr .tl-foot');
    await until(`!${ocr}.busy`, 'pengenalan', 90000);
    assert.match(await result('ocr'), /24 halaman dikenali, \d+ di antaranya sudah selesai sebelumnya/);
    assert.deepEqual(fs.readdirSync(notes), []);
    const texts = await textsOf(at('jadi_ocr.pdf'));
    assert.ok(texts.every((t, i) => t.startsWith(`Laporan panen ${i + 1} `)), texts.map((t) => t.slice(0, 18)).join('|'));
  });

  await step('Buat PDF: yang sudah jadi sebelum dibatalkan disebut, dan yang belum selesai dikenali tidak tertinggal setengah jadi', async () => {
    const mupdf = await require('../../src/main/pdf-core').getMuPDF();
    const doc = new mupdf.PDFDocument(fs.readFileSync(scan));
    const pictures = [0, 1, 2, 3, 4].map((i) => at(`lembar ${i + 1}.png`));
    pictures.forEach((file, i) => fs.writeFileSync(file, doc.loadPage(i).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceGray, false).asPNG()));
    doc.destroy();
    const create = 'S.tools.create.tool';
    await page(`S.switchView('create'); await ${create}.take(${q(pictures)})`);
    await until(`${create}.files.items.length === 5 && ${create}.files.items.every((i) => i.state === 'ok')`, 'daftar gambar');
    await tap('PDF terpisah', '#view-create');
    await page(`${create}.form.searchable.value = true; ${create}.changed()`);
    await tap('Buat 5 PDF', '#view-create .tl-foot');
    for (const end = Date.now() + 60000; !fs.existsSync(at('lembar 1.pdf')) && Date.now() < end; ) await sleep(30);
    await tap('Batalkan', '#view-create .tl-foot');
    await until(`!${create}.busy`, 'pembatalan', 20000);
    const made = fs.readdirSync(tmp).filter((name) => /^lembar.*pdf/.test(name));
    assert.ok(made.length >= 1 && made.length < 5, made.join());
    assert.equal((await textsOf(at(made.at(-1))))[0].startsWith(`Laporan panen ${made.length} `), true, 'yang ada sudah lengkap dengan teksnya');
    assert.match(await result('create'), new RegExp(`^Dihentikan\\. ${made.length} dari 5 file sudah menjadi PDF`));
    const lines = await page(`return [...document.querySelectorAll('#view-create .fl-row')].map((r) => r.querySelector('.fl-good, .fl-bad, .fl-info:not([title])')?.textContent || '')`);
    assert.deepEqual(lines.map((line) => line.split(' ')[0]), Array.from({ length: 5 }, (_, i) => (i < made.length ? 'Menjadi' : 'Belum')));
    assert.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith('.pdfpro-')), []);
  });

  await step('Batalkan hilang begitu hasilnya ada, dan bisa dipakai lagi di pekerjaan berikutnya', async () => {
    await page(`S.switchView('compress'); await S.tools.compress.tool.open(${q(one)}, { force: true })`);
    await until(`S.tools.compress.tool.state === 'ready'`, 'dokumen');
    const seen = await page(`
      const t = S.tools.compress.tool;
      const seen = [];
      const look = (when) => { const stop = [...t.dom.note.querySelectorAll('button')].find((b) => b.textContent === 'Batalkan'); seen.push([when, stop.checkVisibility() && !stop.disabled]); return stop; };
      await t.work(async () => {
        const first = t.job('auditSpaceUsage', t.source);
        look('berjalan').click();
        look('diminta berhenti');
        await first;
        look('berhenti');
        const second = t.job('auditSpaceUsage', t.source);
        look('pekerjaan kedua');
        t.showProgress({ current: 1, total: 2, saved: true });
        look('sudah tertulis');
        await second;
        look('selesai, hasilnya sedang dibuka');
        return { ok: true, silent: true };
      }, { keepDirty: true });
      seen.push(['sesudahnya', Boolean(t.dom.note.querySelector('button'))]);
      await t.work(async () => {
        const third = t.job('auditSpaceUsage', t.source);
        look('dijalankan lagi');
        await third;
        return { ok: true, silent: true };
      }, { keepDirty: true });
      return seen`);
    assert.deepEqual(seen, [['berjalan', true], ['diminta berhenti', false], ['berhenti', false], ['pekerjaan kedua', true], ['sudah tertulis', false], ['selesai, hasilnya sedang dibuka', false], ['sesudahnya', false], ['dijalankan lagi', true]]);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

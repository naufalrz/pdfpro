// Uji Office → PDF tanpa Electron dan tanpa Office: BrowserWindow dan proses PowerShell diganti tiruan.
// Dengan UJI_OFFICE=1, satu kasus tambahan memakai Microsoft Office yang benar-benar terpasang.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { pathToFileURL, fileURLToPath } = require('node:url');
const core = require('../src/main/pdf-core');
const engine = require('../src/main/office-to-pdf-engine');

const { decodeText, parseCsv, formatCell, markdownToHtml, buildHtml, guardSession } = engine._internal;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uji-office-'));
const at = (...parts) => path.join(dir, ...parts);
const ID = { locale: 'id-ID', decimal: ',', group: '.' };
const ICON = fs.readFileSync(path.join(__dirname, '..', 'assets', 'icon.png'));
const NO_ENGINES = { word: null, excel: null, powerpoint: null, libreoffice: null };
const OFFICE = { word: 'x', excel: 'x', powerpoint: 'x', libreoffice: null };
const textOf = (html) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]*>/g, ' ').replace(/&#8203;/g, '').replace(/\s+/g, ' ');

async function pdfBytes(text, pages = 1) {
  const mupdf = await core.getMuPDF();
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  for (let i = 0; i < pages; i++) doc.insertPage(-1, doc.addPage([0, 0, 300, 200], 0, { Font: { F1: font } }, `BT /F1 12 Tf 20 100 Td (${text} ${i + 1}) Tj ET`));
  const bytes = Buffer.from(doc.saveToBuffer('compress').asUint8Array());
  doc.destroy();
  return bytes;
}

async function textOfPdf(file) {
  const mupdf = await core.getMuPDF();
  const doc = mupdf.Document.openDocument(fs.readFileSync(file), 'application/pdf');
  const out = Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).toStructuredText().asText().trim());
  doc.destroy();
  return out;
}

/** Jendela tiruan: mencatat apa yang dimuat dan dicetak. `onLoad` mendapat { cancelled(url, jenis), stopped(url) } seperti halaman yang sedang dimuat. */
function fakeWindow(log, { label = 'cetak', pages = 1, onLoad = null } = {}) {
  return class {
    constructor(options) {
      this.options = options;
      this.dead = false;
      log.windows = (log.windows || 0) + 1;
      log.options = options;
      const id = log.windows;
      let filter = null;
      const listeners = {};
      this.page = {
        cancelled(url, resourceType) {
          let result;
          filter({ url, resourceType, webContentsId: id }, (r) => (result = r.cancel));
          return result;
        },
        stopped(url) {
          let result = false;
          listeners['will-navigate']?.({ preventDefault: () => (result = true) }, url);
          return result;
        },
      };
      this.webContents = {
        id,
        session: { webRequest: { onBeforeRequest: (fn) => (filter = fn) } },
        on: (name, fn) => (listeners[name] = fn),
        printToPDF: async (print) => {
          (log.prints ||= []).push(print);
          return pdfBytes(print.headerTemplate?.includes('KOP') ? 'KOP' : label, pages);
        },
      };
    }
    async loadURL(url) {
      log.url = url;
      log.file = fileURLToPath(url);
      log.html = fs.readFileSync(log.file, 'utf8');
      onLoad?.(this.page);
    }
    isDestroyed() {
      return this.dead;
    }
    destroy() {
      this.dead = true;
      log.destroyed = (log.destroyed || 0) + 1;
    }
  };
}

/** PowerShell tiruan. `script(item)` menentukan nasib tiap file: 'ok', 'hang', atau { detail }. */
function fakeSpawn(log, script, { shared = false } = {}) {
  let nextPid = 5000;
  return (_exe, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    let alive = true;
    child.kill = () => {
      if (!alive) return;
      alive = false;
      (log.childKills ||= []).push(1);
      setImmediate(() => child.emit('close', null));
    };
    const kill = args.indexOf('-KillPid');
    if (kill >= 0) {
      (log.killed ||= []).push({ pid: args[kill + 1], ticks: args[args.indexOf('-KillTicks') + 1], exe: args[args.indexOf('-KillExe') + 1] });
      setImmediate(() => child.emit('close', 0));
      return child;
    }
    const job = JSON.parse(fs.readFileSync(args[args.indexOf('-JobFile') + 1], 'utf8'));
    (log.sessions ||= []).push({ app: job.app, files: job.items.map((i) => path.basename(i.filePath)), paperSize: job.paperSize, orientation: job.orientation, passwords: job.items.map((i) => i.password) });
    const send = (data) => alive && child.stdout.write(`${JSON.stringify(data)}\r\n`);
    (async () => {
      await new Promise(setImmediate);
      const pid = nextPid++;
      send({ event: 'app', shared, pid: shared ? 0 : pid, ticks: `t${pid}`, exe: 'WINWORD' });
      for (const item of job.items) {
        if (!alive || fs.existsSync(job.cancelFile)) break;
        send({ event: 'start', index: item.index });
        const fate = script(item);
        if (fate === 'hang') return;
        if (fate === 'ok') {
          send({ event: 'opened', index: item.index });
          fs.writeFileSync(item.outputPath, await pdfBytes(path.basename(item.filePath)));
          send({ event: 'done', index: item.index, ok: true, warnings: [] });
        } else {
          if (fate.opened) send({ event: 'opened', index: item.index });
          send({ event: 'done', index: item.index, ok: false, stage: 'office', ...fate });
        }
      }
      send({ event: 'end' });
      await new Promise((r) => setTimeout(r, 20));
      if (alive) child.emit('close', 0);
      alive = false;
    })();
    return child;
  };
}

async function makeDocx() {
  const D = require('docx');
  const P = (text, o = {}) => new D.Paragraph({ text, ...o });
  const image = () => new D.ImageRun({ type: 'png', data: ICON, transformation: { width: 96, height: 48 } });
  const cell = (text, o = {}) => new D.TableCell({ children: [P(text)], ...o });
  const doc = new D.Document({
    numbering: { config: [{ reference: 'n', levels: [{ level: 0, format: 'decimal', text: '%1.' }, { level: 1, format: 'lowerLetter', text: '%2)' }] }] },
    sections: [
      {
        properties: { titlePage: true, page: { size: { width: 12190, height: 18710 } } },
        headers: { first: new D.Header({ children: [new D.Paragraph({ children: [image()] }), P('KOP SURAT')] }), default: new D.Header({ children: [P('Kepala lanjutan')] }) },
        footers: { default: new D.Footer({ children: [new D.Paragraph({ children: [new D.TextRun({ children: ['Halaman ', D.PageNumber.CURRENT, ' dari ', D.PageNumber.TOTAL_PAGES] })] })] }) },
        children: [
          P('Laporan', { heading: 'Heading1' }),
          ...[['Pasal satu', 0], ['ayat a', 1], ['ayat b', 1], ['Pasal dua', 0]].map(([t, level]) => P(t, { numbering: { reference: 'n', level } })),
          new D.Table({ rows: [new D.TableRow({ tableHeader: true, children: [cell('Uraian', { columnSpan: 2 }), cell('Nilai')] }), new D.TableRow({ children: [cell('Tegak', { rowSpan: 2 }), cell('A'), cell('1.500')] }), new D.TableRow({ children: [cell('B'), cell('2.500')] })] }),
          new D.Paragraph({ alignment: 'right', children: [new D.TextRun({ text: 'Merah', bold: true, color: 'CC0000' }), image()] }),
          new D.Paragraph({ children: [new D.TextRun('Sebelum'), new D.PageBreak(), new D.TextRun('Sesudah <b>')] }),
          new D.Paragraph({ children: [new D.TextRun('Harga '), new D.DeletedTextRun({ text: 'LAMA', id: 1, author: 'A', date: '2026-01-01T00:00:00Z' }), new D.InsertedTextRun({ text: 'BARU', id: 2, author: 'A', date: '2026-01-01T00:00:00Z' })] }),
        ],
      },
    ],
  });
  fs.writeFileSync(at('kaya.docx'), await D.Packer.toBuffer(doc));
}

async function makeXlsx() {
  const { Workbook } = require('exceljs');
  const wb = new Workbook();
  const a = wb.addWorksheet('Rekap');
  a.columns = [{ width: 10 }, { width: 30 }, { width: 18 }];
  a.mergeCells('A1:C1');
  a.getCell('A1').value = 'REKAP';
  a.addRow(['00123', 'Pupuk', 1234567.5]).getCell(3).numFmt = '#,##0.00';
  a.getCell('A3').value = new Date(Date.UTC(2026, 11, 17));
  a.getCell('A3').numFmt = 'dd/mm/yyyy';
  a.getCell('C3').value = { formula: 'C2*2' };
  a.addImage(wb.addImage({ buffer: ICON, extension: 'png' }), { tl: { col: 1, row: 4 }, ext: { width: 40, height: 40 } });
  const b = wb.addWorksheet('Lebar');
  for (let c = 1; c <= 30; c++) b.getCell(1, c).value = `K${c}`;
  wb.addWorksheet('Rahasia', { state: 'hidden' }).getCell('A1').value = 'TERSEMBUNYI';
  await wb.xlsx.writeFile(at('kaya.xlsx'));
}

async function makePptx() {
  const Pptx = require('pptxgenjs');
  const p = new Pptx();
  p.layout = 'LAYOUT_WIDE';
  const s = p.addSlide();
  s.addText('Kotak biru', { x: 1, y: 2, w: 3, h: 1, fill: { color: '1D4ED8' }, color: 'FFFFFF' });
  s.addText([{ text: 'Satu', options: { bullet: { type: 'number' }, breakLine: true } }, { text: 'Dua', options: { bullet: { type: 'number' } } }], { x: 5, y: 2, w: 3, h: 1 });
  s.addImage({ data: `data:image/png;base64,${ICON.toString('base64')}`, x: 1, y: 4, w: 2, h: 1 });
  s.addTable([['Kebun', 'Nilai'], ['Tandun', '1.500']], { x: 5, y: 4, w: 4 });
  p.addSlide().addChart(p.charts.BAR, [{ name: 'A', labels: ['x'], values: [1] }], { x: 1, y: 1, w: 4, h: 3 });
  await p.writeFile({ fileName: at('kaya.pptx') });
}

const cases = {
  async 'format angka Excel: ribuan, negatif, persen, mata uang, tanggal, kode'() {
    const table = [
      [1234567.891, '#,##0.00', '1.234.567,89'],
      [-5, '#,##0;(#,##0)', '(5)'],
      [0, '#,##0;-#,##0;"-"', '-'],
      [0.125, '0.0%', '12,5%'],
      [1.005, '0.00', '1,01'],
      [-0.001, '0.00', '0,00'],
      [-1500, '#,##0', '-1.500'],
      [1500000, '[$Rp-421]#,##0', 'Rp1.500.000'],
      [7, '000-000', '000-007'],
      [12.5, 'General', '12,5'],
      [1.5, '[h]:mm', '36:00'],
      [46000.5, 'dd/mm/yyyy hh:mm', '09/12/2025 12:00'],
      ['00123', '0', '00123'],
      [true, null, 'TRUE'],
      [null, '0', ''],
      // Bagian bersyarat: "Jt" dan "Rb" untuk ringkasan anggaran.
      [5000, '[>=1000000]#,##0.0,,"Jt";[>=1000]#,##0.0,"Rb";0', '5,0Rb'],
      [2500000, '[>=1000000]#,##0.0,,"Jt";[>=1000]#,##0.0,"Rb";0', '2,5Jt'],
      [750, '[>=1000000]#,##0.0,,"Jt";[>=1000]#,##0.0,"Rb";0', '750'],
      [-5, '[<0]"kurang "0;0', 'kurang 5'],
      [150, '[Red][<=100]0;[Blue][>100]0"+"', '150+'],
    ];
    for (const [value, format, expected] of table) assert.equal(formatCell(value, format, ID), expected, `${value} ${format}`);
  },

  async 'teks: UTF-8, UTF-16 dengan dan tanpa BOM, dan Windows-1252 terbaca benar'() {
    const text = 'Café – 50 €\nbaris';
    assert.equal(decodeText(Buffer.from(text)), text);
    assert.equal(decodeText(Buffer.from(`\ufeff${text}`)), text);
    assert.equal(decodeText(Buffer.from(`\ufeff${text}`, 'utf16le')), text);
    assert.equal(decodeText(Buffer.from('baris biasa', 'utf16le')), 'baris biasa');
    assert.equal(decodeText(Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80])), 'Café €');
    assert.throws(() => decodeText(Buffer.from([1, 0, 0, 0, 5, 0, 0, 0, 0, 9])), /bukan file teks/);
  },

  async 'CSV: pemisah dikenali, kutipan dihormati, nol di depan tetap ada'() {
    assert.deepEqual(parseCsv('a;b\n001;"x;""y"""\n2;1.500,00\n'), { delimiter: ';', rows: [['a', 'b'], ['001', 'x;"y"'], ['2', '1.500,00']] });
    assert.equal(parseCsv('a,b,c\r\n1,"2\r\n3",4').rows[1][1], '2\r\n3');
    assert.equal(parseCsv('a\tb\n1,5\t2').delimiter, '\t');
    assert.deepEqual(parseCsv('sep=|\na|b').rows, [['a', 'b']]);
    fs.writeFileSync(at('kode.csv'), 'Kode;Nilai\n00123;1.500\n00456;20\n');
    const { html } = await buildHtml(at('kode.csv'));
    assert.match(html, /<td>00123<\/td><td class="n">1\.500<\/td>/);
    fs.writeFileSync(at('kosong.csv'), '');
    await assert.rejects(buildHtml(at('kosong.csv')), /kosong/);
  },

  async 'Markdown: judul, daftar bertingkat, tabel, kode; HTML mentah tidak dijalankan'() {
    const html = markdownToHtml('# Judul\n\n1. satu\n   - dalam\n2. dua\n\n- [x] selesai\n\n| A | B |\n|---|--:|\n| x | **1** |\n\n```\na < b\n```\n\n<script>jahat()</script> [t](javascript:alert) ![g](img/a.png) nama_file_x');
    assert.match(html, /<h1>Judul<\/h1>/);
    assert.match(html, /<ol><li>satu\s*<ul><li>dalam<\/li><\/ul><\/li><li>dua<\/li><\/ol>/);
    assert.match(html, /☑ selesai/);
    assert.match(html, /<td style="text-align:right"><strong>1<\/strong><\/td>/);
    assert.match(html, /<pre><code>a &lt; b<\/code><\/pre>/);
    assert.match(html, /&lt;script&gt;/);
    assert.doesNotMatch(html, /javascript:|<script|<em>file/);
    assert.match(html, /<img alt="g" src="img\/a\.png" \/>/);
  },

  async 'DOCX: kop, nomor halaman, daftar bertingkat, sel gabungan, gambar, ganti halaman, ukuran kertas'() {
    const { html, print, warnings } = await buildHtml(at('kaya.docx'));
    const text = textOf(html);
    assert.match(text, /1\. Pasal satu a\) ayat a b\) ayat b 2\. Pasal dua/);
    assert.match(html, /<h1 [^>]*>.*Laporan/);
    assert.match(html, /<thead><tr[^>]*><td colspan="2"/);
    assert.match(html, /<td rowspan="2"[^>]*>(?:(?!<\/td>).)*Tegak/);
    assert.match(html, /<img src="data:image\/png;base64,[^"]+" style="width:72pt;height:36pt/);
    assert.match(html, /font-weight:700;color:#CC0000">Merah/);
    assert.match(html, /Sebelum<\/span><\/p><div class="ganti"><\/div><p/);
    assert.match(html, /Sesudah &lt;b&gt;/);
    assert.match(html, /size: 609\.5pt 935\.5pt/);
    assert.match(print.firstHeader, /KOP SURAT/);
    assert.match(print.firstHeader, /<img src="data:image\/png/);
    assert.match(print.header, /Kepala lanjutan/);
    assert.match(print.footer, /Halaman .*class="pageNumber".* dari .*class="totalPages"/);
    // Perubahan terlacak: hasilnya seperti diterima, dan pengguna diberi tahu.
    assert.match(text, /Harga BARU/);
    assert.doesNotMatch(html, /LAMA/);
    assert.ok(warnings.some((w) => /Track Changes/.test(w)));
  },

  async 'XLSX: semua lembar terlihat, lebar kolom, format angka, gabungan, gambar; lembar lebar dikecilkan'() {
    const { html, warnings } = await buildHtml(at('kaya.xlsx'), { locale: ID });
    assert.match(html, /<td colspan="3"[^>]*>REKAP/);
    assert.match(html, /<col style="width:52\.5pt" \/><col style="width:157\.5pt" \/>/);
    assert.match(html, />00123</);
    assert.match(html, /text-align:right">1\.234\.567,50</);
    assert.match(html, />17\/12\/2026</);
    assert.match(html, /<img src="data:image\/png;base64,/);
    assert.match(html, />K30</);
    assert.doesNotMatch(html, /TERSEMBUNYI/);
    const zoom = Number(/\.lembar2 \{ page: lembar2; zoom: ([\d.]+)/.exec(html)[1]);
    assert.ok(zoom > 0.3 && zoom < 0.6, `zoom ${zoom}`);
    assert.match(html, /@page lembar2 \{ size: 841\.89pt 595\.28pt/);
    assert.ok(warnings.some((w) => /rumus/i.test(w)), 'rumus tanpa hasil harus diberitahukan');
  },

  async 'PPTX: teks, posisi, penomoran, gambar, tabel per slide; grafik yang hilang diberitahukan'() {
    const { html, warnings, expectedPages } = await buildHtml(at('kaya.pptx'));
    assert.equal(expectedPages, 2);
    assert.match(html, /left:72pt;top:144pt;width:216pt;height:72pt;background:#1d4ed8/i);
    assert.match(textOf(html), /1\. Satu 2\. Dua/);
    assert.match(html, /<img src="data:image\/png/);
    assert.match(textOf(html), /Kebun Nilai Tandun 1\.500/);
    assert.ok(warnings.some((w) => /slide 2/.test(w)));
  },

  async 'mesin bawaan: PDF tersimpan, jendela ditutup, skrip mati, ukuran kertas dipakai'() {
    const log = {};
    fs.writeFileSync(at('catatan.txt'), 'Halo dunia\fHalaman dua');
    const res = await engine.officeToPdf({ filePath: at('catatan.txt'), outputPath: at('catatan.pdf'), pageSize: 'F4', orientation: 'landscape' }, null, { BrowserWindow: fakeWindow(log, { pages: 2 }), engines: OFFICE });
    assert.ok(res.ok, res.error);
    assert.deepEqual([res.engineUsed, res.pageCount, res.outputFileName, res.warnings], ['builtin', 2, 'catatan.pdf', undefined]);
    assert.equal((await textOfPdf(at('catatan.pdf'))).length, 2);
    assert.equal(log.options.webPreferences.javascript, false);
    assert.equal(log.destroyed, 1);
    assert.match(log.html, /size: 935\.43pt 609\.45pt/);
    assert.equal(fs.existsSync(log.file), false);
  },

  async 'HTML dibuka dari foldernya sendiri; jaringan dan server berkas lain diblokir'() {
    const log = {};
    fs.mkdirSync(at('web'));
    fs.writeFileSync(at('web', 'a.html'), '<h1>Hai</h1>');
    const res = await engine.officeToPdf({ filePath: at('web', 'a.html') }, null, { BrowserWindow: fakeWindow(log), engines: NO_ENGINES });
    assert.ok(res.ok, res.error);
    assert.equal(log.file, at('web', 'a.html'));
    assert.equal(log.prints[0].preferCSSPageSize, true);
    assert.equal(res.outputPath, at('web', 'a.pdf'));
    let filter;
    guardSession({ webRequest: { onBeforeRequest: (fn) => (filter = fn) } });
    const cancelled = (url) => {
      let result;
      filter({ url, webContentsId: 1 }, (r) => (result = r.cancel));
      return result;
    };
    assert.deepEqual(['https://example.com/x.png', 'file://server/berbagi/x.png', 'ws://x', 'file:///C:/a/x.png', 'data:image/png;base64,AA'].map(cancelled), [true, true, true, false, false]);
  },

  async 'HTML kiriman orang lain hanya memuat miliknya sendiri; file pribadi di luar foldernya tidak terbawa ke PDF'() {
    const put = (...parts) => {
      fs.mkdirSync(path.dirname(at(...parts)), { recursive: true });
      fs.writeFileSync(at(...parts), '<p>isi</p>');
      return pathToFileURL(at(...parts)).href;
    };
    const page = put('unduhan', 'Undangan.html');
    const own = [
      [page, 'mainFrame'],
      [put('unduhan', 'gambar', 'logo besar.png'), 'image'],
      [put('unduhan', 'Undangan_files', 'gaya.css'), 'stylesheet'],
      [put('unduhan', 'Undangan_files', 'bingkai.html'), 'subFrame'],
      [page.replace('Undangan.html', 'tidak-ada.woff2'), 'font'],
      [put('unduhan', 'denah.svg'), 'object'],
      [put('unduhan', 'gambar', 'foto.JPG'), 'subFrame'],
      ['data:image/png;base64,AA', 'image'],
    ];
    const [note, photo, style] = [put('pribadi', 'sandi.txt'), put('pribadi', 'ktp.png'), put('pribadi', 'gaya.css')];
    fs.symlinkSync(at('pribadi'), at('unduhan', 'pintas'), 'junction');
    const beside = (rest) => page.replace('Undangan.html', rest);
    const foreign = [
      [note, 'subFrame'],
      [note, 'object'],
      [note, 'mainFrame'],
      [photo, 'image'],
      [style, 'stylesheet'],
      [beside('../pribadi/ktp.png'), 'image'],
      [beside('%2e%2e/pribadi/ktp.png'), 'image'],
      [beside('..%5cpribadi%5cktp.png'), 'image'],
      [beside('Undangan_files/../../pribadi/sandi.txt'), 'subFrame'],
      [beside('pintas/ktp.png'), 'image'],
      [note.replace('file:///', 'file://localhost/'), 'subFrame'],
    ];
    const convert = async (onLoad) => {
      const res = await engine.officeToPdf({ filePath: at('unduhan', 'Undangan.html'), outputPath: at('undangan.pdf') }, null, { BrowserWindow: fakeWindow({}, { onLoad }), engines: NO_ENGINES });
      assert.ok(res.ok, res.error);
      return res.warnings || [];
    };
    assert.deepEqual(await convert((w) => assert.deepEqual(own.map((r) => w.cancelled(...r)), own.map(() => false))), []);
    for (const [url, type] of foreign) {
      let cancelled;
      const warnings = await convert((w) => (cancelled = w.cancelled(url, type)));
      assert.equal(cancelled, true, `${type} ${url}`);
      assert.match(warnings.join(), /file lain di komputer Anda/, `${type} ${url}`);
    }
    // Bingkai dari foldernya sendiri tetap ditolak, dengan alasan yang benar.
    for (const name of ['slip-gaji.txt', 'menu.html']) {
      const warnings = await convert((w) => assert.equal(w.cancelled(put('unduhan', name), 'subFrame'), true, name));
      assert.match(warnings.join(), /di dalam bingkai/, name);
      assert.doesNotMatch(warnings.join(), /file lain di komputer/, name);
    }
    // Halaman yang disimpan dari situs merujuk alamat situsnya; file seperti itu tidak ada di komputer ini, jadi bukan file pengguna.
    const root = pathToFileURL(path.parse(dir).root).href;
    for (const [rest, type, told] of [['assets-uji/huruf.woff2', 'font', false], ['assets-uji/gaya.css', 'stylesheet', true], ['assets-uji/beras.jpg', 'image', true], ['assets-uji/iklan.html', 'subFrame', false]]) {
      const warnings = await convert((w) => assert.equal(w.cancelled(root + rest, type), true, rest));
      assert.doesNotMatch(warnings.join(), /di komputer Anda|bingkai/, rest);
      assert.equal(/tidak ditemukan di komputer/.test(warnings.join()), told, rest);
    }
    assert.match((await convert((w) => w.cancelled(beside('gambar/hilang.png'), 'image'))).join(), /tidak ditemukan di komputer/);
    // <meta http-equiv="refresh"> tidak boleh mengganti halaman yang sedang dicetak.
    for (const [url, told] of [[note, true], [page, false]]) {
      let stopped;
      const warnings = await convert((w) => (stopped = w.stopped(url)));
      assert.equal(stopped, true, url);
      assert.equal(warnings.length > 0, told, url);
    }
  },

  async 'nama file dan folder dengan tanda persen, pagar, atau tanda tanya bahasa URL tetap terbuka'() {
    for (const name of ['Diskon 50%.html', 'Naik 5% tahun ini.html', 'Target 100%25/laporan #1.html', 'a%20b.html', 'é & ü+1;=@.html']) {
      const file = at('persen', ...name.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '<h1>Promo</h1>');
      const log = {};
      let cancelled;
      const res = await engine.officeToPdf({ filePath: file, outputPath: at('persen.pdf') }, null, { BrowserWindow: fakeWindow(log, { onLoad: (w) => (cancelled = w.cancelled(log.url, 'mainFrame')) }), engines: NO_ENGINES });
      assert.ok(res.ok, `${name}: ${res.error}`);
      assert.deepEqual([log.file, cancelled, res.warnings], [file, false, undefined], name);
    }
  },

  async 'kop halaman pertama hanya di halaman pertama'() {
    const log = {};
    const res = await engine.officeToPdf({ filePath: at('kaya.docx'), outputPath: at('kop.pdf'), engine: 'builtin' }, null, { BrowserWindow: fakeWindow(log, { label: 'lanjutan', pages: 3 }) });
    assert.ok(res.ok, res.error);
    assert.deepEqual(await textOfPdf(at('kop.pdf')), ['KOP 1', 'lanjutan 2', 'lanjutan 3']);
    assert.ok(res.warnings.some((w) => /mesin bawaan/.test(w)));
  },

  async 'file rusak, terkunci, tak dikenal, atau hilang memberi pesan jelas tanpa menulis apa pun'() {
    const ctx = { BrowserWindow: fakeWindow({}), engines: NO_ENGINES };
    fs.writeFileSync(at('rusak.docx'), 'PK rusak');
    fs.writeFileSync(at('terkunci.docx'), Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600), Buffer.from('EncryptedPackage', 'utf16le')]));
    fs.writeFileSync(at('lama.doc'), 'x');
    const run = (filePath, extra = {}) => engine.officeToPdf({ filePath: at(filePath), outputPath: at('gagal.pdf'), ...extra }, null, ctx);
    assert.match((await run('rusak.docx')).error, /rusak/);
    assert.equal((await run('terkunci.docx')).code, 'PASSWORD_REQUIRED');
    assert.match((await run('lama.doc')).error, /Microsoft Word atau LibreOffice terpasang/);
    assert.match((await run('tidak-ada.docx')).error, /tidak ditemukan/);
    assert.match((await run('kode.csv', { pageSize: 'a99' })).error, /Ukuran kertas/);
    assert.match((await run('kode.csv', { outputPath: at('kode.csv') })).error, /sama dengan file sumber/);
    assert.match((await run('kaya.docx', { engine: 'office' })).error, /Microsoft Word tidak terpasang/);
    assert.equal(fs.existsSync(at('gagal.pdf')), false);
  },

  async 'batch Office: satu instance per program, hasil seurut daftar, file gagal tidak menghentikan yang lain'() {
    const log = {};
    for (const n of ['a.docx', 'b.docx', 'c.docx', 'd.xls']) fs.writeFileSync(at(n), 'x');
    const progress = [];
    const names = ['a.docx', 'd.xls', 'b.docx', 'c.docx'];
    const res = await engine.batchOfficeToPdf(
      { items: names.map((n) => ({ filePath: at(n), outputPath: at('batch', `${n}.pdf`), password: n === 'c.docx' ? 'salah' : '' })), pageSize: 'f4', orientation: 'landscape', engine: 'office' },
      (p) => progress.push([p.current, p.total]),
      { engines: OFFICE, spawn: fakeSpawn(log, (i) => (/b\.docx/.test(i.filePath) ? { detail: 'file corrupt' } : /c\.docx/.test(i.filePath) ? { detail: 'The password is incorrect.' } : 'ok')) }
    );
    assert.ok(res.ok);
    assert.deepEqual(res.results.map((r) => [path.basename(r.filePath), r.ok, r.code]), [['a.docx', true, undefined], ['d.xls', true, undefined], ['b.docx', false, undefined], ['c.docx', false, 'PASSWORD_WRONG']]);
    assert.match(res.results[2].error, /tidak bisa membuka file ini/);
    assert.deepEqual(log.sessions.map((s) => [s.app, s.files, s.paperSize, s.orientation]), [['Word', ['a.docx', 'b.docx', 'c.docx'], 14, 2], ['Excel', ['d.xls'], 14, 2]]);
    assert.deepEqual(await textOfPdf(at('batch', 'a.docx.pdf')), ['a.docx 1']);
    assert.deepEqual(progress.at(-1), [4, 4]);
    assert.equal(log.killed, undefined);
  },

  async 'batch: dua file dengan tujuan yang sama tidak saling menimpa'() {
    const res = await engine.batchOfficeToPdf({ items: [1, 2].map(() => ({ filePath: at('catatan.txt'), outputPath: at('sama.pdf') })) }, null, { BrowserWindow: fakeWindow({}), engines: NO_ENGINES });
    assert.deepEqual(res.results.map((r) => r.ok), [true, false]);
    assert.match(res.results[1].error, /nama yang sama/);
  },

  async 'Office macet: hanya PID buatan sendiri yang dimatikan, sisanya dilanjutkan'() {
    const log = {};
    const res = await engine.batchOfficeToPdf({ items: ['a.docx', 'b.docx', 'c.docx'].map((n) => ({ filePath: at(n), outputPath: at('macet', `${n}.pdf`) })), engine: 'office' }, null, {
      engines: OFFICE,
      timeouts: { step: 250 },
      spawn: fakeSpawn(log, (i) => (/b\.docx/.test(i.filePath) ? 'hang' : 'ok')),
    });
    assert.deepEqual(res.results.map((r) => r.ok), [true, false, true]);
    assert.match(res.results[1].error, /tidak merespons/);
    assert.deepEqual(log.killed, [{ pid: '5000', ticks: 't5000', exe: 'WINWORD' }]);
    assert.deepEqual(log.sessions.map((s) => s.files), [['a.docx', 'b.docx', 'c.docx'], ['c.docx']]);
  },

  async 'PowerPoint milik pengguna yang macet tidak pernah dimatikan'() {
    const log = {};
    fs.writeFileSync(at('s.ppt'), 'x');
    const res = await engine.officeToPdf({ filePath: at('s.ppt'), engine: 'office' }, null, { engines: OFFICE, timeouts: { step: 100 }, spawn: fakeSpawn(log, () => 'hang', { shared: true }) });
    assert.equal(res.ok, false);
    assert.equal(log.killed, undefined);
    assert.equal(log.sessions.length, 1);
  },

  async 'pembatalan mematikan instance sendiri dan tidak menulis hasil'() {
    const log = {};
    const control = new AbortController();
    const res = await engine.officeToPdf({ filePath: at('a.docx'), outputPath: at('batal.pdf') }, () => setTimeout(() => control.abort(), 30), { engines: OFFICE, signal: control.signal, spawn: fakeSpawn(log, () => 'hang') });
    assert.deepEqual(res, { ok: false, cancelled: true, error: 'Dibatalkan.' });
    assert.equal(log.killed.length, 1);
    assert.equal(fs.existsSync(at('batal.pdf')), false);
  },

  async 'Office gagal: mesin bawaan menggantikan dan pengguna diberi tahu; password salah tidak dialihkan'() {
    const ctx = (fate) => ({ engines: OFFICE, BrowserWindow: fakeWindow({}), spawn: fakeSpawn({}, () => fate) });
    const res = await engine.officeToPdf({ filePath: at('kaya.xlsx'), outputPath: at('ganti.pdf') }, null, ctx({ detail: 'x', opened: true }));
    assert.ok(res.ok, res.error);
    assert.equal(res.engineUsed, 'builtin');
    assert.match(res.warnings[0], /^Microsoft Office gagal/);
    const locked = await engine.officeToPdf({ filePath: at('kaya.xlsx'), outputPath: at('x.pdf') }, null, ctx({ detail: 'Password yang Anda berikan salah' }));
    assert.equal(locked.code, 'PASSWORD_REQUIRED');
  },

  async 'LibreOffice: profil sendiri, bekerja pada salinan, hasil dan peringatannya sampai ke pengguna'() {
    let seen = null;
    const spawnLibre = (exe, args) => {
      const child = Object.assign(new EventEmitter(), { pid: 0, kill: () => {} });
      seen = { exe, args };
      pdfBytes('libre').then((bytes) => {
        fs.writeFileSync(path.join(args[args.indexOf('--outdir') + 1], 'dokumen.pdf'), bytes);
        child.emit('close', 0);
      });
      return child;
    };
    fs.writeFileSync(at('surat.odt'), 'x');
    const res = await engine.officeToPdf({ filePath: at('surat.odt') }, null, { engines: { ...NO_ENGINES, libreoffice: 'soffice.com' }, spawn: spawnLibre });
    assert.ok(res.ok, res.error);
    assert.deepEqual([res.engineUsed, res.outputPath], ['libreoffice', at('surat.pdf')]);
    assert.match(res.warnings[0], /LibreOffice/);
    assert.match(seen.args[0], /^-env:UserInstallation=file:\/\/\//);
    assert.ok(!seen.args.includes(at('surat.odt')));
  },

  async 'deteksi mesin hanya mengembalikan ya/tidak'() {
    const res = await engine.detectOfficeEngines();
    assert.equal(res.ok, true);
    for (const key of ['word', 'excel', 'powerpoint', 'libreoffice']) assert.equal(typeof res[key], 'boolean');
  },
};

if (process.platform === 'win32') {
  cases['skrip penghenti: hanya proses yang nama dan waktu mulainya cocok yang dimatikan'] = async () => {
    const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = path.join(__dirname, '..', 'src', 'main', 'office-com-export.ps1');
    const run = (args) =>
      new Promise((resolve) => {
        const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true });
        let out = '';
        child.stdout.on('data', (b) => (out += b));
        child.on('close', () => resolve(out.trim()));
      });
    const target = spawn(process.execPath, ['-e', 'setTimeout(()=>{},600000)'], { windowsHide: true }); // dimatikan di bawah; PowerShell bisa lama dimulai di komputer yang sibuk
    try {
      const ticks = await run(['-Command', `(Get-Process -Id ${target.pid}).StartTime.ToUniversalTime().Ticks`]);
      const kill = (t, exe) => run(['-File', script, '-KillPid', String(target.pid), '-KillTicks', t, '-KillExe', exe]);
      assert.match(await kill(`${ticks}1`, 'node'), /hilang/);
      assert.match(await kill(ticks, 'WINWORD'), /hilang/);
      assert.equal(target.exitCode ?? target.signalCode, null);
      assert.match(await kill(ticks, path.basename(process.execPath, '.exe')), /dihentikan/);
    } finally {
      target.kill();
    }
  };
}

if (process.env.UJI_OFFICE === '1') {
  cases['Microsoft Office yang terpasang mengekspor docx, xlsx, dan pptx'] = async () => {
    const res = await engine.batchOfficeToPdf({ engine: 'office', items: ['docx', 'xlsx', 'pptx'].map((x) => ({ filePath: at(`kaya.${x}`), outputPath: at(`asli-${x}.pdf`) })) });
    assert.deepEqual(res.results.map((r) => [r.ok, r.engineUsed]), [[true, 'office'], [true, 'office'], [true, 'office']], JSON.stringify(res));
    assert.match((await textOfPdf(at('asli-docx.pdf')))[0], /KOP SURAT[\s\S]*Pasal satu/);
    assert.match((await textOfPdf(at('asli-pptx.pdf')))[0], /Kotak biru/);
  };
}

(async () => {
  let failed = 0;
  await makeDocx();
  await makeXlsx();
  await makePptx();
  for (const [name, fn] of Object.entries(cases)) {
    try {
      await fn();
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      failed++;
      console.error(`  [FAIL] ${name}`);
      console.error(err);
    }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log(`\nOffice → PDF: ${Object.keys(cases).length - failed}/${Object.keys(cases).length} lulus`);
  process.exit(failed ? 1 : 0);
})();

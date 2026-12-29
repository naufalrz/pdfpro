// Uji Office → PDF tanpa Electron dan tanpa Office: BrowserWindow dan proses PowerShell diganti tiruan.
// Dengan UJI_OFFICE=1, satu kasus tambahan memakai Microsoft Office yang benar-benar terpasang.
const assert = require('node:assert/strict');
const { spawn, fork } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { pathToFileURL, fileURLToPath } = require('node:url');
const core = require('../src/main/pdf-core');
const { setReportSink } = require('../src/main/error-report');
const engine = require('../src/main/office-to-pdf-engine');
const { createEngineClient } = require('../src/main/engine-client');
const { CALLS } = require('../src/main/engine-registry');
const { openPackage, inspectSource, serverOf, homeOf, LIMITS } = require('../src/main/office-source');

const { decodeText, parseCsv, formatCell, markdownToHtml, buildHtml, guardSession, staysHome } = engine._internal;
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
        session: { webRequest: { onBeforeRequest: (fn) => (filter = fn) }, setPermissionRequestHandler: (fn) => (log.permission = fn), on: (name, fn) => ((log.session ||= {})[name] = fn) },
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

/**
 * Jalankan `fn` sambil mencatat setiap pemeriksaan disk ke jalur server ("\\…"). Pemeriksaannya sendiri digagalkan, jadi tidak ada
 * server yang dihubungi walau mesinnya salah. `links` berisi pintasan tiruan { jalur: tujuan }, karena membuat yang asli butuh izin.
 */
async function watchDisk(fn, links = {}) {
  const touched = [];
  const undo = [];
  const wrap = (owner, name) => {
    const real = owner[name];
    undo.unshift(() => (owner[name] = real));
    const watched = (target, ...rest) => {
      const file = String(target);
      const link = Object.keys(links).find((from) => file === from || file.startsWith(from + path.sep));
      if (link === file && /^lstat/.test(name)) return { isSymbolicLink: () => true };
      if (link === file && /^readlink/.test(name)) return links[link];
      const reached = link ? links[link] : file;
      if (!/^[\\/]{2}/.test(reached)) return real.call(owner, target, ...rest);
      touched.push(`${name} ${reached}`);
      throw Object.assign(new Error('digagalkan oleh uji'), { code: 'ENOENT' });
    };
    owner[name] = Object.assign(watched, real);
  };
  for (const name of ['stat', 'lstat', 'access', 'open', 'readFile', 'readlink', 'realpath', 'readdir']) for (const [owner, key] of [[fs, name], [fs, `${name}Sync`], [fs.promises, name]]) wrap(owner, key);
  wrap(fs, 'existsSync');
  wrap(fs.realpathSync, 'native');
  try {
    await fn();
  } finally {
    for (const restore of undo) restore();
  }
  return touched;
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

/** ZIP dari { nama: isi }. `declared` memalsukan ukuran yang tertulis di daftar isinya, seperti file yang sengaja dibuat mengembang. */
async function makeZip(file, parts, declared = {}) {
  const zip = new (require('jszip'))();
  for (const [name, content] of Object.entries(parts)) zip.file(name, content, { createFolders: false, compression: name === 'mimetype' ? 'STORE' : 'DEFLATE' });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const next = (from) => bytes.indexOf('PK\x01\x02', from, 'latin1');
  for (let p = next(0); p >= 0; p = next(p + 46)) {
    const name = bytes.toString('utf8', p + 46, p + 46 + bytes.readUInt16LE(p + 28));
    if (name in declared) bytes.writeUInt32LE(declared[name], p + 24);
  }
  fs.writeFileSync(at(file), bytes);
  return at(file);
}

const RELATION = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
/** Isi satu bagian .rels dari [jenis, alamat, 'External'?]. */
const relsXml = (list) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([type, target, mode], i) => `<Relationship Id="rId${i + 1}" Type="${RELATION}/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('')}</Relationships>`;
/** Isi teks satu bagian ZIP. */
const partOf = async (file, name) => (await require('jszip').loadAsync(fs.readFileSync(file))).file(name)?.async('string');
const targetsOf = async (file, name) => [...(await partOf(file, name)).matchAll(/\sTarget="([^"]*)"/g)].map((m) => m[1]);
const GONE = /^file:\/\/\/.*\/tautan-dihapus\.png$/;

/** Proses pekerja yang sebenarnya, dijembatani ke Node biasa. `callJob` sama seperti yang diberikan main.js. */
function realWorker() {
  const shim = at('pekerja.js');
  fs.writeFileSync(
    shim,
    `process.parentPort = { on: (_e, fn) => process.on('message', (data) => fn({ data })), postMessage: (m) => process.send(m) };\nrequire(${JSON.stringify(path.resolve(__dirname, '../src/main/engine-host.js'))});\n`
  );
  const children = [];
  const client = createEngineClient({
    fork: () => {
      const child = fork(shim, [], { serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      child.postMessage = (m) => child.send(m);
      children.push(child);
      return child;
    },
  });
  const called = [];
  const callJob = (api, request) => {
    called.push(api);
    return client.callJob(CALLS.find((c) => c.api === api), [request], { jobId: 'kerja' });
  };
  return { client, children, called, callJob };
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

/** Dokumen sungguhan yang gambarnya diambil dari `address`; yang docx juga templatnya. */
async function makeLinked(address) {
  for (const ext of ['docx', 'xlsx', 'pptx']) {
    const zip = await require('jszip').loadAsync(fs.readFileSync(at(`kaya.${ext}`)));
    const edit = async (name, from, to) => zip.file(name, (await zip.file(name).async('string')).replace(from, to));
    for (const name of Object.keys(zip.files)) {
      if (/\/(?:document|drawing1|slide1)\.xml\.rels$/.test(name)) await edit(name, /Target="[^"]*media\/[^"]*"/g, `Target="${address}/gambar.png" TargetMode="External"`);
      if (/\/(?:document|drawing1|slide1)\.xml$/.test(name)) await edit(name, /(<a:blip [^>]*)r:embed=/g, '$1r:link=');
    }
    if (ext === 'docx') {
      await edit('word/settings.xml', '<w:defaultTabStop', '<w:attachedTemplate r:id="rId1"/><w:defaultTabStop');
      zip.file('word/_rels/settings.xml.rels', relsXml([['attachedTemplate', `${address}/templat.dotm`, 'External']]));
    }
    fs.writeFileSync(at(`tertaut.${ext}`), await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  }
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
    // Membuka program lain (<iframe src="search-ms:…">) ditolak, file di dalam bingkai tidak diunduh, dan nama situs tidak dicari ke jaringan.
    let allowed = null;
    log.permission(null, 'openExternal', (answer) => (allowed = answer));
    let stopped = false;
    log.session['will-download']({ preventDefault: () => (stopped = true) });
    assert.deepEqual([allowed, stopped], [false, true]);
    assert.ok(log.options.webPreferences.additionalArguments.includes('--blink-settings=dnsPrefetchingEnabled=false'));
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

  async 'alamat file di server lain ditolak sebelum disentuh, dalam bentuk apa pun ditulisnya'() {
    const page = at('unduhan', 'Undangan.html');
    const S = 'server.invalid';
    const forms = [
      `file://${S}/bagi/x.png`,
      `file:////${S}/bagi/x.png`,
      `file://///${S}/bagi/x.png`,
      `file:\\\\${S}\\bagi\\x.png`,
      `\\\\${S}\\bagi\\x.png`,
      `//${S}/bagi/x.png`,
      `/\\${S}/bagi/x.png`,
      `\\/${S}\\bagi/x.png`,
      `file:///%5C${S}%5Cbagi%5Cx.png`,
      `file:///%5c%5c${S}/bagi/x.png`,
      `file:///%2F${S}/bagi/x.png`,
      `file:///%5C/${S}/bagi/x.png`,
      `file:///%09%5C${S}/bagi/x.png`,
      `file:///%5C%5C%3F%5CUNC%5C${S}%5Cbagi%5Cx.png`,
      `file:///%5C%5C.%5CUNC%5C${S}%5Cbagi%5Cx.png`,
      `file:///%5C%3F%3F%5CUNC%5C${S}%5Cbagi%5Cx.png`,
      `file:////%3F/UNC/${S}/bagi/x.png`,
      `file:////./UNC/${S}/bagi/x.png`,
      `file://localhost//${S}/bagi/x.png`,
      `file://localhost/%5C${S}/bagi/x.png`,
      `file:///a/..//${S}/bagi/x.png`,
      `file://${S.replace('s', '%73')}/bagi/x.png`,
      `file://${S}%4080/bagi/x.png`,
    ].flatMap((form) => (URL.canParse(form, pathToFileURL(page)) ? [new URL(form, pathToFileURL(page)).href] : []));
    assert.ok(forms.length >= 22, `hanya ${forms.length} bentuk yang terbaca`);
    fs.writeFileSync(at('unduhan', 'catatan.md'), '![x](x.png)');
    const convert = async (filePath, onLoad) => {
      const res = await engine.officeToPdf({ filePath, outputPath: at('server.pdf') }, null, { BrowserWindow: fakeWindow({}, { onLoad }), engines: NO_ENGINES });
      assert.ok(res.ok, res.error);
      return (res.warnings || []).join();
    };
    const asked = [];
    const touched = await watchDisk(async () => {
      for (const url of forms) {
        for (const type of ['image', 'stylesheet', 'font', 'subFrame', 'object', 'media', 'other']) {
          let refused;
          const warnings = await convert(page, (w) => (refused = w.cancelled(url, type)));
          asked.push([url, type, refused && /internet atau server lain/.test(warnings) && !/di komputer/.test(warnings)]);
        }
        await convert(page, (w) => asked.push([url, 'pengalihan', w.stopped(url)]));
        await convert(at('unduhan', 'catatan.md'), (w) => asked.push([url, 'markdown', w.cancelled(url, 'image')]));
      }
    });
    assert.deepEqual(touched, []);
    assert.deepEqual(asked.filter(([, , refused]) => !refused), []);
    // Pintasan di folder halamannya bisa berujung di server lain; memeriksa isinya sama saja dengan menghubungi server itu.
    const far = at('unduhan', 'gambar', 'jauh');
    const links = { [far]: `\\\\${S}\\bagi`, [at('unduhan', 'dekat')]: far };
    const followed = await watchDisk(async () => {
      for (const name of ['gambar/jauh/x.png', 'dekat/x.png', 'gambar/jauh']) {
        const url = pathToFileURL(at('unduhan', ...name.split('/'))).href;
        assert.match(await convert(page, (w) => assert.equal(w.cancelled(url, 'image'), true, name)), /internet atau server lain/, name);
        await convert(page, (w) => assert.equal(w.stopped(url), true, name));
      }
    }, links);
    assert.deepEqual(followed, []);
    // Halaman yang memang disimpan di server itu tetap boleh memuat miliknya sendiri dari sana.
    await watchDisk(async () => {
      assert.equal(staysHome(`file://${S}/bagi/gaya.css`, S), true);
      assert.equal(staysHome(`file:///%5C${S}/bagi/gaya.css`, S), true);
      assert.equal(staysHome('file://lain.invalid/bagi/gaya.css', S), false);
    });
  },

  async 'dokumen di folder pintasan atau drive jaringan tetap memuat miliknya dari server itu, tetapi tidak dari server lain'() {
    fs.mkdirSync(at('kantor'));
    for (const name of ['Laporan.html', 'logo.png']) fs.writeFileSync(at('kantor', name), '<p>isi</p>');
    const logo = (server) => ['image', `file:///\\\\${server}\\bagi\\logo.png`, 'External'];
    const near = await makeZip('kantor/surat.docx', { 'word/document.xml': '<a/>', 'word/_rels/document.xml.rels': relsXml([logo('kantor.invalid')]) });
    const far = await makeZip('kantor/titipan.docx', { 'word/document.xml': '<a/>', 'word/_rels/document.xml.rels': relsXml([logo('kantor.invalid'), logo('jahat.invalid')]) });
    // Tiruan: folder ini pintasan ke \\kantor.invalid\bagi. Jalur servernya sendiri tidak pernah sampai ke Windows.
    const { lstatSync, readlinkSync } = fs;
    const { native } = fs.realpathSync;
    fs.lstatSync = (file, ...rest) => {
      if (file === at('kantor')) return { isSymbolicLink: () => true };
      if (file.startsWith('\\\\')) throw Object.assign(new Error('digagalkan oleh uji'), { code: 'ENOENT' });
      return lstatSync(file, ...rest);
    };
    fs.readlinkSync = (file, ...rest) => (file === at('kantor') ? '\\\\kantor.invalid\\bagi' : readlinkSync(file, ...rest));
    fs.realpathSync.native = (file) => (file.startsWith(at('kantor')) ? `\\\\kantor.invalid\\bagi${file.slice(at('kantor').length)}` : native(file));
    try {
      const asked = [];
      const look = (w) => asked.push(...[['Laporan.html', 'mainFrame'], ['logo.png', 'image']].map(([name, type]) => w.cancelled(pathToFileURL(at('kantor', name)).href, type)), w.cancelled('file://jahat.invalid/bagi/logo.png', 'image'));
      const res = await engine.officeToPdf({ filePath: at('kantor', 'Laporan.html'), outputPath: at('kantor.pdf') }, null, { BrowserWindow: fakeWindow({}, { onLoad: look }), engines: NO_ENGINES });
      assert.ok(res.ok, res.error);
      assert.deepEqual(asked, [false, false, true]);

      assert.deepEqual(await inspectSource({ filePath: near, copyDir: at('salinan-uji') }), { filePath: near, encrypted: false, warnings: [] });
      const { filePath, warnings } = await inspectSource({ filePath: far, copyDir: at('salinan-uji') });
      assert.equal(warnings.length, 1);
      const targets = await targetsOf(filePath, 'word/_rels/document.xml.rels');
      assert.equal(targets[0], logo('kantor.invalid')[1]);
      assert.match(targets[1], GONE);
    } finally {
      Object.assign(fs, { lstatSync, readlinkSync });
      fs.realpathSync.native = native;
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
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...rest) => {
      if (file === at('kode.csv')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return read(file, ...rest);
    };
    try {
      assert.match((await run('kode.csv')).error, /dikunci aplikasi lain/);
    } finally {
      fs.readFileSync = read;
    }
    const write = fs.writeFileSync;
    fs.writeFileSync = () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };
    try {
      assert.match((await run('kode.csv')).error, /Ruang penyimpanan penuh/);
    } finally {
      fs.writeFileSync = write;
    }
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

  async 'dokumen dibongkar di proses pekerja dengan hasil yang sama; pekerja yang mati atau dibatalkan tidak menjatuhkan yang lain'() {
    fs.writeFileSync(at('catatan.md'), '# Judul\n\nisi');
    const worker = realWorker();
    const convert = async (name, ctx) => {
      const log = {};
      const res = await engine.officeToPdf({ filePath: at(name), outputPath: at('pekerja.pdf'), engine: 'builtin' }, null, { BrowserWindow: fakeWindow(log), engines: NO_ENGINES, ...ctx });
      assert.ok(res.ok, `${name}: ${res.error}`);
      return [log.html, log.prints, res.warnings];
    };
    try {
      for (const name of ['kaya.docx', 'kaya.xlsx', 'kaya.pptx', 'kode.csv', 'catatan.md', 'catatan.txt']) assert.deepEqual(await convert(name, { callJob: worker.callJob }), await convert(name), name);
      assert.deepEqual(worker.called, Array(6).fill('buildOfficeHtml'));
      const damaged = await engine.officeToPdf({ filePath: at('rusak.docx'), outputPath: at('gagal.pdf') }, null, { BrowserWindow: fakeWindow({}), engines: NO_ENGINES, callJob: worker.callJob });
      assert.match(damaged.error, /rusak atau bukan file Word/);

      // Pembatalan mematikan pekerjanya selagi membongkar.
      const control = new AbortController();
      const cancelled = await engine.batchOfficeToPdf({ items: ['kaya.docx', 'kaya.xlsx'].map((n) => ({ filePath: at(n), outputPath: at('batal2', `${n}.pdf`) })), engine: 'builtin' }, null, {
        BrowserWindow: fakeWindow({}),
        signal: control.signal,
        callJob: (...args) => {
          const answer = worker.callJob(...args);
          setImmediate(() => {
            control.abort();
            worker.client.cancelJob('kerja');
          });
          return answer;
        },
      });
      assert.deepEqual(cancelled, { ok: false, cancelled: true, error: 'Dibatalkan.' });
      assert.equal(fs.existsSync(at('batal2')), false);

      // Pekerja yang mati mendadak hanya menggagalkan file itu.
      const res = await engine.batchOfficeToPdf({ items: ['kaya.docx', 'kaya.pptx'].map((n) => ({ filePath: at(n), outputPath: at('mati', `${n}.pdf`) })), engine: 'builtin' }, null, {
        BrowserWindow: fakeWindow({}),
        callJob: (api, request) => {
          const answer = worker.callJob(api, request);
          if (/kaya\.docx$/.test(request.filePath)) worker.children.at(-1).kill();
          return answer;
        },
      });
      assert.deepEqual(res.results.map((r) => [r.ok, r.code]), [[false, 'ENGINE_STOPPED'], [true, undefined]]);
      assert.match(res.results[0].error, /berhenti mendadak.*File aslinya tidak berubah/);
    } finally {
      worker.client.dispose();
    }
  },

  async 'dibatalkan sesudah sebagian jadi: yang sudah tersimpan ikut dilaporkan'() {
    const control = new AbortController();
    const items = [1, 2].map((n) => ({ filePath: at('catatan.txt'), outputPath: at('sebagian', `${n}.pdf`) }));
    const res = await engine.batchOfficeToPdf({ items }, (p) => p.current === 1 && control.abort(), { BrowserWindow: fakeWindow({}), engines: NO_ENGINES, signal: control.signal });
    assert.deepEqual([res.ok, res.cancelled, res.results.map((r) => r?.outputFileName)], [false, true, ['1.pdf', undefined]]);
    assert.deepEqual(fs.readdirSync(at('sebagian')), ['1.pdf']);
  },

  async 'file kecil yang mengembang besar ditolak sebelum dibongkar, juga bila ukuran yang tertulis di dalamnya dipalsukan'() {
    const MB = 1048576;
    const ctx = { BrowserWindow: fakeWindow({}), engines: NO_ENGINES };
    const convert = (filePath) => engine.officeToPdf({ filePath, outputPath: at('besar.pdf'), engine: 'builtin' }, null, ctx);
    const rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>';
    const parts = { '_rels/.rels': rels, 'word/document.xml': '<w:document xmlns:w="w"><w:body><w:p/></w:body></w:document>', 'word/media/foto.png': 'x' };
    const zlib = require('node:zlib');
    const inflate = zlib.inflateRawSync;
    const sizes = [];
    zlib.inflateRawSync = (input, options) => {
      const out = inflate(input, options);
      sizes.push(out.length);
      return out;
    };
    try {
      assert.match((await convert(await makeZip('xml.docx', parts, { 'word/document.xml': 300 * MB }))).error, /mengembang menjadi 301 MB .*batas 200 MB/);
      assert.match((await convert(await makeZip('foto.docx', parts, { 'word/media/foto.png': 2500 * MB }))).error, /mengembang menjadi 2,4 GB .*batas 2,0 GB/);
      assert.deepEqual(sizes, [], 'sempat dibongkar');
      // Ukuran yang tertulis kecil, isinya besar: pembongkaran berhenti di ukuran yang tertulis.
      const bomb = Buffer.alloc(40 * MB, 32);
      const lying = [
        await makeZip('bohong.docx', { ...parts, 'word/document.xml': bomb }, { 'word/document.xml': 5000 }),
        // ExcelJS membongkar bagian mana pun, termasuk yang tidak dirujuk siapa-siapa.
        await makeZip('bohong.xlsx', { '_rels/.rels': rels, 'xl/workbook.xml': '<workbook/>', 'xl/tak-dirujuk.bin': bomb }, { 'xl/tak-dirujuk.bin': 5000 }),
      ];
      for (const file of lying) assert.match((await convert(file)).error, /tidak sama besar dengan yang tertulis/, file);
      assert.ok(sizes.every((n) => n < MB), `terbongkar ${Math.max(...sizes)} byte`);
    } finally {
      zlib.inflateRawSync = inflate;
    }
    // Dokumen besar yang wajar tetap lolos: 190 MB XML, dan 1,9 GB bersama fotonya.
    const large = await openPackage(fs.readFileSync(await makeZip('wajar.docx', parts, { 'word/document.xml': 190 * MB, 'word/media/foto.png': 1700 * MB })), 'Word');
    large.ensureWithin();
    assert.equal(fs.existsSync(at('besar.pdf')), false);

    // Pemeriksaan password OpenDocument punya batasnya sendiri, dan LibreOffice tidak pernah dijalankan untuk file seperti itu.
    let started = 0;
    const libre = {
      engines: { ...NO_ENGINES, libreoffice: 'soffice.com' },
      spawn() {
        started++;
        const child = Object.assign(new EventEmitter(), { kill() {} });
        setImmediate(() => child.emit('close', 0));
        return child;
      },
    };
    const open = (filePath) => engine.officeToPdf({ filePath, outputPath: at('besar.pdf') }, null, libre);
    const manifest = 'META-INF/manifest.xml';
    assert.match((await open(await makeZip('besar.odt', { [manifest]: 'x' }, { [manifest]: LIMITS.list + MB }))).error, /mengembang menjadi 65 MB .*batas 64 MB/);
    assert.match((await open(await makeZip('bohong.ods', { [manifest]: Buffer.alloc(20 * MB, 32) }, { [manifest]: 900 }))).error, /tidak sama besar/);
    assert.match((await open(await makeZip('kunci.odp', { [manifest]: '<m:manifest><m:encryption-data/></m:manifest>' }))).error, /berpassword tidak bisa dibuka lewat LibreOffice/);
    assert.equal(started, 0);
  },

  async 'alamat server dikenali dari tulisannya, tanpa menyentuh apa pun'() {
    const table = [
      ['', ['C:\\a\\b.png', 'c:/a.png', 'gambar/a.png', '../a.png', '/word/media/a.png', '#Bagian', 'file:///C:/a%20b.png', 'file:C:/a.png', 'file://localhost/C:/a.png', 'data:image/png;base64,AA', 'cid:image001.png@01D9A1B2.C3D4E5F0', 'about:blank', 'NULL', '', 'Gambar 100%.png']],
      ['srv', ['\\\\srv\\bagi\\a.dotm', '//srv/bagi', '\\/srv/bagi', 'file://srv/bagi', 'file:\\\\srv\\bagi', 'file:////srv/bagi', 'file:///\\\\srv\\bagi', 'file:///%5C%5Csrv%5Cbagi', ' \t\\\\SRV\\bagi', 'FILE://SRV/bagi', 'file://localhost//srv/bagi']],
      ['?', ['\\\\?\\UNC\\srv\\bagi', '//?/C:/a.png', '\\\\']],
      ['.', ['\\\\.\\UNC\\srv\\bagi']],
      ['??', ['\\??\\UNC\\srv\\bagi']],
      ['c:@srv', ['\\\\C:@srv\\bagi']],
      ['https:', ['https://srv/a.dotm', 'h\nttps://srv', '%68ttps://srv']],
      ['ftp:', ['ftp://srv/a']],
      ['search-ms:', ['search-ms:query=x']],
    ];
    const touched = await watchDisk(() => {
      for (const [server, forms] of table) for (const form of forms) assert.equal(serverOf(form), server, JSON.stringify(form));
      assert.deepEqual(['C:\\a\\b.docx', '\\\\srv\\bagi\\b.docx', '\\\\?\\C:\\a\\b.docx'].map(homeOf), ['', 'srv', '']);
    });
    assert.deepEqual(touched, []);
  },

  async 'docx, xlsx, pptx: yang dimuat dari server lain dihapus dari salinannya; tautan klik, gambar lokal, dan isi lain tetap'() {
    const foto = pathToFileURL(at('kiriman', 'gambar', 'foto kebun.png')).href;
    fs.mkdirSync(at('kiriman'), { recursive: true });
    const main = [
      ['image', 'https://jahat.invalid/lacak.png?id=1', 'External'],
      ['hyperlink', 'https://contoh.invalid/a?b=1&amp;c=2', 'External'],
      ['image', 'gambar/foto%20kebun.png', 'External'],
      ['image', 'file:///D:/arsip/logo.png', 'External'],
      ['oleObject', 'file:///\\\\jahat.invalid\\bagi\\harga.xlsx!Rekap', 'External'],
      ['subDocument', 'file://jahat.invalid/bagi/bab2.docx', 'External'],
      ['frame', '\\\\jahat.invalid\\bagi\\bingkai.docx', 'External'],
      ['image', 'media/image1.png'],
      ['hyperlink', 'lampiran.pdf#Bab 2', 'External'],
      ['hyperlink', 'mailto:a@contoh.invalid', 'External'],
      ['image', 'http://jahat.invalid/tanpa-mode.png'],
    ];
    const text = '<w:document>é ISI \u4f60</w:document>';
    const files = {
      'kiriman/surat.docx': { '[Content_Types].xml': '<Types/>', 'word/document.xml': text, 'word/_rels/document.xml.rels': relsXml(main), 'word/_rels/settings.xml.rels': relsXml([['attachedTemplate', '&#104;ttps://jahat.invalid/t.dotm', 'External']]), 'word/media/image1.png': ICON },
      'kiriman/data.xlsx': { 'xl/workbook.xml': text, 'xl/drawings/_rels/drawing1.xml.rels': relsXml([['image', '//jahat.invalid/a.png', 'External']]), 'xl/externalLinks/_rels/externalLink1.xml.rels': relsXml([['externalLinkPath', 'file://kantor.invalid/bagi/induk.xlsx', 'External']]) },
      'kiriman/paparan.pptx': { 'ppt/presentation.xml': text, 'ppt/slides/_rels/slide1.xml.rels': relsXml([['video', 'https://jahat.invalid/a.mp4', 'External'], ['media', 'media/a.mp4']]), 'ppt/media/a.mp4': 'film' },
      'kiriman/biasa.docx': { 'word/document.xml': text, 'word/_rels/document.xml.rels': relsXml([main[1], main[2], main[3], main[7]]) },
    };
    for (const [name, parts] of Object.entries(files)) await makeZip(name, parts);
    const originals = Object.keys(files).map((name) => fs.readFileSync(at(name)));
    const seen = {};
    const look = async (item) => {
      const name = path.basename(item.filePath);
      seen[name] = { file: item.filePath, parts: {} };
      for (const part of Object.keys(files[`kiriman/${name}`])) seen[name].parts[part] = part.endsWith('.rels') ? await targetsOf(item.filePath, part) : await partOf(item.filePath, part);
    };
    const looks = [];
    const res = await engine.batchOfficeToPdf({ items: Object.keys(files).map((name) => ({ filePath: at(name), outputPath: at('bersih', `${path.basename(name)}.pdf`) })), engine: 'office' }, null, {
      engines: OFFICE,
      spawn: fakeSpawn({}, (item) => {
        // Isinya dibaca sekarang juga, karena salinannya dihapus begitu selesai.
        const copy = at(`lihat-${looks.length}`, path.basename(item.filePath));
        fs.mkdirSync(path.dirname(copy), { recursive: true });
        fs.copyFileSync(item.filePath, copy);
        looks.push(look({ filePath: copy }).then(() => (seen[path.basename(copy)].file = item.filePath)));
        return 'ok';
      }),
    });
    await Promise.all(looks);
    assert.deepEqual(res.results.map((r) => r.ok), [true, true, true, true], JSON.stringify(res));
    const told = res.results.map((r) => /Tautan ke server lain di dokumen ini dihapus/.test((r.warnings || []).join()));
    assert.deepEqual(told, [true, true, true, false]);
    assert.deepEqual(Object.keys(files).map((name) => fs.readFileSync(at(name))), originals, 'file asli berubah');

    const docx = seen['surat.docx'];
    assert.notEqual(docx.file, at('kiriman/surat.docx'));
    assert.equal(fs.existsSync(docx.file), false, 'salinannya tertinggal');
    assert.equal(docx.parts['word/document.xml'], text);
    assert.equal(docx.parts['word/media/image1.png'], ICON.toString('utf8'));
    const targets = docx.parts['word/_rels/document.xml.rels'];
    for (const i of [0, 4, 5, 6, 10]) assert.match(targets[i], GONE, main[i].join());
    assert.deepEqual([1, 2, 3, 7, 8, 9].map((i) => targets[i]), [main[1][1], foto, main[3][1], main[7][1], `${pathToFileURL(at('kiriman', 'lampiran.pdf')).href}#Bab 2`, main[9][1]]);
    assert.match(docx.parts['word/_rels/settings.xml.rels'][0], GONE);
    assert.match(seen['data.xlsx'].parts['xl/drawings/_rels/drawing1.xml.rels'][0], GONE);
    assert.deepEqual(seen['data.xlsx'].parts['xl/externalLinks/_rels/externalLink1.xml.rels'], ['file://kantor.invalid/bagi/induk.xlsx']);
    assert.match(seen['paparan.pptx'].parts['ppt/slides/_rels/slide1.xml.rels'][0], GONE);
    assert.equal(seen['paparan.pptx'].parts['ppt/slides/_rels/slide1.xml.rels'][1], 'media/a.mp4');
    // Dokumen tanpa tautan seperti itu dibuka langsung, seperti sebelumnya.
    assert.equal(seen['biasa.docx'].file, at('kiriman/biasa.docx'));
  },

  async 'dokumen buatan pustaka Office: yang biasa dibuka apa adanya, yang tertaut tetap terbaca sesudah dibersihkan'() {
    await makeLinked('http://jahat.invalid');
    for (const ext of ['docx', 'xlsx', 'pptx']) {
      assert.deepEqual(await inspectSource({ filePath: at(`kaya.${ext}`), copyDir: at('salinan-uji') }), { filePath: at(`kaya.${ext}`), encrypted: false, warnings: [] });
      const before = await openPackage(fs.readFileSync(at(`tertaut.${ext}`)), ext);
      assert.ok(before.names().some((name) => /\.rels$/.test(name) && before.read(name).includes('jahat.invalid')), ext);
      const res = await inspectSource({ filePath: at(`tertaut.${ext}`), copyDir: at('salinan-uji') });
      assert.equal(res.filePath, at('salinan-uji', `tertaut.${ext}`));
      const after = await openPackage(fs.readFileSync(res.filePath), ext);
      assert.deepEqual(after.names(), before.names());
      for (const name of after.names()) {
        if (/\.rels$/.test(name)) assert.equal(after.read(name).includes('jahat.invalid'), false, name);
        else assert.deepEqual(after.read(name), before.read(name), name);
      }
      assert.match(textOf((await buildHtml(res.filePath, { locale: ID })).html), /Pasal satu|REKAP|Kotak biru/);
    }
  },

  async 'tautan yang disembunyikan dengan cara penulisan lain tetap ditemukan, atau filenya ditolak'() {
    const far = [['attachedTemplate', 'http://jahat.invalid/t.dotm', 'External']];
    const near = [['image', 'media/a.png']];
    const rels = 'word/_rels/settings.xml.rels';
    const check = async (parts, name = 'sembunyi.docx') => inspectSource({ filePath: await makeZip(name, parts), copyDir: at('salinan-uji') });
    const cleaned = async (parts, label) => {
      const res = await check(parts);
      assert.match(res.warnings.join(), /dihapus sebelum dibuka/, label);
      assert.notEqual(res.filePath, at('sembunyi.docx'), label);
      return res;
    };
    const { filePath } = await cleaned({ [rels]: Buffer.from(`\ufeff${relsXml(far).replace('UTF-8', 'UTF-16')}`, 'utf16le') }, 'UTF-16');
    const wide = new TextDecoder('utf-16le').decode(Buffer.from(await (await require('jszip').loadAsync(fs.readFileSync(filePath))).file(rels).async('nodebuffer')));
    assert.match(wide, /Target="file:\/\/\/[^"]*tautan-dihapus\.png"/);
    await cleaned({ [rels]: relsXml(far).replace(/ Target="([^"]*)"/, "\n\tTarget = '$1'").replace('<Relationship ', '<p:Relationship ') }, 'kutip tunggal dan awalan');
    await cleaned({ [rels]: relsXml(far).replace('TargetMode=', 'x:Target="media/a.png" TargetMode=') }, 'atribut kembar dari ruang nama lain');
    await cleaned({ [rels]: relsXml(far).replace('http:', 'h&tidakdikenal;:') }, 'entitas tak dikenal');
    await cleaned({ 'WORD/_RELS/settings.xml.RELS': relsXml(far) }, 'huruf besar');
    // Di latin1, "à" berakhir dengan byte yang mirip spasi.
    await cleaned({ [rels]: relsXml(far).replace('TargetMode=', 'àTarget="media/a.png" TargetMode=') }, 'atribut kembar berhuruf Latin');
    await cleaned({ 'content.xml': '<o:d xmlns:àxlink="x"><draw:image xlink:href="http://jahat.invalid/a.png" àxlink:href="Pictures/a.png"/></o:d>' }, 'atribut kembar berhuruf Latin di OpenDocument');
    // Jenis relasinya mengaku tautan klik atau rujukan workbook, tetapi yang memakainya memuatnya sendiri.
    for (const type of ['hyperlink', 'externalLinkPath']) await cleaned({ [rels]: relsXml([[type, far[0][1], 'External']]), 'word/settings.xml': '<w:settings><w:attachedTemplate r:id="rId1"/></w:settings>' }, `templat berjenis ${type}`);
    const clicks = [['hyperlink', 'https://contoh.invalid/a', 'External'], ['hyperlink', 'https://contoh.invalid/b', 'External'], ['hyperlink', 'http://jahat.invalid/a.png', 'External']];
    const mixed = await cleaned({ 'word/_rels/document.xml.rels': relsXml(clicks), 'word/document.xml': '<w:document><w:hyperlink r:id="rId1"><w:r/></w:hyperlink><wp:docPr id="1"><a:hlinkClick r:id="rId2"/></wp:docPr><a:blip r:link="&#114;Id3"/></w:document>' }, 'gambar berjenis hyperlink');
    const kept = await targetsOf(mixed.filePath, 'word/_rels/document.xml.rels');
    assert.deepEqual(kept.slice(0, 2), [clicks[0][1], clicks[1][1]]);
    assert.match(kept[2], GONE);
    await cleaned({ [rels]: relsXml(far), 'content.xml': '<office:document-content/>' }, 'disamarkan menjadi OpenDocument');
    await cleaned({ [rels]: relsXml(far), 'META-INF/manifest.xml': '<encryption-data/>' }, 'mengaku berpassword');
    await cleaned({ [rels]: relsXml([['image', 'a.png', 'External']]), 'docProps/app.xml': '<Properties><HyperlinkBase>https://jahat.invalid/</HyperlinkBase></Properties>' }, 'alamat dasar di server lain');
    // Dua bagian bernama sama: yang dibuka Office bisa bukan yang terlihat di sini, jadi hanya satu yang disalin.
    const twin = await makeZip('kembar.docx', { [rels]: relsXml(far), 'word/_rels/settings.xmX.rels': relsXml(near) });
    fs.writeFileSync(twin, Buffer.from(fs.readFileSync(twin).toString('latin1').replaceAll('settings.xmX.rels', 'settings.xml.rels'), 'latin1'));
    const single = await inspectSource({ filePath: twin, copyDir: at('salinan-uji') });
    assert.notEqual(single.filePath, twin);
    assert.equal(fs.readFileSync(single.filePath).toString('latin1').split('settings.xml.rels').length - 1, 2, 'satu kali di badan dan satu kali di daftar isi');
    assert.doesNotMatch(await partOf(single.filePath, rels), /jahat/);
    for (const [label, xml] of [
      ['entitas buatan sendiri', relsXml(far).replace('<Relationships', '<!DOCTYPE r [<!ENTITY x "&#60;Relationship/>">]><Relationships')],
      ['pengodean langka', relsXml(far).replace('UTF-8', 'UTF-7')],
      ['UTF-32', Buffer.from([...relsXml(far)].flatMap((c) => [c.charCodeAt(0), 0, 0, 0]))],
    ]) await assert.rejects(check({ [rels]: xml }), /tidak wajar/, label);
    assert.deepEqual(await check({ [rels]: relsXml(near) }), { filePath: at('sembunyi.docx'), encrypted: false, warnings: [] });
    // Isi lain di depan ZIP-nya; teks yang kebetulan diawali "PK" bukan ZIP.
    const plain = fs.readFileSync(at('sembunyi.docx'));
    for (const [name, front] of [['depan.docx', 'sampah'], ['depan.odt', '{\\rtf1 x}'], ['depan.doc', '<html>']]) {
      fs.writeFileSync(at(name), Buffer.concat([Buffer.from(front), plain]));
      await assert.rejects(inspectSource({ filePath: at(name), copyDir: at('salinan-uji') }), /rusak atau bukan file/, name);
    }
    fs.writeFileSync(at('pks.doc'), 'PKS Tandun; laporan');
    assert.equal((await inspectSource({ filePath: at('pks.doc'), copyDir: at('salinan-uji') })).filePath, at('pks.doc'));
  },

  async 'OpenDocument: gambar, bagian, dan templat dari server lain dihapus, tautan klik dan gambar di sampingnya tetap'() {
    const content = `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:xlink="http://www.w3.org/1999/xlink"><text:a xlink:href="https://contoh.invalid/">klik</text:a>
      <draw:image xlink:href="https://jahat.invalid/a.png" xlink:type="simple"/><draw:image xlink:href="../foto.png"/><draw:image xlink:href="Pictures/a.png"/>
      <text:section-source q:href="file://jahat.invalid/bagi/b.odt"/><form:button form:image-data="//jahat.invalid/c.png"/></office:document-content>`;
    await makeZip('kiriman/surat.odt', { mimetype: 'application/vnd.oasis.opendocument.text', 'content.xml': content, 'meta.xml': '<m><meta:template xlink:href="http://jahat.invalid/t.ott"/></m>', 'Pictures/a.png': ICON });
    const open = async (program) => {
      let copy = null;
      const spawnLibre = (_exe, args) => {
        const child = Object.assign(new EventEmitter(), { pid: 0, kill: () => {} });
        copy = at('lihat.odt');
        fs.copyFileSync(args.at(-1), copy);
        pdfBytes('libre').then((bytes) => {
          fs.writeFileSync(path.join(args[args.indexOf('--outdir') + 1], 'dokumen.pdf'), bytes);
          child.emit('close', 0);
        });
        return child;
      };
      const spawnWord = fakeSpawn({}, (item) => {
        copy = at('lihat.odt');
        fs.copyFileSync(item.filePath, copy);
        return 'ok';
      });
      const res = await engine.officeToPdf({ filePath: at('kiriman/surat.odt'), outputPath: at('odt.pdf') }, null, program === 'libreoffice' ? { engines: { ...NO_ENGINES, libreoffice: 'soffice.com' }, spawn: spawnLibre } : { engines: OFFICE, spawn: spawnWord });
      assert.ok(res.ok, res.error);
      assert.equal(res.engineUsed, program);
      assert.match(res.warnings.join(), /Tautan ke server lain di dokumen ini dihapus/);
      return copy;
    };
    for (const program of ['libreoffice', 'office']) {
      const copy = await open(program);
      const xml = await partOf(copy, 'content.xml');
      const hrefs = [...xml.matchAll(/:(?:href|image-data)="([^"]*)"/g)].map((m) => m[1]);
      assert.deepEqual([hrefs[0], hrefs[2], hrefs[3]], ['https://contoh.invalid/', pathToFileURL(at('kiriman', 'foto.png')).href, 'Pictures/a.png']);
      for (const i of [1, 4, 5]) assert.match(hrefs[i], GONE, `${program} ${i}`);
      assert.match(await partOf(copy, 'meta.xml'), /tautan-dihapus/);
      // Penanda jenisnya harus tetap yang pertama dan tidak dimampatkan.
      assert.equal(fs.readFileSync(copy).toString('latin1', 30, 77), 'mimetypeapplication/vnd.oasis.opendocument.text');
    }
  },

  async 'RTF dan halaman web bernama .doc: templat dari server lain dihapus, yang tidak bisa dihapus diberitahukan'() {
    const rtf = (body) => `{\\rtf1\\ansi\\deff0\n${body}\n\\pard Isi \\\\template biasa\\par}`;
    const inspect = async (name, text) => {
      fs.writeFileSync(at(name), text, 'latin1');
      const res = await inspectSource({ filePath: at(name), copyDir: at('salinan-uji') });
      return { ...res, copied: res.filePath !== at(name), text: fs.readFileSync(res.filePath, 'latin1') };
    };
    const hex = [...'http://jahat.invalid/t.dotm'].map((c) => `\\'${c.charCodeAt(0).toString(16)}`).join('');
    const code = [...'http://jahat.invalid/t.dotm'].map((c) => `\\u${c.charCodeAt(0)}?`).join('');
    for (const target of ['http://jahat.invalid/t.dotm', ' \\\\\\\\jahat.invalid\\\\t.dotm', '\r\nhttp://jahat.invalid/t.dotm', '{\\b http://jahat.invalid/t.dotm}', hex, code, `{}${' '.repeat(70000)}http://jahat.invalid/t.dotm`]) {
      const res = await inspect('surat.rtf', rtf(`{\\*\\template ${target}}{\\title Judul}`));
      assert.ok(res.copied, target.slice(0, 60));
      assert.match(res.warnings.join(), /dihapus sebelum dibuka/);
      assert.equal(res.text, rtf('{\\*\\template}{\\title Judul}'));
    }
    for (const body of ['{\\*\\template C:\\\\Templat\\\\Normal.dotm}', '{\\field{\\*\\fldinst HYPERLINK "https://contoh.invalid"}{\\fldrslt klik}}', '{\\field{\\*\\fldinst { INCLUDEPICTURE "gambar.png" \\\\* MERGEFORMAT }}}']) {
      const res = await inspect('surat.rtf', rtf(body));
      assert.deepEqual([res.copied, res.warnings], [false, []], body);
    }
    for (const field of ['INCLUDEPICTURE "http://jahat.invalid/a.png"', `INCLUDEPICTURE ${' '.repeat(70000)}"http://jahat.invalid/a.png"`, ' INCLUDETEXT "\\\\\\\\\\\\\\\\jahat.invalid\\\\\\\\b.docx"', 'LINK Excel.Sheet.12 "file://jahat.invalid/c.xlsx" "A1"']) {
      const res = await inspect('surat.rtf', rtf(`{\\field{\\*\\fldinst {${field}}}{\\fldrslt x}}`));
      assert.equal(res.copied, false, field);
      assert.match(res.warnings.join(), /tidak bisa dihapus dari jenis file ini/, field.slice(0, 60));
    }
    // Ratusan kelompok yang tidak pernah ditutup tidak boleh membuat pemeriksaannya berjalan berjam-jam.
    const from = Date.now();
    const filler = 'a{}'.repeat(1e6);
    assert.deepEqual((await inspect('surat.rtf', rtf('{\\*\\fldinst x '.repeat(500) + filler))).warnings, []);
    await assert.rejects(inspect('surat.rtf', rtf('{\\*\\template x '.repeat(500) + filler)), /tidak wajar/);
    assert.ok(Date.now() - from < 30000, `${Date.now() - from} ms`);
    const page = (body) => `<html xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40"><link rel=File-List href="a_files/daftar.xml"><a href="https://contoh.invalid">klik</a>${body}</html>`;
    assert.deepEqual((await inspect('laporan.xls', page('<img src="a_files/logo.png"><td x:num="1">'))).warnings, []);
    for (const body of ['<img width=1 src=http://jahat.invalid/a.png>', '<link rel="stylesheet" href="//jahat.invalid/a.css">', '<style>p { background: url( "file://jahat.invalid/a.png" ) }</style>']) assert.match((await inspect('laporan.xls', page(body))).warnings.join(), /server lain/, body);
  },

  async 'penyebab kegagalan Office dan LibreOffice tercatat, tanpa nama file atau isi dokumennya'() {
    const logged = [];
    setReportSink((_source, text) => logged.push(text.split('\n')[0]));
    const broken = () => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => {} });
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })));
      return child;
    };
    try {
      for (const n of ['Gaji Budi.docx', 'Gaji Budi.odt']) fs.writeFileSync(at(n), 'x');
      const run = (name, engines, spawnProcess) => engine.officeToPdf({ filePath: at(name), outputPath: at('tidak-jadi.pdf'), engine: name.endsWith('odt') ? 'libreoffice' : 'office' }, null, { engines, spawn: spawnProcess });
      await run('Gaji Budi.docx', OFFICE, fakeSpawn({}, () => ({ detail: 'Kalimat dari dokumen Gaji Budi', hresult: -2146822880 })));
      await run('Gaji Budi.docx', OFFICE, broken);
      await run('Gaji Budi.odt', { ...NO_ENGINES, libreoffice: 'soffice.com' }, broken);
    } finally {
      setReportSink(null);
    }
    assert.equal(logged.length, 3, logged.join('\n'));
    assert.match(logged[0], /^Word gagal membuka file \.docx, kode 0x800A1520$/);
    assert.match(logged[1], /^Word tidak bisa dipakai \(spawn\): spawn EACCES$/);
    assert.match(logged[2], /EACCES/);
    assert.doesNotMatch(logged.join('\n'), /Gaji|Budi|Kalimat/);
  },

  async 'hasilnya tidak bisa disimpan, ruang penuh, atau terlalu besar: sebabnya disebut dan tercatat, tanpa nama file'() {
    const logged = [];
    const source = at('Gaji Budi.txt');
    const run = (outputPath) => engine.officeToPdf({ filePath: source, outputPath }, null, { BrowserWindow: fakeWindow({}), engines: NO_ENGINES });
    fs.writeFileSync(source, 'halo');
    setReportSink((_source, text) => logged.push(text.split('\n')[0]));
    try {
      // Foldernya ternyata file, seperti drive yang sudah dicabut: bukan dokumennya yang rusak.
      const lost = await run(path.join(source, 'hasil.pdf'));
      assert.deepEqual([lost.ok, lost.error], [false, 'PDF tidak bisa disimpan di lokasi itu. Pilih folder lain.']);
      const write = fs.writeFileSync;
      for (const [broken, why] of [[Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }), /penyimpanan penuh/], [new RangeError('Invalid array length'), /terlalu besar/]]) {
        fs.writeFileSync = () => {
          throw broken;
        };
        try {
          assert.match((await run(at('tidak-jadi.pdf'))).error, why);
        } finally {
          fs.writeFileSync = write;
        }
      }
    } finally {
      setReportSink(null);
    }
    assert.equal(logged.length, 3, logged.join('\n'));
    [/EEXIST|ENOTDIR|ENOENT/, /ENOSPC/, /RangeError: Invalid array length/].forEach((expected, i) => assert.match(logged[i], expected));
    assert.doesNotMatch(logged.join('\n'), /Gaji|Budi/);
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
  cases['Microsoft Office mengekspor salinan tanpa tautan, dan servernya tidak pernah dihubungi'] = async () => {
    const asked = [];
    const server = http.createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`);
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await makeLinked(`http://127.0.0.1:${server.address().port}`);
      const res = await engine.batchOfficeToPdf({ engine: 'office', items: ['docx', 'xlsx', 'pptx'].map((x) => ({ filePath: at(`tertaut.${x}`), outputPath: at(`tertaut-${x}.pdf`) })) });
      for (const r of res.results) assert.match((r.warnings || []).join(), /Tautan ke server lain di dokumen ini dihapus/, JSON.stringify(r));
      assert.match((await textOfPdf(at('tertaut-docx.pdf')))[0], /KOP SURAT[\s\S]*Pasal satu/);
      assert.match((await textOfPdf(at('tertaut-pptx.pdf')))[0], /Kotak biru/);
      assert.deepEqual(asked, []);
    } finally {
      server.closeAllConnections();
      server.close();
    }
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

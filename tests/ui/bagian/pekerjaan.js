// Pekerjaan contoh di setiap alat yang punya draf, untuk drafts.js dan dimatikan.js: dokumennya, cara mengerjakannya, tanda
// bahwa semuanya sudah kembali, dan isi hasil simpannya.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT } = require('../app');
const { makePdf } = require('../files');
const { writeScan } = require('../../scan-page');
const { letterItems, photograph, scanSheet, writeSheets } = require('../../dirty-scan');
const main = (name) => require(path.join(ROOT, 'src', 'main', name));
const core = main('pdf-core.js');
const forms = main('pdf-forms-engine.js');
const access = main('pdf-access-engine.js');

const q = JSON.stringify;
const must = (res) => {
  assert.ok(res.ok, res.error);
  return res;
};
const spot = (x, y, w, h, pageIndex = 0) => ({ pageIndex, xNorm: x, yNorm: y, wNorm: w, hNorm: h });

/** Foto kecil di tengah halaman. */
function addPhoto(mupdf, doc) {
  const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 60, 40], false);
  px.clear(120);
  const photo = doc.addImage(new mupdf.Image(px.asPNG()));
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ XObject: { Foto: photo } }), 'q 240 0 0 160 72 400 cm /Foto Do Q'));
}

/** Letak sebuah kata di halaman pertama. */
async function placeOf(file, word) {
  const mupdf = await core.getMuPDF();
  const doc = new mupdf.PDFDocument(fs.readFileSync(file));
  const page = doc.loadPage(0);
  const [, , width, height] = page.getBounds();
  const [[x0, y0, x1, , , y1]] = page.search(word)[0];
  doc.destroy();
  return spot(x0 / width, y0 / height, (x1 - x0) / width, (y1 - y0) / height);
}

/** Gambar satu warna sebagai alamat data, dibuat di jendelanya. */
const paint = (color, type = 'image/png') => `(() => { const c = document.createElement('canvas'); c.width = 60; c.height = 40; const g = c.getContext('2d'); g.fillStyle = ${q(color)}; g.fillRect(0, 0, 60, 40); return c.toDataURL(${q(type)}); })()`;

/**
 * @param app hasil start() dari app.js
 * @param dir folder tempat dokumen contohnya dibuat
 */
function jobsFor({ page, until }, dir) {
  const at = (name) => path.join(dir, name);
  const T = (view) => `S.tools[${q(view)}].tool`;
  const state = (view, condition, what) => until(`(() => { const t = ${T(view)}; return ${condition}; })()`, `${view}: ${what}`);
  const open = async (view, file, mode = null) => {
    await page(`S.switchView(${q(view)}); const t = ${T(view)}; await t.open(${q(file)}, { force: true }); ${mode ? `t.setMode(${q(mode)});` : ''} await t.starting;`);
    await state(view, `t.state === 'ready' && (!t.viewer || t.viewer.mounted.get(0)?.baseKey)`, 'dokumen terbuka');
  };
  /** Isi kendali seperti pengguna mengisinya. */
  const fill = (view, code) => page(`const t = ${T(view)}; const isi = (control, value) => { control.value = value; for (const kind of ['input', 'change']) control.dispatchEvent(new Event(kind, { bubbles: true })); }; ${code}`);

  return {
    editor: {
      source: (file) => makePdf(file, [['Surat Tugas', 'Nama: Budi', 'Kebun: Pinang'], ['Lampiran', 'Isi kedua']]),
      async work(file) {
        await open('editor', file);
        await state('editor', 't.read.has(0)', 'isi halaman terbaca');
        // WebP diubah aplikasi menjadi PNG di folder sementara; tempelan dari papan klip hanya ada di memori.
        const webp = await page(`return ${paint('#00a000', 'image/webp')}`);
        fs.writeFileSync(at('cap.webp'), Buffer.from(webp.split(',')[1], 'base64'));
        await page(`await ${T('editor')}.take([${q(at('cap.webp'))}])`);
        await state('editor', 't.boxes.boxes.length === 1', 'gambar WebP');
        await fill('editor', `
          const text = (words) => t.read.get(0).list.find((b) => b.kind === 'text' && b.runs.some((r) => r.text.includes(words)));
          const title = text('Surat Tugas');
          t.boxes.update([title.id], { runs: [{ ...title.runs[0], text: 'Surat Penugasan' }] });
          t.boxes.add({ kind: 'image', ...${q(spot(0.2, 0.6, 0.2, 0.08))}, rotation: 0, opacity: 1, art: { dataUrl: ${paint('#c00000')} }, pixels: [60, 40], crop: null, flipH: false, flipV: false });
          t.boxes.add({ kind: 'text', ...${q(spot(0.12, 0.45, 0.6, 0.05, 1))}, rotation: 0, opacity: 1, align: 'left', lineHeight: 1.2, fill: null, runs: [{ text: 'Kotak baru', fontFamily: 'Arial', fontSize: 18, bold: false, italic: false, underline: false, color: '#0000c0' }] });`);
      },
      back: 't.boxes.boxes.length === 4',
      overwrites: true,
    },

    sign: {
      source: (file) => makePdf(file, ['Perjanjian', 'Tanda tangan di sini']),
      async work(file) {
        await open('sign', file);
        await fill('sign', `t.boxes.add({ ...${q(spot(0.3, 0.5, 0.25, 0.08, 1))}, pages: 'all', range: '', opacity: 1, caption: 'Budi Santoso\\n22 Desember 2026', captionSize: 9, captionColor: '#262e40', art: { dataUrl: ${paint('#000080')}, width: 60, height: 40 } });
          t.boxes.add({ ...${q(spot(0.6, 0.2, 0.1, 0.05))}, pages: 'one', range: '', opacity: 0.5, caption: '', captionSize: 9, captionColor: '#262e40', art: { dataUrl: ${paint('#008000')}, width: 60, height: 40, mark: true } });`);
      },
      back: 't.boxes.boxes.length === 2',
    },

    redact: {
      source: (file) => makePdf(file, [['Data karyawan', 'NIK 3173012345678901', 'Kebun Pinang'], ['Kebun Pinang', 'Catatan']]),
      async work(file) {
        await open('redact', file);
        await fill('redact', `isi(t.form.words, 'Pinang'); isi(t.form.color, t.form.color.value); [...t.dom.side.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Cari').click();`);
        await state('redact', '!t.busy && t.hits.length === 2', 'temuan');
        await fill('redact', `t.dom.side.querySelectorAll('.rx-row input')[1].click(); t.boxes.add(${q(spot(0.1, 0.15, 0.4, 0.05))});`);
      },
      back: 't.hits.length === 2 && !t.hits[1].on && t.boxes.boxes.length === 1',
    },

    forms: {
      async source(file) {
        await makePdf(at('polos.pdf'), ['Formulir', 'Lampiran']);
        const items = ['Satu', 'Dua'].map((exportValue, i) => ({ exportValue, ...spot(0.2 + i * 0.1, 0.3, 0.03, 0.021) }));
        must(await forms.fillAndCreateFormFields({ filePath: at('polos.pdf'), outputPath: file, newFields: [{ kind: 'text', name: 'nama', ...spot(0.1, 0.2, 0.4, 0.021) }, { kind: 'checkbox', name: 'setuju', ...spot(0.1, 0.3, 0.03, 0.021) }, { kind: 'radio', name: 'kelas', items }] }));
      },
      async work(file) {
        await open('forms', file, 'design');
        await state('forms', 't.boxes.boxes.length === 4', 'kolom terbaca');
        await fill('forms', `
          const named = (name) => t.boxes.boxes.find((b) => b.name === name).id;
          t.boxes.update([named('nama')], { name: 'nama_lengkap', tooltip: 'Nama sesuai KTP', wNorm: 0.5 });
          t.boxes.remove([named('setuju')]);
          t.design.palette.querySelector('[data-key=text]').click();`);
      },
      back: `t.boxes.boxes.length === 4 && t.boxes.boxes.some((b) => b.name === 'nama_lengkap') && !t.boxes.boxes.some((b) => b.name === 'setuju')`,
    },

    ocr: {
      /** Yang bisa dibetulkan hanya lapisan teks buatan aplikasi ini, jadi halamannya sungguh dikenali, sekali untuk semua folder. */
      async source(file) {
        const known = path.join(path.dirname(dir), 'dikenali.pdf');
        if (!fs.existsSync(known)) {
          const scan = writeScan(await core.getMuPDF(), at('pindai.pdf'), [{ text: 'Surat Perjanjian Sewa Kebun', x: 60, y: 90, size: 20 }, { text: 'Nomor 2026 tentang lahan di Medan', x: 60, y: 150, size: 14 }], { layer: 'tanpa' });
          must(await main('pdf-ocr-engine.js').runOcrPdf({ filePath: scan, language: 'ind', outputPath: known }));
        }
        fs.copyFileSync(known, file);
      },
      async work(file) {
        // Sama seperti sesudah dokumennya dikenali: kata yang meragukan diserahkan ke Periksa Kata Meragukan.
        const words = await Promise.all(['Surat', 'Medan'].map(async (text) => ({ ...(await placeOf(file, text)), text, confidence: 52 })));
        await page(`${T('ocr')}.incoming = { filePath: ${q(file)}, words: ${q(words)} }`);
        await open('ocr', file, 'check');
        await fill('ocr', `isi(t.words[1].input, 'Binjai');`);
      },
      back: `t.words?.[1].text === 'Binjai' && t.words[1].input?.value === 'Binjai' && t.mode === 'check'`,
      overwrites: true,
    },

    access: {
      async source(file) {
        await makePdf(at('bergambar.pdf'), [['Laporan Kebun', 'Isi laporan']], addPhoto);
        must(await access.fixAccessibility({ filePath: at('bergambar.pdf'), outputPath: file, title: 'Laporan', language: 'id-ID', autoTag: true }));
      },
      async work(file) {
        await open('access', file);
        await fill('access', `isi(t.form.title, 'Laporan Kebun 2026'); isi(t.form.language, 'en-US'); isi(t.form.figures[0].text, 'Peta blok kebun');`);
      },
      back: `t.form.title.value === 'Laporan Kebun 2026' && t.form.language.value === 'en-US' && t.form.figures[0].text.value === 'Peta blok kebun'`,
      suffix: '_aksesibel',
    },

    'page-tools': {
      source: (file) => makePdf(file, ['Halaman tepi', 'Halaman dua']),
      async work(file) {
        await open('page-tools', file, 'crop');
        // Kotaknya digeser seperti dengan mouse; isian jaraknya mengikuti.
        await fill('page-tools', `isi(t.crop.sides.top, 30); t.crop.layer.update([t.crop.layer.boxes[0].id], { xNorm: 0.1, wNorm: 0.8 });`);
      },
      back: `t.mode === 'crop' && Number(t.crop.sides.top.value) === 30 && Number(t.crop.sides.left.value) === 21`,
    },

    digisign: {
      source: (file) => makePdf(file, ['Kontrak', 'Penutup']),
      async work(file) {
        await open('digisign', file, 'prepare');
        await page(`[...document.querySelectorAll('#view-digisign button')].find((b) => b.offsetParent && b.textContent.trim() === 'Tambah Kolom').click()`);
        await state('digisign', 't.boxes.boxes.length === 1', 'kolom baru');
        await fill('digisign', `t.boxes.update([t.boxes.boxes[0].id], { name: 'Direktur', tooltip: 'Tanda tangan direktur' });`);
      },
      back: `t.mode === 'prepare' && t.boxes.boxes[0]?.name === 'Direktur'`,
    },

    'tidy-scan': {
      /** Kertas yang difoto dari samping, dan sisi belakangnya yang kosong. */
      async source(file) {
        const mupdf = await core.getMuPDF();
        const { photo } = photograph(scanSheet(mupdf, letterItems(), { paper: [236, 228, 206], dpi: 100 }), { yaw: 22, pitch: 12, width: 800, height: 1060 });
        writeSheets(mupdf, file, [{ sheet: photo, size: [450, 600] }, { sheet: scanSheet(mupdf, [], { paper: [238, 226, 196], dpi: 100, specks: 6 }) }]);
      },
      async work(file) {
        const press = (label) => page(`[...document.querySelectorAll('#view-tidy-scan button')].find((b) => b.offsetParent && b.textContent.trim() === ${q(label)}).click()`);
        await open('tidy-scan', file);
        await page(`document.querySelector('#view-tidy-scan [data-key=strong]').click()`);
        await press('Cari Halaman Kosong');
        await state('tidy-scan', '!t.busy && t.blanks?.length === 1', 'halaman kosong');
        await page(`const t = ${T('tidy-scan')}; t.blanks[0].box.input.click(); t.viewer.goTo(0)`);
        await state('tidy-scan', 't.viewer.current === 0', 'kembali ke fotonya');
        await press('Atur Sudut Halaman Ini');
        await state('tidy-scan', 't.editing', 'titik sudut');
        await press('Selesai');
      },
      back: `t.corners?.get(0)?.length === 4 && t.tidy.strength.value === 'strong' && t.blanks?.[0].pageIndex === 1 && t.blanks[0].box.value && t.blanks[0].picture.width > 50 && !t.blanks[0].picture.hidden`,
    },
  };
}

/** Isi seluruh PDF sebagai teks yang bisa dibandingkan: setiap objek dan isi alirannya, tanpa nomor acak dan waktu. */
async function contentOf(file) {
  const mupdf = await core.getMuPDF();
  const doc = new mupdf.PDFDocument(fs.readFileSync(file));
  try {
    const plain = (text) => text.replace(/\(D:\d{14}[^)]*\)/g, '(waktu)').replace(/\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)/g, '(waktu)').replace(/\b(s[0-9a-f]{8}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/g, '(acak)');
    const objects = [];
    for (let n = 1; n < doc.countObjects(); n++) {
      const obj = doc.newIndirect(n);
      if (obj.resolve().isNull()) continue;
      const stream = obj.isStream() ? crypto.createHash('sha256').update(plain(Buffer.from(obj.readStream().asUint8Array()).toString('latin1')), 'latin1').digest('hex') : '';
      objects.push(`${n} ${plain(obj.resolve().toString()).slice(0, 400)} ${stream}`);
    }
    const pages = Array.from({ length: doc.countPages() }, (_, i) => {
      const p = doc.loadPage(i);
      const pixels = p.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
      return { text: p.toStructuredText().asText(), pixels: crypto.createHash('sha256').update(pixels.getPixels()).digest('hex') };
    });
    return { pages, objects };
  } finally {
    doc.destroy();
  }
}

module.exports = { jobsFor, contentOf };

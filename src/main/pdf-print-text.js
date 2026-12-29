// ============================================================================
// LEMBAR CETAK SEBAGAI TEKS ASLI — halaman sumber dicangkok apa adanya (huruf, garis, dan gambarnya) ke satu PDF yang
// setiap halamannya satu lembar kertas. PDF itu dicetak lewat penampil PDF bawaan, sehingga printer menerima bentuk
// hurufnya, bukan foto halaman.
//
// Penampil itu (PDFium) mengubah sebagian isi menjadi gambar, atau menggambarnya lain dari yang tampil di layar. Lembar
// yang memuatnya dipasang sebagai gambar buatan sendiri, sama dengan cara cetak biasa; aturannya di inspectPage().
// ============================================================================
const core = require('./pdf-core');

// Setiap benda tembus pandang membuat PDFium menggambar ulang semua yang ada di bawahnya sebagai gambar 300 DPI.
const MAX_TRANSPARENT = 30;
const MAX_TRANSPARENT_AREA = 0.5; // bagian dari luas lembar
const CHECK_SCALE = 0.7; // sekitar 50 DPI, cukup untuk melihat isi yang hilang atau bergeser
const GRAY = (90 / 255).toFixed(4); // garis tepi, sama dengan drawFrame()

/** Huruf yang tidak ditanam tetapi ada di semua Windows. Yang lain, juga Arial-Black, diganti huruf lain oleh PDFium. */
const COMMON_FONT = /^(Helvetica|Arial|Times|TimesNewRoman|Courier|CourierNew|Symbol|ZapfDingbats)(PS|MT|PSMT)?([-,](Roman|Regular|(Bold)?(Italic|Oblique)?)(MT)?)?$/;

const isName = (obj, name) => obj.isName() && obj.asName() === name;
const numberOr = (obj, fallback) => (obj.isNumber() ? obj.asNumber() : fallback);

function hull(m, [x0, y0, x1, y1]) {
  const at = (x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const points = [at(x0, y0), at(x1, y0), at(x1, y1), at(x0, y1)];
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const numbers = (arr, count) => (arr.isArray() && arr.length === count ? Array.from({ length: count }, (_, i) => numberOr(arr.get(i), 0)) : null);

// ---------------------------------------------------------------------------
// Memeriksa halaman
// ---------------------------------------------------------------------------
/** Huruf yang tersusun dari gambar kecil; PDFium mengirimnya dengan cara yang sama dengan gambar stensil. */
function isBitmapFont(font) {
  if (font.get('Resources', 'XObject').isDictionary()) return true;
  let bitmap = false;
  let checked = 0;
  font.get('CharProcs').forEach((glyph) => {
    if (checked++ > 3 || bitmap || !glyph.isStream()) return;
    const stream = glyph.readStream();
    bitmap = /\sBI\s/.test(` ${stream.asString()} `);
    core.destroyQuietly(stream);
  });
  return bitmap;
}

function isForeignFont(font) {
  const kids = font.get('DescendantFonts');
  const holder = kids.isArray() ? kids.get(0) : font;
  const about = holder.get('FontDescriptor');
  if (about.isDictionary() && ['FontFile', 'FontFile2', 'FontFile3'].some((key) => about.get(key).isStream())) return false;
  const name = font.get('BaseFont');
  return kids.isArray() || !COMMON_FONT.test(name.isName() ? name.asName().replace(/^[A-Z]{6}\+|\s/g, '') : '');
}

/** Hal-hal di Resources yang tidak terlihat dari urutan gambarnya. `forms` adalah tampilan komentar dan kolom formulir. */
function scanResources(resources, forms) {
  const found = { overprint: false, alpha: false, bitmapFont: false, foreignFont: false, layers: [] };
  const seen = new Set();
  const isNew = (obj) => {
    const id = obj.isIndirect() ? obj.asIndirect() : 0;
    if (id && seen.has(id)) return false;
    seen.add(id);
    return true;
  };
  const each = (dict, fn) => {
    if (dict.isDictionary()) dict.forEach((value) => value.isDictionary() && isNew(value) && fn(value));
  };
  const visitForm = (form) => {
    if (form.get('OC').isDictionary()) found.layers.push(form.get('OC'));
    visit(form.get('Resources'));
  };
  function visit(own) {
    if (!own.isDictionary() || !isNew(own)) return;
    each(own.get('ExtGState'), (state) => {
      if ([state.get('OP'), state.get('op')].some((v) => v.isBoolean() && v.asBoolean())) found.overprint = true;
      if (numberOr(state.get('ca'), 1) < 1 || numberOr(state.get('CA'), 1) < 1) found.alpha = true;
    });
    each(own.get('Font'), (font) => {
      if (!isName(font.get('Subtype'), 'Type3')) found.foreignFont ||= isForeignFont(font);
      else {
        found.bitmapFont ||= isBitmapFont(font);
        visit(font.get('Resources'));
      }
    });
    each(own.get('XObject'), (item) => {
      if (!isName(item.get('Subtype'), 'Image')) visitForm(item);
      else if (item.get('OC').isDictionary()) found.layers.push(item.get('OC'));
    });
    each(own.get('Pattern'), (pattern) => visit(pattern.get('Resources')));
    each(own.get('Properties'), (entry) => ['OCG', 'OCMD'].some((type) => isName(entry.get('Type'), type)) && found.layers.push(entry));
  }
  visit(resources);
  forms.forEach(visitForm);
  return found;
}

/** Tampilan yang digambar untuk sebuah komentar atau kolom; null bila tidak punya. */
function appearanceOf(annot) {
  const obj = annot.getObject();
  const looks = obj.get('AP', 'N');
  if (looks.isStream()) return looks;
  const state = obj.get('AS');
  const chosen = looks.isDictionary() && state.isName() ? looks.get(state.asName()) : null;
  return chosen?.isStream() ? chosen : null;
}

const isPrintable = (a) => Boolean(a.getFlags() & core.ANNOT_FLAG.PRINT) && !(a.getFlags() & core.ANNOT_FLAG.HIDDEN);

/** Kolom, dan bila diminta komentar, yang ikut tercetak. Kolom tanda tangan kosong tidak termasuk; lihat drawPage(). */
function printedItems(page, comments) {
  const empty = new Set(core.emptySignatures(page));
  return [...(comments ? page.getAnnotations() : []), ...page.getWidgets()].filter((a) => isPrintable(a) && !empty.has(a) && a.getType() !== 'Popup');
}

/** Kolom tanda tangan kosong yang latar atau bingkainya digambar sendiri oleh aplikasi ini. */
const hasEmptySignatureBox = (page) => core.emptySignatures(page).some((w) => isPrintable(w) && ['BG', 'BC'].some((key) => w.getObject().get('MK', key).isArray()));

/** Apakah komentar atau kolom tanpa tampilan tersimpan tetap digambar MuPDF. */
function drawsSomething(mupdf, annot) {
  let drawn = false;
  const note = (...borrowed) => {
    drawn = true;
    core.destroyQuietly(...borrowed);
  };
  const device = new mupdf.Device({ fillPath: note, strokePath: note, fillText: note, strokeText: note, fillImage: note, fillImageMask: note });
  annot.run(device, mupdf.Matrix.identity);
  device.close();
  core.destroyQuietly(device);
  return drawn;
}

/**
 * Bisakah halaman ini dicetak sebagai teks asli? `reason` berisi alasannya bila tidak.
 * Benda tembus pandang masih boleh asal sedikit; jumlah dan luasnya (pt² halaman) dinilai per lembar.
 */
function inspectPage(mupdf, doc, page, { comments, isPrinted }) {
  const pageObj = page.getObject();
  const items = printedItems(page, comments);
  const forms = items.map(appearanceOf);
  const report = { reason: null, count: 0, area: 0, groups: 0, groupArea: 0 };
  const stop = (reason) => {
    report.reason ||= reason;
    return report;
  };
  if (page.getWidgets().length) {
    const waiting = core.getCatalog(doc).get('AcroForm', 'NeedAppearances');
    if ((waiting.isBoolean() && waiting.asBoolean()) || hasEmptySignatureBox(page)) return stop('appearance');
  }
  if (items.some((a, i) => !forms[i] && drawsSomething(mupdf, a))) return stop('appearance');
  const found = scanResources(pageObj.getInheritable('Resources'), forms.filter(Boolean));
  const layers = [...found.layers, ...items.map((a) => a.getObject().get('OC')).filter((oc) => oc.isDictionary())];
  if (!layers.every(isPrinted)) return stop('layer');
  if (found.overprint) return stop('overprint');
  if (found.bitmapFont) return stop('mask');
  if (found.foreignFont) return stop('font');

  const edge = page.getBounds();
  const sizeOf = (box) => Math.max(0, Math.min(box[2], edge[2]) - Math.max(box[0], edge[0])) * Math.max(0, Math.min(box[3], edge[3]) - Math.max(box[1], edge[1]));
  const see = (box) => {
    report.count++;
    report.area += sizeOf(box);
  };
  const free = core.destroyQuietly;
  let first = true;
  const calls = {
    fillImageMask: (image, _ctm, space) => {
      stop('mask');
      free(image, space);
    },
    // Gambar yang latarnya tembus, misalnya logo.
    clipImageMask: (image, ctm) => {
      see(mupdf.Rect.transform([0, 0, 1, 1], ctm));
      free(image);
    },
    beginTile: () => {
      stop('pattern');
      return 0;
    },
    beginMask: (box, _luminosity, space) => {
      see(box);
      free(space);
    },
    beginGroup: (box, space, isolated, _knockout, blend, alpha) => {
      free(space);
      const plain = blend === 'Normal' && alpha === 1;
      // MuPDF membuka satu kelompok untuk seluruh halaman; itu bukan bagian dari isinya.
      if (blend !== 'Normal' && blend !== 'Multiply') stop('blend');
      else if (!plain) see(box);
      else if (isolated && !first) {
        report.groups++;
        report.groupArea += sizeOf(box);
      }
      first = false;
    },
    fillShade: (shade) => {
      // Shade tidak ditahan oleh pengikat MuPDF, jadi hanya boleh dilupakan, bukan dilepas (lihat releaseArgs()).
      shade.constructor._finalizer?.unregister(shade);
      shade.pointer = 0;
      report.count++;
    },
  };
  if (found.alpha) {
    // Hanya dipasang bila perlu: tanpa ini MuPDF tidak membuat satu benda JavaScript per goresan.
    const shape = (alpha, box) => alpha < 1 && see(box());
    Object.assign(calls, {
      fillPath: (path, _evenOdd, ctm, space, _color, alpha) => {
        shape(alpha, () => path.getBounds(null, ctm));
        free(path, space);
      },
      strokePath: (path, stroke, ctm, space, _color, alpha) => {
        shape(alpha, () => path.getBounds(stroke, ctm));
        free(path, stroke, space);
      },
      fillText: (text, ctm, space, _color, alpha) => {
        shape(alpha, () => text.getBounds(null, ctm));
        free(text, space);
      },
      strokeText: (text, stroke, ctm, space, _color, alpha) => {
        shape(alpha, () => text.getBounds(stroke, ctm));
        free(text, stroke, space);
      },
      fillImage: (image, ctm, alpha) => {
        shape(alpha, () => mupdf.Rect.transform([0, 0, 1, 1], ctm));
        free(image);
      },
    });
  }
  const device = new mupdf.Device(calls);
  try {
    page.runPageContents(device, mupdf.Matrix.identity);
    first = false;
    items.forEach((a) => a.run(device, mupdf.Matrix.identity));
    device.close();
  } finally {
    core.destroyQuietly(device);
  }
  return report;
}

/**
 * Lembar mana yang harus tetap gambar. Kelompok tersendiri yang tidak tembus pandang tidak mengubah apa pun kecuali cara
 * PDFium menggambarnya, jadi hanya dihitung bila di pekerjaan ini memang ada yang tembus pandang.
 */
function judgeSheets(sheets, reports, paper) {
  const mixed = [...reports.values()].some((r) => r.count > 0);
  return sheets.map(({ cells }) => {
    let count = 0;
    let area = 0;
    for (const cell of cells) {
      const report = reports.get(cell.pageIndex);
      if (report.reason) return report.reason;
      count += report.count + (mixed ? report.groups : 0);
      area += (report.area + (mixed ? report.groupArea : 0)) * cell.scale * cell.scale;
    }
    return count > MAX_TRANSPARENT || area > MAX_TRANSPARENT_AREA * paper.width * paper.height ? 'transparent' : null;
  });
}

// ---------------------------------------------------------------------------
// Menulis lembar
// ---------------------------------------------------------------------------
function readContents(pageObj) {
  const contents = pageObj.get('Contents');
  const chunks = [];
  const read = (ref) => {
    if (!ref.isStream()) return;
    const stream = ref.readStream();
    chunks.push(Buffer.from(stream.asUint8Array()), Buffer.from('\n'));
    core.destroyQuietly(stream);
  };
  if (contents.isArray()) contents.forEach(read);
  else read(contents);
  return Buffer.concat(chunks);
}

/** Letak halaman di lembar: ruang halaman asli → titik lembar dari kiri bawah. */
function placement(mupdf, frame, cell, sheetHeight) {
  const turn = ((cell.rotate % 360) + 360) % 360;
  const sideways = turn % 180 !== 0;
  const sx = cell.w / (sideways ? frame.height : frame.width);
  const sy = cell.h / (sideways ? frame.width : frame.height);
  const x = cell.x;
  const y = sheetHeight - cell.y - cell.h;
  const place = {
    0: [sx, 0, 0, sy, x, y],
    90: [0, -sy, sx, 0, x, y + cell.h],
    180: [-sx, 0, 0, -sy, x + cell.w, y + cell.h],
    270: [0, sy, -sx, 0, x + cell.w, y],
  }[turn];
  return mupdf.Matrix.concat(mupdf.Matrix.invert(frame.toUser), place);
}

/** Komentar ditaruh seperti aturan PDF: kotak tampilannya, sesudah Matrix-nya sendiri, dipaskan ke Rect. */
function appearanceMatrix(annot, form) {
  const rect = numbers(annot.getObject().get('Rect'), 4);
  const box = numbers(form.get('BBox'), 4);
  if (!rect || !box) return null;
  const from = hull(numbers(form.get('Matrix'), 6) || [1, 0, 0, 1, 0, 0], box);
  const to = hull([1, 0, 0, 1, 0, 0], rect);
  if (from[2] <= from[0] || from[3] <= from[1]) return null;
  const sx = (to[2] - to[0]) / (from[2] - from[0]);
  const sy = (to[3] - to[1]) / (from[3] - from[1]);
  return [sx, 0, 0, sy, to[0] - from[0] * sx, to[1] - from[1] * sy];
}

// Skala halaman raksasa di kertas kecil butuh lebih dari empat angka di belakang koma.
const ops = (list) => list.map((n) => n.toFixed(8)).join(' ');

function createSheetWriter(mupdf, doc, { width, height, comments, border }) {
  const out = new mupdf.PDFDocument();
  const map = out.newGraftMap();
  const pages = new Map(); // pageIndex → bahan halaman yang sudah dicangkok

  /** Resources halaman, tanpa gambar dan formulir yang tidak dipakainya: ada dokumen yang mendaftar semua gambarnya di setiap halaman. */
  function graftResources(resources, content) {
    if (!resources.isDictionary()) return out.newDictionary();
    const items = resources.get('XObject');
    const unused = [];
    let shared = false;
    if (items.isDictionary()) {
      items.forEach((item, name) => {
        if (/^[\w.-]+$/.test(name) && !content.includes(`/${name}`)) unused.push(name);
        else if (!isName(item.get('Subtype'), 'Image') && !item.get('Resources').isDictionary()) shared = true;
      });
    }
    if (shared || !unused.length) return map.graftObject(resources);
    const own = out.newDictionary();
    resources.forEach((value, key) => {
      if (String(key) !== 'XObject') own.put(String(key), map.graftObject(value));
    });
    const kept = out.newDictionary();
    items.forEach((item, name) => !unused.includes(name) && kept.put(String(name), map.graftObject(item)));
    own.put('XObject', kept);
    return own;
  }

  function source(pageIndex) {
    if (pages.has(pageIndex)) return pages.get(pageIndex);
    const page = doc.loadPage(pageIndex);
    try {
      const pageObj = page.getObject();
      const frame = core.getPageFrame(mupdf, page);
      const box = frame.userRect({ x: 0, y: 0, w: frame.width, h: frame.height });
      const content = readContents(pageObj);
      // Tanpa /Group: kelompok yang membungkus sehalaman membuat PDFium menjadikan seluruh halaman satu gambar.
      const form = out.addStream(content, { Type: 'XObject', Subtype: 'Form', BBox: box });
      form.put('Resources', graftResources(pageObj.getInheritable('Resources'), content));
      const notes = [];
      for (const annot of printedItems(page, comments)) {
        const look = appearanceOf(annot);
        const matrix = look && appearanceMatrix(annot, look);
        if (matrix) notes.push({ form: map.graftObject(look), matrix });
      }
      const made = { frame, box, form, notes };
      pages.set(pageIndex, made);
      return made;
    } finally {
      core.destroyQuietly(page);
    }
  }

  function addPage(objects, content) {
    const resources = out.newDictionary();
    const items = out.newDictionary();
    objects.forEach((ref, i) => items.put(`X${i}`, ref));
    resources.put('XObject', items);
    out.insertPage(-1, out.addPage([0, 0, width, height], 0, resources, content));
  }

  return {
    /** Lembar berisi halaman asli. `cells` dalam titik dari kiri atas. */
    addSheet(cells) {
      const objects = [];
      const lines = [];
      const use = (ref) => `/X${objects.push(ref) - 1} Do`;
      for (const cell of cells) {
        const { frame, box, form, notes } = source(cell.pageIndex);
        lines.push('q', `${ops(placement(mupdf, frame, cell, height))} cm`, `${ops([box[0], box[1], box[2] - box[0], box[3] - box[1]])} re W n`, use(form));
        for (const note of notes) lines.push('q', `${ops(note.matrix)} cm`, use(note.form), 'Q');
        lines.push('Q');
        if (border) lines.push(`q ${GRAY} G 0.5 w ${ops([cell.x + 0.25, height - cell.y - cell.h + 0.25, cell.w - 0.5, cell.h - 0.5])} re S Q`);
      }
      addPage(objects, lines.join('\n'));
    },
    addPicture(jpeg) {
      const image = new mupdf.Image(jpeg);
      addPage([out.addImage(image)], `q ${ops([width, 0, 0, height, 0, 0])} cm /X0 Do Q`);
      core.destroyQuietly(image);
    },
    /** Lembar terakhir dibuang, misalnya karena hasilnya berbeda dari sumbernya. */
    dropLast: () => out.deletePage(out.countPages() - 1),
    /** Lembar terakhir digambar kembali; dipakai memeriksa cangkokannya. */
    drawLast(scale) {
      const page = out.loadPage(out.countPages() - 1);
      try {
        return page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, false);
      } finally {
        core.destroyQuietly(page);
      }
    },
    /** @param {boolean} flat  tidak ada yang tembus pandang, jadi pengelompokannya boleh dilepas supaya hurufnya tetap huruf */
    save({ flat }) {
      if (flat) {
        for (let i = 1; i < out.countObjects(); i++) {
          const obj = out.newIndirect(i);
          if (obj.isStream() && isName(obj.get('Subtype'), 'Form')) obj.delete('Group');
        }
      }
      // Halaman sudah tepat sebesar kertasnya; dialog Windows tidak boleh mengecilkannya lagi.
      core.getCatalog(out).put('ViewerPreferences', { PrintScaling: 'None' });
      const info = out.newDictionary();
      info.put('Title', out.newString('PDF Studio Pro'));
      out.getTrailer().put('Info', out.addObject(info));
      return core.serializePdf(out, { garbage: 1, encryption: 'none' }).bytes;
    },
    destroy: () => core.destroyQuietly(map, out),
  };
}

// ---------------------------------------------------------------------------
// Membandingkan dengan sumbernya
// ---------------------------------------------------------------------------
/** Halaman sumber digambar di tempat yang persis sama dengan di lembar. */
function drawSource(mupdf, doc, cell, height, comments) {
  const page = doc.loadPage(cell.pageIndex);
  try {
    const frame = core.getPageFrame(mupdf, page);
    // Ruang halaman asli → piksel pemeriksaan, dari kiri atas.
    const flip = [CHECK_SCALE, 0, 0, -CHECK_SCALE, 0, height * CHECK_SCALE];
    const view = mupdf.Matrix.concat(mupdf.Matrix.invert(page.getTransform()), mupdf.Matrix.concat(placement(mupdf, frame, cell, height), flip));
    if (comments) return core.pagePixmap(mupdf, page, view, mupdf.ColorSpace.DeviceRGB, { usage: 'Print' });
    const box = mupdf.Rect.transform(page.getBounds(), view).map(Math.round);
    const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, false);
    pix.clear(255);
    const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pix);
    core.drawPage(mupdf, page, device, view, { annotations: false, print: true });
    device.close();
    core.destroyQuietly(device);
    return pix;
  } finally {
    core.destroyQuietly(page);
  }
}

/** Banyaknya piksel yang jelas berbeda. Tepi halaman tidak dihitung karena garis tepi dan pembulatannya boleh berbeda. */
function differences(sheet, part) {
  const [px, py, edge] = [part.getX(), part.getY(), 3];
  const a = { data: sheet.getPixels(), stride: sheet.getStride(), n: sheet.getNumberOfComponents(), w: sheet.getWidth(), h: sheet.getHeight() };
  const b = { data: part.getPixels(), stride: part.getStride(), n: part.getNumberOfComponents(), w: part.getWidth(), h: part.getHeight() };
  let count = 0;
  for (let y = Math.max(edge, edge - py); y < Math.min(b.h - edge, a.h - py - edge); y++) {
    if (y + py < edge) continue;
    for (let x = Math.max(edge, edge - px); x < Math.min(b.w - edge, a.w - px - edge); x++) {
      const i = (y + py) * a.stride + (x + px) * a.n;
      const j = y * b.stride + x * b.n;
      if (Math.abs(a.data[i] - b.data[j]) > 48 || Math.abs(a.data[i + 1] - b.data[j + 1]) > 48 || Math.abs(a.data[i + 2] - b.data[j + 2]) > 48) count++;
    }
  }
  return count;
}

/** Lembar terakhir di `writer` sama dengan sumbernya? Menangkap isi yang rusak, hilang, atau bergeser saat dicangkok. */
function matchesSource(mupdf, doc, writer, cells, { height, comments }) {
  const sheet = writer.drawLast(CHECK_SCALE);
  try {
    return cells.every((cell) => {
      const part = drawSource(mupdf, doc, cell, height, comments);
      try {
        return differences(sheet, part) <= 12;
      } finally {
        core.destroyQuietly(part);
      }
    });
  } finally {
    core.destroyQuietly(sheet);
  }
}

module.exports = { inspectPage, judgeSheets, createSheetWriter, matchesSource };

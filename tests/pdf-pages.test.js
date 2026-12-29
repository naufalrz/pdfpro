const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const JSZip = require('jszip');
const core = require('../src/main/pdf-core');
const engine = require('../src/main/pdf-pages-engine');

const range = (n) => Array.from({ length: n }, (_, i) => i);
const A4 = [595.28, 841.89];

// ============================================================================
// PEMBACA HASIL — lewat API MuPDF, bukan fungsi engine, supaya kesalahan engine tidak menutupi dirinya sendiri
// ============================================================================
function createReader(mupdf) {
  const open = (file, password = '') => core.openAuthenticatedPdf(mupdf, file, password);
  const use = (file, fn, password) => {
    const doc = open(file, password);
    try {
      return fn(doc);
    } finally {
      doc.destroy();
    }
  };
  const itemsOf = (arr) => (arr.isArray() ? range(arr.length).map((i) => arr.get(i)) : []);

  /** Isi setiap halaman sebagai data biasa. Tautan ke halaman menjadi indeksnya, tautan luar menjadi alamatnya. */
  const describe = (file, password) =>
    use(
      file,
      (doc) =>
        range(doc.countPages()).map((i) => {
          const page = doc.loadPage(i);
          const [x0, y0, x1, y1] = page.getBounds();
          const rotate = doc.findPage(i).getInheritable('Rotate');
          return {
            text: page.toStructuredText().asText().replace(/\s+/g, ' ').trim(),
            label: page.getLabel(),
            size: [Math.round(x1 - x0), Math.round(y1 - y0)],
            rotate: rotate.isNumber() ? rotate.asNumber() : 0,
            notes: page.getAnnotations().map((a) => `${a.getType()}: ${a.getContents()}`),
            fields: page.getWidgets().map((w) => `${w.getName()} = ${w.getValue()}`),
            links: page.getLinks().map((link) => (link.isExternal() ? link.getURI() : doc.resolveLink(link))),
          };
        }),
      password
    );
  const texts = (file, password) => describe(file, password).map((page) => page.text);

  /** Daftar isi sebagai baris "Judul → indeks halaman"; anak menjorok dua spasi. */
  const outline = (file, password) =>
    use(
      file,
      (doc) => {
        const lines = [];
        const visit = (items, depth) => {
          for (const item of items || []) {
            lines.push(`${'  '.repeat(depth)}${item.title} → ${item.page ?? item.uri}`);
            visit(item.down, depth + 1);
          }
        };
        visit(doc.loadOutline(), 0);
        return lines;
      },
      password
    );

  const attachments = (file, password) =>
    use(
      file,
      (doc) => Object.fromEntries(Object.entries(doc.getEmbeddedFiles()).map(([key, spec]) => [key, Buffer.from(doc.getEmbeddedFileContents(spec).asUint8Array()).toString('utf8')])),
      password
    );

  /** Seluruh isi file setelah dibuka kompresinya, termasuk objek yang tidak dipakai halaman mana pun. */
  const everything = (file, password) =>
    use(
      file,
      (doc) =>
        range(doc.countObjects() - 1)
          .map((i) => doc.newIndirect(i + 1))
          .map((ref) => `${ref.resolve()}\n${ref.isStream() ? Buffer.from(ref.readStream().asUint8Array()).toString('latin1') : ''}`)
          .join('\n'),
      password
    );

  /** Syarat setiap hasil: tidak ada rujukan putus, halaman tak terlihat yang tertinggal, atau aliran tanpa data. */
  const assertSound = (file, password) =>
    use(
      file,
      (doc) => {
        const inTree = new Set(range(doc.countPages()).map((i) => doc.findPage(i).asIndirect()));
        assert.equal(inTree.size, doc.countPages(), 'setiap halaman harus objek tersendiri');
        const trailer = doc.getTrailer();
        const encryptId = trailer.get('Encrypt').isIndirect() ? trailer.get('Encrypt').asIndirect() : 0;
        const seen = new Set();
        const pending = [[trailer, 'trailer']];
        while (pending.length) {
          const [node, where] = pending.pop();
          const id = node.isIndirect() ? node.asIndirect() : 0;
          if (id) {
            if (seen.has(id)) continue;
            seen.add(id);
            assert.ok(!node.resolve().isNull(), `rujukan putus: ${where}`);
            const isPage = node.isDictionary() && String(node.get('Type')) === '/Page';
            assert.ok(!isPage || inTree.has(id), `halaman yang sudah dibuang masih dirujuk: ${where}`);
            const lostData = !node.isStream() && id !== encryptId && node.isDictionary() && node.get('Length').isNumber();
            assert.ok(!lostData, `aliran kehilangan datanya: ${where}`);
          }
          if (node.isArray() || node.isDictionary()) {
            node.forEach((value, key) => {
              if (value.isIndirect() || value.isArray() || value.isDictionary()) pending.push([value, `${id || where}/${key}`]);
            });
          }
        }
      },
      password
    );

  /** Pembaca warna: (x, y) dalam titik dari kiri-atas halaman → [r, g, b]. */
  function painter(doc, index, scale = 2) {
    const pix = doc.loadPage(index).toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    const [w, h, stride, px] = [pix.getWidth(), pix.getHeight(), pix.getStride(), Buffer.from(pix.getPixels())];
    pix.destroy();
    const at = (x, y) => {
      const [col, row] = [Math.floor(x * scale), Math.floor(y * scale)];
      if (col < 0 || row < 0 || col >= w || row >= h) return [-1, -1, -1];
      return [...px.subarray(row * stride + col * 3, row * stride + col * 3 + 3)];
    };
    return Object.assign(at, { width: w / scale, height: h / scale });
  }
  const isColor = (actual, expected, tolerance = 12) => actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance);

  /** Bagian titik contoh (0..1) yang warnanya sama. `place(u, v)` memetakan posisi 0..1 di halaman `a` ke titik di `b`. */
  function likeness(a, b, place = (u, v) => [u * b.width, v * b.height]) {
    const n = 60;
    let same = 0;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const [u, v] = [(i + 0.5) / n, (j + 0.5) / n];
        if (isColor(b(...place(u, v)), a(u * a.width, v * a.height), 40)) same++;
      }
    }
    return same / (n * n);
  }
  /** Setiap halaman hasil harus persis sama dengan halaman asalnya: map[i] = [file asal, indeks, password]. */
  const assertSameLook = (file, map, password) =>
    use(
      file,
      (doc) =>
        map.forEach(([source, index, sourcePassword], i) => {
          const ratio = use(source, (from) => likeness(painter(from, index), painter(doc, i)), sourcePassword);
          assert.equal(ratio, 1, `halaman ${i + 1} tampil berbeda dari halaman ${index + 1} ${path.basename(source)}`);
        }),
      password
    );

  /**
   * Peran tag setiap isi bertanda di tiap halaman, mis. [['P', 'Link'], ['TH', 'TD']]. Gagal bila pohon tag, ParentTree,
   * dan halamannya tidak saling cocok.
   */
  const tags = (file) =>
    use(file, (doc) => {
      const tree = doc.getTrailer().get('Root', 'StructTreeRoot');
      if (tree.isNull()) return null;
      const owner = new Map(); // "halaman:mcid" atau "halaman:a<nomor anotasi>" → elemen
      const kidsOf = (elem) => (elem.get('K').isArray() ? itemsOf(elem.get('K')) : elem.get('K').isNull() ? [] : [elem.get('K')]);
      const visit = (elem, parentId, inherited) => {
        const id = elem.asIndirect();
        if (parentId) assert.equal(elem.get('P').asIndirect(), parentId, 'induk elemen tag');
        const pg = elem.get('Pg').isIndirect() ? elem.get('Pg').asIndirect() : inherited;
        for (const kid of kidsOf(elem)) {
          if (kid.isNumber()) owner.set(`${pg}:${kid.asNumber()}`, id);
          else if (kid.get('Obj').isIndirect()) owner.set(`${kid.get('Pg').isIndirect() ? kid.get('Pg').asIndirect() : pg}:a${kid.get('Obj').asIndirect()}`, id);
          else if (kid.get('MCID').isNumber()) owner.set(`${kid.get('Pg').isIndirect() ? kid.get('Pg').asIndirect() : pg}:${kid.get('MCID').asNumber()}`, id);
          else visit(kid, id, pg);
        }
      };
      visit(tree, 0, 0);
      const nums = itemsOf(tree.get('ParentTree', 'Nums'));
      const parents = new Map(range(nums.length / 2).map((i) => [nums[i * 2].asNumber(), nums[i * 2 + 1]]));
      let used = 0;
      const result = range(doc.countPages()).map((i) => {
        const page = doc.findPage(i);
        const roles = [];
        const check = (elem, key) => {
          assert.equal(owner.get(`${page.asIndirect()}:${key}`), elem.asIndirect(), `halaman ${i + 1}: tag ${key} tidak cocok`);
          roles.push(elem.get('S').asName());
          used++;
        };
        if (page.get('StructParents').isNumber()) itemsOf(parents.get(page.get('StructParents').asNumber())).forEach(check);
        for (const annot of itemsOf(page.get('Annots'))) {
          if (annot.get('StructParent').isNumber()) check(parents.get(annot.get('StructParent').asNumber()), `a${annot.asIndirect()}`);
        }
        return roles;
      });
      assert.equal(used, owner.size, 'semua isi di pohon tag harus punya halaman');
      return result;
    });

  /** Sidik setiap objek yang terjangkau beserta datanya, supaya "urung" terbukti mengembalikan dokumen persis semula. */
  function fingerprint(doc) {
    const seen = new Map();
    const pending = [doc.getTrailer()];
    while (pending.length) {
      const node = pending.pop();
      const id = node.isIndirect() ? node.asIndirect() : 0;
      if (id && seen.has(id)) continue;
      const parts = [];
      if (node.isArray() || node.isDictionary()) {
        node.forEach((value, key) => {
          parts.push(`${key}=${value}`);
          if (value.isIndirect() || value.isArray() || value.isDictionary()) pending.push(value);
        });
      }
      const data = node.isStream() ? crypto.createHash('sha1').update(Buffer.from(node.readRawStream().asUint8Array())).digest('hex') : '';
      if (id) seen.set(id, `${id}: ${parts.sort().join(' ')} ${data}`);
    }
    return [...seen.values()].sort().join('\n');
  }
  const pageTexts = (doc) =>
    range(doc.countPages()).map((i) => {
      const page = doc.loadPage(i);
      const text = page.toStructuredText().asText().replace(/\s+/g, ' ').trim();
      page.destroy();
      return text;
    });

  return { open, use, itemsOf, describe, texts, outline, attachments, everything, assertSound, painter, isColor, likeness, assertSameLook, tags, fingerprint, pageTexts };
}

// ============================================================================
// PEMBUAT DOKUMEN UJI
// ============================================================================
function createBuilder(mupdf, p) {
  /** Alat ringkas untuk menulis objek PDF. */
  function kit(doc) {
    const N = (name) => doc.newName(name);
    const S = (text) => doc.newString(text);
    const D = (entries) => {
      const dict = doc.newDictionary();
      for (const [key, value] of Object.entries(entries)) dict.put(key, value);
      return dict;
    };
    const add = (entries) => doc.addObject(D(entries));
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    const form = (w, h, ops, extra = {}) => doc.addStream(ops, D({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, w, h], Resources: D({ Font: D({ F1: font }) }), ...extra }));
    const annot = (page, subtype, rect, extra = {}) => {
      const ref = add({ Type: N('Annot'), Subtype: N(subtype), Rect: rect, P: page, F: 4, ...extra });
      if (!page.get('Annots').isArray()) page.put('Annots', doc.newArray());
      page.get('Annots').push(ref);
      return ref;
    };
    const page = (ops, { size = [595, 842], rotate = 0, crop = null, resources = {} } = {}) => {
      const obj = doc.addPage([0, 0, ...size], rotate, D({ Font: D({ F1: font }), ...resources }), ops);
      if (crop) obj.put('CropBox', crop);
      doc.insertPage(-1, obj);
      return doc.findPage(doc.countPages() - 1);
    };
    const goTo = (target, ...view) => D({ S: N('GoTo'), D: [target, ...(view.length ? view : [N('Fit')])] });
    const bookmark = (title, target, extra = {}) => add({ Title: S(title), ...(target ? { Dest: [target, N('Fit')] } : {}), ...extra });
    const chain = (parent, items, open = true) => {
      items.forEach((item, i) => {
        item.put('Parent', parent);
        if (i) item.put('Prev', items[i - 1]);
        if (i < items.length - 1) item.put('Next', items[i + 1]);
      });
      parent.put('First', items[0]);
      parent.put('Last', items[items.length - 1]);
      parent.put('Count', open ? items.length : -items.length);
    };
    const root = doc.getTrailer().get('Root');
    const setBookmarks = (items) => {
      root.put('Outlines', add({ Type: N('Outlines') }));
      chain(root.get('Outlines'), items);
    };
    return { doc, root, N, S, D, add, font, form, annot, page, goTo, bookmark, chain, setBookmarks };
  }

  function build(name, fill, saveOptions = 'compress') {
    const doc = new mupdf.PDFDocument();
    fill(kit(doc));
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(saveOptions).asUint8Array()));
    doc.destroy();
    return p(name);
  }

  /** Halaman polos berisi satu baris teks. */
  const makePlain = (name, lines, after = () => {}, saveOptions = 'compress') =>
    build(name, (k) => after(k, lines.map((line) => k.page(`BT /F1 24 Tf 72 700 Td (${line}) Tj ET`))), saveOptions);

  /** Lima halaman dengan semua jenis isi yang harus ikut berpindah. Teks halaman ke-n: "<awalan>-n halaman". */
  function makeRich(name, prefix, saveOptions) {
    return build(
      name,
      ({ doc, root, N, S, D, add, font, form, annot, goTo, bookmark, chain, setBookmarks }) => {
        const pages = [1, 2, 3, 4, 5].map((n) => {
          const layer = n === 3 ? '\n/OC /L1 BDC 0.9 0.5 0.2 rg 72 500 200 100 re f EMC' : '';
          return add({ Type: N('Page'), Contents: doc.addStream(`BT /F1 24 Tf 72 700 Td (${prefix}-${n} halaman) Tj ET${layer}`, {}) });
        });
        const [p1, p2, p3, p4, p5] = pages;

        // Pohon halaman bertingkat; ukuran, font, dan layer diwarisi dari simpul teratas
        const top = root.get('Pages');
        const branches = [[p1, p2, p3], [p4, p5]].map((kids) => {
          const node = add({ Type: N('Pages'), Kids: kids, Count: kids.length, Parent: top });
          kids.forEach((kid) => kid.put('Parent', node));
          return node;
        });
        const layer = add({ Type: N('OCG'), Name: S(`Layer ${prefix}`) });
        Object.entries({ Kids: branches, Count: 5, MediaBox: [0, 0, 595, 842], Resources: D({ Font: D({ F1: font }), Properties: D({ L1: layer }) }) }).forEach(([k, v]) => top.put(k, v));
        root.put('OCProperties', D({ OCGs: [layer], D: D({ Order: [layer], ON: [layer] }) }));
        p4.put('Rotate', 90);
        p4.put('CropBox', [40, 60, 555, 800]);

        // Halaman 1: komentar berjendela, balasannya, dan tiga tautan (nama, halaman, alamat web)
        const highlight = annot(p1, 'Highlight', [70, 695, 200, 725], {
          QuadPoints: [70, 725, 200, 725, 70, 695, 200, 695],
          C: [1, 1, 0],
          Contents: S(`Catatan ${prefix}`),
          AP: D({ N: form(130, 30, '1 1 0.4 rg 0 0 130 8 re f') }),
        });
        highlight.put('Popup', annot(p1, 'Popup', [300, 600, 450, 700], { Parent: highlight }));
        annot(p1, 'Text', [70, 655, 90, 675], { Contents: S(`Balasan ${prefix}`), IRT: highlight, RT: N('R') });
        annot(p1, 'Link', [72, 600, 200, 620], { Dest: S('bab3') });
        annot(p1, 'Link', [72, 570, 200, 590], { A: goTo(p5, N('XYZ'), 72, 700, 0) });
        annot(p1, 'Link', [72, 540, 200, 560], { A: D({ S: N('URI'), URI: S(`https://contoh.id/${prefix}`) }) });

        // Halaman 2: kolom teks, rumus, kolom bertingkat, pilihan, dan satu kolom yang juga tampil di halaman 5
        const DA = S('/F1 12 Tf 0 g');
        const look = (value) => D({ N: form(90, 20, `/Tx BMC BT /F1 12 Tf 2 5 Td (${value}) Tj ET EMC`) });
        const textField = (page, x, y, title, value, extra = {}) => annot(page, 'Widget', [x, y, x + 90, y + 20], { FT: N('Tx'), T: S(title), V: S(value), DA, AP: look(value), ...extra });
        const [nama, harga, jumlah] = [textField(p2, 72, 600, 'nama', `Nilai ${prefix}`), textField(p2, 72, 570, 'harga', '10'), textField(p2, 172, 570, 'jumlah', '3')];
        const total = textField(p2, 272, 570, 'total', '13', { AA: D({ C: D({ S: N('JavaScript'), JS: S('AFSimple_Calculate("SUM", new Array ("harga", "jumlah"));') }) }) });
        const alamat = add({ T: S('alamat') });
        alamat.put('Kids', [textField(p2, 72, 540, 'kota', 'Medan', { Parent: alamat })]);
        const pilihan = add({ FT: N('Btn'), Ff: 49152, T: S('pilihan'), V: N('Ya') });
        const option = (x, state, on) =>
          annot(p2, 'Widget', [x, 510, x + 15, 525], { Parent: pilihan, AS: N(on ? state : 'Off'), AP: D({ N: D({ [state]: form(15, 15, '0 g 4 4 7 7 re f'), Off: form(15, 15, '0 G 1 1 13 13 re S') }) }) });
        pilihan.put('Kids', [option(72, 'Ya', true), option(100, 'Tidak', false)]);
        const kepala = add({ FT: N('Tx'), T: S('kepala'), V: S('Kop'), DA });
        kepala.put('Kids', [p2, p5].map((page) => annot(page, 'Widget', [400, 780, 490, 800], { Parent: kepala, AP: look('Kop') })));
        root.put('AcroForm', add({ Fields: [nama, harga, jumlah, total, alamat, pilihan, kepala], CO: [total], DR: D({ Font: D({ F1: font }) }), DA }));

        // Halaman 3–5: lampiran berikon, tautan ke halaman sendiri, kotak, dan tujuan berupa nomor halaman
        const pinned = doc.addEmbeddedFile('halaman.txt', 'text/plain', Buffer.from(`lampiran halaman ${prefix}`), new Date(0), new Date(0), true);
        annot(p3, 'FileAttachment', [300, 700, 320, 720], { FS: pinned, Contents: S('lihat berkas'), AP: D({ N: form(20, 20, '0 0 1 rg 4 2 12 16 re f') }) });
        annot(p3, 'Link', [72, 400, 200, 420], { A: goTo(p3, N('FitH'), 600) });
        annot(p4, 'Square', [100, 200, 250, 300], { C: [1, 0, 0], Contents: S(`kotak ${prefix}`), AP: D({ N: form(150, 100, '1 0 0 rg 0 0 150 100 re f') }) });
        annot(p5, 'Link', [72, 600, 200, 620], { A: goTo(0, N('Fit')) });

        // Milik dokumen: tujuan bernama, skrip, lampiran, daftar isi, label, halaman pembuka, dan artikel
        root.put(
          'Names',
          add({
            Dests: add({ Names: [S('bab3'), add({ D: [p3, N('XYZ'), 72, 720, 0] }), S('bab5'), [p5, N('Fit')]] }),
            JavaScript: add({ Names: [S('init'), add({ S: N('JavaScript'), JS: S(`var dokumen = "${prefix}";`) })] }),
          })
        );
        doc.insertEmbeddedFile('data.csv', doc.addEmbeddedFile('data.csv', 'text/csv', Buffer.from(`isi ${prefix}`), new Date(0), new Date(0), true));
        const bab1 = bookmark(`${prefix} Bab 1`, p1);
        chain(bab1, [bookmark('1.1 Formulir', p2), bookmark('1.2 Layer', null, { Dest: S('bab3') })]);
        const bab2 = bookmark(`${prefix} Bab 2`, p4);
        chain(bab2, [bookmark('2.1 Akhir', p5)], false);
        setBookmarks([bab1, bab2, bookmark('Situs', null, { A: D({ S: N('URI'), URI: S('https://contoh.id') }) })]);
        root.put('PageLabels', D({ Nums: [0, D({ S: N('r') }), 2, D({ S: N('D') }), 3, D({ S: N('D'), P: S('Lamp-'), St: 5 })] }));
        root.put('OpenAction', [p2, N('Fit')]);
        const thread = add({ Type: N('Thread'), I: D({ Title: S(`Artikel ${prefix}`) }) });
        const beads = [p1, p3, p5].map((page) => add({ Type: N('Bead'), P: page, R: [72, 100, 300, 400], T: thread }));
        beads.forEach((bead, i) => {
          bead.put('N', beads[(i + 1) % 3]);
          bead.put('V', beads[(i + 2) % 3]);
          bead.get('P').put('B', [bead]);
        });
        thread.put('F', beads[0]);
        root.put('Threads', [thread]);
      },
      saveOptions
    );
  }

  /** Tiga halaman bertag: paragraf dan tautan, lalu tabel yang bersambung ke halaman berikutnya (dengan satu sel kosong), lalu gambar. */
  function makeTagged(name) {
    return build(name, ({ doc, root, N, S, D, add, annot, page, goTo }) => {
      const text = (tag, mcid, y, value) => `/${tag} <</MCID ${mcid}>> BDC BT /F1 14 Tf 72 ${y} Td (${value}) Tj ET EMC`;
      const p1 = page(text('P', 0, 700, 'Paragraf pembuka'));
      const p2 = page([text('TH', 0, 700, 'Kebun'), text('TD', 1, 680, 'Tandun')].join('\n'));
      const p3 = page([text('TD', 0, 700, 'Rokan'), '/Figure <</MCID 1>> BDC 0 0 1 rg 72 400 100 100 re f EMC'].join('\n'));
      const tree = add({ Type: N('StructTreeRoot'), RoleMap: D({ Alinea: N('P') }) });
      const elem = (role, parent, extra = {}) => add({ Type: N('StructElem'), S: N(role), P: parent, ...extra });
      const article = elem('Document', tree);
      const paragraph = elem('Alinea', article, { Pg: p1, K: 0 });
      const link = elem('Link', article, { Pg: p1 });
      const pin = annot(p1, 'Link', [72, 600, 200, 620], { A: goTo(p3), StructParent: 3 });
      link.put('K', D({ Type: N('OBJR'), Obj: pin, Pg: p1 }));
      const table = elem('Table', article);
      const rows = [0, 1, 2].map(() => elem('TR', table));
      const cells = [
        elem('TH', rows[0], { Pg: p2, K: 0, ID: S('kol-1') }),
        elem('TD', rows[1], { Pg: p2, K: 1, A: D({ O: N('Table'), Headers: [S('kol-1')] }) }),
        elem('TD', rows[2], { Pg: p3, K: 0, A: D({ O: N('Table'), Headers: [S('kol-1')] }) }),
      ];
      rows.forEach((row, i) => row.put('K', [cells[i], ...(i === 2 ? [elem('TD', row)] : [])]));
      table.put('K', rows);
      const figure = elem('Figure', article, { Pg: p3, K: 1, Alt: S('Grafik produksi'), A: D({ O: N('Layout'), BBox: [72, 400, 172, 500] }) });
      article.put('K', [paragraph, link, table, figure]);
      tree.put('K', [article]);
      [p1, p2, p3].forEach((pg, i) => pg.put('StructParents', i));
      tree.put('ParentTree', add({ Nums: [0, [paragraph], 1, [cells[0], cells[1]], 2, [cells[2], figure], 3, link] }));
      tree.put('ParentTreeNextKey', 4);
      tree.put('IDTree', add({ Names: [S('kol-1'), cells[0]] }));
      root.put('StructTreeRoot', tree);
      root.put('MarkInfo', D({ Marked: doc.newBoolean(true) }));
    });
  }

  /** Halaman dengan tanda tangan digital berbentuk kotak hijau di halaman pertama. */
  const makeSigned = (name, lines) =>
    makePlain(name, lines, ({ root, N, S, D, add, form, annot }, pages) => {
      const value = add({ Type: N('Sig'), Filter: N('Adobe.PPKLite'), SubFilter: N('adbe.pkcs7.detached'), ByteRange: [0, 10, 20, 10], Contents: S('SIDIK-RAHASIA') });
      const field = annot(pages[0], 'Widget', [300, 100, 400, 150], { FT: N('Sig'), T: S('ttd'), V: value, F: 132, AP: D({ N: form(100, 50, '0 0.6 0 rg 0 0 100 50 re f') }) });
      root.put('AcroForm', add({ Fields: [field], SigFlags: 3 }));
    });

  /** Gambar RGB dengan satu warna, atau derau seperti foto bila warnanya tidak disebut. */
  function pixels(w, h, color = null) {
    const data = Buffer.alloc(w * h * 3);
    let seed = 7;
    for (let i = 0; i < data.length; i++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      data[i] = color ? color[i % 3] : (i / 90 + (seed >> 16) % 90) % 256;
    }
    return data;
  }
  function imageFile(name, w, h, color) {
    const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false);
    const [data, stride, target] = [pixels(w, h, color), pix.getStride(), pix.getPixels()];
    for (let y = 0; y < h; y++) target.set(data.subarray(y * w * 3, (y + 1) * w * 3), y * stride);
    fs.writeFileSync(p(name), Buffer.from(/png$/.test(name) ? pix.asPNG() : pix.asJPEG(90)));
    pix.destroy();
    return p(name);
  }

  /**
   * Foto dengan masker tembus pandang, XObject dengan Resources terpisah, dan stempel. Semua kamusnya merujuk objek
   * lain; aliran seperti inilah yang datanya hilang bila MuPDF menomori ulang objek dokumen yang sudah disentuh.
   */
  function makePhotos(name, count, { side = 60, noise = true } = {}) {
    return build(name, ({ doc, N, S, D, add, font, form, annot, page }) => {
      for (const i of range(count)) {
        const mask = doc.addRawStream(Buffer.alloc(side * side, 255), D({ Type: N('XObject'), Subtype: N('Image'), Width: side, Height: side, ColorSpace: N('DeviceGray'), BitsPerComponent: 8 }));
        const photo = doc.addRawStream(pixels(side, side, noise ? null : [200, 40, 40]), D({ Type: N('XObject'), Subtype: N('Image'), Width: side, Height: side, ColorSpace: N('DeviceRGB'), BitsPerComponent: 8, SMask: mask }));
        const block = form(100, 50, `0 0 1 rg 0 0 100 50 re f BT /F1 12 Tf 1 g 5 20 Td (Blok ${i + 1}) Tj ET`, { Resources: add({ Font: D({ F1: font }) }) });
        const pg = page(`q 400 0 0 400 90 300 cm /Foto Do Q q 1 0 0 1 90 200 cm /Blok Do Q BT /F1 20 Tf 90 750 Td (Foto ${i + 1}) Tj ET`, { resources: { XObject: D({ Foto: photo, Blok: block }) } });
        annot(pg, 'Stamp', [300, 200, 400, 250], { Contents: S('stempel'), AP: D({ N: form(100, 50, '1 0 0 rg 0 0 100 50 re f', { Resources: add({ Font: D({ F1: font }) }) }) }) });
      }
    });
  }

  /** Empat bidang warna, gradasi, tulisan, kotak isian, dan komentar, supaya letak dan arah halaman terlihat dari pikselnya. */
  function makeQuarters(name, list) {
    const shades = [[1, 0, 0], [0, 0.6, 0], [0, 0, 1], [1, 0.8, 0]];
    return build(name, ({ root, N, S, D, add, form, annot, page, goTo, bookmark, setBookmarks, font }) => {
      const pages = list.map(({ text, size = [595, 842], rotate = 0, crop = null }) => {
        const [x0, y0, x1, y1] = crop || [0, 0, ...size];
        const [w, h] = [(x1 - x0) / 2, (y1 - y0) / 2];
        const boxes = shades.map((rgb, i) => `${rgb.join(' ')} rg ${x0 + (i % 2) * w} ${y0 + (i >> 1) * h} ${w} ${h} re f`);
        const blend = D({ FunctionType: 2, Domain: [0, 1], C0: [1, 1, 1], C1: [0, 0.8, 0.8], N: 1 });
        const shading = D({ ShadingType: 2, ColorSpace: N('DeviceRGB'), Coords: [x0 + w / 2, 0, x0 + w * 1.5, 0], Function: blend });
        const fade = add({ Type: N('Pattern'), PatternType: 2, Shading: shading });
        const middle = `/Pattern cs /Gradasi scn ${x0 + w / 2} ${y0 + h / 2} ${w} ${h} re f`;
        const obj = page(`${boxes.join('\n')}\n${middle}\n0 g BT /F1 20 Tf ${x0 + w * 0.6} ${y0 + h} Td (${text}) Tj ET`, { size, rotate, crop, resources: { Pattern: D({ Gradasi: fade }) } });
        annot(obj, 'Square', [x0 + 10, y0 + 10, x0 + 60, y0 + 40], { Contents: S(`kotak ${text}`), AP: D({ N: form(50, 30, '0 g 0 0 50 30 re f') }) });
        return obj;
      });
      const field = annot(pages[0], 'Widget', [100, 100, 200, 120], { FT: N('Tx'), T: S('isian'), V: S('Isi'), DA: S('/F1 12 Tf 0 g'), AP: D({ N: form(100, 20, '/Tx BMC 1 0 1 rg 0 0 100 20 re f EMC') }) });
      root.put('AcroForm', add({ Fields: [field], DR: D({ Font: D({ F1: font }) }) }));
      annot(pages[0], 'Link', [50, 700, 150, 720], { A: goTo(pages[pages.length - 1], N('XYZ'), 60, 400, 0), Border: [0, 0, 0] });
      setBookmarks(pages.map((pg, i) => bookmark(list[i].text, null, { Dest: [pg, N('XYZ'), 60, 400, 0] })));
    });
  }

  return { build, makePlain, makeRich, makeTagged, makeSigned, makePhotos, makeQuarters, imageFile };
}

/** BMP, GIF, dan TIFF satu warna; ditulis sendiri karena MuPDF hanya bisa menulis PNG dan JPEG. */
const imageFormats = {
  bmp(w, h, [r, g, b]) {
    const stride = Math.ceil((w * 3) / 4) * 4;
    const head = Buffer.alloc(54);
    head.write('BM');
    [[54 + stride * h, 2], [54, 10], [40, 14], [w, 18], [h, 22], [stride * h, 34]].forEach(([value, at]) => head.writeUInt32LE(value, at));
    head.writeUInt16LE(1, 26);
    head.writeUInt16LE(24, 28);
    const row = Buffer.alloc(stride);
    for (let x = 0; x < w; x++) row.set([b, g, r], x * 3);
    return Buffer.concat([head, ...range(h).map(() => row)]);
  },
  gif(w, h, color) {
    // Setiap piksel satu kode 8 bit; tabel dikosongkan berkala supaya lebar kodenya tidak pernah bertambah
    const codes = range(w * h).flatMap((i) => (i % 100 ? [0] : [0x80, 0]));
    codes.push(0x81);
    const blocks = range(Math.ceil(codes.length / 255)).flatMap((i) => [codes.slice(i * 255, (i + 1) * 255).length, ...codes.slice(i * 255, (i + 1) * 255)]);
    const size = [w & 255, w >> 8, h & 255, h >> 8];
    return Buffer.from([...Buffer.from('GIF89a'), ...size, 0xf6, 0, 0, ...color, ...Buffer.alloc(127 * 3), 0x2c, 0, 0, 0, 0, ...size, 0, 7, ...blocks, 0, 0x3b]);
  },
  tiff(w, h, color) {
    const entries = [[256, 4, 1, w], [257, 4, 1, h], [258, 3, 3, 122], [259, 3, 1, 1], [262, 3, 1, 2], [273, 4, 1, 128], [277, 3, 1, 3], [278, 4, 1, h], [279, 4, 1, w * h * 3]];
    const head = Buffer.alloc(128);
    head.write('II*\0', 'latin1');
    head.writeUInt32LE(8, 4);
    head.writeUInt16LE(entries.length, 8);
    entries.forEach(([tag, type, count, value], i) => {
      head.writeUInt16LE(tag, 10 + i * 12);
      head.writeUInt16LE(type, 12 + i * 12);
      head.writeUInt32LE(count, 14 + i * 12);
      head.writeUInt32LE(value, 18 + i * 12);
    });
    [122, 124, 126].forEach((at) => head.writeUInt16LE(8, at));
    return Buffer.concat([head, Buffer.from(range(w * h).flatMap(() => color))]);
  },
};

async function runTests() {
  const mupdf = await core.getMuPDF();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-pages-test-'));
  const p = (...names) => path.join(tmp, ...names);
  const { open, use, itemsOf, describe, texts, outline, attachments, everything, assertSound, painter, isColor, likeness, assertSameLook, tags, fingerprint, pageTexts } = createReader(mupdf);
  const { build, makePlain, makeRich, makeTagged, makeSigned, makePhotos, makeQuarters, imageFile } = createBuilder(mupdf, p);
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
  /** Hasil harus berhasil, dan filenya harus utuh. */
  const good = (result, password) => {
    assert.equal(result.ok, true, result.error);
    if (result.outputPath) {
      assert.equal(result.outputSize, fs.statSync(result.outputPath).size);
      if (/\.pdf$/i.test(result.outputPath)) assertSound(result.outputPath, password);
    }
    return result;
  };
  const warned = (result, pattern) => assert.ok((result.warnings || []).some((w) => pattern.test(w)), `peringatan ${pattern}: ${JSON.stringify(result.warnings)}`);
  /** Engine mencatat kesalahan teknis di konsol; untuk masukan yang memang rusak catatannya tidak perlu tampil. */
  async function quietly(fn) {
    const original = console.error;
    console.error = () => {};
    try {
      return await fn();
    } finally {
      console.error = original;
    }
  }
  const near = (actual, expected, tolerance = 0.6) => {
    assert.equal(actual.length, expected.length);
    actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) <= tolerance, `${actual} seharusnya ${expected}`));
  };
  const ENGLISH = /\b(the|not|no|cannot|can't|failed|invalid|unknown|unable|missing|password is|object|undefined|error|exception|such file|of null|is a)\b/i;
  const bad = (result, pattern) => {
    assert.equal(result.ok, false, 'harus gagal');
    assert.match(result.error, pattern);
    assert.doesNotMatch(result.error, ENGLISH);
    return result;
  };

  const { inPlace } = engine;
  /** Dokumen berjurnal seperti di pembaca: step() satu langkah yang bisa diurungkan, save() cara sesi pembaca menyimpannya. */
  function openLive(file, password = '') {
    const doc = open(file, password);
    doc.enableJournal();
    const gone = [];
    const step = (fn) => {
      doc.beginOperation('uji');
      try {
        const result = fn(doc);
        doc.endOperation();
        gone.push(...(result?.gone || []));
        return result;
      } catch (err) {
        doc.abandonOperation();
        throw err;
      }
    };
    const save = (name) => {
      doc.beginOperation('simpan');
      if (gone.length) inPlace.flattenSignatures(doc);
      gone.forEach((id) => doc.deleteObject(id));
      doc.endOperation();
      fs.writeFileSync(p(name), core.serializePdf(doc, { garbage: 2 }).bytes);
      doc.destroy();
      assertSound(p(name), password);
      return p(name);
    };
    return { doc, step, save };
  }
  /** Jalankan fn(dokumen, sumber) dengan file sumber yang dibuka dan ditutup pemanggil, seperti di sesi pembaca. */
  const withSource = (file, fn, password) => (doc) => use(file, (src) => fn(doc, src), password);

  console.log('\nMenjalankan pengujian engine halaman (pdf-pages-engine)...\n');
  try {
    const richA = makeRich('Kontrak A.pdf', 'A');
    const richB = makeRich('Kontrak B.pdf', 'B');
    const LOCK = 'encrypt=aes-256,user-password=buka,owner-password=pemilik,permissions=-4';
    const locked = makeRich('Terkunci.pdf', 'K', `compress,${LOCK}`);
    const signed = makeSigned('Bertanda.pdf', ['Satu', 'Dua', 'Tiga']);

    // ------------------------------------------------------------------ GABUNG
    await test('Gabung mempertahankan komentar, tautan, formulir, daftar isi, label, layer, lampiran, dan artikel', async () => {
      const r = good(await engine.mergePdfs({ items: [{ filePath: richA }, { filePath: richB }], outputPath: p('gabung.pdf') }));
      assert.equal(r.totalPages, 10);
      assert.deepEqual(r.files.map((f) => [f.fileName, f.firstPage, f.pageCount]), [['Kontrak A.pdf', 0, 5], ['Kontrak B.pdf', 5, 5]]);
      assertSameLook(r.outputPath, [...range(5).map((i) => [richA, i]), ...range(5).map((i) => [richB, i])]);

      const before = [...describe(richA), ...describe(richB)];
      const after = describe(r.outputPath);
      after.forEach((page, i) => {
        for (const key of ['text', 'label', 'size', 'rotate', 'notes']) assert.deepEqual(page[key], before[i][key], `${key} halaman ${i + 1}`);
        assert.deepEqual(page.links, before[i].links.map((link) => (typeof link === 'number' && i >= 5 ? link + 5 : link)), `tautan halaman ${i + 1}`);
      });
      assert.deepEqual(after[0].links, [2, 4, 'https://contoh.id/A']);
      assert.deepEqual(after[1].fields, before[1].fields);
      assert.deepEqual(after[6].fields, ['nama_2 = Nilai B', 'harga_2 = 10', 'jumlah_2 = 3', 'total_2 = 13', 'alamat_2.kota = Medan', 'pilihan_2 = Ya', 'pilihan_2 = Ya', 'kepala_2 = Kop']);
      warned(r, /Kolom formulir.*nama → nama_2/);

      const part = (letter, first) => [`Kontrak ${letter} → ${first}`, `  ${letter} Bab 1 → ${first}`, `    1.1 Formulir → ${first + 1}`, `    1.2 Layer → ${first + 2}`, `  ${letter} Bab 2 → ${first + 3}`, `    2.1 Akhir → ${first + 4}`, '  Situs → https://contoh.id'];
      assert.deepEqual(outline(r.outputPath), [...part('A', 0), ...part('B', 5)]);
      assert.deepEqual(attachments(r.outputPath), { 'data.csv': 'isi A', 'data (2).csv': 'isi B' });

      use(r.outputPath, (doc) => {
        assert.deepEqual(itemsOf(doc.getTrailer().get('Root', 'OCProperties', 'D', 'Order')).map((layer) => layer.get('Name').asString()), ['Layer A', 'Layer B']);
        const form = doc.getTrailer().get('Root', 'AcroForm');
        assert.equal(form.get('CO').length, 2, 'urutan hitung kedua dokumen');
        assert.match(form.get('CO').get(1).get('AA', 'C', 'JS').asString(), /"harga_2", "jumlah_2"/, 'rumus memakai kolom dokumennya sendiri');
        const threads = itemsOf(doc.getTrailer().get('Root', 'Threads'));
        assert.deepEqual(threads.map((t) => t.get('F', 'P').asIndirect()), [doc.findPage(0).asIndirect(), doc.findPage(5).asIndirect()]);
        const [highlight] = itemsOf(doc.findPage(5).get('Annots'));
        assert.equal(highlight.get('Popup', 'Parent').asIndirect(), highlight.asIndirect(), 'jendela komentar tetap milik komentarnya');
      });
    });

    await test('Gabung sebagian halaman: isi, bookmark, dan tautan halaman yang tidak dipilih hilang sampai bersih', async () => {
      const r = good(await engine.mergePdfs({ items: [{ filePath: richA, pageRange: '1, 3' }, { filePath: richB, pageRange: '2' }], addBookmarks: false, outputPath: p('sebagian.pdf') }));
      const after = describe(r.outputPath);
      assert.deepEqual(after.map((page) => page.text), ['A-1 halaman', 'A-3 halaman', texts(richB)[1]]);
      assert.deepEqual(after.map((page) => page.links), [[1, 'https://contoh.id/A'], [1], []]);
      assert.deepEqual(outline(r.outputPath), ['A Bab 1 → 0', '  1.2 Layer → 1', 'Situs → https://contoh.id', 'B Bab 1 → 2', '  1.1 Formulir → 2', 'Situs → https://contoh.id']);
      const content = everything(r.outputPath);
      for (const removed of ['A-2 halaman', 'A-4 halaman', 'A-5 halaman', 'B-1 halaman', 'B-3 halaman', 'kotak A', 'Nilai A']) assert.ok(!content.includes(removed), `"${removed}" masih ada di dalam file`);
    });

    await test('Halaman antarfile bisa diselang-seling: isi, tautan, daftar isi, dan formulir tetap menunjuk halaman yang benar', async () => {
      const pageOrder = [[1, 0], [0, 2], [0, 0], [1, 1], [0, 1], [1, 4], [1, 3], [1, 2], [0, 4], [0, 3]];
      const items = [{ filePath: richA }, { filePath: richB }];
      const r = good(await engine.mergePdfs({ items, pageOrder, outputPath: p('selang.pdf') }));
      assert.equal(r.totalPages, 10);
      assertSameLook(r.outputPath, pageOrder.map(([item, page]) => [items[item].filePath, page]));
      const before = [describe(richA), describe(richB)];
      const at = (item, page) => pageOrder.findIndex(([i, n]) => i === item && n === page);
      describe(r.outputPath).forEach((page, i) => {
        const [item, from] = pageOrder[i];
        const was = before[item][from];
        for (const key of ['text', 'label', 'size', 'rotate', 'notes']) assert.deepEqual(page[key], was[key], `${key} halaman ${i + 1}`);
        assert.deepEqual(page.links, was.links.map((link) => (typeof link === 'number' ? at(item, link) : link)), `tautan halaman ${i + 1}`);
        assert.equal(page.fields.length, was.fields.length, `formulir halaman ${i + 1}`);
      });
      const part = (letter, item) => [`Kontrak ${letter} → ${Math.min(...range(5).map((n) => at(item, n)))}`, `  ${letter} Bab 1 → ${at(item, 0)}`, `    1.1 Formulir → ${at(item, 1)}`, `    1.2 Layer → ${at(item, 2)}`, `  ${letter} Bab 2 → ${at(item, 3)}`, `    2.1 Akhir → ${at(item, 4)}`, '  Situs → https://contoh.id'];
      assert.deepEqual(outline(r.outputPath), [...part('A', 0), ...part('B', 1)]);
      assert.deepEqual(r.files.map((f) => [f.fileName, f.firstPage]), [['Kontrak A.pdf', 1], ['Kontrak B.pdf', 0]]);
    });

    await test('Susunan antarfile: halaman yang dibuang hilang sampai bersih, halaman ganda mandiri, dan null berarti seluruh file', async () => {
      const r = good(await engine.mergePdfs({ items: [{ filePath: richA }, { filePath: richB }], pageOrder: [[0, 4], [1, 1], [0, 0], [0, 4]], addBookmarks: false, outputPath: p('selang-sebagian.pdf') }));
      assert.deepEqual(describe(r.outputPath).map((page) => page.text), [texts(richA)[4], texts(richB)[1], texts(richA)[0], texts(richA)[4]]);
      const content = everything(r.outputPath);
      for (const removed of ['A-2 halaman', 'A-3 halaman', 'A-4 halaman', 'B-1 halaman', 'B-3 halaman', 'kotak A', 'Nilai A']) assert.ok(!content.includes(removed), `"${removed}" masih ada di dalam file`);

      const whole = good(await engine.mergePdfs({ items: [{ filePath: richA }, { filePath: richB }], pageOrder: [[0, 1], [1, null], [0, 0]], outputPath: p('selang-utuh.pdf') }));
      assert.deepEqual(texts(whole.outputPath), [texts(richA)[1], ...texts(richB), texts(richA)[0]]);
      // Urutan yang sama dengan urutan file tidak boleh berbeda hasilnya dari penggabungan biasa.
      const plain = good(await engine.mergePdfs({ items: [{ filePath: richA }, { filePath: richB }], pageOrder: [...range(5).map((n) => [0, n]), [1, null]], outputPath: p('selang-lurus.pdf') }));
      assert.deepEqual(describe(plain.outputPath), describe(p('gabung.pdf')));
    });

    await test('Susunan antarfile yang tidak cocok ditolak tanpa menulis file', async () => {
      const merge = (pageOrder) => engine.mergePdfs({ items: [{ filePath: richA }, { filePath: richB }], pageOrder, outputPath: p('salah.pdf') });
      const outside = bad(await merge([[0, 0], [1, 5]]), /Kontrak B\.pdf.*Halaman 6 tidak ada\. Dokumen ini hanya punya 5 halaman/);
      assert.equal(outside.itemIndex, 1);
      for (const order of [[], [[0, 0]], [[0, 0], [1, 0], [2, 0]], [[0, 0], [1, null], [1, 2]]]) bad(await merge(order), /Susunan halaman tidak cocok/);
      assert.ok(!fs.existsSync(p('salah.pdf')));
    });

    await test('Halaman di luar dokumen dijawab kalimat Indonesia dan tidak ada file yang ditulis', async () => {
      for (const [text, pattern] of [['9', /Halaman 9 tidak ada\. Dokumen ini hanya punya 5 halaman/], ['2-x', /tidak dikenali/], ['abc', /tidak dikenali/]]) {
        const merged = bad(await engine.mergePdfs({ items: [{ filePath: richA }, { filePath: richB, pageRange: text }], outputPath: p('salah.pdf') }), pattern);
        assert.match(merged.error, /Kontrak B\.pdf/);
        assert.equal(merged.itemIndex, 1);
        bad(await engine.splitPdf({ filePath: richA, mode: 'extract', rangeText: text, outputDir: p('salah') }), pattern);
        bad(await engine.splitPdf({ filePath: richA, mode: 'ranges', rangeText: `1-2; ${text}`, outputDir: p('salah') }), pattern);
        bad(await engine.resizePages({ filePath: richA, pageRange: text, outputPath: p('salah.pdf') }), pattern);
        bad(await engine.imposePages({ filePath: richA, pageRange: text, outputPath: p('salah.pdf') }), pattern);
      }
      assert.ok(!fs.existsSync(p('salah.pdf')) && !fs.existsSync(p('salah')));
    });

    await test('Gambar png, jpg, bmp, gif, dan tiff bisa digabung dan benar-benar tampil, bukan halaman kosong', async () => {
      const colors = { png: [200, 30, 30], jpg: [30, 140, 60], bmp: [30, 60, 200], gif: [240, 140, 20], tif: [120, 30, 160] };
      const files = [imageFile('merah.png', 300, 200, colors.png), imageFile('hijau.jpg', 300, 200, colors.jpg), p('biru.bmp'), p('jingga.gif'), p('ungu.tif')];
      fs.writeFileSync(p('biru.bmp'), imageFormats.bmp(300, 200, colors.bmp));
      fs.writeFileSync(p('jingga.gif'), imageFormats.gif(300, 200, colors.gif));
      fs.writeFileSync(p('ungu.tif'), imageFormats.tiff(300, 200, colors.tif));
      const photos = makePhotos('foto.pdf', 2);
      const r = good(await engine.mergePdfs({ items: [{ filePath: photos }, ...files.map((filePath) => ({ filePath }))], outputPath: p('gambar.pdf') }));
      assert.equal(r.totalPages, 7);
      assertSameLook(r.outputPath, [[photos, 0], [photos, 1]]);
      assert.deepEqual(describe(r.outputPath).slice(2).map((page) => page.size), range(5).map(() => [842, 595]), 'gambar mendatar di kertas A4 mendatar');
      use(r.outputPath, (doc) =>
        Object.entries(colors).forEach(([type, color], i) => {
          const at = painter(doc, i + 2);
          assert.ok(isColor(at(at.width / 2, at.height / 2), color), `${type}: ${at(at.width / 2, at.height / 2)}`);
          assert.ok(isColor(at(3, 3), [255, 255, 255]), `${type}: tepi kertas putih`);
        })
      );
      fs.writeFileSync(p('rusak.png'), 'bukan gambar');
      const broken = await quietly(() => engine.mergePdfs({ items: [{ filePath: photos }, { filePath: p('rusak.png') }], outputPath: p('salah.pdf') }));
      bad(broken, /^"rusak\.png": [^"]*(rusak|tidak didukung)/);
      assert.deepEqual([broken.code, broken.itemIndex], ['INVALID', 1]);
    });

    await test('Gabung file terkunci dan bertanda tangan: hasil terbuka tanpa password dan keduanya diberi tahu', async () => {
      const r = good(await engine.mergePdfs({ items: [{ filePath: signed }, { filePath: locked, password: 'buka' }], outputPath: p('terbuka.pdf') }));
      warned(r, /tidak diproteksi password.*Terkunci\.pdf/);
      warned(r, /Tanda tangan digital tidak berlaku lagi.*Bertanda\.pdf/);
      assert.deepEqual(texts(r.outputPath), [...texts(signed), ...texts(locked, 'buka')]);
      use(r.outputPath, (doc) => {
        assert.equal(core.isEncrypted(doc), false);
        assert.equal(core.hasDigitalSignatures(doc), false, 'tidak ada tanda tangan yang tampak sah padahal sudah batal');
        assert.ok(isColor(painter(doc, 0)(350, 842 - 125), [0, 153, 0]), 'gambar tanda tangan tetap terlihat');
      });
      assert.ok(!everything(r.outputPath).includes('SIDIK-RAHASIA'));
    });

    await test('Ratusan bookmark sebaris dan halaman yang saling bertautan tergabung utuh', async () => {
      const n = 300;
      const long = makePlain('panjang.pdf', range(n).map((i) => `Lembar ${i + 1}`), ({ annot, goTo, bookmark, setBookmarks }, pages) => {
        pages.forEach((page, i) => {
          if (i) annot(page, 'Link', [60, 20, 100, 40], { A: goTo(pages[i - 1]) });
          if (i < n - 1) annot(page, 'Link', [120, 20, 160, 40], { A: goTo(pages[i + 1]) });
        });
        setBookmarks(pages.map((page, i) => bookmark(`Bagian ${i + 1}`, page)));
      });
      const r = good(await engine.mergePdfs({ items: [{ filePath: long }, { filePath: long }], outputPath: p('panjang-2.pdf') }));
      const after = describe(r.outputPath);
      assert.equal(after.length, 2 * n);
      after.forEach((page, i) => {
        assert.equal(page.text, `Lembar ${(i % n) + 1}`);
        assert.deepEqual(page.links, [...(i % n ? [i - 1] : []), ...(i % n < n - 1 ? [i + 1] : [])]);
      });
      const lines = outline(r.outputPath);
      assert.equal(lines.length, 2 * (n + 1));
      assert.equal(lines[lines.length - 1], `  Bagian ${n} → ${2 * n - 1}`);
      const single = await engine.splitPdf({ filePath: long, mode: 'extract', rangeText: '150', outputDir: p('satu') });
      assert.ok(single.files[0].size < 3000, `satu halaman dari ${n} halaman: ${single.files[0].size} byte`);
    });

    await test('Gabung menyebut file yang bermasalah dan alasannya', async () => {
      const merge = (filePath, password) => engine.mergePdfs({ items: [{ filePath: richA }, { filePath, password }], outputPath: p('salah.pdf') });
      fs.writeFileSync(p('palsu.pdf'), 'bukan pdf');
      const check = (result, pattern, code, filePath) => {
        bad(result, pattern);
        assert.deepEqual([result.code, result.itemIndex, result.filePath], [code, 1, filePath]);
      };
      check(await merge(locked), /Terkunci\.pdf.*password/i, 'PASSWORD_REQUIRED', locked);
      check(await merge(locked, 'keliru'), /Terkunci\.pdf.*salah/i, 'PASSWORD_WRONG', locked);
      check(await merge(p('hilang.pdf')), /hilang\.pdf.*tidak ditemukan/, 'NOT_FOUND', p('hilang.pdf'));
      check(await quietly(() => merge(p('palsu.pdf'))), /palsu\.pdf.*bukan dokumen PDF/, 'INVALID', p('palsu.pdf'));
      bad(await merge(null), /File ke-2 belum dipilih/);
      bad(await engine.mergePdfs({ items: [] }), /Tambahkan file/);
      assert.ok(!fs.existsSync(p('salah.pdf')));
    });

    await test('Gabung formulir: font senama tetap font masing-masing; data yang tidak cocok lagi dibuang dan diberitahukan', async () => {
      const makeForm = (name, fontName) =>
        build(name, ({ doc, root, N, S, D, add, annot, page }) => {
          const font = doc.addSimpleFont(new mupdf.Font(fontName));
          const field = annot(page(''), 'Widget', [50, 700, 250, 720], { FT: N('Tx'), T: S(fontName), V: S('abc') });
          const extra = { XFA: doc.addStream('<xdp/>', {}) };
          root.put('AcroForm', add({ Fields: [field], DR: D({ Font: D({ Utama: font }) }), DA: S('/Utama 12 Tf 0 g'), ...extra }));
          root.put('Perms', D({ UR3: add({ Type: N('Sig') }) }));
          root.put('Collection', D({ Type: N('Collection') }));
        });
      const r = good(await engine.mergePdfs({ items: [{ filePath: makeForm('f1.pdf', 'Helvetica') }, { filePath: makeForm('f2.pdf', 'Times-Roman') }], outputPath: p('font.pdf') }));
      use(r.outputPath, (doc) => {
        const form = doc.getTrailer().get('Root', 'AcroForm');
        const fontOf = (index) => {
          const own = doc.loadPage(index).getWidgets()[0].getObject().getInheritable('DA');
          const name = /\/(\S+) 12 Tf/.exec((own.isNull() ? form.get('DA') : own).asString())[1];
          return form.get('DR', 'Font', name, 'BaseFont').asName();
        };
        assert.deepEqual([fontOf(0), fontOf(1)], ['Helvetica', 'Times-Roman']);
      });
      warned(r, /XFA dihapus/);
      warned(r, /portofolio/);
      assert.doesNotMatch(everything(r.outputPath), /\/XFA|\/Perms|\/Collection/);
      const alone = good(await engine.mergePdfs({ items: [{ filePath: p('f1.pdf') }, { filePath: signed }], outputPath: p('font-2.pdf') }));
      warned(alone, /XFA dihapus/);
      assert.doesNotMatch(everything(alone.outputPath), /\/XFA/);
    });

    await test('Satu file saja juga bisa dijadikan PDF baru, termasuk satu gambar', async () => {
      const copy = good(await engine.mergePdfs({ items: [{ filePath: richA }], outputPath: p('tunggal.pdf') }));
      assert.deepEqual([copy.totalPages, copy.sourceCount, copy.warnings], [5, 1, undefined]);
      assert.deepEqual(describe(copy.outputPath), describe(richA));
      assert.deepEqual(outline(copy.outputPath), outline(richA), 'daftar isi tidak dibungkus nama file');
      const picture = good(await engine.mergePdfs({ items: [{ filePath: imageFile('tunggal.jpg', 200, 300, [20, 90, 200]) }], outputPath: p('tunggal-gambar.pdf') }));
      use(picture.outputPath, (doc) => assert.ok(isColor(painter(doc, 0)(297, 421), [20, 90, 200])));
    });

    await test('Hasil gabungan boleh menimpa salah satu sumbernya', async () => {
      const [first, second] = [makePlain('timpa-1.pdf', ['Kesatu']), makePlain('timpa-2.pdf', ['Kedua'])];
      good(await engine.mergePdfs({ items: [{ filePath: first }, { filePath: second }], outputPath: first }));
      assert.deepEqual(texts(first), ['Kesatu', 'Kedua']);
      assert.deepEqual(texts(second), ['Kedua']);
    });

    // ------------------------------------------------------------------- PISAH
    await test('Pisah mempertahankan semua milik halamannya; rujukan ke halaman lain hilang bersih', async () => {
      const r = await engine.splitPdf({ filePath: richA, mode: 'every', everyN: 1, outputDir: p('satuan') });
      assert.equal(r.ok, true, r.error);
      assert.deepEqual(r.files.map((f) => f.fileName), range(5).map((i) => `Kontrak A_hal-${i + 1}.pdf`));
      const before = describe(richA);
      const links = [['https://contoh.id/A'], [], [0], [], []];
      const contents = ['A Bab 1 → 0|Situs', 'A Bab 1 → 0|  1.1 Formulir → 0|Situs', 'A Bab 1 → 0|  1.2 Layer → 0|Situs', 'A Bab 2 → 0|Situs', 'A Bab 2 → 0|  2.1 Akhir → 0|Situs'];
      r.files.forEach((file, i) => {
        assertSound(file.outputPath);
        assertSameLook(file.outputPath, [[richA, i]]);
        const [page, ...more] = describe(file.outputPath);
        assert.equal(more.length, 0);
        for (const key of ['text', 'label', 'size', 'rotate', 'notes', 'fields']) assert.deepEqual(page[key], before[i][key], `${key} halaman ${i + 1}`);
        assert.deepEqual(page.links, links[i], `tautan halaman ${i + 1}`);
        assert.equal(outline(file.outputPath).join('|').replace(/Situs.*$/, 'Situs'), contents[i]);
        const content = everything(file.outputPath);
        range(5).filter((other) => other !== i).forEach((other) => assert.ok(!content.includes(`A-${other + 1} halaman`), `isi halaman ${other + 1} tertinggal di file ${i + 1}`));
      });
      use(r.files[2].outputPath, (doc) => assert.equal(doc.getLayerName(0), 'Layer A'));
      assert.deepEqual(attachments(r.files[0].outputPath), { 'data.csv': 'isi A' });
      warned(r, /1 lampiran dokumen ikut disertakan/);
    });

    await test('Pisah menurut bookmark: nama file dari judulnya, aman untuk Windows, dan tidak saling menimpa', async () => {
      const file = makePlain('Buku.pdf', range(6).map((i) => `Isi ${i + 1}`), ({ bookmark, setBookmarks }, pages) => {
        setBookmarks([[1, 'Bagian: A/B?'], [2, 'CON'], [4, 'Laporan'], [5, 'laporan']].map(([i, title]) => bookmark(title, pages[i])));
      });
      const r = await engine.splitPdf({ filePath: file, mode: 'bookmarks', outputDir: p('bab') });
      assert.equal(r.ok, true, r.error);
      assert.deepEqual(r.files.map((f) => [f.fileName, f.firstPage, f.lastPage]), [['Buku_awal.pdf', 1, 1], ['Bagian_ A_B_.pdf', 2, 2], ['_CON.pdf', 3, 4], ['Laporan.pdf', 5, 5], ['laporan (2).pdf', 6, 6]]);
      assert.deepEqual(r.files.map((f) => texts(f.outputPath)), [['Isi 1'], ['Isi 2'], ['Isi 3', 'Isi 4'], ['Isi 5'], ['Isi 6']]);
      assert.deepEqual(fs.readdirSync(p('bab')).sort(), r.files.map((f) => f.fileName).sort());
      const deep = await engine.splitPdf({ filePath: richA, mode: 'bookmarks', bookmarkLevel: 2, includeAttachments: false, outputDir: p('subbab') });
      assert.deepEqual(deep.files.map((f) => [f.fileName, f.pageCount]), [['A Bab 1.pdf', 1], ['1.1 Formulir.pdf', 1], ['1.2 Layer.pdf', 1], ['A Bab 2.pdf', 1], ['2.1 Akhir.pdf', 1]]);
      assert.deepEqual(attachments(deep.files[0].outputPath), {});
      warned(deep, /1 lampiran dokumen tidak disertakan/);
      warned(deep, /1 bookmark tidak menunjuk ke halaman/);
      const none = bad(await engine.splitPdf({ filePath: makePlain('polos.pdf', ['a', 'b']), mode: 'bookmarks', outputDir: p('tanpa') }), /tidak punya daftar isi/);
      assert.equal(none.code, 'NO_BOOKMARKS');
    });

    await test('Pisah menurut ukuran: tidak ada file yang melewati batas tanpa pemberitahuan', async () => {
      const photos = makePhotos('album.pdf', 6, { side: 80 });
      const one = fs.statSync(photos).size / 6;
      const limit = Math.round(one * 2.6);
      const r = await engine.splitPdf({ filePath: photos, mode: 'size', maxBytes: limit, outputDir: p('ukuran') });
      assert.equal(r.ok, true, r.error);
      assert.ok(r.files.length >= 3 && r.files.length < 6, `${r.files.length} file`);
      r.files.forEach((f) => assert.ok(fs.statSync(f.outputPath).size <= limit && f.size === fs.statSync(f.outputPath).size));
      assert.deepEqual(r.files.flatMap((f) => texts(f.outputPath)), texts(photos));
      assert.equal(r.warnings, undefined);

      const tight = await engine.splitPdf({ filePath: photos, mode: 'size', maxBytes: 1000, outputDir: p('sempit') });
      assert.equal(tight.fileCount, 6);
      warned(tight, /Halaman 1, 2, 3, 4, 5, dan 1 lainnya sendirian sudah melebihi batas/);
      bad(await engine.splitPdf({ filePath: photos, mode: 'size', outputDir: p('sempit') }), /ukuran maksimum/);
    });

    await test('Pisah per rentang, ekstrak, dan ZIP; file yang sudah ada tidak ditimpa', async () => {
      const groups = await engine.splitPdf({ filePath: richA, mode: 'ranges', rangeText: '1-3; 5', outputDir: p('rentang') });
      assert.deepEqual(groups.files.map((f) => [f.fileName, f.pageCount]), [['Kontrak A_bagian-1.pdf', 3], ['Kontrak A_bagian-2.pdf', 1]]);
      assert.deepEqual(groups.files.map((f) => describe(f.outputPath).map((page) => page.label)), [['i', 'ii', '1'], ['Lamp-6']]);

      const separate = { filePath: richA, mode: 'extract', rangeText: '2, 4', separateFiles: true };
      const first = await engine.splitPdf({ ...separate, outputDir: p('ekstrak') });
      const second = await engine.splitPdf({ ...separate, outputDir: p('ekstrak') });
      assert.deepEqual(first.files.map((f) => f.fileName), ['Kontrak A_hal-2.pdf', 'Kontrak A_hal-4.pdf']);
      assert.deepEqual(second.files.map((f) => f.fileName), ['Kontrak A_hal-2 (2).pdf', 'Kontrak A_hal-4 (2).pdf']);

      const zipped = await engine.splitPdf({ filePath: richA, mode: 'extract', rangeText: '5, 1', outputMode: 'zip', zipPath: p('hasil.zip') });
      assert.deepEqual([zipped.ok, zipped.zipSize], [true, fs.statSync(p('hasil.zip')).size]);
      const zip = await JSZip.loadAsync(fs.readFileSync(p('hasil.zip')));
      assert.deepEqual(Object.keys(zip.files), ['Kontrak A_ekstrak.pdf']);
      fs.writeFileSync(p('dari-zip.pdf'), await zip.file('Kontrak A_ekstrak.pdf').async('nodebuffer'));
      assertSound(p('dari-zip.pdf'));
      assert.deepEqual(texts(p('dari-zip.pdf')), [texts(richA)[4], texts(richA)[0]]);
      bad(await engine.splitPdf({ filePath: richA, mode: 'every', everyN: 0, outputDir: p('salah') }), /minimal 1/);
    });

    await test('Hasil pisah, atur, label, dan ukuran dari file terkunci tetap terkunci dengan password yang sama', async () => {
      const source = { filePath: locked, password: 'buka' };
      const split = await engine.splitPdf({ ...source, mode: 'every', everyN: 4, outputDir: p('kunci') });
      const results = [
        ...split.files,
        good(await engine.organizePages({ ...source, operations: [{ sourceIndex: 1 }, { sourceIndex: 0 }], outputPath: p('kunci-atur.pdf') }), 'buka'),
        good(await engine.setPageLabels({ ...source, rules: [{ start: 0, style: 'A' }], outputPath: p('kunci-label.pdf') }), 'buka'),
        good(await engine.resizePages({ ...source, size: 'A5', outputPath: p('kunci-ukuran.pdf') }), 'buka'),
        good(await engine.imposePages({ ...source, outputPath: p('kunci-susun.pdf') }), 'buka'),
      ];
      for (const { outputPath } of results) {
        assert.throws(() => open(outputPath), (err) => err.code === 'PASSWORD_REQUIRED', outputPath);
        for (const password of ['buka', 'pemilik']) assert.ok(texts(outputPath, password)[0].includes('K-'), outputPath);
      }
    });

    /** Ganti satu fungsi pdf-core selama `fn` berjalan, untuk meniru gangguan yang sulit dibuat sungguhan. */
    async function withCore(name, replacement, fn) {
      const original = core[name];
      core[name] = replacement(original);
      try {
        return await quietly(fn);
      } finally {
        core[name] = original;
      }
    }

    await test('Penyimpanan penuh di tengah pemisahan: file yang terlanjur ditulis dibersihkan dan alasannya jelas', async () => {
      let count = 0;
      const full = (write) => (...args) => {
        if (++count === 3) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        return write(...args);
      };
      bad(await withCore('writeFileAtomically', full, () => engine.splitPdf({ filePath: richA, outputDir: p('penuh') })), /Ruang penyimpanan penuh/);
      assert.deepEqual([count, fs.readdirSync(p('penuh'))], [3, []]);
    });

    await test('Hasil yang tidak utuh tidak pernah ditulis: pengguna mendapat pesan dan file lama tetap ada', async () => {
      const target = makePlain('lama.pdf', ['Versi lama']);
      const lossy = () => () => ({ bytes: fs.readFileSync(richB), warnings: [], incremental: false });
      const run = () => engine.organizePages({ filePath: richA, operations: [{ sourceIndex: 0 }], outputPath: target });
      const result = bad(await withCore('serializePdf', lossy, run), /tidak lolos pemeriksaan akhir/);
      assert.equal(result.code, 'VERIFY_FAILED');
      assert.deepEqual(texts(target), ['Versi lama']);
    });

    // -------------------------------------------------------------------- ATUR
    await test('Atur ulang, putar, dan hapus: tautan, daftar isi, formulir, dan label mengikuti halamannya', async () => {
      const operations = [{ sourceIndex: 4 }, { sourceIndex: 0 }, { sourceIndex: 2 }, { sourceIndex: 1, extraRotation: -90 }];
      const r = good(await engine.organizePages({ filePath: richA, operations, outputPath: p('atur.pdf') }));
      assert.equal(r.pageCount, 4);
      assert.equal(r.warnings, undefined);
      const [before, after] = [describe(richA), describe(r.outputPath)];
      operations.forEach(({ sourceIndex }, i) => {
        for (const key of ['text', 'label', 'notes', 'fields']) assert.deepEqual(after[i][key], before[sourceIndex][key], `${key} halaman ${i + 1}`);
      });
      assert.deepEqual(after.map((page) => page.rotate), [0, 0, 0, 270]);
      assert.deepEqual(after.map((page) => page.links), [[1], [2, 0, 'https://contoh.id/A'], [2], []]);
      assert.deepEqual(outline(r.outputPath), ['A Bab 1 → 1', '  1.1 Formulir → 3', '  1.2 Layer → 2', 'A Bab 2 → 0', '  2.1 Akhir → 0', 'Situs → https://contoh.id']);
      assert.deepEqual(attachments(r.outputPath), { 'data.csv': 'isi A' });
      use(r.outputPath, (doc) => assert.equal(doc.getTrailer().get('Root', 'OpenAction').get(0).asIndirect(), doc.findPage(3).asIndirect(), 'halaman pembuka tetap A-2'));
      const content = everything(r.outputPath);
      for (const removed of ['A-4 halaman', 'kotak A']) assert.ok(!content.includes(removed), `"${removed}" masih ada di dalam file`);
    });

    await test('Perintah atur yang tidak sah ditolak dengan nomor urutnya, bukan dilewati diam-diam', async () => {
      const external = (extra) => ({ external: { filePath: richB, ...extra } });
      const cases = [
        [{ sourceIndex: 99 }, /Perintah ke-2.*halaman 100 tidak ada.*hanya punya 5 halaman/],
        [{ sourceIndex: -1 }, /Perintah ke-2.*tidak ada/],
        [{ sourceIndex: 1.5 }, /Perintah ke-2.*tidak ada/],
        [{ sourceIndex: '0' }, /Perintah ke-2.*tidak ada/],
        [null, /Perintah ke-2.*kosong/],
        [{}, /Perintah ke-2.*pilih salah satu/],
        [{ sourceIndex: 0, blank: true }, /Perintah ke-2.*pilih salah satu/],
        [{ sourceIndex: 0, extraRotation: 45 }, /Perintah ke-2.*kelipatan 90/],
        [{ blank: { width: -5, height: 100 } }, /Perintah ke-2.*ukuran halaman kosong/],
        [external({ filePath: '' }), /Perintah ke-2.*belum dipilih/],
        [external({ pageIndex: 9 }), /Perintah ke-2.*hanya punya 5 halaman/],
        [external({}), /Perintah ke-2.*pilih halaman/],
      ];
      for (const [operation, pattern] of cases) {
        const result = bad(await engine.organizePages({ filePath: richA, operations: [{ sourceIndex: 0 }, operation], outputPath: p('salah.pdf') }), pattern);
        assert.deepEqual([result.code, result.operationIndex], ['INVALID_OPERATION', 1]);
      }
      bad(await engine.organizePages({ filePath: richA, operations: [], outputPath: p('salah.pdf') }), /Minimal 1 halaman/);
      assert.ok(!fs.existsSync(p('salah.pdf')));
    });

    await test('Halaman ganda benar-benar mandiri: komentar, kolom formulir, rumus, dan tautannya punya salinan sendiri', async () => {
      const order = [0, 0, 1, 1, 2, 2];
      const r = good(await engine.organizePages({ filePath: richA, operations: order.map((sourceIndex) => ({ sourceIndex })), outputPath: p('ganda.pdf') }));
      assertSameLook(r.outputPath, order.map((i) => [richA, i]));
      warned(r, /nama → nama_2/);
      const [one, oneCopy, two, twoCopy, three, threeCopy] = describe(r.outputPath);
      assert.deepEqual(oneCopy.notes, one.notes);
      assert.deepEqual([oneCopy.links, three.links, threeCopy.links], [[4, 'https://contoh.id/A'], [4], [5]], 'tautan ke halaman sendiri mengarah ke salinannya');
      assert.deepEqual(twoCopy.fields, two.fields.map((field) => field.replace(/^(\w+?)(\.kota)? = /, (_, name, child = '') => (child ? `${name}${child}_2 = ` : `${name}_2 = `))));

      use(r.outputPath, (doc) => {
        const ids = (index) => itemsOf(doc.findPage(index).get('Annots')).map((annot) => annot.asIndirect());
        assert.ok(ids(0).every((id) => !ids(1).includes(id)), 'komentar tidak dipakai bersama');
        const streams = (index) => {
          const contents = doc.findPage(index).get('Contents');
          const looks = itemsOf(doc.findPage(index).get('Annots')).map((annot) => annot.get('AP', 'N'));
          return [contents, ...itemsOf(contents), ...looks].filter((v) => v.isStream()).map((v) => v.asIndirect());
        };
        assert.ok(streams(3).length > 5 && streams(2).every((id) => !streams(3).includes(id)), 'isi dan tampilan kolom tidak dipakai bersama');
        const [highlight, popup, reply] = itemsOf(doc.findPage(1).get('Annots'));
        assert.deepEqual([popup.get('Parent').asIndirect(), reply.get('IRT').asIndirect()], [highlight.asIndirect(), highlight.asIndirect()], 'jendela dan balasan menempel pada salinannya');
        const widget = (index, name) => doc.loadPage(index).getWidgets().find((w) => w.getName() === name);
        assert.match(widget(3, 'total_2').getObject().get('AA', 'C', 'JS').asString(), /"harga_2", "jumlah_2"/);
        widget(3, 'nama_2').setTextValue('Diubah');
        assert.equal(widget(2, 'nama').getValue(), 'Nilai A', 'mengisi salinan tidak mengubah halaman aslinya');
      });
    });

    await test('Salinan grup pilihan tidak mengaku terisi bila tombol terpilihnya ada di halaman lain', async () => {
      const file = makePlain('pilihan.pdf', ['Satu', 'Dua'], ({ root, N, S, D, add, form, annot }, pages) => {
        const group = add({ FT: N('Btn'), Ff: 49152, T: S('ukuran'), V: N('Besar') });
        const look = (state) => D({ N: D({ [state]: form(20, 20, '0 g 5 5 10 10 re f'), Off: form(20, 20, '0 G 1 1 18 18 re S') }) });
        group.put('Kids', ['Kecil', 'Besar'].map((state, i) => annot(pages[i], 'Widget', [72, 600, 92, 620], { Parent: group, AS: N(i ? state : 'Off'), AP: look(state) })));
        root.put('AcroForm', add({ Fields: [group] }));
      });
      const r = good(await engine.organizePages({ filePath: file, operations: [0, 0, 1, 1].map((sourceIndex) => ({ sourceIndex })), outputPath: p('pilihan-ganda.pdf') }));
      assert.deepEqual(describe(r.outputPath).map((page) => page.fields), [['ukuran = Besar'], ['ukuran_2 = Off'], ['ukuran = Besar'], ['ukuran_3 = Besar']]);
    });

    await test('Sisipan halaman kosong mengikuti ukuran tetangganya; halaman dari file lain ikut dengan isinya', async () => {
      const photo = imageFile('sisipan.png', 200, 300, [10, 120, 220]);
      const operations = [
        { blank: true },
        { sourceIndex: 3 },
        { blank: true },
        { blank: { width: 300, height: 200 } },
        { external: { filePath: locked, password: 'buka', pageIndex: 1 } },
        { external: { filePath: locked, password: 'buka', pageIndex: 0 }, extraRotation: 90 },
        { external: { filePath: photo } },
        { sourceIndex: 1 },
      ];
      const r = good(await engine.organizePages({ filePath: richA, operations, outputPath: p('sisip.pdf') }));
      const after = describe(r.outputPath);
      assert.deepEqual(after.map((page) => page.size), [[740, 515], [740, 515], [740, 515], [300, 200], [595, 842], [842, 595], [595, 842], [595, 842]]);
      assert.deepEqual(after.map((page) => page.text), ['', 'A-4 halaman', '', '', describe(locked, 'buka')[1].text, 'K-1 halaman', '', texts(richA)[1]]);
      assert.deepEqual(after[5].notes, ['Highlight: Catatan K', 'Text: Balasan K']);
      assert.deepEqual(after[5].links, ['https://contoh.id/K'], 'tautan ke halaman yang tidak diambil hilang');
      assert.equal(after[4].fields[0], 'nama_2 = Nilai K');
      assert.equal(after[7].fields[0], 'nama = Nilai A');
      use(r.outputPath, (doc) => assert.ok(isColor(painter(doc, 6)(297, 421), [10, 120, 220])));
      assert.deepEqual(attachments(r.outputPath), { 'data.csv': 'isi A' }, 'lampiran file lain tidak ikut terbawa');
      warned(r, /Daftar isi dan lampiran dari "Terkunci\.pdf" tidak ikut disalin/);
      warned(r, /Terkunci\.pdf" tidak lagi diproteksi password/);
      const refused = bad(await engine.organizePages({ filePath: richA, operations: [{ external: { filePath: locked, pageIndex: 0 } }], outputPath: p('salah.pdf') }), /Terkunci\.pdf.*password/i);
      assert.equal(refused.code, 'PASSWORD_REQUIRED');
    });

    await test('Dokumen bertag: pembaca layar tetap menemukan isi yang benar setelah diatur, digandakan, dan digabung', async () => {
      const tagged = makeTagged('bertag.pdf');
      assert.deepEqual(tags(tagged), [['Alinea', 'Link'], ['TH', 'TD'], ['TD', 'Figure']]);
      const organize = async (order, name) => good(await engine.organizePages({ filePath: tagged, operations: order.map((sourceIndex) => ({ sourceIndex })), outputPath: p(name) }));

      const trimmed = await organize([2, 1], 'bertag-atur.pdf');
      assert.deepEqual(tags(trimmed.outputPath), [['TD', 'Figure'], ['TH', 'TD']]);
      const paragraph = /\/S\s*\/Alinea/;
      assert.match(everything(tagged), paragraph);
      assert.doesNotMatch(everything(trimmed.outputPath), paragraph, 'tag halaman yang dihapus ikut hilang');
      /** Elemen pemilik isi bertanda ke-`mcid` di sebuah halaman. */
      const elementAt = (doc, pageIndex, mcid) => {
        const nums = itemsOf(doc.getTrailer().get('Root', 'StructTreeRoot', 'ParentTree', 'Nums'));
        const key = doc.findPage(pageIndex).get('StructParents').asNumber();
        return nums[nums.findIndex((v, i) => i % 2 === 0 && v.asNumber() === key) + 1].get(mcid);
      };
      use(trimmed.outputPath, (doc) => assert.equal(elementAt(doc, 0, 0).get('P', 'K').length, 2, 'sel kosong dipertahankan supaya kolom tabel tidak bergeser'));
      const alone = await organize([0], 'bertag-satu.pdf');
      assert.deepEqual(tags(alone.outputPath), [['Alinea']], 'tautan ke halaman yang dihapus ikut hilang dari tag');
      assert.ok(!everything(alone.outputPath).includes('Grafik produksi'), 'teks pengganti gambar yang dihapus tidak tertinggal');

      const doubled = await organize([0, 1, 1, 2, 2], 'bertag-ganda.pdf');
      assert.deepEqual(tags(doubled.outputPath), [['Alinea', 'Link'], ['TH', 'TD'], ['TH', 'TD'], ['TD', 'Figure'], ['TD', 'Figure']]);
      assert.equal(doubled.warnings, undefined);
      use(doubled.outputPath, (doc) => {
        const [title, titleCopy] = [1, 2].map((i) => elementAt(doc, i, 0).get('ID').asString());
        assert.notEqual(titleCopy, title, 'ID tag tidak boleh kembar');
        assert.equal(elementAt(doc, 2, 1).get('A', 'Headers').get(0).asString(), titleCopy, 'sel salinan menunjuk judul kolom salinannya');
        assert.equal(elementAt(doc, 4, 0).get('P', 'K').length, 2, 'sel kosong ikut tersalin');
      });

      const small = good(await engine.resizePages({ filePath: tagged, size: { width: 297.5, height: 421 }, outputPath: p('bertag-kecil.pdf') }));
      assert.deepEqual(tags(small.outputPath), tags(tagged));
      use(small.outputPath, (doc) => near(itemsOf(elementAt(doc, 2, 1).get('A', 'BBox')).map((v) => v.asNumber()), [36, 200, 86, 250], 0.01));

      const merged = good(await engine.mergePdfs({ items: [{ filePath: tagged }, { filePath: tagged }], outputPath: p('bertag-gabung.pdf') }));
      assert.deepEqual(tags(merged.outputPath), [...tags(tagged), ...tags(tagged)]);
      const marked = (file) => use(file, (doc) => String(doc.getTrailer().get('Root', 'MarkInfo', 'Marked')));
      assert.equal(marked(merged.outputPath), 'true');
      use(merged.outputPath, (doc) => {
        const ids = itemsOf(doc.getTrailer().get('Root', 'StructTreeRoot', 'IDTree', 'Names'));
        const [first, second] = [ids[0].asString(), ids[2].asString()];
        assert.notEqual(first, second, 'ID tag kedua dokumen tidak boleh kembar');
        assert.equal(ids[3].get('P', 'P', 'K').get(1).get('K').get(0).get('A', 'Headers').get(0).asString(), second, 'sel tabel kedua tetap menunjuk judul kolomnya sendiri');
      });
      const mixed = good(await engine.mergePdfs({ items: [{ filePath: tagged }, { filePath: richA }], outputPath: p('bertag-campur.pdf') }));
      warned(mixed, /tidak ditandai sebagai PDF bertag/);
      assert.equal(marked(mixed.outputPath), 'false');
    });

    await test('File bertanda tangan: menata ulang tidak mengubah byte aslinya; menghapus halaman diberi tahu', async () => {
      const original = fs.readFileSync(signed);
      const moved = good(await engine.organizePages({ filePath: signed, operations: [{ sourceIndex: 2 }, { sourceIndex: 0, extraRotation: 90 }, { sourceIndex: 1 }], outputPath: p('ttd-atur.pdf') }));
      assert.ok(fs.readFileSync(moved.outputPath).subarray(0, original.length).equals(original), 'revisi yang ditandatangani harus utuh');
      assert.deepEqual(texts(moved.outputPath), ['Tiga', 'Satu', 'Dua']);
      const labelled = good(await engine.setPageLabels({ filePath: signed, rules: [{ start: 0, style: 'r' }], outputPath: p('ttd-label.pdf') }));
      assert.ok(fs.readFileSync(labelled.outputPath).subarray(0, original.length).equals(original));

      const cut = good(await engine.organizePages({ filePath: signed, operations: [{ sourceIndex: 0 }, { sourceIndex: 1 }], outputPath: p('ttd-hapus.pdf') }));
      warned(cut, /Tanda tangan digital tidak berlaku lagi/);
      assert.ok(!everything(cut.outputPath).includes('(Tiga)'), 'halaman yang dihapus tidak tersisa di revisi lama');
      use(cut.outputPath, (doc) => {
        assert.equal(core.hasDigitalSignatures(doc), false);
        assert.ok(isColor(painter(doc, 0)(350, 842 - 125), [0, 153, 0]), 'gambar tanda tangan tetap terlihat');
      });
      const copied = good(await engine.organizePages({ filePath: signed, operations: [0, 0, 1, 2].map((sourceIndex) => ({ sourceIndex })), outputPath: p('ttd-ganda.pdf') }));
      warned(copied, /hanya tersalin sebagai gambar/);
    });

    // ------------------------------------------------------------- GAMBAR MINI
    await test('Gambar mini hanya dibuat untuk halaman yang diminta, dalam format terkecil', async () => {
      const mixed = good(await engine.mergePdfs({ items: [{ filePath: richA }, { filePath: makePhotos('mini.pdf', 1, { side: 200 }) }], outputPath: p('mini-campur.pdf') })).outputPath;
      const steps = [];
      const r = await engine.getPageThumbnails({ filePath: mixed, pageIndexes: [5, 3], thumbMaxEdge: 300 }, (step) => steps.push(step.current));
      assert.deepEqual([r.ok, r.pageCount, r.totalPages, r.pages.length], [true, 6, 6, 2]);
      assert.deepEqual(steps, [1, 2], 'hanya dua halaman yang dirender');
      assert.deepEqual(r.pages.map((page) => [page.pageIndex, page.label, page.width, page.height, page.rotation]), [[5, '1', 595, 842, 0], [3, 'Lamp-5', 740, 515, 90]]);
      assert.match(r.pages[0].dataUrl, /^data:image\/jpeg;base64,/, 'foto lebih kecil sebagai JPEG');
      assert.match(r.pages[1].dataUrl, /^data:image\/png;base64,/, 'teks lebih kecil sebagai PNG');
      const image = new mupdf.Image(Buffer.from(r.pages[1].dataUrl.split(',')[1], 'base64'));
      assert.deepEqual([image.getWidth(), image.getHeight()], [300, 209]);

      const all = await engine.getPageThumbnails({ filePath: mixed });
      assert.deepEqual(all.pages.map((page) => page.sourceIndex), range(6));
      const none = await engine.getPageThumbnails({ filePath: mixed, pageIndexes: [] });
      assert.deepEqual([none.ok, none.pageCount, none.pages], [true, 6, []]);
      bad(await engine.getPageThumbnails({ filePath: mixed, pageIndexes: [6] }), /Halaman 7 tidak ada/);
    });

    await test('Satu halaman rusak memberi keterangan tanpa menggagalkan gambar mini halaman lain', async () => {
      const file = makePlain('rusak-sebagian.pdf', ['Utuh 1', 'Bukan halaman', 'Utuh 3', 'Isi rusak', ''], ({ doc, root, D, N }, pages) => {
        root.get('Pages', 'Kids').put(1, doc.addObject(doc.newInteger(7)));
        pages[3].put('Contents', doc.addRawStream(Buffer.from('ini bukan data yang terkompresi sama sekali'), D({ Filter: N('FlateDecode') })));
      });
      const r = await quietly(() => engine.getPageThumbnails({ filePath: file }));
      assert.equal(r.ok, true, r.error);
      assert.equal(r.pageCount, r.pages.length);
      const failed = r.pages.filter((page) => page.error);
      assert.deepEqual(failed.map((page) => [page.error, page.dataUrl]), [['Halaman 3 rusak dan tidak bisa ditampilkan.', null]], 'halaman terakhir memang kosong, jadi bukan kesalahan');
      r.pages.filter((page) => !page.error).forEach((page) => assert.match(page.dataUrl, /^data:image/));

      // Yang tercatat sebagai halaman 2 bukan halaman: dikeluarkan, disebutkan, dan halaman lainnya tetap bisa diolah
      assert.equal(r.pageCount, 4);
      const turned = good(await engine.organizePages({ filePath: file, operations: [{ sourceIndex: 1 }, { sourceIndex: 0 }], outputPath: p('rusak-sebagian-2.pdf') }));
      assert.deepEqual(texts(turned.outputPath), ['Utuh 3', 'Utuh 1']);
      assert.match(turned.warnings.join(' '), /rusak dan diperbaiki otomatis/);

      // Aliran kosong yang dienkripsi tetap 32 byte; jangan sampai halaman kosong yang sehat disebut rusak
      const blank = makePlain('kosong-terkunci.pdf', ['Isi', ''], ({ doc, D, N }, pages) => {
        pages[1].put('Contents', doc.addRawStream(zlib.deflateSync(Buffer.alloc(0)), D({ Filter: N('FlateDecode') })));
      }, LOCK);
      const healthy = await engine.getPageThumbnails({ filePath: blank, password: 'buka' });
      assert.deepEqual(healthy.pages.map((page) => page.error), [undefined, undefined]);
    });

    // ------------------------------------------------------------------- LABEL
    await test('Label halaman ditulis, dibaca ulang, dihapus, dan aturan yang salah ditolak', async () => {
      const file = makePlain('label.pdf', range(8).map((i) => `Hal ${i + 1}`));
      const rules = [{ start: 0, style: 'r' }, { start: 2, style: 'D', prefix: 'Bab-', first: 4 }, { start: 5, style: 'A', first: 26 }, { start: 7, style: '', prefix: 'Penutup' }];
      const expected = ['i', 'ii', 'Bab-4', 'Bab-5', 'Bab-6', 'Z', 'AA', 'Penutup'];
      const r = good(await engine.setPageLabels({ filePath: file, rules, outputPath: p('label-1.pdf') }));
      assert.deepEqual(r.labels, expected);
      assert.deepEqual(describe(r.outputPath).map((page) => page.label), expected, 'MuPDF membaca label yang sama');
      const read = await engine.getPageLabels({ filePath: r.outputPath });
      assert.deepEqual([read.pageCount, read.labels], [8, expected]);
      assert.deepEqual(read.rules[1], { start: 2, style: 'D', prefix: 'Bab-', first: 4 });
      const cleared = good(await engine.setPageLabels({ filePath: r.outputPath, rules: [], outputPath: p('label-2.pdf') }));
      assert.deepEqual([cleared.rules, cleared.labels], [[], range(8).map((i) => String(i + 1))]);

      for (const [rule, pattern] of [[{ start: 8 }, /hanya punya 8 halaman/], [{ start: 0, style: 'X' }, /gaya nomor/], [{ start: 0, first: 0 }, /nomor awal/], [null, /kosong/]]) {
        bad(await engine.setPageLabels({ filePath: file, rules: [rule], outputPath: p('salah.pdf') }), pattern);
      }
      bad(await engine.setPageLabels({ filePath: file, rules: [{ start: 1 }, { start: 1 }], outputPath: p('salah.pdf') }), /sudah dipakai/);
    });

    // ------------------------------------------------------------------ UKURAN
    const quarters = makeQuarters('warna.pdf', [{ text: 'Satu' }, { text: 'Dua', size: [842, 595] }, { text: 'Tiga', rotate: 90 }, { text: 'Empat', rotate: 270, crop: [50, 40, 545, 800] }, { text: 'Lima', rotate: 180 }]);
    const rectsOf = (file, index, subtype) => use(file, (doc) => itemsOf(doc.findPage(index).get('Annots')).filter((a) => a.get('Subtype').asName() === subtype).map((a) => itemsOf(a.get('Rect')).map((v) => v.asNumber())));

    await test('Ubah ukuran: isi, komentar, tautan, dan tujuan bookmark diperkecil bersama, juga di halaman berotasi', async () => {
      const r = good(await engine.resizePages({ filePath: quarters, size: 'A5', outputPath: p('a5.pdf') }));
      assert.deepEqual([r.pageCount, r.resizedPages], [5, 5]);
      const after = describe(r.outputPath);
      assert.deepEqual(after.map((page) => page.size), [[420, 595], [595, 420], [595, 420], [595, 420], [420, 595]], 'arah kertas mengikuti halamannya');
      assert.deepEqual(after.map((page) => page.text), texts(quarters));
      use(quarters, (before) =>
        use(r.outputPath, (doc) =>
          range(5).forEach((i) => {
            const [a, b] = [painter(before, i), painter(doc, i, 3)];
            const s = Math.min(b.width / a.width, b.height / a.height);
            const ratio = likeness(a, b, (u, v) => [(b.width - a.width * s) / 2 + u * a.width * s, (b.height - a.height * s) / 2 + v * a.height * s]);
            assert.ok(ratio > 0.985, `halaman ${i + 1}: kemiripan ${ratio}`);
          })
        )
      );
      const s = Math.min(419.53 / 595, 595.28 / 842);
      const [dx, dy] = [(419.53 - 595 * s) / 2, (595.28 - 842 * s) / 2];
      near(rectsOf(r.outputPath, 0, 'Link')[0], [50 * s + dx, 700 * s + dy, 150 * s + dx, 720 * s + dy]);
      near(rectsOf(r.outputPath, 0, 'Widget')[0], [100 * s + dx, 100 * s + dy, 200 * s + dx, 120 * s + dy]);
      use(r.outputPath, (doc) => {
        const first = doc.getTrailer().get('Root', 'Outlines', 'First', 'Dest');
        near([first.get(2).asNumber(), first.get(3).asNumber()], [60 * s + dx, 400 * s + dy]);
        const size = /([\d.]+) Tf/.exec(doc.loadPage(0).getWidgets()[0].getObject().get('DA').asString())[1];
        near([Number(size)], [12 * s], 0.05);
      });
    });

    await test('Ubah ukuran: regangkan, kanvas, arah kertas, rentang halaman, dan pilihan yang salah', async () => {
      const stretched = good(await engine.resizePages({ filePath: quarters, size: { width: 400, height: 400 }, mode: 'stretch', pageRange: '1, 4', outputPath: p('regang.pdf') }));
      assert.equal(stretched.resizedPages, 2);
      assert.deepEqual(describe(stretched.outputPath).map((page) => page.size), [[400, 400], [842, 595], [842, 595], [400, 400], [595, 842]]);
      use(quarters, (before) => use(stretched.outputPath, (doc) => [0, 3].forEach((i) => assert.ok(likeness(painter(before, i), painter(doc, i, 3)) > 0.97, `halaman ${i + 1} memenuhi kertas`))));
      assert.equal(stretched.warnings, undefined);

      const canvas = good(await engine.resizePages({ filePath: quarters, size: 'A3', mode: 'canvas', orientation: 'portrait', pageRange: '1', outputPath: p('kanvas.pdf') }));
      use(canvas.outputPath, (doc) => {
        const at = painter(doc, 0);
        assert.deepEqual([Math.round(at.width), Math.round(at.height)], [842, 1191]);
        assert.ok(isColor(at(60, 600), [255, 255, 255]), 'tepi tambahan kosong');
        assert.ok(isColor(at(130, 180), [0, 0, 255]), 'isi tetap seukuran aslinya, di tengah');
      });
      warned(await engine.resizePages({ filePath: quarters, size: 'A5', mode: 'canvas', pageRange: '1', outputPath: p('potong.pdf') }), /Isi halaman 1 lebih besar dari kertas baru/);
      assert.deepEqual(describe(good(await engine.resizePages({ filePath: quarters, size: 'F4', orientation: 'landscape', outputPath: p('f4.pdf') })).outputPath).map((page) => page.size), range(5).map(() => [935, 609]));
      bad(await engine.resizePages({ filePath: quarters, size: 'A9', outputPath: p('salah.pdf') }), /"A9" tidak dikenali/);
      bad(await engine.resizePages({ filePath: quarters, size: { width: 0, height: 100 }, outputPath: p('salah.pdf') }), /antara 1 mm dan 5 meter/);
      bad(await engine.resizePages({ filePath: quarters, size: 'A4', mode: 'x', outputPath: p('salah.pdf') }), /tidak dikenali/);
    });

    // ----------------------------------------------------------- LEMBAR CETAK
    /** Bandingkan sebuah halaman asal dengan kotaknya di lembar: kotak [x, y, w, h] dari kiri-atas. */
    const cellLikeness = (source, index, sheet, [x, y, w, h]) =>
      use(source, (doc) => {
        const a = painter(doc, index);
        const s = Math.min(w / a.width, h / a.height);
        return likeness(a, sheet, (u, v) => [x + (w - a.width * s) / 2 + u * a.width * s, y + (h - a.height * s) / 2 + v * a.height * s]);
      });

    /** Sama seperti cellLikeness, tetapi hanya di bagian halaman yang tertutup komentar hitam atau isian ungu. */
    const noteLikeness = (source, index, sheet, [x, y, w, h]) =>
      use(source, (doc) => {
        const a = painter(doc, index);
        const s = Math.min(w / a.width, h / a.height);
        const marks = [[0, 0, 0], [255, 0, 255]];
        const solid = (px, py) => marks.some((mark) => [[0, 0], [-4, -4], [4, 4], [-4, 4], [4, -4]].every(([dx, dy]) => isColor(a(px + dx, py + dy), mark)));
        const points = range(Math.floor(a.width / 5) * Math.floor(a.height / 5)).map((i) => [(i % Math.floor(a.width / 5)) * 5, Math.floor(i / Math.floor(a.width / 5)) * 5]).filter(([px, py]) => solid(px, py));
        assert.ok(points.length > 20, 'halaman uji memang punya komentar');
        const same = points.filter(([px, py]) => isColor(sheet(x + (w - a.width * s) / 2 + px * s, y + (h - a.height * s) / 2 + py * s), a(px, py), 40));
        return same.length / points.length;
      });

    await test('Empat halaman per lembar: urutan, letak, dan arah benar; komentar dan isian ikut tergambar', async () => {
      const [margin, gap] = [20, 10];
      const [w, h] = [(A4[0] - 2 * margin - gap) / 2, (A4[1] - 2 * margin - gap) / 2];
      const cells = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([c, r]) => [margin + c * (w + gap), margin + r * (h + gap), w, h]);
      const orders = { horizontal: [0, 1, 2, 3], 'horizontal-reversed': [1, 0, 3, 2], vertical: [0, 2, 1, 3], 'vertical-reversed': [1, 3, 0, 2] };
      for (const [order, slots] of Object.entries(orders)) {
        const r = good(await engine.imposePages({ filePath: quarters, perSheet: 4, orientation: 'portrait', order, marginPt: margin, gapPt: gap, outputPath: p(`susun-${order}.pdf`) }));
        assert.deepEqual([r.pageCount, r.sourcePageCount, r.blankPages, r.columns, r.rows], [2, 5, 3, 2, 2]);
        use(r.outputPath, (doc) => {
          const sheets = [painter(doc, 0, 4), painter(doc, 1, 4)];
          range(5).forEach((i) => {
            const ratio = cellLikeness(quarters, i, sheets[i >> 2], cells[slots[i % 4]]);
            assert.ok(ratio > 0.96, `${order}, halaman ${i + 1}: kemiripan ${ratio}`);
            assert.ok(noteLikeness(quarters, i, sheets[i >> 2], cells[slots[i % 4]]) > 0.95, `${order}, halaman ${i + 1}: komentar atau isian tidak tergambar`);
          });
        });
      }
      const r = good(await engine.imposePages({ filePath: quarters, perSheet: 4, outputPath: p('susun.pdf') }));
      warned(r, /^Isian formulir dan komentar menjadi bagian gambar lembar.*Teks catatan komentar tidak ikut/);
      assert.deepEqual(describe(r.outputPath).map((page) => page.text.split(' ').sort()), [['Dua', 'Empat', 'Satu', 'Tiga'], ['Lima']], 'teks tetap teks, bukan gambar');
      use(r.outputPath, (doc) => {
        const forms = [];
        doc.findPage(0).get('Resources', 'XObject').forEach((x) => forms.push(x.get('Subtype').asName()));
        assert.deepEqual(forms, ['Form', 'Form', 'Form', 'Form']);
      });
      for (const [perSheet, grid] of [[2, [1, 2]], [6, [2, 3]], [8, [2, 4]], [9, [3, 3]], [16, [4, 4]]]) {
        const other = good(await engine.imposePages({ filePath: quarters, perSheet, orientation: 'portrait', pageRange: '1', outputPath: p(`susun-${perSheet}.pdf`) }));
        assert.deepEqual([other.columns, other.rows], grid);
      }
      bad(await engine.imposePages({ filePath: quarters, perSheet: 5, outputPath: p('salah.pdf') }), /2, 4, 6, 8, 9, atau 16/);
      bad(await engine.imposePages({ filePath: quarters, marginPt: 400, outputPath: p('salah.pdf') }), /terlalu besar/);
    });

    await test('Buklet: urutan halaman pas setelah dilipat, untuk jilid kiri maupun kanan', async () => {
      const file = makePlain('buklet.pdf', range(6).map((i) => `H${i + 1}`));
      /** Teks di paruh kiri dan kanan setiap sisi lembar. */
      const sides = (output) =>
        use(output, (doc) =>
          range(doc.countPages()).map((i) => {
            const halves = ['-', '-'];
            const page = doc.loadPage(i);
            const middle = page.getBounds()[2] / 2;
            page.toStructuredText().walk({ beginLine: (bbox) => (halves.at = bbox[0] < middle ? 0 : 1), onChar: (c) => (halves[halves.at] = `${halves[halves.at]}${c}`.replace('-', '')) });
            return `${halves[0]}|${halves[1]}`;
          })
        );
      const left = good(await engine.imposePages({ filePath: file, mode: 'booklet', outputPath: p('buklet-kiri.pdf') }));
      assert.deepEqual([left.pageCount, left.sheetCount, left.blankPages], [4, 2, 2]);
      assert.deepEqual(sides(left.outputPath), ['-|H1', 'H2|-', 'H6|H3', 'H4|H5']);
      const right = good(await engine.imposePages({ filePath: file, mode: 'booklet', binding: 'right', outputPath: p('buklet-kanan.pdf') }));
      assert.deepEqual(sides(right.outputPath), ['H1|-', '-|H2', 'H3|H6', 'H5|H4']);
    });

    await test('Pratinjau ukuran dan lembar cetak sama persis dengan hasilnya dan tidak menulis file apa pun', async () => {
      const source = makeRich('Pratinjau.pdf', 'P');
      const jobs = [
        [engine.resizePages, { size: 'A3' }, 3],
        [engine.resizePages, { size: { width: 300, height: 400 }, mode: 'canvas', pageRange: '2-4' }, 1],
        [engine.imposePages, { perSheet: 4, border: true }, 1],
        [engine.imposePages, { mode: 'booklet', binding: 'right' }, 3],
      ];
      for (const [run, options, index] of jobs) {
        const saved = good(await run({ filePath: source, ...options, outputPath: p('pratinjau-nyata.pdf') }));
        const before = fs.readdirSync(p('.'));
        const shown = await run({ filePath: source, ...options, previewOnly: true, previewPageIndex: index, previewMaxEdge: 500 });
        assert.deepEqual([shown.ok, shown.outputPath, shown.previewPageIndex], [true, undefined, index]);
        assert.deepEqual(fs.readdirSync(p('.')), before, 'pratinjau tidak boleh menulis file');
        for (const key of ['pageCount', 'resizedPages', 'sheetCount', 'blankPages', 'columns', 'rows', 'sheetWidth', 'sheetHeight']) assert.equal(shown[key], saved[key], key);
        const image = new mupdf.Image(Buffer.from(shown.previewDataUrl.split(',')[1], 'base64'));
        const preview = image.toPixmap();
        use(saved.outputPath, (doc) => {
          const page = doc.loadPage(index);
          const [x0, y0, x1, y1] = page.getBounds();
          const scale = 500 / Math.max(x1 - x0, y1 - y0);
          const real = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
          assert.deepEqual([preview.getWidth(), preview.getHeight()], [real.getWidth(), real.getHeight()]);
          assert.ok(Buffer.from(preview.getPixels()).equals(Buffer.from(real.getPixels())), `gambar ${JSON.stringify(options)} berbeda dengan hasilnya`);
        });
      }
      const shown = (options) => engine.resizePages({ filePath: source, previewOnly: true, ...options });
      warned(await shown({ size: { width: 300, height: 400 }, mode: 'canvas' }), /^Isi halaman 1 lebih besar dari kertas baru/);
      warned(await shown({ pageRange: '1', previewPageIndex: 2 }), /^Halaman 3 tidak termasuk yang dipilih/);
      assert.equal((await engine.imposePages({ filePath: source, previewOnly: true, previewPageIndex: 99 })).previewPageIndex, 2, 'pilihan yang baru berubah memakai lembar terakhir');
      bad(await shown({ pageRange: '9' }), /Halaman 9 tidak ada/);
    });

    await test('Kolom tanda tangan yang belum diisi tampil apa adanya, bukan dengan cap "SIGN" buatan mesin PDF', async () => {
      const label = '0.8 1 0.8 rg 0 0 150 50 re f 0 g BT /F1 12 Tf 5 20 Td (Paraf di sini) Tj ET';
      const title = 'BT /F1 20 Tf 30 700 Td (Berita Acara) Tj ET';
      const source = build('Kolom Kosong.pdf', ({ root, N, S, D, add, form, annot, page }) => {
        const pg = page(title);
        const field = (name, x, y, extra) => annot(pg, 'Widget', [x, y, x + 150, y + 50], { FT: N('Sig'), T: S(name), ...extra });
        const fields = [
          field('berlabel', 30, 600, { AP: D({ N: form(150, 50, label) }) }),
          field('berbingkai', 230, 600, { MK: D({ BG: [0.9, 0.95, 1], BC: [0, 0, 1] }), BS: D({ W: 2 }) }),
          field('polos', 30, 450, {}),
          field('cap waktu', 230, 450, { V: add({ Type: N('DocTimeStamp') }), AP: D({ N: form(150, 50, label) }) }),
        ];
        root.put('AcroForm', add({ Fields: fields }));
      });
      // Pembanding: gambar yang sama, ditulis langsung di halaman
      const drawn = [[30, 600, label], [230, 600, '0.9 0.95 1 rg 0 0 150 50 re f 0 0 1 RG 2 w 1 1 148 48 re S'], [230, 450, label]];
      const expected = makePlain('Kolom Pembanding.pdf', [''], ({ doc }, [pg]) => pg.put('Contents', doc.addStream([title, ...drawn.map(([x, y, ops]) => `q 1 0 0 1 ${x} ${y} cm ${ops} Q`)].join('\n'), {})));

      const pictures = async (file) => {
        const urls = [
          (await engine.getPageThumbnails({ filePath: file, thumbMaxEdge: 842 })).pages[0].dataUrl,
          (await engine.resizePages({ filePath: file, size: 'A5', previewOnly: true })).previewDataUrl,
          (await engine.imposePages({ filePath: file, perSheet: 2, previewOnly: true })).previewDataUrl,
        ];
        return urls.map((url) => Buffer.from(new mupdf.Image(Buffer.from(url.split(',')[1], 'base64')).toPixmap().getPixels()));
      };
      const [actual, wanted] = [await pictures(source), await pictures(expected)];
      ['gambar mini', 'pratinjau ukuran', 'pratinjau lembar'].forEach((name, i) => {
        assert.equal(actual[i].length, wanted[i].length, name);
        const different = actual[i].filter((v, at) => Math.abs(v - wanted[i][at]) > 60).length / actual[i].length;
        assert.ok(different < 0.0005, `${name}: ${(different * 100).toFixed(2)}% berbeda`);
      });
      const sheet = good(await engine.imposePages({ filePath: source, perSheet: 2, outputPath: p('kolom-lembar.pdf') }));
      assert.deepEqual(texts(sheet.outputPath), ['Berita Acara Paraf di sini Paraf di sini']);
      assert.deepEqual(sheet.warnings, ['Tanda tangan digital tidak berlaku di lembar cetak; hanya gambarnya yang tersisa.', 'Kolom tanda tangan menjadi bagian gambar lembar dan tidak bisa diubah lagi.']);

      // Penyajian khusus untuk digambar itu tidak boleh ikut tersimpan
      const resized = good(await engine.resizePages({ filePath: source, size: 'A5', outputPath: p('kolom-ukuran.pdf') }));
      use(resized.outputPath, (doc) => {
        const fields = itemsOf(doc.findPage(0).get('Annots'));
        assert.deepEqual(fields.map((f) => [f.get('Subtype').asName(), f.get('AP').isDictionary(), f.get('F').asNumber()]), [['Widget', true, 4], ['Widget', false, 4], ['Widget', false, 4], ['Widget', true, 4]]);
      });
    });

    await test('Lembar cetak menyimpan file yang menempel di halaman dan memberi tahu apa yang tinggal gambarnya', async () => {
      const source = build('Berkas.pdf', ({ doc, root, N, S, D, add, form, annot, page }) => {
        const [a, b, c] = ['Satu', 'Dua', 'Tiga'].map((text) => page(`BT /F1 20 Tf 72 700 Td (${text}) Tj ET`));
        const file = (text) => doc.addEmbeddedFile('bukti.txt', 'text/plain', Buffer.from(text), new Date(0), new Date(0), true);
        const pin = (pg, FS) => annot(pg, 'FileAttachment', [300, 700, 320, 720], { FS, AP: D({ N: form(20, 20, '0 0 1 rg 0 0 20 20 re f') }) });
        const shared = file('bukti satu');
        pin(a, shared);
        pin(b, shared);
        pin(c, file('bukti tiga'));
        doc.insertEmbeddedFile('bukti.txt', file('milik dokumen'));
        annot(b, 'Screen', [100, 500, 200, 600], { AP: D({ N: form(100, 100, '0 1 1 rg 0 0 100 100 re f') }) });
        annot(b, 'Redact', [72, 690, 200, 720], { AP: D({ N: form(128, 30, '1 0 0 RG 0 0 128 30 re S') }) });
        const button = (name, x, F) => annot(a, 'Widget', [x, 100, x + 80, 130], { FT: N('Btn'), Ff: 65536, F, T: S(name), AP: D({ N: form(80, 30, '1 0 1 rg 0 0 80 30 re f') }) });
        root.put('AcroForm', add({ Fields: [button('kirim', 50, 0), button('stempel', 250, 4)] }));
      });
      const all = good(await engine.imposePages({ filePath: source, perSheet: 2, outputPath: p('berkas-lembar.pdf') }));
      assert.deepEqual(attachments(all.outputPath), { 'bukti.txt': 'milik dokumen', 'bukti (2).txt': 'bukti satu', 'bukti (3).txt': 'bukti tiga' });
      assert.deepEqual(all.warnings, [
        'Isian formulir dan komentar menjadi bagian gambar lembar dan tidak bisa diubah lagi.',
        'Area sensor yang belum diterapkan hanya menjadi gambar; isi di bawahnya masih ada di file.',
        'Video, suara, dan objek 3D tidak bisa diputar di lembar cetak; hanya gambarnya yang tersisa.',
        '2 file yang menempel di halaman dipindah ke daftar lampiran dokumen.',
      ]);
      const one = good(await engine.imposePages({ filePath: source, perSheet: 2, pageRange: '3', outputPath: p('berkas-lembar-3.pdf') }));
      assert.deepEqual(attachments(one.outputPath), { 'bukti.txt': 'milik dokumen', 'bukti (2).txt': 'bukti tiga' }, 'hanya dari halaman yang dipakai');

      // Tombol "tampil tetapi tidak dicetak" tidak ikut; yang boleh dicetak ikut
      const scale = Math.min((all.sheetWidth - 44) / 2 / 595, (all.sheetHeight - 36) / 842);
      use(all.outputPath, (doc) => {
        const at = painter(doc, 0, 4);
        let magenta = 0;
        for (let x = 0; x < all.sheetWidth / 2; x += 0.5) for (let y = 0; y < all.sheetHeight; y += 0.5) if (isColor(at(x, y), [255, 0, 255])) magenta += 0.25;
        near([magenta / (80 * 30 * scale ** 2)], [1], 0.06);
      });
    });

    await test('Tautan dan daftar isi di lembar cetak membuka lembar yang memuat halaman tujuannya', async () => {
      const r = good(await engine.imposePages({ filePath: quarters, perSheet: 2, orientation: 'portrait', outputPath: p('susun-tautan.pdf') }));
      const after = describe(r.outputPath);
      assert.deepEqual(after.map((page) => page.links), [[2], [], []]);
      assert.deepEqual(outline(r.outputPath), ['Satu → 0', 'Dua → 0', 'Tiga → 1', 'Empat → 1', 'Lima → 2']);
      const [x0, y0, x1, y1] = rectsOf(r.outputPath, 0, 'Link')[0];
      near([(x1 - x0) / (y1 - y0)], [100 / 20], 0.01);
      assert.ok(y0 > A4[1] / 2, 'tautan berada di kotak halaman pertama');
    });

    // ---------------------------------------------------------------- LAMPIRAN
    await test('Lampiran: tambah, daftar, ambil, dan hapus sampai datanya hilang dari file', async () => {
      const secret = 'RAHASIA-PERUSAHAAN-12345';
      fs.mkdirSync(p('masuk', 'lain'), { recursive: true });
      const inputs = [p('masuk', 'Catatan “Rapat” ü 中文.txt'), p('masuk', 'kosong.dat'), p('masuk', 'lain', 'kosong.dat')];
      inputs.forEach((file, i) => fs.writeFileSync(file, i === 0 ? secret : i === 1 ? '' : 'beda'));
      const added = good(await engine.addAttachments({ filePath: richA, files: [{ filePath: inputs[0], description: 'Notulen' }, inputs[1], inputs[2]], outputPath: p('lampir.pdf') }));
      const names = ['Catatan “Rapat” ü 中文.txt', 'kosong.dat', 'kosong (2).dat'];
      assert.deepEqual(added.added, names);
      warned(added, /"kosong\.dat" sudah ada.*"kosong \(2\)\.dat"/);
      assert.deepEqual(describe(added.outputPath), describe(richA), 'halaman tidak berubah');

      const listed = await engine.listAttachments({ filePath: added.outputPath });
      assert.equal(listed.count, 5);
      const byName = Object.fromEntries(listed.attachments.map((a) => [a.name, a]));
      assert.deepEqual([byName[names[0]].description, byName[names[0]].size, byName[names[0]].mimeType, byName[names[0]].source], ['Notulen', secret.length, 'text/plain', 'document']);
      assert.deepEqual([byName['halaman.txt'].source, byName['halaman.txt'].pageIndex], ['page', 2]);

      const one = good(await engine.extractAttachment({ filePath: added.outputPath, name: names[0], outputPath: p('ambil', 'notulen.txt') }));
      assert.equal(fs.readFileSync(one.outputPath, 'utf8'), secret);
      const all = await engine.extractAttachment({ filePath: added.outputPath, outputDir: p('semua') });
      assert.deepEqual([all.ok, all.fileCount, all.warnings], [true, 5, undefined]);
      const contents = Object.fromEntries(all.files.map((f) => [f.name, fs.readFileSync(f.outputPath, 'utf8')]));
      assert.deepEqual(contents, { 'data.csv': 'isi A', [names[0]]: secret, [names[1]]: '', [names[2]]: 'beda', 'halaman.txt': 'lampiran halaman A' });

      assert.ok(everything(added.outputPath).includes(secret));
      const removed = good(await engine.removeAttachments({ filePath: added.outputPath, names: [names[0], 'halaman.txt'], outputPath: p('lepas.pdf') }));
      assert.deepEqual(removed.attachments.map((a) => a.name).sort(), ['data.csv', names[1], names[2]].sort());
      const left = everything(removed.outputPath);
      for (const gone of [secret, 'lampiran halaman A']) assert.ok(!left.includes(gone), `"${gone}" masih ada di dalam file`);
      assert.deepEqual(describe(removed.outputPath)[2].notes, [], 'ikon penjepit ikut hilang');
      const empty = good(await engine.removeAttachments({ filePath: added.outputPath, all: true, outputPath: p('bersih.pdf') }));
      assert.deepEqual(empty.attachments, []);

      bad(await engine.removeAttachments({ filePath: added.outputPath, names: ['tidak-ada.txt'], outputPath: p('salah.pdf') }), /tidak ditemukan.*tidak-ada\.txt/);
      bad(await engine.addAttachments({ filePath: richA, files: [inputs[0], p('hilang.txt')], outputPath: p('salah.pdf') }), /hilang\.txt.*tidak ditemukan.*Tidak ada yang dilampirkan/);
      bad(await engine.extractAttachment({ filePath: empty.outputPath, outputDir: p('semua') }), /tidak punya lampiran/);
      assert.ok(!fs.existsSync(p('salah.pdf')));
    });

    await test('Nama lampiran berbahaya tidak bisa menulis ke luar folder tujuan', async () => {
      const evil = ['..\\..\\naik.exe', '/mutlak/../jahat.txt', 'CON', 'C:\\Windows\\sistem.dll', `${'x'.repeat(300)}.txt`];
      const file = makePlain('jahat.pdf', ['Isi'], ({ doc }) => evil.forEach((name, i) => doc.insertEmbeddedFile(`k${i}`, doc.addEmbeddedFile(name, 'text/plain', Buffer.from(`isi ${i}`), new Date(0), new Date(0), false))));
      const target = p('aman', 'dalam');
      bad(await engine.extractAttachment({ filePath: file, outputDir: target }), /"naik\.exe", "sistem\.dll" bukan dokumen biasa/);
      assert.ok(!fs.existsSync(target), 'tidak ada yang ditulis sebelum disetujui');
      const r = await engine.extractAttachment({ filePath: file, outputDir: target, confirmed: true });
      assert.deepEqual([r.ok, r.fileCount], [true, evil.length]);
      r.files.forEach((f, i) => {
        assert.equal(path.dirname(f.outputPath), target);
        assert.doesNotMatch(f.fileName, /^con(\.|$)|[\\/:*?"<>|]/i);
        assert.equal(fs.readFileSync(f.outputPath, 'utf8'), `isi ${i}`);
      });
      assert.deepEqual([fs.readdirSync(target).length, fs.readdirSync(p('aman'))], [evil.length, ['dalam']]);
    });

    await test('Lampiran yang isinya tidak cocok dengan sidiknya, atau datanya rusak, tidak disimpan tanpa pemberitahuan', async () => {
      const file = makePlain('sidik.pdf', ['Isi'], ({ doc, S, D, N }) => {
        const names = ['baik.txt', 'berubah.txt', 'terpotong.txt', 'rusak.txt'];
        const specs = names.map((name) => doc.addEmbeddedFile(name, 'text/plain', Buffer.from(`isi ${name}`), new Date(0), new Date(0), true));
        specs[1].get('EF', 'F', 'Params').put('CheckSum', S('0123456789abcdef'));
        const replace = (spec, stream) => ['F', 'UF'].forEach((key) => spec.get('EF').get(key).isNull() || spec.get('EF').put(key, stream));
        replace(specs[2], doc.addStream('isi terpo', D({ Type: N('EmbeddedFile'), Params: D({ Size: 17 }) })));
        replace(specs[3], doc.addRawStream(Buffer.from('ini bukan data yang terkompresi sama sekali'), D({ Type: N('EmbeddedFile'), Filter: N('FlateDecode') })));
        names.forEach((name, i) => doc.insertEmbeddedFile(name, specs[i]));
      });
      const r = await quietly(() => engine.extractAttachment({ filePath: file, outputDir: p('sidik') }));
      assert.equal(r.ok, true, r.error);
      warned(r, /"berubah\.txt" tidak cocok dengan catatan/);
      warned(r, /"terpotong\.txt" tidak cocok dengan catatan/);
      warned(r, /"rusak\.txt" rusak, jadi tidak bisa disimpan/);
      assert.ok(!r.warnings.some((w) => w.includes('baik.txt')));
      assert.deepEqual(r.files.map((f) => f.fileName), ['baik.txt', 'berubah.txt', 'terpotong.txt']);
      assert.deepEqual(fs.readdirSync(p('sidik')).sort(), ['baik.txt', 'berubah.txt', 'terpotong.txt']);
      assert.equal(fs.readFileSync(p('sidik', 'baik.txt'), 'utf8'), 'isi baik.txt');
      const single = bad(await quietly(() => engine.extractAttachment({ filePath: file, name: 'rusak.txt', outputPath: p('salah.txt') })), /"rusak\.txt" rusak/);
      assert.equal(single.code, 'ATTACHMENT_BROKEN');
      assert.ok(!fs.existsSync(p('salah.txt')));
    });

    // -------------------------------------------------------------------- UMUM
    await test('Keterangan PDF/A hanya tersisa di hasil yang masih memenuhinya', async () => {
      const archive = (part) =>
        makePlain(`arsip-${part}.pdf`, ['Satu', 'Dua'], ({ doc, root, D, N }) => {
          const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" pdfaid:part="${part}" pdfaid:conformance="B"><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Arsip</dc:title></rdf:Description></rdf:RDF></x:xmpmeta>`;
          root.put('Metadata', doc.addStream(xmp, D({ Type: N('Metadata'), Subtype: N('XML') })));
        });
      const claim = (file) => /pdfaid:part="(\d)"/.exec(everything(file))?.[1] ?? null;
      const [second, third] = [archive(2), archive(3)];
      assert.equal(claim(second), '2');
      const reversed = good(await engine.organizePages({ filePath: second, operations: [{ sourceIndex: 1 }, { sourceIndex: 0 }], outputPath: p('arsip-atur.pdf') }));
      assert.equal(claim(reversed.outputPath), '2', 'menata ulang tidak mengubah kepatuhannya');
      const merged = good(await engine.mergePdfs({ items: [{ filePath: second }, { filePath: richA }], outputPath: p('arsip-gabung.pdf') }));
      assert.equal(claim(merged.outputPath), null);
      warned(merged, /Keterangan PDF\/A dihapus/);
      assert.match(everything(merged.outputPath), /<dc:title[^>]*>Arsip/, 'metadata lain tetap ada');

      const live = openLive(second);
      warned(live.step(withSource(richB, (doc, src) => inPlace.insert(doc, src, 1, { pages: [0], fileName: 'Kontrak B.pdf' }))), /Keterangan PDF\/A dihapus/);
      assert.equal(claim(live.save('arsip-sisip.pdf')), null);

      const attach = (filePath, name) => engine.addAttachments({ filePath, files: [richB], outputPath: p(name) });
      const refused = good(await attach(second, 'arsip-2-lampiran.pdf'));
      assert.equal(claim(refused.outputPath), null, 'PDF/A-2 tidak membolehkan lampiran bebas');
      warned(refused, /PDF\/A-2 tidak membolehkan/);
      const allowed = good(await attach(third, 'arsip-3-lampiran.pdf'));
      assert.deepEqual([claim(allowed.outputPath), allowed.warnings], ['3', undefined]);
      use(allowed.outputPath, (doc) => assert.equal(doc.getTrailer().get('Root', 'AF').get(0).get('AFRelationship').asName(), 'Unspecified'));
    });

    await test('Foto, XObject, dan stempel tidak kehilangan datanya setelah operasi apa pun', async () => {
      const photos = makePhotos('data.pdf', 3, { noise: false });
      const file = { filePath: photos };
      const note = p('nota.txt');
      fs.writeFileSync(note, 'nota');
      const results = {
        gabung: [await engine.mergePdfs({ items: [file, file], outputPath: p('data-gabung.pdf') }), [0, 1, 2, 0, 1, 2]],
        atur: [await engine.organizePages({ ...file, operations: [2, 0, 0].map((sourceIndex) => ({ sourceIndex })), outputPath: p('data-atur.pdf') }), [2, 0, 0]],
        label: [await engine.setPageLabels({ ...file, rules: [{ start: 0, style: 'r' }], outputPath: p('data-label.pdf') }), [0, 1, 2]],
        lampiran: [await engine.addAttachments({ ...file, files: [note], outputPath: p('data-lampiran.pdf') }), [0, 1, 2]],
        ukuran: [await engine.resizePages({ ...file, size: { width: 595, height: 842 }, outputPath: p('data-ukuran.pdf') }), [0, 1, 2]],
      };
      results.lepas = [await engine.removeAttachments({ filePath: results.lampiran[0].outputPath, all: true, outputPath: p('data-lepas.pdf') }), [0, 1, 2]];
      const split = await engine.splitPdf({ ...file, mode: 'every', everyN: 2, outputDir: p('data-pisah') });
      split.files.forEach((part, i) => (results[`pisah ${i + 1}`] = [{ ok: true, ...part, outputSize: part.size }, i ? [2] : [0, 1]]));
      use(photos, (doc) => {
        const at = painter(doc, 0);
        assert.ok(isColor(at(290, 340), [200, 40, 40]) && isColor(at(120, 635), [0, 0, 255]) && isColor(at(350, 617), [255, 0, 0]), 'dokumen uji memang bergambar');
      });
      for (const [name, [result, pages]] of Object.entries(results)) {
        good(result);
        try {
          assertSameLook(result.outputPath, pages.map((i) => [photos, i]));
        } catch (err) {
          throw new Error(`${name}: ${err.message}`);
        }
      }
      const sheet = good(await engine.imposePages({ ...file, perSheet: 2, paper: 'A3', outputPath: p('data-susun.pdf') }));
      use(sheet.outputPath, (doc) => {
        const at = painter(doc, 0, 1);
        const share = range(400).filter((i) => isColor(at(((i % 20) + 0.5) * (at.width / 20), (Math.floor(i / 20) + 0.5) * (at.height / 20)), [200, 40, 40], 30)).length / 400;
        assert.ok(share > 0.2, `foto tergambar di lembar cetak (${share})`);
      });
    });

    // ------------------------------------------------------------------ DOKUMEN YANG SEDANG DIBUKA DI PEMBACA
    const steps = {
      'balik urutan': (doc) => inPlace.arrange(doc, [4, 3, 2, 1, 0]),
      'gandakan dan hapus': (doc) => inPlace.arrange(doc, [1, 1, 4, 0]),
      'sisip di tengah': withSource(richB, (doc, src) => inPlace.insert(doc, src, 2, { pages: [1, 0, 3], bookmarkTitle: 'Sisipan', fileName: 'Kontrak B.pdf' })),
      'ganti isi': withSource(richB, (doc, src) => inPlace.replace(doc, src, [0, 4], 1)),
      'nomor baru': (doc) => inPlace.relabel(doc, { from: 1, to: 3, style: 'A', prefix: 'X-', first: 2 }),
    };
    for (const [name, step] of Object.entries(steps)) {
      await test(`Di pembaca, "${name}" bisa diurungkan dan diulang persis sama`, async () => {
        const live = openLive(richA);
        const state = () => [fingerprint(live.doc), ...pageTexts(live.doc)];
        const before = state();
        live.step(step);
        const after = state();
        assert.notDeepEqual(after, before);
        live.doc.undo();
        assert.deepEqual(state(), before, 'urung');
        live.doc.redo();
        assert.deepEqual(state(), after, 'ulangi');
        live.doc.undo();
        live.step(step);
        assert.deepEqual(pageTexts(live.doc), after.slice(1), 'pemulihan memutar ulang langkah yang sama');
        live.doc.destroy();
      });
    }

    await test('Halaman yang dihapus di pembaca hilang dari dokumen, juga bila masih ada rujukan yang terlewat', async () => {
      const live = openLive(richA);
      live.step((doc) => doc.getTrailer().get('Root').put('DataAplikasiLain', doc.findPage(3)));
      const result = live.step((doc) => inPlace.arrange(doc, [0, 4]));
      assert.deepEqual(result.warnings, []);
      assert.ok(result.gone.length, 'pembaca harus tahu bahwa file perlu ditulis ulang utuh');
      fs.writeFileSync(p('sementara.pdf'), core.serializePdf(live.doc).bytes); // salinan sebelum disimpan, mis. untuk ekstrak
      const inspect = (file) => {
        const content = everything(file);
        for (const removed of ['A-2 halaman', 'A-3 halaman', 'A-4 halaman', 'Nilai A', 'kotak A']) assert.ok(!content.includes(removed), `"${removed}" masih ada di ${path.basename(file)}`);
      };
      inspect(p('sementara.pdf'));
      const file = live.save('dihapus.pdf'); // penyimpanan di atas menomori ulang objeknya; tidak boleh ada yang salah terhapus
      inspect(file);
      assert.deepEqual(describe(file).map((page) => page.links), [[1, 'https://contoh.id/A'], [0]]);
      assert.deepEqual(outline(file), ['A Bab 1 → 0', 'A Bab 2 → 1', '  2.1 Akhir → 1', 'Situs → https://contoh.id']);
    });

    await test('Sisipan di pembaca membawa isinya; bookmark masuk di urutannya dan label lama tidak bergeser', async () => {
      const live = openLive(richA);
      const result = live.step(withSource(richB, (doc, src) => inPlace.insert(doc, src, 3, { pages: [0, 1], bookmarkTitle: 'Sisipan', fileName: 'Kontrak B.pdf' })));
      warned(result, /Kolom formulir.*nama → nama_2/);
      assert.equal(result.attachments, true, 'daftar lampiran di layar harus dimuat ulang');
      const file = live.save('sisipan.pdf');
      const after = describe(file);
      const [a, b] = [describe(richA), describe(richB)];
      assert.deepEqual(after.map((page) => page.text), [a[0], a[1], a[2], b[0], b[1], a[3], a[4]].map((page) => page.text));
      assert.deepEqual(after.map((page) => page.notes), [a[0], a[1], a[2], b[0], b[1], a[3], a[4]].map((page) => page.notes));
      assert.deepEqual([0, 1, 2, 5, 6].map((i) => after[i].label), a.map((page) => page.label));
      assert.deepEqual([after[0].links, after[3].links], [[2, 6, 'https://contoh.id/A'], ['https://contoh.id/B']]);
      assert.deepEqual(after[4].fields.slice(0, 2), ['nama_2 = Nilai B', 'harga_2 = 10']);
      assert.deepEqual(outline(file), ['A Bab 1 → 0', '  1.1 Formulir → 1', '  1.2 Layer → 2', 'Sisipan → 3', '  B Bab 1 → 3', '    1.1 Formulir → 4', '  Situs → https://contoh.id', 'A Bab 2 → 5', '  2.1 Akhir → 6', 'Situs → https://contoh.id']);
      assertSameLook(file, [[richA, 0], [richA, 1], [richA, 2], [richB, 0], [richB, 1], [richA, 3], [richA, 4]]);

      const plain = openLive(makePlain('polos-sisip.pdf', ['Satu', 'Dua']));
      const guarded = plain.step(withSource(locked, (doc, src) => inPlace.insert(doc, src, 1, { pages: [2], fileName: 'Terkunci.pdf' }), 'buka'));
      warned(guarded, /Terkunci\.pdf" tidak lagi diproteksi password/);
      warned(guarded, /Skrip dokumen dari "Terkunci\.pdf" tidak ikut/);
      assert.deepEqual(texts(plain.save('polos-sisip-2.pdf')), ['Satu', 'K-3 halaman', 'Dua']);
    });

    await test('Ganti isi halaman: yang lama tetap (komentar, tautan, kolom, bookmark, label), isinya benar-benar diganti', async () => {
      const live = openLive(richA);
      const result = live.step(withSource(richB, (doc, src) => inPlace.replace(doc, src, [0, 1], 3)));
      assert.ok(result.gone.length, 'pembaca harus tahu bahwa file perlu ditulis ulang utuh');
      warned(result, /Ukuran atau arah halaman 1, 2 berubah|Ukuran atau arah halaman 1 berubah/);
      const file = live.save('diganti.pdf');
      const [a, b, after] = [describe(richA), describe(richB), describe(file)];
      assert.deepEqual(after.map((page) => page.text.replace(/ (Nilai|Kop).*/, '')), ['B-4 halaman', 'B-5 halaman', 'A-3 halaman', 'A-4 halaman', 'A-5 halaman']);
      assert.deepEqual([after[0].size, after[0].rotate], [b[3].size, 90]);
      assert.deepEqual(after[0].notes, [...a[0].notes, 'Square: kotak B']);
      assert.deepEqual(after[0].links, a[0].links);
      assert.deepEqual(after[1].fields, a[1].fields);
      assert.deepEqual(after.map((page) => page.label), a.map((page) => page.label));
      assert.deepEqual(outline(file), outline(richA));
      assertSameLook(file, range(3).map((i) => [richA, i + 2]).reduce((map, entry, i) => Object.assign(map, { [i + 2]: entry }), []));
      const content = everything(file);
      for (const removed of ['A-1 halaman', 'A-2 halaman']) assert.ok(!content.includes(removed), `"${removed}" masih ada`);
      assert.equal(use(file, (doc) => doc.getTrailer().get('Root', 'Threads').length), 1, 'artikel file pengganti tidak ikut');

      const linked = openLive(richA);
      warned(linked.step(withSource(richB, (doc, src) => inPlace.replace(doc, src, [2], 0))), /Tautan dari file pengganti tidak diambil di halaman 3/);
      assert.throws(() => linked.step(withSource(richB, (doc, src) => inPlace.replace(doc, src, [1, 1], 0))), /tidak boleh disebut dua kali/);
      assert.deepEqual(describe(linked.save('diganti-tautan.pdf'))[2].links, a[2].links, 'tautan lama dan baru tidak bertumpuk');
    });

    await test('Ganti isi tidak merembet ke halaman lain yang memakai objek yang sama, dan nama komentar tetap unik', async () => {
      const shared = makePlain('objek-bersama.pdf', ['Satu', 'Dua'], ({ root, S, annot }, [first, second]) => {
        annot(first, 'Square', [100, 100, 200, 200], { NM: S('catatan-1'), Contents: S('lama') });
        root.get('Pages').put('Kids', [first, second, first]);
        root.get('Pages').put('Count', 3);
      });
      const fresh = makePlain('isi-baru.pdf', ['Baru'], ({ S, annot }, [page]) => annot(page, 'Square', [300, 100, 400, 200], { NM: S('catatan-1'), Contents: S('baru') }));
      const live = openLive(shared);
      live.step(withSource(fresh, (doc, src) => inPlace.replace(doc, src, [0], 0)));
      const file = live.save('objek-bersama-2.pdf');
      assert.deepEqual(describe(file).map((page) => [page.text, ...page.notes]), [['Baru', 'Square: lama', 'Square: baru'], ['Dua'], ['Satu', 'Square: lama']]);
      assert.deepEqual(use(file, (doc) => itemsOf(doc.findPage(0).get('Annots')).map((annot) => annot.get('NM').asString())), ['catatan-1', 'catatan-1_2']);
    });

    await test('Ganti isi dengan salinan dokumen sendiri tidak menggandakan komentar; halaman kosong mendapat tautan dan kolom barunya', async () => {
      const same = openLive(richA);
      warned(same.step(withSource(richA, (doc, src) => inPlace.replace(doc, src, [0], 0))), /Tautan dari file pengganti tidak diambil di halaman 1/);
      const sameFile = same.save('ganti-sama.pdf');
      assert.deepEqual(describe(sameFile), describe(richA));
      assertSameLook(sameFile, range(5).map((i) => [richA, i]));

      const plain = openLive(makePlain('ganti-polos.pdf', ['Satu', 'Dua', 'Tiga']));
      plain.step(withSource(richB, (doc, src) => inPlace.replace(doc, src, [1, 2], 0)));
      const file = plain.save('ganti-polos-2.pdf');
      const [after, b] = [describe(file), describe(richB)];
      assert.deepEqual(after.map((page) => page.text), ['Satu', b[0].text, b[1].text]);
      assert.deepEqual(after[1].links, ['https://contoh.id/B'], 'tautan ke halaman yang tidak ikut hilang bersih');
      assert.deepEqual(after[2].fields, b[1].fields);
      assertSameLook(file, [[p('ganti-polos.pdf'), 0], [richB, 0], [richB, 1]]);
      assert.deepEqual(attachments(file), {}, 'lampiran file pengganti tidak ikut');

      const sign = openLive(makePlain('ganti-ttd.pdf', ['Satu']));
      warned(sign.step(withSource(signed, (doc, src) => inPlace.replace(doc, src, [0], 0))), /Tanda tangan digital dari file pengganti hanya ikut sebagai gambar/);
      use(sign.save('ganti-ttd-2.pdf'), (doc) => {
        assert.ok(isColor(painter(doc, 0)(350, 842 - 125), [0, 153, 0]));
        assert.equal(core.hasDigitalSignatures(doc), false);
      });
    });

    await test('Ganti isi halaman bertag: tag lama dibuang, tag baru ikut, dan tag tautan lama tetap', async () => {
      const tagged = makeTagged('Bertag ganti.pdf');
      const both = openLive(tagged);
      assert.deepEqual(both.step(withSource(tagged, (doc, src) => inPlace.replace(doc, src, [1], 2))).warnings, []);
      const file = both.save('ganti-tag.pdf');
      assert.deepEqual(tags(file), [['Alinea', 'Link'], ['TD', 'Figure'], ['TD', 'Figure']]);
      assert.equal(use(file, (doc) => String(doc.getTrailer().get('Root', 'MarkInfo', 'Marked'))), 'true');
      assert.ok(!everything(file).includes('(Kebun)'));

      const mixed = openLive(tagged);
      warned(mixed.step(withSource(richB, (doc, src) => inPlace.replace(doc, src, [0], 2))), /tidak punya tag aksesibilitas/);
      const second = mixed.save('ganti-tag-2.pdf');
      assert.deepEqual(tags(second), [['Link'], ['TH', 'TD'], ['TD', 'Figure']], 'tautan lama tetap punya tagnya');
      assert.equal(use(second, (doc) => String(doc.getTrailer().get('Root', 'MarkInfo', 'Marked'))), 'false');
    });

    await test('Foto di halaman yang digandakan, disisipkan, dan diganti tidak kehilangan datanya setelah disimpan', async () => {
      const photos = makePhotos('foto-sesi.pdf', 2);
      const live = openLive(photos);
      live.step((doc) => inPlace.arrange(doc, [0, 0, 1]));
      live.step(withSource(photos, (doc, src) => inPlace.insert(doc, src, 1, { pages: [1, 1], fileName: 'foto-sesi.pdf' })));
      live.step(withSource(photos, (doc, src) => inPlace.replace(doc, src, [4], 0)));
      assertSameLook(live.save('foto-sesi-2.pdf'), [[photos, 0], [photos, 1], [photos, 1], [photos, 0], [photos, 0]]);
    });

    await test('Perubahan yang gagal di tengah jalan tidak meninggalkan bekas, dan alasannya berbahasa Indonesia', async () => {
      const live = openLive(richA);
      const state = () => [fingerprint(live.doc), ...pageTexts(live.doc), ...range(5).map((i) => live.doc.findPage(i).asIndirect())];
      const before = state();
      /** Ulangi langkahnya dengan kegagalan di panggilan pertama, kedua, dan seterusnya sampai langkah itu selesai utuh. */
      const failEverywhere = async (step, message) => {
        const original = core.getCatalog;
        for (let point = 0; ; point++) {
          let calls = 0;
          core.getCatalog = (doc) => {
            if (calls++ === point) throw new Error('cannot write object');
            return original(doc);
          };
          let error = null;
          try {
            await quietly(() => live.step(step));
          } catch (err) {
            error = err;
          } finally {
            core.getCatalog = original;
          }
          if (!error) {
            live.doc.undo();
            return point;
          }
          assert.match(error.message, message);
          assert.doesNotMatch(error.message, ENGLISH);
          assert.deepEqual(state(), before, `gagal di titik ke-${point + 1}`);
        }
      };
      const insert = withSource(richB, (doc, src) => inPlace.insert(doc, src, 1, { pages: [0, 1, 2], fileName: 'Kontrak B.pdf' }));
      assert.ok((await failEverywhere(insert, /^Halaman gagal disisipkan karena/)) > 30);
      assert.ok((await failEverywhere((doc) => inPlace.arrange(doc, [3, 1]), /^Halaman gagal disusun karena/)) > 5);
      live.step((doc) => inPlace.arrange(doc, [4, 0]));
      assert.deepEqual(texts(live.save('setelah-gagal.pdf')), [before[5], before[1]], 'langkah berikutnya tetap benar');
    });

    await test('Tanda tangan digital di halaman yang dihapus, atau yang batal karena halaman lain dihapus, diberitahukan', async () => {
      const own = openLive(signed);
      warned(own.step((doc) => inPlace.arrange(doc, [1, 2])), /Tanda tangan digital di halaman yang dihapus ikut terhapus/);
      assert.equal(use(own.save('ttd-hapus.pdf'), core.hasDigitalSignatures), false);
      const other = openLive(signed);
      assert.deepEqual(other.step((doc) => inPlace.arrange(doc, [0, 2])).warnings, []);
      use(other.save('ttd-lain.pdf'), (doc) => {
        assert.equal(core.hasDigitalSignatures(doc), false);
        assert.ok(isColor(painter(doc, 0)(350, 842 - 125), [0, 153, 0]), 'gambar tanda tangan tetap terlihat');
      });
      const moved = openLive(signed);
      moved.step((doc) => inPlace.arrange(doc, [2, 1, 0]));
      const bytes = fs.readFileSync(moved.save('ttd-pindah.pdf'));
      assert.ok(bytes.subarray(0, fs.statSync(signed).size).equals(fs.readFileSync(signed)), 'byte yang ditandatangani tidak berubah');
    });

    await test('Tanda tangan yang dijadikan gambar tidak menghapus isi halaman yang filternya ditulis sebagai objek terpisah', async () => {
      const unusual = p('filter-terpisah.pdf');
      use(signed, (doc) => {
        const dict = doc.newDictionary();
        dict.put('Filter', doc.addObject(doc.newName('FlateDecode')));
        doc.findPage(0).put('Contents', doc.addRawStream(zlib.deflateSync(Buffer.from('BT /F1 24 Tf 72 700 Td (Satu) Tj ET')), dict));
        fs.writeFileSync(unusual, Buffer.from(doc.saveToBuffer('').asUint8Array()));
      });
      const live = openLive(unusual);
      live.step((doc) => inPlace.arrange(doc, [0, 2]));
      assert.deepEqual(texts(live.save('filter-terpisah-2.pdf')), ['Satu', 'Tiga']);
    });

    await test('Nomor halaman biasa tidak menjadi ganda setelah halaman disisipkan, dihapus, atau digabung', async () => {
      const labelled = (name, count, rules) => makePlain(name, range(count).map((i) => `${name} ${i + 1}`), ({ doc }) => core.writePageLabelRules(doc, rules));
      const plain = labelled('nomor-biasa.pdf', 5, [{ start: 0, style: 'D', prefix: '', first: 1 }]);
      const roman = labelled('nomor-romawi.pdf', 3, [{ start: 0, style: 'r', prefix: '', first: 1 }]);
      const labels = (file) => describe(file).map((page) => page.label || '-');
      const numbers = (count) => range(count).map((i) => String(i + 1));
      const live = openLive(plain);
      live.step(withSource(richB, (doc, src) => inPlace.insert(doc, src, 2, { pages: [0, 1], fileName: 'Kontrak B.pdf' })));
      live.step((doc) => inPlace.arrange(doc, [0, 2, 3, 4, 5, 6]));
      assert.deepEqual(labels(live.save('nomor-1.pdf')), numbers(6));
      assert.deepEqual(labels(good(await engine.mergePdfs({ items: [{ filePath: makePlain('nomor-tanpa.pdf', ['Satu', 'Dua']) }, { filePath: plain }], outputPath: p('nomor-2.pdf') })).outputPath), numbers(7));
      assert.deepEqual(labels(good(await engine.organizePages({ filePath: plain, operations: [{ sourceIndex: 3 }, { blank: true }, { sourceIndex: 0 }], outputPath: p('nomor-3.pdf') })).outputPath), numbers(3));
      assert.deepEqual(labels(good(await engine.mergePdfs({ items: [{ filePath: plain, pageRange: '1-2' }, { filePath: roman }], outputPath: p('nomor-4.pdf') })).outputPath), ['1', '2', 'i', 'ii', 'iii'], 'label sungguhan tetap ada');

      const reader = openLive(richA);
      reader.step((doc) => inPlace.relabel(doc, { from: 1, to: 3, style: 'A', prefix: 'X-', first: 2 }));
      assert.deepEqual(range(5).map((i) => reader.doc.loadPage(i).getLabel()), ['i', 'X-B', 'X-C', 'X-D', 'Lamp-6']);
      reader.step((doc) => inPlace.relabel(doc, { from: 0, to: 4 }));
      assert.deepEqual(core.readPageLabelRules(reader.doc), [], 'nomor biasa tidak butuh label');
      reader.step((doc) => inPlace.relabel(doc, { from: 0, to: 4, style: 'D', prefix: '', first: 1 }));
      reader.step((doc) => inPlace.arrange(doc, [4, 0, 1]));
      assert.deepEqual(labels(reader.save('nomor-5.pdf')), numbers(3), 'setelah dikembalikan ke 1, 2, 3 nomornya selalu urut');
    });

    await test('Formulir XFA dinamis ditolak dengan jelas, bukan disimpan tanpa isinya', async () => {
      const dynamic = makePlain('dinamis.pdf', ['Please wait...'], ({ doc, root, D, add }) => {
        root.put('NeedsRendering', doc.newBoolean(true));
        root.put('AcroForm', add({ Fields: [], XFA: doc.addStream('<xdp:xdp/>', D({})) }));
      });
      const refused = (result) => assert.equal(bad(result, /dinamis\.pdf" adalah formulir XFA dinamis.*Cetak dulu menjadi PDF biasa/).code, 'DYNAMIC_FORM');
      const outputPath = p('salah-xfa.pdf');
      refused(await engine.mergePdfs({ items: [{ filePath: richA }, { filePath: dynamic }], outputPath }));
      refused(await engine.splitPdf({ filePath: dynamic, outputDir: p('salah-xfa') }));
      refused(await engine.organizePages({ filePath: dynamic, operations: [{ sourceIndex: 0 }], outputPath }));
      refused(await engine.organizePages({ filePath: richA, operations: [{ external: { filePath: dynamic } }], outputPath }));
      refused(await engine.resizePages({ filePath: dynamic, outputPath }));
      refused(await engine.imposePages({ filePath: dynamic, outputPath }));
      assert.ok(!fs.existsSync(outputPath) && !fs.existsSync(p('salah-xfa')));
      const live = openLive(dynamic);
      assert.throws(() => live.step((doc) => inPlace.arrange(doc, [0, 0])), { code: 'DYNAMIC_FORM', message: /^Dokumen ini adalah formulir XFA dinamis/ });
      live.doc.destroy();
      const target = openLive(richA);
      assert.throws(() => target.step(withSource(dynamic, (doc, src) => inPlace.replace(doc, src, [0], 0))), { code: 'DYNAMIC_FORM', message: /^File pengganti adalah/ });
      target.doc.destroy();
      const files = good(await engine.addAttachments({ filePath: dynamic, files: [richA], outputPath: p('xfa-lampiran.pdf') }));
      assert.match(everything(files.outputPath), /\/XFA/, 'operasi yang tidak menyentuh halaman tetap boleh dan tidak menghapus formulirnya');
    });

    await test('PDF kosong: ukuran, arah, dan jumlah halaman sesuai; pilihan yang tidak masuk akal ditolak', async () => {
      const boxes = (filePath) => {
        const doc = mupdf.Document.openDocument(fs.readFileSync(filePath), 'application/pdf');
        const out = range(doc.countPages()).map((i) => doc.loadPage(i).getBounds().map(Math.round));
        doc.destroy();
        return out;
      };
      const blank = (options) => quietly(() => engine.createBlankPdf({ outputPath: p('kosong.pdf'), ...options }));
      assert.equal(good(await blank({ pageCount: 3, size: 'F4', orientation: 'landscape' })).pageCount, 3);
      assert.deepEqual(boxes(p('kosong.pdf')), Array(3).fill([0, 0, 935, 609]));
      good(await blank({ size: { width: 300, height: 200 }, orientation: 'portrait' }));
      assert.deepEqual(boxes(p('kosong.pdf')), [[0, 0, 300, 200]]);
      bad(await blank({ pageCount: 0 }), /antara 1 dan 1000/);
      bad(await blank({ size: 'A9' }), /tidak dikenali/);
      bad(await blank({ outputPath: null }), /lokasi simpan/);
    });

    await test('Kesalahan setiap fungsi berupa kalimat Indonesia beserta kodenya', async () => {
      const out = { outputPath: p('salah.pdf'), outputDir: p('salah') };
      const calls = {
        splitPdf: {},
        organizePages: { operations: [{ sourceIndex: 0 }] },
        getPageThumbnails: {},
        getPageLabels: {},
        setPageLabels: { rules: [{ start: 0 }] },
        resizePages: {},
        imposePages: {},
        listAttachments: {},
        addAttachments: { files: [richB] },
        removeAttachments: { all: true },
        extractAttachment: {},
      };
      for (const [name, extra] of Object.entries(calls)) {
        const run = (filePath, password) => quietly(() => engine[name]({ filePath, password, ...extra, ...out }));
        for (const [result, code] of [
          [await run(p('hilang.pdf')), 'NOT_FOUND'],
          [await run(p('palsu.pdf')), 'INVALID'],
          [await run(locked), 'PASSWORD_REQUIRED'],
          [await run(locked, 'keliru'), 'PASSWORD_WRONG'],
        ]) {
          bad(result, /^[A-Z"].*[.!?]$/);
          assert.equal(result.code, code, `${name}: ${result.error}`);
        }
        bad(await quietly(() => engine[name]()), /./);
      }
      assert.ok(!fs.existsSync(p('salah.pdf')) && !fs.existsSync(p('salah')), 'tidak ada file yang tertinggal');
    });

    console.log(`\nHasil: ${passed}/${total} pengujian engine halaman lulus!\n`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

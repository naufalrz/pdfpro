// Sensor permanen: cari kata atau jenis data, tandai area dengan mouse, lalu hapus selamanya.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { kit } = S;
  const { el, icon, iconButton } = S.ui;

  const PRESETS = [['nik', 'NIK dan nomor KK'], ['npwp', 'NPWP'], ['telepon', 'Nomor telepon'], ['email', 'Alamat email'], ['rekening', 'Nomor rekening'], ['kartu-kredit', 'Kartu kredit dan debit'], ['tanggal', 'Tanggal']];
  const SHOWN = 400; // baris temuan yang digambar; sisanya tetap terpilih
  const pickedHits = (t) => t.hits.filter((h) => h.on);

  // ---------------------------------------------------------------------------
  // Temuan di atas halaman
  // ---------------------------------------------------------------------------
  function drawHits(t, page) {
    page.overlay.querySelectorAll(':scope > .rx').forEach((n) => n.remove());
    for (const hit of t.hits) {
      if (hit.match.pageIndex !== page.index || hit.match.hidden) continue;
      for (const r of hit.match.rects) {
        page.overlay.append(
          el('button.rx', {
            type: 'button',
            title: hit.on ? 'Klik untuk membatalkan' : 'Klik untuk ikut disensor',
            'aria-pressed': String(hit.on),
            dataset: { hit: hit.match.id },
            style: { left: `${r.xNorm * 100}%`, top: `${r.yNorm * 100}%`, width: `${r.wNorm * 100}%`, height: `${r.hNorm * 100}%` },
            onclick: () => setHits(t, [hit], !hit.on),
          })
        );
      }
    }
    dressHits(t, page);
  }
  function dressHits(t, page) {
    const color = t.form.color.value;
    for (const node of page.overlay.querySelectorAll(':scope > .rx')) {
      const hit = t.byId.get(node.dataset.hit);
      node.classList.toggle('off', !hit?.on);
      node.classList.toggle('now', hit === t.focused);
      node.style.setProperty('--rx', color || '#ffffff');
    }
  }
  const redrawHits = (t) => [...t.viewer.mounted.values()].forEach((page) => drawHits(t, page));

  function setHits(t, list, on) {
    for (const hit of list) {
      hit.on = on;
      if (hit.box) hit.box.value = on;
    }
    for (const page of t.viewer.mounted.values()) dressHits(t, page);
    t.touch();
  }

  function show(t, hit) {
    t.focused = hit;
    const r = hit.match.rects[0];
    t.viewer.goTo(hit.match.pageIndex, { y: Math.max(0, (r?.yNorm ?? 0) - 0.2) });
    for (const page of t.viewer.mounted.values()) dressHits(t, page);
  }

  // ---------------------------------------------------------------------------
  // Daftar temuan di kolom kiri
  // ---------------------------------------------------------------------------
  function listHits(t, res) {
    const { found } = t.form;
    const rows = [];
    let page = -1;
    for (const hit of t.hits.slice(0, SHOWN)) {
      const { match } = hit;
      if (match.pageIndex !== page) {
        page = match.pageIndex;
        const here = t.hits.filter((h) => h.match.pageIndex === match.pageIndex);
        rows.push(el('div.rx-page', {}, el('span', {}, `Halaman ${match.pageNumber}`), el('button.link', { type: 'button', onclick: () => setHits(t, here, !here.every((h) => h.on)) }, 'Pilih atau batalkan')));
      }
      hit.box = kit.check('', hit.on);
      hit.box.input.setAttribute('aria-label', `Sensor ${match.text}`);
      hit.box.input.addEventListener('change', (e) => {
        e.stopPropagation();
        setHits(t, [hit], hit.box.value);
      });
      rows.push(
        el(
          'div.rx-row',
          {},
          hit.box,
          el('button', { type: 'button', title: 'Tampilkan di halaman', onclick: () => show(t, hit) }, el('span', {}, match.before ? `…${match.before.slice(-18)}` : ''), el('mark', {}, match.text), el('span', {}, (match.after || '').slice(0, 18)), match.hidden ? el('small', {}, 'teks tersembunyi') : null)
        )
      );
    }
    const extra = res.elsewhere || [];
    found.replaceChildren(
      ...(t.hits.length || extra.length ? [] : [el('p.tl-hint', {}, 'Tidak ditemukan di halaman mana pun.')]),
      t.hits.length
        ? el('div.rx-head', {}, el('strong', {}, `${t.hits.length} temuan`), el('button.link', { type: 'button', onclick: () => setHits(t, t.hits, true) }, 'Pilih semua'), el('button.link', { type: 'button', onclick: () => setHits(t, t.hits, false) }, 'Batalkan semua'))
        : '',
      t.hits.length ? el('div.rx-list', {}, rows) : '',
      t.hits.length > SHOWN ? el('p.tl-hint', {}, `${SHOWN} temuan pertama ditampilkan. Sisanya juga dipilih dan bisa dibatalkan di halamannya.`) : '',
      extra.length
        ? el('details.tl-found', {}, el('summary', {}, icon('right', 12), `${extra.reduce((n, e) => n + e.count, 0)} temuan di luar halaman`), el('ul', {}, extra.slice(0, 40).map((e) => el('li', {}, `${e.sourceLabel}${e.pageNumber ? ` di halaman ${e.pageNumber}` : ''}: ${e.context.slice(0, 90)}`))))
        : '',
      ...(res.warnings || []).map((w) => el('p.tl-warn', {}, icon('warning', 14), el('span', {}, w)))
    );
  }

  const query = (t) => ({
    patterns: t.form.words.value.split('\n').map((w) => w.trim()).filter(Boolean),
    presets: t.form.presets.filter(([, box]) => box.value).map(([id]) => id),
    caseSensitive: t.form.exact.value,
    wholeWord: t.form.whole.value,
    useRegex: t.form.regex.value,
  });

  /** @param extra bagian hasil pencarian yang tidak berada di halaman: { elsewhere, warnings, totalElsewhere } */
  function showFound(t, { asked, hits, extra }) {
    Object.assign(t, { asked, extra, elsewhere: extra.totalElsewhere, hits: hits.map(({ match, on }) => ({ match, on, box: null })) });
    t.byId = new Map(t.hits.map((h) => [h.match.id, h]));
    listHits(t, extra);
    redrawHits(t);
  }

  // ---------------------------------------------------------------------------
  // Draf untuk pemulihan
  // ---------------------------------------------------------------------------
  const SIMPLE = ['words', 'whole', 'exact', 'regex', 'pages', 'color', 'overlay', 'everywhere'];
  function draftOf(t) {
    const { form, hits, asked, extra, boxes: { boxes } } = t;
    if (!hits.length && !boxes.length) return null;
    return {
      ...{ boxes, form: Object.fromEntries(SIMPLE.map((key) => [key, form[key].value])), presets: form.presets.filter(([, box]) => box.value).map(([id]) => id) },
      found: hits.length ? { asked, extra, hits: hits.map(({ match, on }) => ({ match, on })) } : null,
    };
  }
  function restoreDraft(t, { boxes, form, presets, found }, changed) {
    for (const key of SIMPLE) if (form[key]) t.form[key].value = form[key];
    for (const key of ['everywhere', 'color']) t.form[key].value = form[key]; // kosong pun sebuah pilihan
    for (const [id, box] of t.form.presets) box.value = presets.includes(id);
    const { fits, lost } = S.drafts.sift(t, boxes, () => 'area sensor');
    // Letak temuan berasal dari isi yang lama. Mencari lagi lebih aman daripada menghapus teks yang kebetulan sekarang ada di sana.
    if (found && changed) lost.push(`${found.hits.length} temuan pencarian. Kata yang dicari sudah terisi lagi, jadi cukup klik Cari`);
    else if (found) {
      showFound(t, found);
      t.touch();
    }
    if (fits.length) t.boxes.restore(fits);
    return lost;
  }

  async function search(t) {
    const { doc, form } = t;
    const asked = { ...query(t), pageRange: form.pages.value }; // "Halaman ini" berarti halaman yang tampil saat mencari
    if (!asked.patterns.length && !asked.presets.length) {
      S.showToast('Tulis kata yang dicari, atau pilih jenis datanya.', 'info');
      return;
    }
    const pages = form.pages.problem();
    if (pages) {
      S.showToast(pages, 'info');
      return;
    }
    const res = await t.work(() => t.job('searchRedactMatches', { ...t.source, ...asked }).then((r) => (r.ok ? { ...r, silent: true } : r)), { keepDirty: true });
    if (!res?.ok || t.doc !== doc) return;
    showFound(t, { asked, hits: res.matches.map((match) => ({ match, on: true })), extra: { elsewhere: res.elsewhere, warnings: res.warnings, totalElsewhere: res.totalElsewhere } });
    if (t.hits.length) show(t, t.hits[0]);
    t.setDirty(t.hits.length > 0 || t.boxes.boxes.length > 0);
    t.sync();
  }

  S.tool('redact', {
    startTitle: 'Pilih PDF yang akan disensor',
    zoomMode: 'width',

    setup(t) {
      t.hits = [];
      t.byId = new Map();
      t.boxes = new S.BoxLayer(t.viewer, {
        className: () => 'redact',
        label: () => 'Area sensor',
        multi: true,
        minPt: 3,
        onChange: () => t.touch(t.hits.length > 0 || t.boxes.boxes.length > 0),
      });
      t.viewer.on('mount', (page) => drawHits(t, page));
      const pen = iconButton('rectangle', 'Seret di halaman untuk menandai area', () => setPen(!t.pen), { text: 'Tandai Area' });
      const whole = iconButton('single', 'Kosongkan seluruh halaman ini', () => t.boxes.add({ pageIndex: t.viewer.current, xNorm: 0, yNorm: 0, wNorm: 1, hNorm: 1, whole: true }), { text: 'Seluruh Halaman' });
      const setPen = (on) => {
        t.pen = on;
        pen.classList.toggle('on', on);
        pen.setAttribute('aria-pressed', String(on));
        t.boxes.draw(on ? (area) => area : null);
      };
      t.setPen = setPen;
      t.dom.tools.append(pen, whole);
    },

    options(t) {
      const words = kit.text({ label: 'Kata atau nomor', rows: 3, placeholder: 'Satu per baris' });
      const presets = PRESETS.map(([id, label]) => [id, kit.check(label)]);
      const whole = kit.check('Hanya kata utuh');
      const exact = kit.check('Bedakan huruf besar dan kecil');
      const regex = kit.check('Baca sebagai pola regex');
      const pages = kit.pages(t, { label: 'Cari di halaman' });
      const found = el('div.tl-sec');
      const color = kit.color({ label: 'Warna kotak', value: '#000000', allowNone: true });
      const overlay = kit.text({ label: 'Tulisan di atas kotak', placeholder: 'Misalnya DISENSOR', maxLength: 60 });
      const everywhere = kit.check('Bersihkan juga di luar halaman', true, 'Daftar isi, komentar, formulir, metadata, tautan, dan lampiran.');
      t.form = { words, presets, whole, exact, regex, pages, found, color, overlay, everywhere };
      color.addEventListener('change', () => [...t.viewer.mounted.values()].forEach((page) => dressHits(t, page)));
      return [
        kit.section('Cari di dokumen', words, el('div.tl-checks', {}, presets.map(([, box]) => box)), kit.more('Opsi pencarian', whole, exact, regex, pages), kit.button('Cari', 'search', () => search(t)), found),
        kit.section('Hasil sensor', color, overlay, everywhere),
        kit.hint('Teks dan gambar di bawah kotak dihapus dari file, bukan sekadar ditutup. File asli tidak berubah.'),
      ];
    },

    opened(t) {
      t.hits = [];
      t.byId = new Map();
      t.focused = t.asked = null;
      t.elsewhere = 0;
      t.extra = {};
      t.boxes.set([]);
      t.form.found.replaceChildren();
      t.setPen(true);
    },
    draft: draftOf,
    restore: (t, data, { changed }) => restoreDraft(t, data, changed),

    undo: ({ boxes }) => boxes.undo(),
    redo: ({ boxes }) => boxes.redo(),
    selectAll: ({ boxes }) => boxes.select(boxes.boxes.map((b) => b.id)),

    runLabel: 'Sensor Permanen',
    problem: (t) => (pickedHits(t).length || t.boxes.boxes.length || t.elsewhere ? '' : 'Cari kata atau tandai area di halaman.'),
    note(t) {
      const [n, areas] = [pickedHits(t).length, t.boxes.boxes.length];
      return [n ? `${n} temuan` : '', areas ? `${areas} area` : '', t.elsewhere && t.form.everywhere.value ? `${t.elsewhere} di luar halaman` : ''].filter(Boolean).join(', ').concat(' akan dihapus permanen');
    },

    async run(t) {
      const outputPath = await t.saveAs('_disensor');
      if (!outputPath) return null;
      const { form, boxes } = t;
      const areas = boxes.boxes.filter((b) => !b.whole).map(({ pageIndex, xNorm, yNorm, wNorm, hNorm }) => ({ pageIndex, xNorm, yNorm, wNorm, hNorm }));
      return t.job('applyRedaction', {
        ...t.source,
        ...t.asked,
        // Bila semua temuan dipilih, mesin mencari ulang sendiri di halaman yang sama dan membuktikan tidak ada yang tersisa.
        ...(t.asked && t.hits.every((h) => h.on) ? {} : { patterns: [], presets: [], matches: pickedHits(t).map((h) => h.match) }),
        areas,
        pages: boxes.boxes.filter((b) => b.whole).map((b) => b.pageIndex),
        fillColor: form.color.value || 'none',
        overlayText: form.overlay.value,
        cleanEverywhere: form.everywhere.value,
        outputPath,
      });
    },
    describe(t, res) {
      const kept = t.hits.length - pickedHits(t).length;
      const elsewhere = res.totalElsewhere ? `, ditambah ${res.totalElsewhere} di luar halaman` : '';
      return `${res.totalRedacted} bagian dihapus${elsewhere}. ${kept ? `${kept} temuan yang tidak dipilih tetap ada di dokumen.` : 'Sudah diperiksa, tidak ada yang tersisa.'}`;
    },
  });
})();

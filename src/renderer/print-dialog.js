// ============================================================================
// Dialog cetak. Pratinjau di kanan digambar mesin cetak yang sama dengan hasil di kertas.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { showToast } = S;
  const { el, iconButton, dialog, field, select, checkbox, segments, paintCanvas, debounce, clamp } = S.ui;

  const MM = 72 / 25.4;
  const PAPERS = [
    ['auto', 'Sesuai ukuran halaman'],
    ['A4', 'A4 (210 × 297 mm)'],
    ['F4', 'F4 / Folio (215 × 330 mm)'],
    ['Letter', 'Letter (216 × 279 mm)'],
    ['Legal', 'Legal (216 × 356 mm)'],
    ['A3', 'A3 (297 × 420 mm)'],
    ['A5', 'A5 (148 × 210 mm)'],
    ['B5', 'B5 (176 × 250 mm)'],
    ['Tabloid', 'Tabloid (279 × 432 mm)'],
  ];
  const KEEP = ['deviceName', 'paperSize', 'color', 'duplex', 'markup', 'dpi', 'quality'];

  const number = (value, min, max, step = 1) => el('input.input', { type: 'number', min: String(min), max: String(max), step: String(step), value: String(value) });

  /**
   * @param ctx { sessionId, dirty, filePath, fileName, password, pageCount, currentPage (mulai 1), pageRange, permissions }
   *            atau dari editor { filePath, fileName, password, pageCount, currentPage, edits }
   */
  S.openPrintDialog = async (ctx) => {
    if (!ctx?.filePath) {
      showToast('Buka dokumen yang ingin dicetak.', 'warning');
      return;
    }
    if (ctx.permissions && !ctx.permissions.print) {
      showToast('Pembuat dokumen ini melarang pencetakan. Buka kuncinya lewat alat Buka Kunci bila Anda berhak.', 'warning');
      return;
    }
    let source = { sessionId: ctx.sessionId || null, dirty: Boolean(ctx.dirty), filePath: ctx.filePath, password: ctx.password || '' };
    let prepared = null;
    if (ctx.edits?.length) {
      prepared = await api.prepareEditorPrint({ filePath: ctx.filePath, password: ctx.password, edits: ctx.edits });
      if (!prepared.ok) {
        showToast(prepared.error, 'error');
        return;
      }
      source = { sessionId: null, dirty: false, filePath: prepared.filePath, password: ctx.password || '' };
    }

    const { printers = [], error: printerError } = await api.listPrinters();
    // Ctrl+P yang tertahan sampai di sini beberapa kali; dialog kedua di balik yang pertama membuat orang mencetak dua kali.
    if (document.querySelector('.pd-form')) {
      if (prepared) api.releaseEditorPrint(prepared.filePath);
      return;
    }
    const saved = R.prefs.print || {};
    const update = debounce(() => preview(), 120);

    // ---- Printer ----
    const printer = select(printers.map((p) => [p.name, `${p.displayName}${p.isDefault ? ' (default)' : ''}`]), printers.some((p) => p.name === saved.deviceName) ? saved.deviceName : printers[0]?.name || '');
    printer.disabled = !printers.length;
    // Keadaan printer baru datang sesudah dialognya tampil.
    if (printers.length) api.listOfflinePrinters().then((names) => [...printer.options].filter((o) => names.includes(o.value)).forEach((o) => o.append(' — offline')));
    const copies = number(1, 1, 999);
    const collate = checkbox('Susun per set', true);
    const gray = checkbox('Hitam putih', saved.color === false, update);
    const duplex = select([['simplex', 'Satu sisi'], ['longEdge', 'Dua sisi, balik di tepi panjang'], ['shortEdge', 'Dua sisi, balik di tepi pendek']], saved.duplex || 'simplex');
    const paper = select(PAPERS, saved.paperSize || 'A4', update);
    const dpi = select([['150', 'Draf (150 DPI)'], ['300', 'Normal (300 DPI)'], ['600', 'Tinggi (600 DPI)']], saved.dpi || '300');
    const quality = select([['picture', 'Gambar (seperti sekarang)'], ['text', 'Teks asli (baru, coba dulu satu halaman)']], saved.quality || 'picture', () => {
      textHint.hidden = quality.value !== 'text';
    });
    const textHint = el('p.field-hint', {}, 'Huruf dan garis dikirim aslinya, jadi lebih tajam dan lebih cepat. Lembar yang isinya belum bisa dikirim begitu tetap dicetak sebagai gambar, dan Anda diberi tahu.');
    textHint.hidden = quality.value !== 'text';

    // ---- Halaman ----
    const range = el('input.input', { type: 'text', value: ctx.pageRange || '', placeholder: 'Contoh: 1-3, 7', spellcheck: false, 'aria-label': 'Rentang halaman' });
    const which = segments('Halaman yang dicetak', [['all', `Semua (${ctx.pageCount})`], ['current', `Sekarang (${ctx.currentPage})`], ['range', 'Rentang']], ctx.pageRange ? 'range' : 'all', () => {
      range.hidden = which.value !== 'range';
      if (!range.hidden) range.focus();
      update();
    });
    range.hidden = which.value !== 'range';
    range.addEventListener('input', update);
    const subset = select([['all', 'Ganjil dan genap'], ['odd', 'Hanya halaman ganjil'], ['even', 'Hanya halaman genap']], 'all', update);
    const reverse = checkbox('Urutan terbalik', false, update);

    // ---- Susunan ----
    const scaling = select([['fit', 'Paskan ke kertas'], ['shrink', 'Perkecil bila terlalu besar'], ['actual', 'Ukuran sebenarnya'], ['custom', 'Skala sendiri']], 'fit', () => {
      scaleField.hidden = scaling.value !== 'custom';
      update();
    });
    const scale = number(100, 5, 1000);
    const scaleField = field('Skala (%)', scale);
    scaleField.hidden = true;
    const posterScale = number(200, 10, 2000);
    const overlap = number(5, 0, 50);
    const perSheet = select([2, 4, 6, 8, 9, 16].map((n) => [n, `${n} halaman`]), 2, update);
    const order = select([['horizontal', 'Mendatar'], ['horizontal-reversed', 'Mendatar, dari kanan'], ['vertical', 'Menurun']], 'horizontal', update);
    const border = checkbox('Garis tepi di setiap halaman', true, update);
    const side = select([['both', 'Kedua sisi'], ['front', 'Sisi depan saja'], ['back', 'Sisi belakang saja']], 'both', update);
    const binding = select([['left', 'Kiri'], ['right', 'Kanan']], 'left', update);
    [scale, posterScale, overlap].forEach((n) => n.addEventListener('input', update));
    const groups = {
      single: el('div.field-row', {}, field('Ukuran halaman', scaling), scaleField),
      poster: el('div.field-row', {}, field('Skala poster (%)', posterScale), field('Tumpang tindih (mm)', overlap)),
      nup: el('div', {}, el('div.field-row', {}, field('Per lembar', perSheet), field('Urutan', order)), border),
      booklet: el('div', {}, el('div.field-row', {}, field('Sisi yang dicetak', side), field('Jilid di sebelah', binding)), el('p.field-hint', {}, 'Cetak dua sisi dengan balik di tepi pendek, lalu lipat di tengah.')),
    };
    const layout = segments('Susunan di kertas', [['single', 'Satu per lembar'], ['nup', 'Beberapa'], ['booklet', 'Buklet'], ['poster', 'Poster']], 'single', (key) => {
      for (const [name, node] of Object.entries(groups)) node.hidden = name !== key;
      if (key === 'booklet') duplex.value = 'shortEdge';
      update();
    });
    for (const [name, node] of Object.entries(groups)) node.hidden = name !== 'single';
    const orientation = select([['auto', 'Otomatis'], ['portrait', 'Potret'], ['landscape', 'Lanskap']], 'auto', update);
    const markup = select([['all', 'Dokumen dan komentar'], ['document', 'Dokumen saja'], ['formsOnly', 'Isian formulir saja']], saved.markup || 'all', update);

    const options = () => ({
      pageMode: which.value === 'current' ? 'current' : null,
      currentPage: ctx.currentPage - 1,
      pageRange: which.value === 'range' ? range.value.trim() : '',
      subset: subset.value,
      reverse: reverse.input.checked,
      paperSize: paper.value,
      orientation: orientation.value,
      layout: layout.value,
      scaling: scaling.value,
      customScale: Number(layout.value === 'poster' ? posterScale.value : scale.value) || 100,
      overlapPt: (Number(overlap.value) || 0) * MM,
      perSheet: Number(perSheet.value),
      order: order.value,
      border: layout.value === 'nup' && border.input.checked,
      bookletSide: side.value,
      binding: binding.value,
      color: !gray.input.checked,
      markup: markup.value,
    });

    // ---- Pratinjau ----
    const canvas = el('canvas');
    const frame = el('div.pd-sheet', {}, canvas);
    const caption = el('div.pd-caption', { 'aria-live': 'polite' });
    const problem = el('div.field-error', { role: 'alert' });
    let sheet = 0;
    let sheets = 1;
    let turn = 0;
    let unfit = false; // pratinjaunya gagal, jadi cetakannya juga akan gagal
    const go = (delta) => {
      sheet = clamp(sheet + delta, 0, sheets - 1);
      preview();
    };
    const back = iconButton('left', 'Lembar sebelumnya', () => go(-1));
    const next = iconButton('right', 'Lembar berikutnya', () => go(1));
    async function preview() {
      const mine = ++turn;
      if (which.value === 'range' && !range.value.trim()) {
        problem.textContent = 'Isi halaman yang ingin dicetak.';
        return;
      }
      const res = await api.printPreview({ ...options(), ...source, sheetIndex: sheet, maxEdge: Math.round(420 * devicePixelRatio) });
      if (mine !== turn) return;
      unfit = !res.ok;
      problem.textContent = res.ok ? '' : res.error;
      frame.classList.toggle('faded', !res.ok);
      if (!res.ok) return;
      sheets = res.sheetCount;
      sheet = res.sheetIndex;
      paintCanvas(canvas, res);
      // Batas, bukan ukuran tetap: di jendela yang pendek kertasnya mengecil tanpa berubah bentuk.
      canvas.style.maxWidth = `min(100%, ${res.width / devicePixelRatio}px)`;
      canvas.style.maxHeight = `min(100%, ${res.height / devicePixelRatio}px)`;
      const copiesText = Number(copies.value) > 1 ? ` × ${copies.value} salinan` : '';
      caption.textContent = `Lembar ${sheet + 1} dari ${sheets}${copiesText}${layout.value === 'single' || layout.value === 'poster' ? ` · skala ${res.scalePercent}%` : ''}`;
      back.disabled = sheet <= 0;
      next.disabled = sheet >= sheets - 1;
    }
    copies.addEventListener('input', update);

    let sending = null; // { id, work } selama satu cetakan berjalan
    async function print(silent) {
      if (sending) {
        showToast('Cetakan tadi masih berjalan.', 'warning');
        return false;
      }
      const chosen = options();
      if (which.value === 'range' && !range.value.trim()) {
        problem.textContent = 'Isi halaman yang ingin dicetak.';
        range.focus();
        return false;
      }
      if (unfit) return false;
      problem.textContent = ''; // cetakan yang tadi gagal boleh dicoba lagi
      const keep = { deviceName: printer.value, paperSize: paper.value, color: chosen.color, duplex: duplex.value, markup: markup.value, dpi: dpi.value, quality: quality.value };
      R.setPref({ print: Object.fromEntries(KEEP.map((key) => [key, keep[key]])) });
      const device = printers.find((p) => p.name === printer.value);
      const work = api.readerPrint({ ...source, ...chosen, deviceName: printer.value, silent, copies: clamp(Math.trunc(Number(copies.value)) || 1, 1, 999), collate: collate.input.checked, duplex: duplex.value, dpi: Number(dpi.value), quality: quality.value });
      sending = { id: api.lastJobId(), work };
      const res = await work;
      sending = null;
      if (res.ok) {
        showToast(`${res.sheetCount} lembar dikirim ke ${device?.displayName || 'printer'}${res.asText ? ' sebagai teks asli' : ''}.`, 'success');
        for (const w of res.warnings || []) showToast(w, 'warning');
        return true;
      }
      if (res.canceled || res.cancelled) return false;
      const error = res.error || 'Dokumen gagal dicetak.';
      if (problem.isConnected) problem.textContent = error;
      else showToast(error, 'error');
      return false;
    }

    const section = (title, ...nodes) => el('fieldset.pd-section', {}, el('legend', {}, title), nodes);
    const body = el(
      'div.pd',
      {},
      el(
        'div.pd-form',
        {},
        section('Printer', printers.length ? field('Printer', printer) : el('p.field-error', {}, printerError || 'Belum ada printer di Windows. Tambahkan lewat Pengaturan > Bluetooth & perangkat > Printer.'), el('div.field-row', {}, field('Jumlah salinan', copies), field('Dua sisi', duplex)), el('div.pd-checks', {}, collate, gray)),
        section('Halaman', which, range, el('div.field-row', {}, field('Bagian', subset), field('Komentar & formulir', markup)), reverse),
        section('Susunan', layout, Object.values(groups), el('div.field-row', {}, field('Kertas', paper), field('Arah', orientation)), el('div.field-row', {}, field('Mutu teks', quality), field('Mutu gambar', dpi)), textHint)
      ),
      el('div.pd-preview', {}, frame, el('div.pd-nav', {}, back, caption, next), problem)
    );

    preview();
    const answer = await dialog({
      title: `Cetak ${ctx.fileName || ''}`.trim(),
      width: 900,
      body,
      className: 'pd-body',
      actions: [
        { label: 'Batal', value: 'cancel' },
        ...(printers.length
          ? [
              { label: 'Dialog Windows', value: 'system', run: () => print(false) },
              { label: 'Cetak', value: 'print', primary: true, run: () => print(true) },
            ]
          : []),
      ],
    });
    turn++;
    update.cancel();
    // Menutup jendela ini membiarkan cetakannya selesai di belakang; tombol Batal menghentikannya.
    if (sending && answer === 'cancel') api.cancelJob(sending.id);
    if (prepared) {
      await sending?.work;
      api.releaseEditorPrint(prepared.filePath);
    }
  };
})();

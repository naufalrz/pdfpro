// Cari di banyak file: kata dicari di semua PDF dalam folder pilihan; hasilnya diklik untuk membuka dokumen tepat di temuannya.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { kit, showToast, formatBytes } = S;
  const { el, icon, iconButton, baseName, dirName } = S.ui;

  const FEW_ROWS = 4; // baris per file sebelum "Tampilkan lainnya"
  const OPEN_FILES = 30; // file berikutnya ditampilkan terlipat supaya daftarnya tetap ringkas
  const PLACE_NAMES = { name: 'Nama file', title: 'Judul', subject: 'Subjek', keywords: 'Kata kunci', author: 'Penulis' };
  const placeOf = (m) => PLACE_NAMES[m.kind] || `${{ bookmark: 'Daftar isi, hal.', comment: 'Komentar, hal.' }[m.kind] || 'Hal.'} ${m.pageIndex + 1}`;
  const number = (n) => n.toLocaleString('id');

  // ---------------------------------------------------------------------------
  // Tempat yang dicari
  // ---------------------------------------------------------------------------
  function drawPlaces(t) {
    t.form.places.replaceChildren(
      ...t.places.map((place) =>
        el('div.sf-place', {}, icon(S.kindOf(place) === 'pdf' ? 'file' : 'folder', 15), el('span', { title: place }, baseName(place) || place), iconButton('close', `Jangan cari di ${baseName(place) || place}`, () => {
          t.places = t.places.filter((p) => p !== place);
          placesChanged(t);
        }))
      )
    );
  }
  function placesChanged(t) {
    drawPlaces(t);
    if (!t.results.length) drawSheet(t);
    t.sync();
    api.setSettings({ searchPlaces: t.places.slice(0, 30) });
  }
  function addPlaces(t, paths) {
    const known = new Set(t.places.map((p) => p.toLowerCase()));
    const fresh = paths.filter((p) => p && !known.has(p.toLowerCase()) && known.add(p.toLowerCase()));
    if (!fresh.length) return;
    t.places.push(...fresh);
    placesChanged(t);
  }
  const pickFolder = async (t) => addPlaces(t, await api.pickFiles({ title: 'Pilih Folder yang Dicari', folder: true }));
  const pickFiles = async (t) => addPlaces(t, await api.pickFiles({ title: 'Pilih PDF yang Dicari', filters: kit.PDFS, multi: true }));

  // ---------------------------------------------------------------------------
  // Isi file yang diingat di antara pencarian
  // ---------------------------------------------------------------------------
  const KEPT = 'Teks file yang sudah dicari disimpan terenkripsi di folder data aplikasi di komputer ini, kecuali file yang terkunci password, dan dihapus bila 30 hari tidak dipakai.';
  const NOT_KEPT = 'Belum bisa dipakai: Windows di komputer ini tidak menyediakan enkripsinya, jadi isi file tidak disimpan.';

  function memoryOptions(t) {
    const remember = kit.check('Ingat isi file agar pencarian berikutnya cepat', true);
    const change = async (task) => {
      try {
        await task();
      } catch {
        showToast('Simpanan isi file belum terhapus semua karena sedang dipakai program lain. Coba lagi sebentar lagi.', 'warning');
      }
      showMemory(t);
    };
    remember.input.addEventListener('change', () => change(() => api.setSearchCache(remember.value)));
    const empty = kit.button('Kosongkan', 'trash', () => change(() => api.clearSearchCache()), { title: 'Hapus isi file yang sudah disimpan' });
    t.memory = { remember, empty, note: kit.hint(KEPT) };
    return [remember, t.memory.note, el('div.tl-chips', {}, empty)];
  }
  async function showMemory({ memory: { remember, empty, note } }) {
    const { on, available, bytes } = await api.getSearchCache();
    remember.value = on && available;
    remember.input.disabled = !available;
    note.textContent = available ? KEPT : NOT_KEPT;
    empty.disabled = !bytes;
    empty.lastChild.textContent = bytes ? `Kosongkan (${formatBytes(bytes)})` : 'Kosongkan';
  }

  // ---------------------------------------------------------------------------
  // Daftar hasil
  // ---------------------------------------------------------------------------
  async function openHit(t, file, m) {
    const { query, caseSensitive, wholeWord, regex } = t.asked;
    const tab = await R.open(file.filePath, { password: file.password, page: m?.pageIndex ?? null });
    if (tab?.state !== 'open' || !m) return;
    if (m.kind === 'text') R.openFind(query, { using: { caseSensitive, wholeWord, regex }, at: m });
    else if (m.kind === 'comment') R.openPanel('comments');
    else if (m.kind === 'bookmark') R.openPanel('outline');
  }

  function fileGroup(t, file) {
    const rows = el('div.sf-rows');
    const hit = (m) => el('button.sf-hit', { type: 'button', onclick: () => openHit(t, file, m) }, el('span.sf-where', {}, placeOf(m)), el('span.sf-text', {}, m.before, el('mark', {}, m.text), m.after));
    const fill = (count) => {
      rows.replaceChildren(...file.matches.slice(0, count).map(hit));
      const rest = file.matches.length - count;
      if (rest > 0) rows.append(el('button.sf-more', { type: 'button', onclick: () => fill(file.matches.length) }, `Tampilkan ${number(rest)} lainnya`));
      else if (file.total > file.matches.length) rows.append(el('p.tl-hint', {}, `Baru ${number(file.matches.length)} dari ${number(file.total)} temuan yang ditampilkan. Sisanya terlihat setelah filenya dibuka.`));
    };
    const head = el('button.sf-head', { type: 'button', onclick: () => show(rows.hidden) }, icon('right', 14), el('strong', {}, file.fileName), el('span', {}, `${number(file.total)} temuan`));
    const show = (open) => {
      rows.hidden = !open;
      head.setAttribute('aria-expanded', String(open));
      if (open && !rows.childElementCount) fill(file.matches.length <= FEW_ROWS + 1 ? file.matches.length : FEW_ROWS);
    };
    show(t.results.length <= OPEN_FILES);
    return el(
      'section.sf-file',
      {},
      el('div.sf-title', {}, head, iconButton('book', 'Buka di pembaca', () => openHit(t, file, null)), iconButton('folder', 'Tampilkan di folder', () => api.showInFolder(file.filePath))),
      el('div.sf-folder', { title: file.folder }, file.folder),
      rows
    );
  }

  function addResults(t, files) {
    const fresh = files.filter((f) => !t.shown.has(f.filePath));
    if (!fresh.length) return;
    const nodes = fresh.map((file) => {
      t.shown.add(file.filePath);
      t.results.push(file);
      return fileGroup(t, file);
    });
    t.sheet.list.append(...nodes);
  }

  const plural = (files, names) => `${files.slice(0, 3).map((f) => baseName(f.filePath)).join(', ')}${files.length > 3 ? `, dan ${files.length - 3} file lain` : ''}${names || ''}`;

  /** Yang tidak ikut dicari, beserta jalan keluarnya. */
  function remarks(t) {
    const { report } = t;
    if (!report || report.stopped) return [];
    const note = (text, ...more) => el('div.sf-note', {}, icon('info', 16), el('div', {}, el('p', {}, text), more));
    const locked = report.skipped.filter((s) => s.code.startsWith('PASSWORD'));
    const broken = report.skipped.filter((s) => !s.code.startsWith('PASSWORD'));
    const list = [];
    if (report.noText.length) {
      list.push(note(`${report.noText.length} file adalah hasil scan yang tulisannya belum dikenali, jadi isinya tidak ikut dicari: ${plural(report.noText)}.`, kit.button('Kenali Teksnya', 'scanner', () => recognise(t))));
    }
    if (locked.length) {
      list.push(note(`${locked.length} file terkunci password: ${plural(locked)}. Isi password-nya di Opsi lain, lalu cari lagi.`, kit.button('Isi Password', 'lock', () => {
        t.form.more.open = true;
        t.form.password.input.focus();
      })));
    }
    if (broken.length) list.push(note(`${broken.length} file tidak bisa dibaca penuh: ${plural(broken)}.`));
    if (report.unreadable.length) list.push(note(`Tidak bisa dibuka karena hilang atau tanpa izin: ${report.unreadable.slice(0, 3).map((p) => baseName(p) || p).join(', ')}${report.unreadable.length > 3 ? `, dan ${report.unreadable.length - 3} lainnya` : ''}.`));
    if (report.truncated) list.push(note('Temuannya terlalu banyak untuk ditampilkan semua. Pakai kata yang lebih khusus supaya daftarnya lengkap.'));
    if (report.tooMany) list.push(note('Folder ini berisi lebih dari 20.000 PDF; sisanya tidak ikut dicari.'));
    return list;
  }

  async function recognise(t) {
    const { tool } = S.tools.batch;
    S.switchView('batch');
    tool.build();
    await tool.hook('receive', { files: t.report.noText, actions: ['ocr'] });
  }

  function summary(t) {
    const { report, results, asked } = t;
    const found = results.reduce((sum, f) => sum + f.total, 0);
    const where = `di ${number(results.length)} file`;
    if (!report) return [found ? `${number(found)} temuan ${where}` : 'Belum ada temuan', 'Pencarian masih berjalan.'];
    const title = found ? `${number(found)} temuan ${where}` : `"${asked.query}" tidak ditemukan`;
    return [title, report.stopped ? `Dihentikan setelah ${number(report.current)} dari ${number(report.total)} file.` : `${number(report.searched)} file dengan ${number(report.pageCount)} halaman sudah dicari.`];
  }

  function drawSummary(t) {
    const [title, text] = summary(t);
    t.sheet.head.replaceChildren(
      el('div', { role: 'status' }, el('h2', {}, title), el('p', {}, text)),
      t.report && t.results.length ? kit.button('Simpan ke Excel', 'table', () => exportList(t)) : ''
    );
    t.sheet.notes.replaceChildren(...remarks(t));
  }

  function drawSheet(t) {
    const { root, head, notes, list } = t.sheet;
    if (t.asked) {
      root.replaceChildren(head, notes, list);
      drawSummary(t);
      return;
    }
    const start = el('div.sf-start', {}, icon('search', 28), el('h2', {}, 'Cari kata di semua PDF sekaligus'), el('p', {}, t.places.length ? 'Ketik kata yang dicari di kiri, lalu tekan Enter.' : 'Pilih foldernya, atau seret folder ke sini. Hasilnya bisa diklik untuk membuka dokumen tepat di kata itu.'));
    if (!t.places.length) {
      const folders = el('div.tl-picks');
      start.append(el('button.btn.btn-primary', { type: 'button', onclick: () => pickFolder(t) }, 'Pilih Folder'), folders);
      api.listRecent().then((items) => {
        const recent = [...new Map(items.filter((i) => i.exists).map((i) => [dirName(i.path).toLowerCase(), dirName(i.path)])).values()].slice(0, 5);
        if (recent.length) folders.replaceChildren(el('h3', {}, 'Folder dokumen terakhir'), ...recent.map((dir) => el('button.tl-pick', { type: 'button', title: dir, onclick: () => addPlaces(t, [dir]) }, icon('folder', 16), el('span', {}, baseName(dir) || dir), el('small', {}, dirName(dir)))));
      });
    }
    root.replaceChildren(start);
  }

  async function exportList(t) {
    const clean = t.asked.query.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    await t.work(async () => {
      const outputPath = await t.saveAs('', { ext: 'xlsx', name: `Hasil pencarian ${clean}`.trim() + '.xlsx', from: null });
      return outputPath ? t.job('exportSearchResults', { query: t.asked.query, files: t.results, outputPath }) : null;
    }, { describe: () => `${number(t.results.reduce((sum, f) => sum + f.matches.length, 0))} baris` });
  }

  S.tool('search', {
    kind: 'free',

    setup(t) {
      Object.assign(t, { places: [], results: [], shown: new Set(), asked: null, report: null });
    },

    options(t) {
      const words = kit.text({ label: 'Kata atau kalimat', placeholder: 'Contoh: nomor kontrak', maxLength: 300 });
      words.input.addEventListener('keydown', (e) => e.key === 'Enter' && t.execute());
      const whole = kit.check('Kata utuh saja');
      const exact = kit.check('Bedakan huruf besar dan kecil');
      const regex = kit.check('Pola regex', false, 'Contoh: \\d{3}/SPK/\\d{4}');
      const everywhere = kit.check('Cari juga di luar isi halaman', true, 'Nama file, judul, daftar isi, dan komentar.');
      const password = kit.password({ label: 'Password file yang terkunci', hint: 'Dicoba ke setiap file yang terkunci.' });
      const places = el('div.sf-places');
      const inside = kit.check('Termasuk folder di dalamnya', true);
      const openDocs = kit.button('Yang Sedang Dibuka', 'book', () => addPlaces(t, R.tabs.map((tab) => tab.filePath)));
      const more = kit.more('Opsi lain', regex, everywhere, password);
      t.form = { words, whole, exact, regex, everywhere, password, places, inside, openDocs, more };
      return [
        kit.section('Yang dicari', words, el('div.tl-checks', {}, whole, exact), more),
        kit.section('Dicari di', places, el('div.tl-chips', {}, kit.button('Tambah Folder', 'folder', () => pickFolder(t)), kit.button('Tambah File', 'plus', () => pickFiles(t)), openDocs), inside),
        kit.section('Pencarian berikutnya', ...memoryOptions(t)),
      ];
    },

    stage(t) {
      t.sheet = { root: el('div.sf-sheet'), head: el('div.sf-sum'), notes: el('div.sf-notes'), list: el('div.sf-list') };
      api.getSettings().then(async (settings) => {
        const last = Array.isArray(settings.searchPlaces) ? settings.searchPlaces : [];
        const found = await Promise.all(last.map((place) => api.statFile(place, { quick: true })));
        addPlaces(t, last.filter((_, i) => found[i].ok || found[i].away));
      });
      drawSheet(t);
      return t.sheet.root;
    },

    shown(t) {
      t.form.openDocs.hidden = !R.tabs.length;
      t.form.words.input.focus();
      showMemory(t);
    },

    /** Dipanggil dari pembaca: `query` menjadi kata awal, dan folder dokumennya dipakai bila belum ada tempat pilihan. */
    ask(t, query) {
      if (query) t.form.words.value = query;
      const tab = R.current();
      if (!t.places.length && tab) addPlaces(t, [dirName(tab.filePath)]);
      t.form.words.input.select();
      t.sync();
    },

    async take(t, paths) {
      const fits = [];
      let away = null;
      for (const p of paths) {
        const stat = S.kindOf(p) === 'pdf' ? null : await api.statFile(p);
        if (!stat || stat.isDirectory) fits.push(p);
        else if (stat.away) away = stat;
      }
      if (fits.length < paths.length) showToast(away ? away.error : 'Hanya folder dan file PDF yang bisa dicari.', 'warning');
      addPlaces(t, fits);
      return true;
    },

    runLabel: 'Cari',
    problem: ({ form, places }) => (!places.length ? 'Pilih folder atau file yang dicari.' : form.words.value.trim() ? '' : 'Ketik kata yang dicari.'),
    note: ({ places }) => `Dicari di ${places.length === 1 ? baseName(places[0]) || places[0] : `${places.length} tempat`}`,

    progress(t, { current, total, found }) {
      if (!t.running) return;
      t.running = { current, total };
      if (!found?.length) return;
      addResults(t, found);
      drawSummary(t);
    },

    async run(t) {
      const { form } = t;
      t.asked = { query: form.words.value.trim(), wholeWord: form.whole.value, caseSensitive: form.exact.value, regex: form.regex.value, everywhere: form.everywhere.value, subfolders: form.inside.value };
      Object.assign(t, { results: [], shown: new Set(), report: null, running: { current: 0, total: 0 } });
      t.sheet.list.replaceChildren();
      drawSheet(t);
      const res = await t.job('searchFiles', { ...t.asked, places: t.places, passwords: form.password.value ? [form.password.value] : [] });
      const last = t.running;
      t.running = null;
      showMemory(t);
      if (res.ok) {
        addResults(t, res.files);
        t.report = res;
      } else if (res.cancelled) t.report = { stopped: true, ...last };
      else {
        t.asked = null;
        drawSheet(t);
        return res;
      }
      drawSummary(t);
      return { ok: true, silent: true };
    },
  });

  S.searchFiles = (query = '') => {
    S.switchView('search');
    S.tools.search.tool.hook('ask', query);
  };
})();

// ============================================================================
// PEMBACA — tab dokumen, toolbar, dan perintah dokumen.
//
// Setiap tab memegang satu sesi di mesin pembaca (dokumen terbuka di memori) dan satu
// DocView. Modul lain (teks, komentar, formulir, panel) menempel lewat `S.reader.on(...)`
// dan mengubah dokumen hanya lewat `S.reader.change(...)`.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { switchView, showToast, pushHistory } = S;
  const { el, icon, iconButton, rename, press, say, menu, dialog, confirm, debounce, clamp, baseName, stem, dirName, formatDate } = S.ui;

  const PREFS = {
    zoomMode: 'width',
    columns: 1,
    scrolling: true,
    cover: true,
    panel: 'pages',
    panelOpen: true,
    panelWidth: 232,
    night: false,
    commentBar: false,
    highlightFields: true,
    splitRatio: 0.5, // bagian sisi utama dari tampilan yang dibelah (reader-split.js)
  };

  const R = {
    tabs: [],
    active: null,
    tool: 'select',
    tools: {},
    prefs: { ...PREFS },
    author: '',
    side: null, // { tab, peek }: dokumen yang tampil di samping, hanya untuk dibaca (reader-split.js)
    listeners: {},
  };
  S.reader = R;
  let nextTab = 1;

  R.on = (name, fn) => {
    (R.listeners[name] ||= []).push(fn);
  };
  R.emit = (name, ...args) => {
    for (const fn of R.listeners[name] || []) fn(...args);
  };

  const savePrefs = debounce(() => api.setSettings({ reader: R.prefs, authorName: R.author }), 300);
  R.setPref = (patch) => {
    Object.assign(R.prefs, patch);
    savePrefs();
  };
  R.setAuthor = (name) => {
    R.author = name;
    savePrefs();
  };

  // ---------------------------------------------------------------------------
  // Kerangka tampilan
  // ---------------------------------------------------------------------------
  const dom = {
    tabs: el('div.rd-tabs', { role: 'tablist', 'aria-label': 'Dokumen terbuka' }),
    bar: el('div.rd-bar', { role: 'toolbar', 'aria-label': 'Alat pembaca' }),
    bar2: el('div.rd-bar2', { role: 'toolbar', 'aria-label': 'Alat komentar', hidden: true }),
    notices: el('div.rd-notices'),
    side: el('aside.rd-side'),
    host: el('div.rd-host'),
    hint: el('div.rd-hint', { hidden: true }),
  };
  R.dom = dom;
  // Sisi utama selalu punya pembungkusnya sendiri: memindahkan area halaman saat dibelah akan menghapus tempat gulirnya.
  dom.pane = el('div.rd-pane', {}, dom.host);
  dom.stage = el('div.rd-stage', {}, dom.pane);
  const view = document.getElementById('view-reader');
  view.replaceChildren(el('div.rd', {}, dom.tabs, dom.bar, dom.bar2, dom.notices, el('div.rd-main', {}, dom.side, dom.stage, dom.hint)));

  R.isVisible = () => view.classList.contains('active');
  /** Dokumen yang dikerjakan: semua yang mengubah, menyimpan, mencetak, atau menutup hanya memakai ini. */
  const current = () => (R.active && R.active.state === 'open' ? R.active : null);
  R.current = current;
  /** Yang sedang dilihat, untuk perintah yang hanya mengubah tampilan: sisi samping bila fokusnya di sana. Sisi itu mengaku lewat `owner`. */
  R.looking = () => {
    if (!R.side || !dom.beside.contains(document.activeElement)) return current();
    return R.side.tab.state === 'open' ? R.side.peek : null;
  };

  // ---------------------------------------------------------------------------
  // Panggilan sesi
  // ---------------------------------------------------------------------------
  /** Perintah yang didasarkan pada isi yang tadi terlihat; tidak dijalankan begitu saja pada isi yang baru saja diganti program lain. */
  const NEEDS_LOOK = new Set(['sessionSave', 'sessionPages', 'sessionExtract', 'sessionUndo', 'sessionRedo', 'sessionOutline']);

  /** Panggil mesin untuk sebuah tab. Bila mesin sempat mati, sesi dibuka ulang (beserta perubahannya) lalu dicoba lagi. */
  R.call = async (from, fn, payload = {}) => {
    const tab = from.owner || from;
    const { sessionId } = tab;
    const res = await api[fn]({ ...payload, sessionId });
    if (res?.code === 'SOURCE_AWAY') tab.away = true;
    else if (tab.away && res?.ok && Date.now() - (tab.backAt || 0) > BACK_AGAIN_MS) backAgain(tab);
    if (res?.code !== 'SESSION_LOST' && res?.code !== 'ENGINE_STOPPED') return res;
    if (!R.tabs.includes(tab)) return res; // ditutup selagi menunggu jawaban: sesinya memang sengaja diakhiri
    // Dokumennya bisa juga sudah dimuat ulang dengan sesi baru selama menunggu; cukup diulang di sana.
    if (tab.sessionId === sessionId && !(await reviveSession(tab, res.reason === 'changed'))) return res;
    if (tab.replacedBy === tab.sessionId && NEEDS_LOOK.has(fn)) {
      return { ok: false, code: 'DOCUMENT_CHANGED', error: `"${tab.fileName}" baru saja diubah program lain dan sudah dibuka ulang, jadi perintah ini belum dijalankan. Periksa isinya, lalu ulangi.` };
    }
    return api[fn]({ ...payload, sessionId: tab.sessionId });
  };

  /**
   * Drive tempat dokumen besar ini tersambung lagi: yang tadi gagal dibaca (gambar, teks, komentar) diminta lagi. Tidak lebih sering dari
   * BACK_AGAIN_MS: bila hanya sebagian filenya yang tidak pernah terbaca (sektor rusak), semua halaman akan digambar ulang tanpa henti.
   */
  const BACK_AGAIN_MS = 30000;
  function backAgain(tab) {
    tab.away = false;
    tab.backAt = Date.now();
    adopt(tab, tab.info);
  }

  /** @param changed  filenya diketahui diganti program lain; untuk dokumen besar, yang dibaca langsung dari sana, itulah sebabnya */
  function reviveSession(tab, changed = false) {
    tab.reviving ||= (async () => {
      try {
        const { items = [] } = await api.sessionRecoveryList();
        const saved = items.find((i) => i.id === tab.info?.recoveryId);
        const info = await api.sessionOpen({ filePath: tab.filePath, password: tab.password, recoverId: saved?.id || null });
        if (!info.ok) {
          // Supaya Coba Lagi membawa perubahan yang belum disimpan. Selama filenya hilang catatannya tidak ada di daftar, tetapi tetap tersimpan.
          tab.recoverId = saved?.id || (tab.info?.dirty && tab.info.recoveryId) || null;
          stopTab(tab, info);
          return false;
        }
        const unsaved = tab.info?.dirty;
        changed ||= tab.info?.fileSize !== info.fileSize || Math.abs(tab.info.mtimeMs - info.mtimeMs) > 1; // berubah selagi mesinnya mati
        adopt(tab, info);
        if (changed) tab.replacedBy = info.sessionId;
        const problems = info.warnings || [];
        const outcome = saved ? !problems.length && `${saved.changes} perubahan di "${tab.fileName}" dipulihkan.` : unsaved && `Perubahan yang belum disimpan di "${tab.fileName}" tidak bisa dipulihkan.`;
        const reason = changed ? `"${tab.fileName}" diubah program lain selagi terbuka, jadi dibuka ulang.` : 'Mesin PDF dimulai ulang.';
        showToast([reason, outcome, ...problems].filter(Boolean).join(' '), changed && !saved && !unsaved ? 'info' : 'warning');
        return true;
      } finally {
        tab.reviving = null;
      }
    })();
    return tab.reviving;
  }

  /** Pasang informasi sesi baru ke tab dan gambar ulang semuanya. */
  function adopt(tab, info) {
    tab.sessionId = info.sessionId;
    tab.info = info;
    tab.filePath = info.filePath;
    tab.fileName = info.fileName;
    tab.state = 'open';
    tab.diskNotice = false;
    tab.text.clear();
    tab.objects.clear();
    tab.view.minRevision = 0;
    const samePages = tab.view.pages.length === info.pages.length;
    if (samePages) {
      tab.view.pages = info.pages;
      tab.view.refresh('all', 0);
      tab.view.relayout();
      for (const page of tab.view.mounted.values()) R.loadObjects(tab, page.index);
    } else {
      tab.view.setPages(info.pages);
    }
    R.emit('document', tab);
    syncTab(tab);
  }

  /** Jalankan perubahan dokumen. Mengembalikan jawaban mesin; kesalahan sudah ditampilkan. */
  R.change = (tab, fn, payload, options) => {
    const work = sendChange(tab, fn, payload, options).finally(() => tab.changes.delete(work));
    tab.changes.add(work);
    return work;
  };

  /** Selesaikan ketikan yang masih terbuka dan tunggu perubahan yang sedang dikirim; baru sesudah itu `tab.info.dirty` bisa dipercaya. */
  R.settle = async (tab) => {
    await R.commitPending?.(tab);
    while (tab?.changes.size) await Promise.allSettled(tab.changes);
  };

  async function sendChange(tab, fn, payload, { quiet = false } = {}) {
    let res = await R.call(tab, fn, payload);
    while (res.code === 'SOURCE_AWAY' && !quiet && !NEEDS_LOOK.has(fn)) {
      if (await isDropped(tab, res.error)) return res;
      res = await R.call(tab, fn, payload);
    }
    if (!res.ok) {
      // Tidak ada yang perlu dikerjakan bukan kesalahan, hanya kabar.
      if (!quiet) showToast(res.error || 'Perubahan gagal disimpan ke dokumen.', String(res.code).startsWith('NOTHING') ? 'info' : 'error');
      return res;
    }
    R.applyChange(tab, res);
    if (res.warnings?.length && !quiet) showToast(res.warnings.join(' '), 'warning');
    return res;
  }

  /**
   * File dokumen besar sedang tidak terbaca, jadi komentar atau isian yang baru dikirim belum tercatat di mana pun, sedangkan kotak
   * tempat mengetiknya sudah tertutup. Hanya tombolnya sendiri yang membuangnya; menutup dialog ini berarti mencoba lagi.
   */
  function isDropped(tab, reason) {
    tab.asking ||= dialog({
      title: 'Perubahan ini belum masuk ke dokumen',
      width: 440,
      body: [el('p.dlg-text', {}, reason), el('p.dlg-text', {}, 'Yang baru saja Anda kerjakan belum tercatat. Sesudah file itu bisa dibaca lagi, pilih Coba Lagi.')],
      actions: [
        { label: 'Buang Perubahan Ini', value: 'drop' },
        { label: 'Coba Lagi', value: 'again', primary: true },
      ],
    }).finally(() => (tab.asking = null));
    return tab.asking.then((choice) => choice === 'drop');
  }

  R.applyChange = (tab, res) => {
    const { dirty, canUndo, canRedo, undoLabel, redoLabel, revision } = res;
    Object.assign(tab.info, { dirty, canUndo, canRedo, undoLabel, redoLabel, revision });
    for (const key of ['layers', 'outline', 'attachments']) if (res[key]) tab.info[key] = res[key];
    const affected = res.affectedPages || [];
    if (res.structure) {
      const resized = JSON.stringify(res.pages.map((p) => [p.width, p.height])) !== JSON.stringify(tab.info.pages.map((p) => [p.width, p.height]));
      const { pages, pageCount, hasForm, hasSignatures, unsignedFields, fieldPages } = res;
      Object.assign(tab.info, { pages, pageCount, hasForm, hasSignatures, unsignedFields, fieldPages });
      tab.text.clear();
      tab.objects.clear();
      tab.view.minRevision = revision;
      if (resized) tab.view.setPages(res.pages);
      else tab.view.pages = res.pages;
    }
    const hit = affected === 'all' ? [...tab.objects.keys()] : affected;
    for (const i of hit) tab.objects.delete(i);
    tab.view.refresh(affected, revision);
    for (const page of tab.view.mounted.values()) if (affected === 'all' || affected.includes(page.index)) R.loadObjects(tab, page.index);
    R.emit('change', tab, { affected, structure: Boolean(res.structure), places: res.places, outline: Boolean(res.outline), attachments: Boolean(res.attachments) });
    if (res.structure && tab === current()) R.renderNotices();
    syncTab(tab);
  };

  /** Halaman yang ditahan (reader-watch.js) bisa dilepas dari alat lain, jadi penolakannya tidak disimpan sebagai isi halaman. */
  const forgetStuck = (res, cache, i) => res.code === 'PAGE_STUCK' && cache.delete(i);

  /** Semua tampilan sebuah tab: di tempatnya sendiri dan, bila sedang dibuka di sana, di samping. */
  R.looksOf = (tab) => [tab, R.side?.tab === tab && R.side.peek].filter(Boolean);

  /** Teks halaman (baris & kata). Yang lama tidak dipakai dilupakan, kecuali halaman yang tampil dan kedua ujung pilihan teks. */
  const KEPT_TEXTS = 50;
  R.text = (from, i) => {
    const tab = from.owner || from;
    let entry = tab.text.get(i);
    if (!entry) {
      entry = { lines: null };
      entry.promise = R.call(tab, 'sessionTextLayer', { pageIndex: i }).then((res) => {
        entry.lines = res.ok ? res.lines : Object.assign([], { failed: true });
        forgetStuck(res, tab.text, i);
        return entry.lines;
      });
    }
    tab.text.delete(i);
    tab.text.set(i, entry);
    const looks = R.looksOf(tab);
    const needed = (page) => page === i || looks.some(({ view, selection }) => view.mounted.has(page) || page === selection?.from.page || page === selection?.to.page);
    for (const page of tab.text.keys()) {
      if (tab.text.size <= KEPT_TEXTS) break;
      if (!needed(page)) tab.text.delete(page);
    }
    return entry.promise;
  };
  R.textNow = (tab, i) => tab.text.get(i)?.lines || null;

  /** Tautan, komentar, dan kolom formulir di halaman, tanpa menggambarnya di sisi utama. */
  function objectsOf(from, i) {
    const tab = from.owner || from;
    let entry = tab.objects.get(i);
    if (!entry) {
      entry = { data: null };
      entry.promise = R.call(tab, 'sessionPageObjects', { pageIndex: i }).then((res) => {
        entry.data = res.ok ? res : { links: [], annotations: [], widgets: [] };
        forgetStuck(res, tab.objects, i);
        return entry.data;
      });
      tab.objects.set(i, entry);
    }
    return entry;
  }
  R.objects = (from, i) => objectsOf(from, i).promise;

  R.loadObjects = async (tab, i) => {
    const entry = objectsOf(tab, i);
    const data = await entry.promise;
    const page = tab.view.mounted.get(i);
    if (page && tab.objects.get(i) === entry) R.emit('objects', tab, page, data);
    return data;
  };
  R.objectsNow = (tab, i) => tab.objects.get(i)?.data || null;

  /** Minta lagi halaman yang ditahan karena membuat pembacanya macet (reader-watch.js), beserta semua yang bergantung pada isinya. */
  async function retryPage(tab, pageIndex) {
    await api.retryPage({ filePath: tab.filePath, pageIndex });
    R.loadObjects(tab, pageIndex);
    R.emit('change', tab, { affected: [pageIndex], structure: false, outline: false, attachments: false });
  }
  R.retryPage = retryPage;

  // ---------------------------------------------------------------------------
  // Tab
  // ---------------------------------------------------------------------------
  function createTab(filePath) {
    const tab = {
      id: `rd${nextTab++}`,
      filePath,
      fileName: baseName(filePath),
      password: '',
      state: 'asleep', // 'asleep' | 'opening' | 'locked' | 'open' | 'failed'
      sessionId: null,
      info: null,
      changes: new Set(),
      text: new Map(),
      objects: new Map(),
      trail: [],
      trailAt: -1,
    };
    tab.view = new S.DocView({ render: (request) => R.call(tab, 'sessionRender', request), retry: (pageIndex) => retryPage(tab, pageIndex) });
    tab.view.peers = () => R.shownViews?.(tab.view) || [tab.view];
    tab.view.zoomMode = R.prefs.zoomMode === 'custom' ? 'width' : R.prefs.zoomMode;
    Object.assign(tab.view, { columns: R.prefs.columns, scrolling: R.prefs.scrolling, cover: R.prefs.cover });
    tab.view.root.hidden = true;
    dom.host.append(tab.view.root);
    tab.view
      .on('mount', (page) => {
        R.emit('mount', tab, page);
        R.loadObjects(tab, page.index);
      })
      .on('unmount', (page) => R.emit('unmount', tab, page))
      .on('place', (page) => R.emit('place', tab, page))
      .on('painted', (page) => {
        R.emit('painted', tab, page);
        if (tab === R.active) R.text(tab, page.index).then(() => R.emit('text', tab, page.index));
      })
      .on('page', () => {
        syncBar();
        R.emit('page', tab);
        rememberReading();
      })
      .on('zoom', syncBar)
      .on('layout', syncBar)
      .on('scroll', () => R.emit('scroll', tab));
    bindPointer(tab);
    R.tabs.push(tab);
    return tab;
  }

  const findTab = (filePath) => R.tabs.find((t) => t.filePath.toLowerCase() === String(filePath).toLowerCase());

  /** Buka file di tab baru, atau pindah ke tabnya bila sudah terbuka. */
  R.open = async (filePath, { password = '', page = null, activate = true, recoverId = null } = {}) => {
    if (!filePath) return null;
    let tab = findTab(filePath);
    if (tab && !recoverId) {
      if (tab.state !== 'open') {
        if (password) tab.password = password;
        if (page !== null) tab.startPage = page;
        // Yang tadi terkunci atau gagal dibuka dicoba lagi: passwordnya sekarang diketahui, atau filenya mungkin sudah terjangkau.
        if (activate && (tab.state === 'failed' || (tab.state === 'locked' && password))) tab.state = 'asleep';
      }
      const ready = tab.state === 'open';
      if (activate) await R.activate(tab);
      if (activate && ready && page !== null && tab.state === 'open') tab.view.goTo(page);
      return tab;
    }
    tab ||= createTab(filePath);
    tab.password = password;
    tab.startPage = page;
    // Dititipkan di tab: menampilkan pembaca saja sudah bisa memulai pembukaan dokumen ini, lebih dulu dari baris berikut.
    tab.recoverId = recoverId;
    if (activate) {
      await R.activate(tab);
    } else {
      renderTabs();
    }
    return R.tabs.includes(tab) ? tab : null;
  };

  /** Semua yang menunggu dokumen yang sama berbagi satu proses buka, jadi `await R.open()` selalu selesai setelah dokumennya siap. */
  function loadTab(tab) {
    tab.loading ||= readTab(tab).finally(() => (tab.loading = null));
    return tab.loading;
  }

  async function readTab(tab) {
    const retry = tab.state === 'locked';
    tab.state = 'opening';
    showHost(tab);
    // Drive jaringan yang mati menahan proses pembaca, dan bersamanya semua tab lain, jadi ditanya dulu.
    const place = await api.statFile(tab.filePath);
    tab.away = Boolean(place.away);
    const info = place.away ? place : await api.sessionOpen({ filePath: tab.filePath, password: tab.password, recoverId: tab.recoverId });
    if (!R.tabs.includes(tab)) {
      if (info.ok) api.sessionClose({ sessionId: info.sessionId, keepRecovery: true });
      return;
    }
    if (!info.ok) {
      stopTab(tab, info, retry);
      return;
    }
    tab.recoverId = null;
    const old = tab.sessionId;
    const lastPage = await api.lastPageOf(tab.filePath);
    adopt(tab, info);
    if (old) api.sessionClose({ sessionId: old });
    api.addRecent(info.filePath, { pageCount: info.pageCount, encrypted: info.encrypted });
    const asked = tab.startPage;
    tab.startPage = null;
    // Yang diminta selalu dituruti, juga halaman pertama di tab yang tadinya sudah dibaca sampai jauh. Areanya di sini masih tersembunyi.
    if (asked !== null && asked < info.pageCount) tab.view.restore({ page: asked });
    else if (lastPage > 0 && lastPage < info.pageCount) tab.view.goTo(lastPage, { silent: true });
    showHost(tab);
    for (const w of info.warnings || []) showToast(w, 'warning');
    R.emit('opened', tab);
    rememberTabs();
    if (left.size) offerLeft(); // tidak ditunggu: drive catatan yang lain bisa lambat menjawab
  }

  /** Dokumen tidak bisa dibuka: minta passwordnya, atau tampilkan alasannya. */
  function stopTab(tab, info, retry = false) {
    tab.state = String(info.code).startsWith('PASSWORD_') ? 'locked' : 'failed';
    tab.wrongPassword = retry && info.code === 'PASSWORD_WRONG';
    tab.outOfMemory = info.code === 'OUT_OF_MEMORY';
    tab.error = info.error || 'Dokumen gagal dibuka.';
    renderTabs();
    showHost(tab);
  }

  R.activate = async (tab) => {
    if (!R.isVisible()) switchView('reader');
    if (R.active !== tab) {
      const before = R.active;
      if (before) {
        rememberPosition(before);
        before.view.deactivate();
        before.view.root.hidden = true;
        R.emit('leave', before);
      }
      R.active = tab;
      R.emit('switch', tab, before);
    }
    renderTabs();
    if (tab.state === 'asleep' || tab.loading || (tab.recoverId && tab.state === 'open')) await loadTab(tab);
    else showHost(tab);
    R.emit('tab', R.active);
    rememberTabs();
  };

  /** Isi area kanan sesuai keadaan tab: dokumen, permintaan password, kesalahan, atau layar awal. */
  function showHost(tab) {
    R.emit('state', tab); // tab yang hanya tampil di samping juga berubah keadaan
    if (tab !== R.active) return;
    dom.host.querySelector('.rd-card-wrap')?.remove();
    for (const t of R.tabs) t.view.root.hidden = t !== tab || t.state !== 'open';
    if (!tab) dom.host.append(R.emptyState ? R.emptyState() : el('div.rd-card-wrap'));
    else if (tab.state === 'open') {
      tab.view.activate();
      tab.view.root.focus({ preventScroll: true });
    } else if (tab.state !== 'asleep') dom.host.append(R.stateCard(tab));
    document.documentElement.classList.toggle('rd-night', R.prefs.night);
    R.emit('host', tab);
    syncBar();
    renderNotices();
  }

  /** Yang tampil selama dokumennya belum terbuka. Tanpa `focus`, kolom passwordnya tidak merebut fokus dari sisi yang lain. */
  R.stateCard = (tab, { focus = true } = {}) => {
    if (tab.state === 'opening') return el('div.rd-card-wrap', {}, el('div.rd-wait', {}, el('span.spinner'), `Membuka ${tab.fileName}`));
    return tab.state === 'locked' ? passwordCard(tab, focus) : tab.state === 'failed' ? failureCard(tab) : null;
  };
  const loadAgain = (tab) => loadTab(tab).then(() => tab === R.active && R.emit('tab', tab));

  function passwordCard(tab, focus) {
    const input = el('input.input', { type: 'password', autocomplete: 'off', placeholder: 'Password', 'aria-label': `Password untuk membuka ${tab.fileName}` });
    const submit = () => {
      tab.password = input.value;
      tab.state = 'locked';
      loadAgain(tab);
    };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
    if (focus) setTimeout(() => input.focus(), 0);
    return el(
      'div.rd-card-wrap',
      {},
      el(
        'div.rd-card',
        {},
        el('div.rd-card-icon', {}, icon('lock', 22)),
        el('h2', {}, 'Dokumen ini dilindungi password'),
        el('p', {}, `Masukkan password untuk membuka ${tab.fileName}.`),
        input,
        tab.wrongPassword ? el('div.field-error', { role: 'alert' }, 'Password salah. Periksa huruf besar dan kecilnya.') : null,
        el('div.rd-card-actions', {}, el('button.btn', { type: 'button', onclick: () => R.close(tab) }, 'Batal'), el('button.btn.btn-primary', { type: 'button', onclick: submit }, 'Buka'))
      )
    );
  }

  /** Semua tab berbagi satu ruang memori, jadi menutup yang lain memang memberi tempat. */
  const othersOpen = (tab) => R.tabs.some((t) => t !== tab && t.sessionId);
  const roomAdvice = (tab) =>
    othersOpen(tab)
      ? 'Memori untuk membukanya tidak cukup. Tutup tab lain yang tidak dipakai, lalu coba lagi.'
      : 'Memori untuk membukanya tidak cukup. Tutup aplikasi ini, buka lagi, lalu coba sekali lagi. Kalau tetap gagal, dokumennya terlalu besar untuk dibuka di sini.';

  function failureCard(tab) {
    return el(
      'div.rd-card-wrap',
      {},
      el(
        'div.rd-card',
        { role: 'alert' },
        el('div.rd-card-icon.bad', {}, icon('warning', 22)),
        el('h2', {}, tab.outOfMemory || tab.away ? 'Dokumen belum bisa dibuka' : 'Dokumen gagal dibuka'),
        el('p', {}, tab.outOfMemory ? roomAdvice(tab) : tab.error),
        tab.recoverId ? el('p', {}, 'Perubahan yang belum disimpan tetap tercatat, dan bisa dikembalikan begitu dokumen ini terbuka lagi.') : null,
        el('p.path', {}, tab.filePath),
        el(
          'div.rd-card-actions',
          {},
          el('button.btn', { type: 'button', onclick: () => R.close(tab) }, 'Tutup Tab'),
          el('button.btn.btn-primary', { type: 'button', onclick: () => loadAgain(tab) }, 'Coba Lagi')
        )
      )
    );
  }

  /** Perintah tutup beruntun untuk tab yang sama berbagi satu proses. */
  R.close = async (tab) => {
    if (!R.tabs.includes(tab)) return true;
    tab.closing ||= closeTab(tab).finally(() => (tab.closing = null));
    return tab.closing;
  };

  async function closeTab(tab) {
    const giveBack = keepFocus();
    await R.settle(tab);
    if (tab.info?.dirty && tab.state === 'open') {
      if (!R.isBeside(tab)) await R.activate(tab); // yang tampil di samping sudah terlihat; tidak perlu bertukar sisi
      const choice = await dialog({
        title: 'Simpan perubahan?',
        width: 430,
        body: el('p.dlg-text', {}, `Perubahan di "${tab.fileName}" belum disimpan.`),
        actions: [
          { label: 'Batal', value: null },
          { label: 'Jangan Simpan', value: 'discard' },
          { label: 'Simpan', value: 'save', primary: true },
        ],
      });
      if (!choice || (choice === 'save' && !(await R.save(tab)))) {
        giveBack();
        return false;
      }
    }
    rememberPosition(tab);
    if (tab.recoverId) left.add(tab.recoverId);
    const at = R.tabs.indexOf(tab);
    R.tabs.splice(at, 1);
    if (tab.sessionId) api.sessionClose({ sessionId: tab.sessionId });
    R.emit('closed', tab);
    tab.view.destroy();
    if (R.active === tab) {
      R.active = null;
      const next = R.side?.tab || R.tabs[Math.min(at, R.tabs.length - 1)]; // yang di samping sudah di depan mata
      if (next) await R.activate(next);
      else {
        renderTabs();
        showHost(null);
        R.emit('tab', null);
      }
    } else renderTabs();
    rememberTabs();
    reportUnsaved();
    return true;
  }

  /** Halaman yang sedang dibaca di sebuah tab. Dokumen yang hanya tampil di samping dibaca di sana. */
  const pageRead = (tab) => (R.side?.tab === tab && tab !== R.active ? R.sidePage() : tab.view.current);
  function rememberPosition(tab) {
    if (tab.state === 'open') api.updateRecent(tab.filePath, { lastPage: pageRead(tab), pageCount: tab.info.pageCount });
  }
  let restored = false; // sebelum tab lama dipulihkan, daftar di sini belum lengkap dan tidak boleh menimpa catatannya
  let resumeSide = null; // yang dulu tampil di samping; dibuka lagi bersama tab pertama
  let resuming = false;
  /** Tab yang belum sempat dibuka tetap membawa halaman dari pemakaian sebelumnya; null = ikuti daftar file terakhir. */
  const pageOf = (tab) => tab.startPage ?? (tab.state === 'open' ? pageRead(tab) : null);
  const saveTabs = () =>
    restored &&
    api.setSettings({
      openTabs: R.tabs.filter((t) => t.state !== 'failed' || t.outOfMemory || t.away).map((t) => ({ path: t.filePath, page: pageOf(t) })),
      activeTab: R.active?.filePath || null,
      sideTab: R.side ? { path: R.side.tab.filePath, page: R.sidePage() } : R.active && !resuming ? null : resumeSide,
    });
  const rememberTabs = debounce(saveTabs, 400);
  /** Catat sekarang juga tab yang terbuka dan halaman yang sedang dibaca. */
  R.saveReading = () => {
    for (const tab of new Set([R.active, R.side?.tab])) if (tab) rememberPosition(tab);
    saveTabs();
  };
  const rememberReading = debounce(R.saveReading, 1000);

  function reportUnsaved() {
    S.reportUnsaved?.();
  }

  function syncTab(tab) {
    renderTabs();
    if (tab === R.active) {
      syncBar();
      renderNotices();
    }
    reportUnsaved();
  }

  // ---- Bilah tab dengan papan ketik: panah berpindah, Enter membuka, Delete menutup ----
  const tabNode = (tab) => dom.tabs.querySelector(`[data-tab="${tab.id}"]`);

  /** Tab yang sedang memegang fokus papan ketik; `close` = tombol X-nya. */
  function heldTab() {
    const node = document.activeElement?.closest('.rd-tab');
    const tab = node && dom.tabs.contains(node) ? R.tabs.find((t) => t.id === node.dataset.tab) : null;
    return tab ? { tab, close: document.activeElement !== node } : null;
  }

  /** Ingat yang memegang fokus sekarang. Yang dikembalikan menaruhnya lagi di sana, selama masih terlihat. */
  function keepFocus() {
    const node = document.activeElement;
    const held = heldTab(); // bilah tabnya digambar ulang, jadi yang diingat tabnya
    const view = node?.closest('.dv');
    const field = node?.closest('.wg'); // begitu juga kolom formulir yang ketikannya baru dicatat
    const same = field && `.dv-page[data-page="${field.closest('.dv-page').dataset.page}"] [data-w="${field.dataset.w}"] :is(input, textarea, select, button)`;
    return () => {
      const back = same && !node.isConnected ? view.querySelector(same) : node;
      if (held && R.tabs.includes(held.tab)) focusTab(held.tab, held.close);
      else if (back !== document.body && back?.getClientRects().length) back.focus({ preventScroll: true });
    };
  }

  function focusTab(tab, close = false) {
    for (const n of dom.tabs.querySelectorAll('.rd-tab, .rd-tab-x')) n.tabIndex = -1;
    const node = tabNode(tab);
    const button = node.querySelector('.rd-tab-x');
    node.tabIndex = button.tabIndex = 0;
    (close ? button : node).focus();
  }

  function tabKey(tab, e) {
    if (e.target !== e.currentTarget || e.ctrlKey || e.altKey || e.metaKey) return; // tombol X menerima Enter dan Spasi sendiri
    const at = R.tabs.indexOf(tab);
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: R.tabs.length - 1 }[e.key];
    if (to !== undefined) focusTab(R.tabs[(to + R.tabs.length) % R.tabs.length]);
    else if (e.key === 'Enter' || e.key === ' ') R.activate(tab);
    else if (e.key === 'Delete') {
      if (!e.repeat) closeByKey(tab); // menahan tombolnya tidak ikut menutup tab berikutnya
    } else return;
    e.preventDefault();
    e.stopPropagation(); // tombol yang sama menggulir dokumen
  }

  /** Sesudah ditutup lewat papan ketik, fokusnya tetap di bilah tab, kecuali pengguna sudah berpindah atau diminta password. */
  async function closeByKey(tab) {
    const at = R.tabs.indexOf(tab);
    if (!(await R.close(tab))) return;
    const next = R.tabs[Math.min(at, R.tabs.length - 1)];
    if (document.activeElement !== document.body && document.activeElement !== R.active?.view.root) return;
    if (!next) dom.tabs.querySelector('.rd-tab-new').focus();
    else if (next.state !== 'locked') focusTab(next);
  }

  let dragTab = null;
  function renderTabs() {
    document.getElementById('nav-reader-count').textContent = R.tabs.length || '';
    const scroll = dom.tabs.scrollLeft;
    const held = heldTab();
    const reachable = held?.tab || R.active || R.tabs[0]; // hanya satu tab yang ikut urutan tombol Tab; lainnya dicapai dengan panah
    dom.tabs.replaceChildren(
      ...R.tabs.map((tab) => {
        const tabIndex = tab === reachable ? 0 : -1;
        const node = el(
          `div.rd-tab${tab === R.active ? '.active' : ''}`,
          {
            role: 'tab',
            tabIndex,
            dataset: { tab: tab.id },
            'aria-selected': String(tab === R.active),
            // Tanpa nama sendiri, tombol tutup di dalamnya ikut terbaca sebagai nama tab.
            'aria-label': [tab.fileName, tab.info?.dirty && 'belum disimpan', tab.state === 'locked' && 'butuh password', tab.state === 'failed' && 'gagal dibuka'].filter(Boolean).join(', '),
            title: tab.filePath,
            draggable: true,
            onclick: () => R.activate(tab),
            onkeydown: (e) => tabKey(tab, e),
            // Tanpa preventDefault, klik tengah memulai gulir otomatis Chromium dan tab tidak pernah tertutup.
            onmousedown: (e) => e.button === 1 && e.preventDefault(),
            onmouseup: (e) => e.button === 1 && R.close(tab),
            oncontextmenu: (e) => {
              e.preventDefault();
              tabMenu(tab, e);
            },
            ondragstart: (e) => {
              dragTab = tab;
              e.dataTransfer.effectAllowed = 'move';
            },
            ondragend: () => (dragTab = null),
            ondragover: (e) => dragTab && dragTab !== tab && e.preventDefault(),
            ondrop: (e) => {
              if (!dragTab || dragTab === tab) return;
              e.preventDefault();
              e.stopPropagation();
              moveTab(dragTab, R.tabs.indexOf(tab));
            },
          },
          icon(tab.state === 'locked' ? 'lock' : tab.state === 'failed' ? 'warning' : 'file', 13),
          el('span.rd-tab-name', {}, tab.fileName),
          tab === R.side?.tab ? el('span.rd-tab-beside', { role: 'img', title: 'Tampil di samping', 'aria-label': 'Tampil di samping' }, icon('split', 13)) : null,
          tab.info?.dirty ? el('span.rd-tab-dot', { title: 'Belum disimpan', 'aria-label': 'Belum disimpan' }) : null,
          el('button.rd-tab-x', {
            type: 'button',
            tabIndex,
            title: 'Tutup (Ctrl+W)',
            'aria-label': `Tutup ${tab.fileName}`,
            onclick: (e) => {
              e.stopPropagation();
              if (e.detail) R.close(tab);
              else closeByKey(tab); // Enter atau Spasi, bukan klik tetikus
            },
          }, icon('close', 12))
        );
        return node;
      }),
      iconButton('plus', 'Buka PDF (Ctrl+O)', R.pickAndOpen, { className: 'tb rd-tab-new' })
    );
    dom.tabs.scrollLeft = scroll;
    dom.tabs.querySelector('.rd-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (held) focusTab(held.tab, held.close);
    api.setWindowTitle(R.active?.fileName || '');
  }
  dom.tabs.addEventListener('wheel', (e) => (dom.tabs.scrollLeft += e.deltaY || e.deltaX), { passive: true });
  S.fingers(dom.tabs); // tekan lama membuka menunya

  function moveTab(tab, to) {
    R.tabs.splice(to, 0, R.tabs.splice(R.tabs.indexOf(tab), 1)[0]);
    renderTabs();
    rememberTabs();
  }

  function tabMenu(tab, e) {
    const at = R.tabs.indexOf(tab);
    const closeMany = async (list) => {
      for (const t of list) if (!(await R.close(t))) return;
    };
    menu({ x: e.clientX, y: e.clientY }, [
      { label: 'Tutup', shortcut: 'Ctrl+W', action: () => R.close(tab) },
      { label: 'Tutup Tab Lain', disabled: R.tabs.length < 2, action: () => closeMany(R.tabs.filter((t) => t !== tab)) },
      { label: 'Tutup Semua', action: () => closeMany([...R.tabs]) },
      '-',
      // Menyeret tab butuh mouse; dengan jari dan papan ketik urutannya diubah dari sini.
      { label: 'Geser ke Kiri', disabled: at === 0, action: () => moveTab(tab, at - 1) },
      { label: 'Geser ke Kanan', disabled: at === R.tabs.length - 1, action: () => moveTab(tab, at + 1) },
      ...R.sideItems(tab),
      '-',
      { label: 'Salin Lokasi File', icon: 'copy', action: () => api.copyText(tab.filePath) },
      { label: 'Tampilkan di Folder', icon: 'folder', action: () => api.showInFolder(tab.filePath) },
    ]);
  }

  R.pickAndOpen = async () => {
    const files = await api.pickPdfFiles();
    await openMany(files);
  };
  const openMany = async (files) => {
    for (const [i, file] of files.entries()) await R.open(file, { activate: i === files.length - 1 });
  };

  // ---------------------------------------------------------------------------
  // Simpan, urungkan, muat ulang
  // ---------------------------------------------------------------------------
  /** Selagi dua sisi tampil, pesan "tidak ada" menyebut dokumennya: yang sedang dipegang bisa sisi samping, yang justru punya perubahan. */
  const inWhich = (tab) => (R.side ? ` di "${tab.fileName}"` : '');

  R.save = async (tab = current(), { as = false } = {}) => {
    if (!tab || tab.state !== 'open') return false;
    await R.settle(tab);
    if (!as && !tab.info.dirty && !tab.info.repaired) {
      showToast(`Tidak ada perubahan baru${inWhich(tab)} untuk disimpan.`, 'info');
      return true;
    }
    let outputPath = null;
    if (as) {
      outputPath = await api.pickSave({ title: 'Simpan Sebagai', defaultName: tab.filePath, filters: [{ name: 'Dokumen PDF', extensions: ['pdf'] }] });
      if (!outputPath) return false;
      const other = findTab(outputPath);
      if (other && other !== tab) {
        showToast('File tujuan sedang terbuka di tab lain. Tutup tab itu atau pilih nama lain.', 'warning');
        return false;
      }
    }
    let res = await R.call(tab, 'sessionSave', { outputPath });
    if (res.code === 'FILE_CHANGED') {
      const choice = await dialog({
        title: 'File ini sudah berubah',
        width: 460,
        body: el('p.dlg-text', {}, `"${tab.fileName}" diubah program lain atau alat lain setelah Anda membukanya di sini. Menimpa akan menghapus perubahan itu.`),
        actions: [
          { label: 'Batal', value: null },
          { label: 'Timpa', value: 'overwrite', danger: true },
          { label: 'Simpan Sebagai', value: 'as', primary: true },
        ],
      });
      if (choice === 'as') return R.save(tab, { as: true });
      if (choice !== 'overwrite') return false;
      res = await R.call(tab, 'sessionSave', { overwriteExternalChanges: true });
    }
    if (!res.ok) {
      const full = `"${tab.fileName}" belum tersimpan karena memori tidak cukup. Perubahan Anda masih ada di tab ini. ${othersOpen(tab) ? 'Tutup tab lain yang tidak dipakai' : 'Tutup dokumen yang masih terbuka di alat lain'}, lalu simpan lagi.`;
      showToast(res.code === 'OUT_OF_MEMORY' ? full : res.error || 'Dokumen gagal disimpan.', 'error');
      return false;
    }
    adopt(tab, res);
    for (const w of res.warnings || []) showToast(w, 'warning');
    if (as) {
      api.addRecent(res.filePath, { pageCount: res.pageCount });
      rememberTabs();
    }
    pushHistory({ kind: 'pdf', badgeText: as ? 'Simpan Sebagai' : 'Simpan', fileName: res.fileName, outputPath: res.filePath, outputSize: res.outputSize });
    showToast(`"${res.fileName}" tersimpan.`, 'success');
    return true;
  };

  async function step(fn, emptyMessage) {
    const tab = current();
    if (!tab) return;
    await R.settle(tab);
    const res = await R.change(tab, fn, {});
    if (res.ok && res.nothing) showToast(`${emptyMessage}${inWhich(tab)}.`, 'info');
  }
  R.undo = () => step('sessionUndo', 'Tidak ada yang bisa diurungkan');
  R.redo = () => step('sessionRedo', 'Tidak ada yang bisa diulangi');

  const warnChangedOnDisk = (tab) => {
    tab.diskNotice = true;
    if (tab === R.active) renderNotices();
  };
  /** @param discard nomor revisi yang sudah disetujui pengguna untuk dibuang; yang diubah sesudah itu tetap dipertahankan */
  const holdsWork = (tab, discard) => tab.info.dirty && tab.info.revision !== discard;
  /** Ganti isi tab yang belum diubah dengan isi file di disk. Mengembalikan true bila sudah diganti. */
  async function reload(tab, discard = null) {
    const info = await api.sessionOpen({ filePath: tab.filePath, password: tab.password });
    await R.settle(tab);
    const open = R.tabs.includes(tab);
    // Komentar yang ditambah selagi isi baru dibaca hanya ada di sesi lama, jadi sesi itu yang dipertahankan.
    if (!open || holdsWork(tab, discard)) {
      if (info.ok) api.sessionClose({ sessionId: info.sessionId });
      if (open) warnChangedOnDisk(tab);
      return false;
    }
    if (!info.ok) {
      stopTab(tab, info);
      return false;
    }
    const old = tab.sessionId;
    const { dirty, recoveryId } = tab.info;
    adopt(tab, info);
    if (old) api.sessionClose({ sessionId: old });
    if (dirty) api.sessionRecoveryDiscard({ id: recoveryId }); // sesi yang prosesnya sudah mati tidak membuang catatannya sendiri
    return true;
  }
  /** Alat lain menulis file yang sedang dibuka. Perubahan yang belum disimpan tidak pernah ditimpa diam-diam. */
  S.refreshReaderIfOpen = async (filePath, { discard = null } = {}) => {
    const tab = findTab(filePath);
    if (tab?.state !== 'open') return;
    await R.settle(tab);
    if (!holdsWork(tab, discard)) await reload(tab, discard);
    else if (!(await followSource(tab, await api.sessionInfo({ sessionId: tab.sessionId, checkDisk: true })))) warnChangedOnDisk(tab);
  };
  /** Tab yang menampilkan file ini dan punya perubahan yang belum disimpan, atau null. */
  R.unsavedTab = async (filePath) => {
    const tab = findTab(filePath);
    if (tab?.state !== 'open') return null;
    await R.settle(tab);
    return tab.info.dirty ? tab : null;
  };
  /** Dokumen besar tidak punya salinan isi lamanya: perubahan yang belum disimpan langsung diterapkan ke isi yang baru. */
  async function followSource(tab, info) {
    if (info.reason !== 'changed') return false;
    const { sessionId } = tab;
    await R.settle(tab); // ketikan yang belum dikirim bisa membuka ulang dokumennya lebih dulu
    if (tab.sessionId === sessionId) await reviveSession(tab, true);
    return true;
  }

  // Program lain mengubah file yang sedang dibuka: muat ulang, kecuali ada perubahan belum disimpan.
  window.addEventListener('focus', async () => {
    for (const tab of R.tabs.filter((t) => t.state === 'open')) {
      const info = await api.sessionInfo({ sessionId: tab.sessionId, checkDisk: true });
      if (await followSource(tab, info)) continue;
      if (!info.ok || !info.changedOnDisk || tab.diskNotice) continue;
      await R.settle(tab);
      if (tab.info.dirty) warnChangedOnDisk(tab);
      else if (await reload(tab)) showToast(`"${tab.fileName}" berubah di disk dan sudah dimuat ulang.`, 'info');
    }
  });

  /** Pastikan isi file di disk sama dengan yang terlihat sebelum alat lain memakainya. */
  R.withSavedFile = async (tab = current()) => {
    if (!tab) return null;
    // Klik ganda pada alat memanggil ini dua kali: pertanyaannya cukup sekali.
    return (tab.asking ||= savedFile(tab).finally(() => (tab.asking = null)));
  };
  async function savedFile(tab) {
    await R.settle(tab);
    if (tab.info?.dirty) {
      const choice = await dialog({
        title: 'Simpan dulu?',
        width: 440,
        body: el('p.dlg-text', {}, `Alat ini bekerja dari file di disk. Perubahan di "${tab.fileName}" belum disimpan.`),
        actions: [
          { label: 'Batal', value: null },
          { label: 'Lanjut Tanpa Menyimpan', value: 'skip' },
          { label: 'Simpan', value: 'save', primary: true },
        ],
      });
      if (!choice || (choice === 'save' && !(await R.save(tab)))) return null;
    }
    return { filePath: tab.filePath, password: tab.password, fileName: tab.fileName, pageCount: tab.info?.pageCount, pageIndex: tab.view.current };
  }

  // ---------------------------------------------------------------------------
  // Navigasi dengan riwayat (Alt+Kiri / Alt+Kanan)
  // ---------------------------------------------------------------------------
  R.jump = (tab, index, options = {}) => {
    const here = tab.view.position();
    tab.trail.length = tab.trailAt + 1;
    tab.trail.push(here);
    if (tab.trail.length > 60) tab.trail.shift();
    tab.trailAt = tab.trail.length - 1;
    tab.view.goTo(index, options);
    syncBar();
  };
  R.back = (tab = R.looking()) => {
    if (!tab || tab.trailAt < 0) return;
    const here = tab.view.position();
    const target = tab.trail[tab.trailAt];
    tab.trail[tab.trailAt] = here;
    tab.trailAt--;
    tab.view.restore(target);
    syncBar();
  };
  R.forward = (tab = R.looking()) => {
    if (!tab || tab.trailAt >= tab.trail.length - 1) return;
    tab.trailAt++;
    const here = tab.view.position();
    const target = tab.trail[tab.trailAt];
    tab.trail[tab.trailAt] = here;
    tab.view.restore(target);
    syncBar();
  };

  R.goToLabel = (tab, text) => {
    const value = String(text).trim();
    if (!value) return;
    const { pages } = tab.info;
    let i = pages.findIndex((p) => p.label.toLowerCase() === value.toLowerCase());
    if (i < 0 && /^\d+$/.test(value)) i = clamp(Number(value), 1, pages.length) - 1;
    if (i < 0) showToast(`Halaman "${value}" tidak ada. Dokumen ini punya ${pages.length} halaman.`, 'warning');
    else R.jump(tab, i);
    syncBar();
  };

  // ---------------------------------------------------------------------------
  // Penunjuk: geser (tangan / tombol tengah / Spasi) atau diteruskan ke alat aktif
  // ---------------------------------------------------------------------------
  R.setTool = (name, options = {}) => {
    if (R.tool === name && !options.force) return;
    R.tools[R.tool]?.off?.();
    R.tool = name;
    R.tools[name]?.on?.(options);
    syncCursor();
    R.emit('tool', name);
    syncBar();
  };
  function syncCursor() {
    const cursor = R.space ? 'grab' : R.tool === 'hand' ? 'grab' : R.tools[R.tool]?.cursor || '';
    for (const tab of R.tabs) tab.view.root.style.cursor = cursor;
    if (R.side) R.side.peek.view.root.style.cursor = R.space || R.tool === 'hand' ? 'grab' : '';
  }
  R.tools.hand = {};
  /** Alat yang menerima penunjuk. Sisi samping punya satu alat sendiri yang hanya membaca, apa pun alat yang sedang dipilih. */
  const toolFor = (tab) => (tab.owner ? R.sideTool : R.tools[R.tool]);

  R.bindPointer = bindPointer;
  function bindPointer(tab) {
    const root = tab.view.root;
    const interactive = (target) => target.closest('input, textarea, select, button, a, [contenteditable="true"], .keep');
    let drag = null;
    let last = null;

    /** Event pointer selalu melaporkan `detail` 0, jadi klik beruntun dihitung sendiri ke R.clicks. */
    const countClicks = (e) => {
      const again = last && e.button === last.button && e.timeStamp - last.time < 450 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 5;
      R.clicks = e.detail || (again ? R.clicks + 1 : 1); // jari yang ditekan lama lalu digeser menyebutkannya sendiri (touch.js)
      last = { button: e.button, time: e.timeStamp, x: e.clientX, y: e.clientY };
    };

    const autoScroll = () => {
      if (!drag || drag.pan) return;
      const box = root.getBoundingClientRect();
      const push = (v, lo, hi) => (v < lo + 28 ? v - lo - 28 : v > hi - 28 ? v - hi + 28 : 0);
      const dy = push(drag.y, box.top, box.bottom);
      const dx = push(drag.x, box.left, box.right);
      if (drag.moved && (dy || dx)) {
        root.scrollTop += clamp(dy, -60, 60) * 0.5;
        root.scrollLeft += clamp(dx, -60, 60) * 0.5;
        drag.tool.move?.(tab, tab.view.locate(drag.x, drag.y), drag.event);
      }
      drag.frame = requestAnimationFrame(autoScroll);
    };

    // Jari menggulir dengan alat Pilih dan Tangan. Alat lain sedang menggambar atau menandai, jadi jarinya dipakai alat itu,
    // kecuali di sisi samping: di sana tidak ada yang bisa digambar.
    tab.view.finger(({ x, y }) => {
      const grip = R.gripAt(x, y);
      if (grip || tab.state !== 'open' || R.tool === 'hand') return grip;
      return R.tool === 'select' || tab.owner ? R.tools.select.finger(tab, tab.view.locate(x, y), { x, y }) : { use: 'tool', freehand: R.tool === 'ink' };
    });

    root.addEventListener('pointerdown', (e) => {
      if (tab.state !== 'open') return;
      const box = root.getBoundingClientRect();
      if (e.target === root && (e.clientX - box.left > root.clientWidth || e.clientY - box.top > root.clientHeight)) return; // bilah gulir
      if (interactive(e.target)) return;
      root.focus({ preventScroll: true });
      const pan = e.button === 1 || (e.button === 0 && (R.space || R.tool === 'hand'));
      if (!pan && e.button !== 0) return;
      e.preventDefault();
      root.setPointerCapture(e.pointerId);
      countClicks(e);
      const tool = toolFor(tab) || {};
      drag = { pan, tool, x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, left: root.scrollLeft, top: root.scrollTop, event: e, moved: false };
      if (pan) root.style.cursor = 'grabbing';
      else {
        tool.down?.(tab, tab.view.locate(e.clientX, e.clientY), e);
        drag.frame = requestAnimationFrame(autoScroll);
      }
    });
    root.addEventListener('pointermove', (e) => {
      if (tab.state !== 'open') return;
      if (!drag) {
        if (!interactive(e.target)) toolFor(tab)?.hover?.(tab, tab.view.locate(e.clientX, e.clientY), e);
        return;
      }
      Object.assign(drag, { x: e.clientX, y: e.clientY, event: e });
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 3) drag.moved = true;
      if (drag.pan) {
        root.scrollLeft = drag.left - (e.clientX - drag.startX);
        root.scrollTop = drag.top - (e.clientY - drag.startY);
      } else drag.tool.move?.(tab, tab.view.locate(e.clientX, e.clientY), e);
    });
    const finish = (e, cancelled) => {
      if (!drag) return;
      const done = drag;
      drag = null;
      cancelAnimationFrame(done.frame);
      if (done.pan) {
        syncCursor();
        // Klik tanpa menggeser pada alat Tangan tetap mengikuti tautan.
        if (!done.moved && !cancelled && e.button === 0) (tab.owner ? R.sideTool : R.tools.select).click?.(tab, tab.view.locate(e.clientX, e.clientY), e);
      } else if (cancelled) done.tool.cancel?.(tab);
      else done.tool.up?.(tab, tab.view.locate(e.clientX, e.clientY), e, done.moved);
    };
    root.addEventListener('pointerup', (e) => finish(e, false));
    root.addEventListener('pointercancel', (e) => finish(e, true));
    root.addEventListener('auxclick', (e) => e.preventDefault());
    root.addEventListener('dblclick', (e) => !interactive(e.target) && toolFor(tab)?.double?.(tab, tab.view.locate(e.clientX, e.clientY), e));
    root.addEventListener('contextmenu', (e) => {
      if (tab.state !== 'open' || e.target.closest('input, textarea')) return;
      e.preventDefault();
      (tab.owner ? R.sideMenu : R.contextMenu)(tab, tab.view.locate(e.clientX, e.clientY), e);
    });
  }

  /** Menu klik kanan; modul lain menambah butir lewat R.contextItems. */
  R.contextItems = [];
  R.contextMenu = (tab, at, e) => {
    const extra = R.contextItems.flatMap((fn) => fn(tab, at, e) || []);
    menu({ x: e.clientX, y: e.clientY }, [
      ...extra,
      extra.length ? '-' : null,
      { label: 'Alat Pilih', checked: R.tool === 'select', action: () => R.setTool('select') },
      { label: 'Alat Tangan', checked: R.tool === 'hand', action: () => R.setTool('hand') },
      '-',
      { label: 'Muat Lebar', icon: 'fitWidth', action: () => R.setZoomMode('width', tab) },
      { label: 'Muat Satu Halaman', icon: 'fitPage', action: () => R.setZoomMode('page', tab) },
      { label: 'Putar Tampilan', icon: 'rotateCw', action: () => R.rotateView(90, tab) },
      '-',
      { label: 'Cetak', icon: 'print', shortcut: 'Ctrl+P', action: R.print },
      { label: 'Properti Dokumen', icon: 'info', shortcut: 'Ctrl+D', action: () => S.showProperties?.() },
    ]);
  };

  /** Petunjuk kecil di kiri bawah, mis. alamat tautan. */
  R.hint = (text) => {
    dom.hint.hidden = !text;
    dom.hint.textContent = text || '';
  };

  // ---------------------------------------------------------------------------
  // Perintah tampilan, untuk sisi yang sedang dilihat. Yang diingat sebagai kebiasaan hanya pilihan di sisi utama.
  // ---------------------------------------------------------------------------
  R.setZoomMode = (mode, tab = R.looking()) => {
    if (!tab) return;
    if (!tab.owner) R.setPref({ zoomMode: mode });
    tab.view.setZoomMode(mode);
  };
  R.setLayout = (patch, tab = R.looking()) => {
    if (!tab?.owner) R.setPref(patch);
    tab?.view.setLayout(patch);
  };
  R.rotateView = (delta, tab = R.looking()) => {
    if (tab) tab.view.setRotation(tab.view.rotation + delta);
  };
  R.toggleNight = () => {
    R.setPref({ night: !R.prefs.night });
    document.documentElement.classList.toggle('rd-night', R.prefs.night);
    syncBar();
  };
  R.toggleCommentBar = (on = !R.prefs.commentBar) => {
    R.setPref({ commentBar: on });
    if (!on && !['select', 'hand'].includes(R.tool)) R.setTool('select');
    syncBar();
  };
  R.print = async ({ pageRange = '' } = {}) => {
    const tab = current();
    if (!tab) {
      showToast('Buka dokumen yang ingin dicetak.', 'warning');
      return;
    }
    // Satu dokumen di kedua sisi: "Sekarang" adalah halaman yang sedang dilihat, juga bila itu di samping.
    const { view } = R.looking()?.owner === tab ? R.looking() : tab;
    await R.settle(tab);
    // Dialognya memegang id sesi ini. Bila mesinnya sempat mati, sesinya dipulihkan dulu supaya perubahannya ikut tercetak.
    if (tab.info.dirty && !(await R.call(tab, 'sessionThumbnails')).ok) return;
    S.openPrintDialog({
      sessionId: tab.sessionId,
      dirty: tab.info.dirty,
      filePath: tab.filePath,
      fileName: tab.fileName,
      password: tab.password,
      pageCount: tab.info.pageCount,
      currentPage: view.current + 1,
      pageRange,
      permissions: tab.info.permissions,
    });
  };

  // ---------------------------------------------------------------------------
  // Toolbar
  // ---------------------------------------------------------------------------
  const pageInput = el('input.rd-page', {
    type: 'text',
    'aria-label': 'Halaman',
    title: 'Nomor atau label halaman (Ctrl+G)',
    onfocus: () => pageInput.select(),
    onkeydown: (e) => {
      if (e.key === 'Enter') {
        R.goToLabel(current(), pageInput.value);
        current()?.view.root.focus({ preventScroll: true });
      }
    },
    onblur: () => syncBar(),
  });
  R.focusPageInput = () => (R.sidePageInput?.() || pageInput).focus();
  const pageTotal = el('span.rd-total');
  const zoomButton = el('button.tb.rd-zoom', { type: 'button', title: 'Perbesaran halaman', onclick: () => R.zoomMenu(zoomButton, current()) });
  const b = {
    back: iconButton('left', 'Kembali ke posisi sebelumnya (Alt+Kiri)', () => R.back(current())),
    save: iconButton('save', 'Simpan (Ctrl+S)', () => R.save()),
    print: iconButton('print', 'Cetak (Ctrl+P)', () => R.print()),
    undo: iconButton('undo', 'Urungkan (Ctrl+Z)', R.undo),
    redo: iconButton('redo', 'Ulangi (Ctrl+Y)', R.redo),
    prev: iconButton('up', 'Halaman sebelumnya', () => current()?.view.step(-1)),
    next: iconButton('down', 'Halaman berikutnya', () => current()?.view.step(1)),
    out: iconButton('minus', 'Perkecil (Ctrl+-)', () => current()?.view.zoomStep(-1)),
    in: iconButton('plus', 'Perbesar (Ctrl+=)', () => current()?.view.zoomStep(1)),
    fit: iconButton('fitPage', 'Muat satu halaman / muat lebar', () => R.setZoomMode(current()?.view.zoomMode === 'page' ? 'width' : 'page', current())),
    layout: iconButton('continuous', 'Tata letak halaman', () => R.layoutMenu(b.layout, current())),
    select: iconButton('cursor', 'Pilih teks dan objek', () => R.setTool('select')),
    hand: iconButton('hand', 'Tangan: geser halaman (tahan Spasi)', () => R.setTool('hand')),
    snap: iconButton('camera', 'Salin area sebagai gambar', () => R.setTool('snapshot')),
    find: iconButton('search', 'Cari (Ctrl+F)', () => R.openFind()),
    comment: iconButton('comment', 'Alat komentar', () => R.toggleCommentBar(), { text: 'Komentar' }),
    edit: iconButton('edit', 'Edit teks & gambar (Ctrl+E)', () => S.run('send-to-editor'), { text: 'Edit' }),
    sign: iconButton('sign', 'Isi & tanda tangan', () => signMenu(), { text: 'Tanda Tangan' }),
    more: iconButton('more', 'Lainnya', () => moreMenu()),
  };
  dom.layoutButton = b.layout;
  for (const node of [zoomButton, b.layout, b.sign, b.more]) node.setAttribute('aria-haspopup', 'menu');
  const group = (...nodes) => el('div.rd-group', {}, nodes);
  const sep = () => el('span.rd-sep');
  dom.bar.append(
    group(b.save, b.print, b.find, sep(), b.undo, b.redo),
    group(b.back, b.prev, b.next, pageInput, pageTotal, sep(), b.out, zoomButton, b.in, b.fit, b.layout),
    group(b.select, b.hand, b.snap, sep(), b.comment, b.edit, b.sign, b.more)
  );

  R.zoomMenu = (anchor, tab) => {
    if (!tab) return;
    const v = tab.view;
    menu(anchor, [
      { label: 'Muat Satu Halaman', shortcut: 'Ctrl+0', checked: v.zoomMode === 'page', action: () => R.setZoomMode('page', tab) },
      { label: 'Muat Lebar', shortcut: 'Ctrl+2', checked: v.zoomMode === 'width', action: () => R.setZoomMode('width', tab) },
      { label: 'Ukuran Sebenarnya', shortcut: 'Ctrl+1', checked: v.zoomMode === 'custom' && v.zoom === 1, action: () => v.setZoom(1) },
      '-',
      ...[0.5, 0.75, 1.25, 1.5, 2, 4, 8].map((z) => ({ label: `${z * 100}%`, checked: v.zoomMode === 'custom' && Math.abs(v.zoom - z) < 0.001, action: () => v.setZoom(z) })),
      '-',
      {
        label: 'Persen lain',
        action: async () => {
          const value = await S.ui.prompt('Perbesaran halaman', { label: 'Persen (10–1600)', value: String(Math.round(v.shownZoom * 100)), validate: (t) => (Number(t) >= 10 && Number(t) <= 1600 ? '' : 'Isi angka 10 sampai 1600.') });
          if (value) v.setZoom(Number(value) / 100);
        },
      },
    ]);
  };

  R.layoutMenu = (anchor, tab) => {
    if (!tab) return;
    const v = tab.view;
    const is = (columns, scrolling) => v.columns === columns && v.scrolling === scrolling;
    menu(anchor, [
      { label: 'Satu Halaman', checked: is(1, false), action: () => R.setLayout({ columns: 1, scrolling: false }, tab) },
      { label: 'Gulir Menerus', checked: is(1, true), action: () => R.setLayout({ columns: 1, scrolling: true }, tab) },
      { label: 'Dua Halaman', checked: is(2, false), action: () => R.setLayout({ columns: 2, scrolling: false }, tab) },
      { label: 'Dua Halaman Menerus', checked: is(2, true), action: () => R.setLayout({ columns: 2, scrolling: true }, tab) },
      { label: 'Sampul Terpisah', checked: v.cover, disabled: v.columns !== 2, action: () => R.setLayout({ cover: !v.cover }, tab) },
      '-',
      ...(tab.owner ? [] : [...R.splitItems(anchor), '-']),
      { label: 'Putar Searah Jarum Jam', icon: 'rotateCw', action: () => R.rotateView(90, tab) },
      { label: 'Putar Berlawanan', icon: 'rotateCcw', action: () => R.rotateView(-90, tab) },
      '-',
      { label: 'Halaman Gelap', checked: R.prefs.night, action: R.toggleNight },
      { label: 'Tampilkan Komentar', checked: v.annotations, action: () => { v.annotations = !v.annotations; v.refresh('all'); R.emit('annotations-visible', tab); } },
      tab.owner ? null : { label: 'Mode Presentasi', icon: 'present', shortcut: 'F5', action: () => R.present?.() },
    ]);
  };

  function signMenu() {
    menu(b.sign, [
      { label: 'Tanda Tangan Gambar atau Paraf', icon: 'sign', action: () => S.run('send-to-sign') },
      { label: 'Tanda Tangan Digital (Sertifikat)', icon: 'shield', action: () => S.openTool('digisign') },
      { label: 'Periksa Tanda Tangan Digital', icon: 'check', disabled: !current()?.info.hasSignatures, action: () => R.openPanel('signatures') },
    ]);
  }

  function moreMenu() {
    const tab = current();
    const every = S.TOOLS.flatMap(([, list]) => list);
    const pinned = S.pins.list();
    const groups = [['Disematkan', pinned.map((view) => every.find(([key]) => key === view))], ...S.TOOLS.map(([name, list]) => [name, list.filter(([view]) => !pinned.includes(view))])]
      .map(([name, list]) => [name, list.filter(([view]) => S.takesPdf(view))])
      .filter(([, list]) => list.length);
    menu(b.more, [
      { label: 'Simpan Sebagai', icon: 'save', shortcut: 'Ctrl+Shift+S', disabled: !tab, action: () => R.save(tab, { as: true }) },
      { label: 'Properti Dokumen', icon: 'info', shortcut: 'Ctrl+D', disabled: !tab, action: () => S.showProperties?.() },
      { label: 'Tampilkan di Folder', icon: 'folder', disabled: !tab, action: () => api.showInFolder(tab.filePath) },
      { label: 'Bacakan Teks', icon: 'speaker', disabled: !tab, action: () => R.readAloud?.() },
      { label: 'Baca Kode QR', icon: 'qr', disabled: !tab, action: () => R.readCodes(tab) },
      { label: 'Jadikan Alamat Web sebagai Tautan', icon: 'link', disabled: !tab?.info.permissions?.modify, action: () => R.linkAddresses(tab) },
      '-',
      { heading: tab ? 'Buka dokumen ini di alat lain' : 'Buka alat lain' },
      { columns: groups.map(([name, list]) => [{ heading: name }, ...list.map(([view, ico, label, description]) => ({ label, icon: ico, title: description, action: () => S.openTool(view) }))]) },
    ]);
  }

  function syncBar() {
    const tab = current();
    const v = tab?.view;
    for (const button of Object.values(b)) button.disabled = !tab;
    b.more.disabled = false;
    pageInput.disabled = zoomButton.disabled = !tab;
    if (document.activeElement !== pageInput) pageInput.value = tab ? tab.info.pages[v.current]?.label ?? '' : '';
    const plain = !tab || tab.info.pages[v.current]?.label === String(v.current + 1);
    pageTotal.textContent = tab ? (plain ? `/ ${tab.info.pageCount}` : `(${v.current + 1} / ${tab.info.pageCount})`) : '';
    zoomButton.textContent = tab ? `${Math.round(v.shownZoom * 100)}%` : '';
    zoomButton.setAttribute('aria-label', `Perbesaran halaman ${zoomButton.textContent}`.trim());
    pageInput.setAttribute('aria-label', tab ? `Halaman, dari ${tab.info.pageCount}` : 'Halaman');
    if (tab) {
      b.save.disabled = !tab.info.dirty && !tab.info.repaired;
      b.undo.disabled = !tab.info.canUndo;
      b.redo.disabled = !tab.info.canRedo;
      rename(b.undo, tab.info.undoLabel ? `Urungkan: ${tab.info.undoLabel} (Ctrl+Z)` : 'Urungkan (Ctrl+Z)');
      rename(b.redo, tab.info.redoLabel ? `Ulangi: ${tab.info.redoLabel} (Ctrl+Y)` : 'Ulangi (Ctrl+Y)');
      b.back.disabled = tab.trailAt < 0;
      b.prev.disabled = v.current <= 0;
      b.next.disabled = v.rowOf ? v.rowOf[v.current] >= v.rows.length - 1 : true;
      b.fit.replaceChildren(icon(v.zoomMode === 'page' ? 'fitWidth' : 'fitPage'));
      rename(b.fit, v.zoomMode === 'page' ? 'Muat lebar (Ctrl+2)' : 'Muat satu halaman (Ctrl+0)');
      b.layout.replaceChildren(icon(v.columns === 2 ? 'two' : v.scrolling ? 'continuous' : 'single'));
    }
    press(b.select, R.tool === 'select');
    press(b.hand, R.tool === 'hand');
    press(b.snap, R.tool === 'snapshot');
    press(b.comment, R.prefs.commentBar);
    dom.bar2.hidden = !R.prefs.commentBar || !tab;
    R.emit('bar');
  }
  R.syncBar = syncBar;

  // ---------------------------------------------------------------------------
  // Pemberitahuan tentang dokumen
  // ---------------------------------------------------------------------------
  R.noticeItems = [];
  function renderNotices() {
    const tab = current();
    const items = [];
    if (tab) {
      tab.dismissed ||= new Set();
      const p = tab.info.permissions;
      const lost = unrecovered.find((r) => samePath(r.filePath, tab.filePath));
      if (lost) {
        items.push({
          id: 'lost',
          text: `${lost.changes} perubahan dari ${formatDate(lost.savedAt)} belum dipulihkan.`,
          actions: [['Pulihkan', () => recoverInto(tab, lost)], ['Buang', () => forget(lost, true)]],
        });
      }
      if (tab.diskNotice) items.push({ id: 'disk', text: 'File ini berubah di disk. Simpan dengan nama lain supaya perubahan Anda tidak hilang.', actions: [['Simpan Sebagai', () => R.save(tab, { as: true })]] });
      if (tab.info.hasSignatures) items.push({ id: 'sig', icon: 'shield', text: 'Dokumen ini ditandatangani secara digital.', actions: [['Periksa Tanda Tangan', () => R.openPanel('signatures')]] });
      if (p && (!p.copy || !p.modify || !p.print)) {
        const limits = [!p.print && 'mencetak', !p.copy && 'menyalin', !p.modify && 'mengubah'].filter(Boolean).join(', ');
        items.push({ id: 'perm', icon: 'lock', text: `Pembuat dokumen ini membatasi: ${limits}.`, actions: [['Detail', () => S.showProperties?.('security')]] });
      }
      for (const fn of R.noticeItems) items.push(...[fn(tab) || []].flat());
    }
    const open = items.filter((n) => !tab.dismissed.has(n.id));
    // Barisnya disusun ulang setiap kali dokumennya berubah, tetapi setiap pemberitahuan cukup diucapkan sekali.
    for (const { text } of open) {
      tab.noticed ||= new Set();
      if (tab.noticed.has(text)) continue;
      tab.noticed.add(text);
      say(text);
    }
    dom.notices.replaceChildren(
      ...open.map((n) =>
        el(
          'div.rd-notice',
          {},
          icon(n.icon || 'info', 15),
          el('span', {}, n.text),
          (n.actions || []).map(([label, run]) => el('button.btn.btn-sm', { type: 'button', onclick: run }, label)),
          iconButton('close', 'Tutup pemberitahuan', () => {
            tab.dismissed.add(n.id);
            renderNotices();
          })
        )
      )
    );
  }
  R.renderNotices = renderNotices;

  // ---------------------------------------------------------------------------
  // Papan ketik
  // ---------------------------------------------------------------------------
  const typing = () => document.activeElement?.matches?.('input, textarea, select, [contenteditable="true"]');
  R.isTyping = typing;
  /** Kontrol yang dicapai dengan papan ketik menerima Spasi sendiri. Tombol yang baru diklik tidak: sesudahnya Spasi tetap menggeser halaman. */
  const pressing = () => {
    const node = document.activeElement;
    return node?.matches('button, a[href], summary, [role="button"], [role="tab"]') && (node.closest('.dv-widgets') || node.matches(':focus-visible'));
  };

  window.addEventListener('keydown', (e) => {
    const tab = R.looking();
    if (!R.isVisible() || S.ui.isDialogOpen()) return;
    if (e.ctrlKey && e.key === 'Tab' && R.tabs.length > 1) {
      e.preventDefault();
      const i = R.tabs.indexOf(R.active) + (e.shiftKey ? -1 : 1);
      R.activate(R.tabs[(i + R.tabs.length) % R.tabs.length]);
      return;
    }
    if (!tab || typing()) return;
    if (e.key === 'Enter' && pressing()) return; // tombol atau tautan yang dipegang, bukan komentar yang sedang terpilih
    if (toolFor(tab)?.key?.(tab, e)) {
      e.preventDefault();
      return;
    }
    const v = tab.view;
    if (e.altKey && e.key === 'ArrowLeft') R.back(tab);
    else if (e.altKey && e.key === 'ArrowRight') R.forward(tab);
    else if (e.ctrlKey || e.altKey || e.metaKey) return;
    else if (e.key === 'PageDown') v.scrollScreen(1);
    else if (e.key === 'PageUp') v.scrollScreen(-1);
    else if (e.key === 'Home') v.goTo(0);
    else if (e.key === 'End') v.goTo(tab.info.pageCount - 1);
    else if (e.key === 'ArrowRight') v.step(1);
    else if (e.key === 'ArrowLeft') v.step(-1);
    else if (e.key === 'ArrowDown') v.root.scrollTop += 60;
    else if (e.key === 'ArrowUp') v.root.scrollTop -= 60;
    else if (e.key === 'Escape') R.setTool('select');
    else if (e.key === ' ') {
      if (pressing()) return;
      if (!R.space) {
        R.space = true;
        R.spaceAt = performance.now();
        syncCursor();
      }
    } else return;
    e.preventDefault();
  });
  window.addEventListener('keyup', (e) => {
    if (e.key !== ' ' || !R.space) return;
    R.space = false;
    syncCursor();
    // Ketukan singkat berarti "satu layar berikutnya", tahan berarti alat tangan.
    if (performance.now() - R.spaceAt < 250) R.looking()?.view.scrollScreen(e.shiftKey ? -1 : 1);
  });

  const MANY_TABS = 20;
  /** Satu folder bisa berisi ratusan PDF, dan masing-masing mendapat tab. */
  async function mayOpen(pdfs) {
    if (pdfs.length <= MANY_TABS) return true;
    const count = pdfs.length.toLocaleString('id');
    const choice = await dialog({
      title: `Buka ${count} PDF sekaligus?`,
      width: 480,
      body: el('p.dlg-text', {}, 'Setiap PDF akan mendapat tab sendiri. Kalau semuanya perlu dikerjakan dengan cara yang sama, misalnya dikompres atau diberi nomor halaman, masukkan ke Proses Banyak File.'),
      actions: [
        { label: 'Batal', value: null },
        { label: `Buka ${count} Tab`, value: 'open' },
        { label: 'Proses Banyak File', value: 'batch', primary: true },
      ],
    });
    if (choice === 'batch') {
      const { tool } = S.tools.batch;
      S.switchView('batch');
      tool.build();
      await tool.take(pdfs);
    }
    return choice === 'open';
  }

  // Jatuhkan file ke mana saja. Layar yang punya urusan sendiri dengan file itu sudah menandainya selesai.
  R.openDropped = async (e) => {
    const paths = [...(e.dataTransfer?.files || [])].map((f) => api.getPathForFile(f)).filter(Boolean);
    if (!paths.length) return;
    e.preventDefault();
    const pdfs = await S.findPdfs(paths);
    if (!pdfs) return;
    const others = paths.filter((p) => ['office', 'image'].includes(S.kindOf(p)));
    if (pdfs.length) {
      if (!(await mayOpen(pdfs))) return;
      await openMany(pdfs);
      if (others.length) showToast(`${others.length} file lain bukan PDF. Jadikan PDF dulu lewat Buat PDF.`, 'info');
      return;
    }
    // Word, Excel, dan gambar langsung disiapkan untuk dijadikan PDF.
    if (!others.length) {
      showToast('Tidak ada file di situ yang bisa dibuka atau dijadikan PDF.', 'warning');
      return;
    }
    S.switchView('create');
    await S.tools.create.tool.take(others);
  };
  const unhandled = (e) => !e.defaultPrevented && e.dataTransfer?.types.includes('Files') && !S.ui.isDialogOpen();
  document.addEventListener('dragover', (e) => unhandled(e) && e.preventDefault());
  document.addEventListener('drop', (e) => unhandled(e) && R.openDropped(e));

  // ---------------------------------------------------------------------------
  // Mulai: pengaturan, pemulihan, tab terakhir
  // ---------------------------------------------------------------------------
  // Perubahan dari pemakaian sebelumnya yang belum dipulihkan. Tetap ditawarkan di atas dokumennya.
  let unrecovered = [];
  const left = new Set(); // catatan milik tab yang ditutup selagi dokumennya belum bisa dibuka lagi
  /** Dokumennya dibuka lagi di pemakaian yang sama: catatannya ditawarkan sekarang, tidak menunggu aplikasinya dimulai ulang. */
  async function offerLeft() {
    const { items = [] } = await api.sessionRecoveryList();
    unrecovered.push(...items.filter((item) => left.delete(item.id)));
    renderNotices();
  }
  const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();
  function forget(item, discard = false) {
    unrecovered = unrecovered.filter((r) => r !== item);
    if (discard) api.sessionRecoveryDiscard({ id: item.id });
    renderNotices();
  }
  async function recoverInto(tab, item) {
    if (tab.info.dirty && !(await R.save(tab))) return;
    forget(item);
    tab.recoverId = item.id;
    await loadTab(tab);
    R.emit('tab', tab);
    reportUnsaved();
  }

  R.start = async (pending = []) => {
    const settings = await api.getSettings();
    Object.assign(R.prefs, settings.reader || {});
    R.author = settings.authorName || '';
    renderTabs();
    showHost(null);
    R.emit('ready', settings);

    const { items: all = [] } = await api.sessionRecoveryList();
    const items = all.filter((item) => !item.away);
    unrecovered.push(...all.filter((item) => item.away)); // ditawarkan begitu dokumennya bisa dibuka
    const drafts = await S.drafts.offered(); // pekerjaan di alat, dari pemakaian yang sama
    const opened = new Set(); // file yang perubahannya baru saja dipulihkan
    let choice = null;
    if (items.length || drafts.rows.length) {
      const picks = items.map((item, i) => {
        // Dua catatan untuk file yang sama berasal dari pemakaian berbeda; yang terbaru yang dipilihkan.
        const newest = items.findIndex((other) => samePath(other.filePath, item.filePath)) === i;
        return { item, box: S.ui.checkbox(`${item.fileName} — ${item.changes} perubahan, ${formatDate(item.savedAt)}`, newest) };
      });
      choice = await dialog({
        title: 'Pulihkan perubahan yang belum disimpan?',
        width: 520,
        body: [el('p.dlg-text', {}, 'Aplikasi berhenti sebelum perubahan berikut disimpan.'), el('div.stack', {}, picks.map((p) => p.box), drafts.rows)],
        actions: [
          { label: 'Buang Semua', value: 'discard' },
          { label: 'Nanti', value: null },
          { label: 'Pulihkan', value: 'recover', primary: true },
        ],
      });
      for (const { item, box } of picks) {
        const key = item.filePath.toLowerCase();
        if (choice === 'discard') await api.sessionRecoveryDiscard({ id: item.id });
        else if (choice === 'recover' && box.input.checked && !opened.has(key)) {
          opened.add(key);
          await R.open(item.filePath, { recoverId: item.id });
        } else unrecovered.push(item);
      }
    }
    if (settings.reopenTabs !== false) {
      // Diperiksa bersamaan. Yang sedang tidak terjangkau tetap mendapat tabnya, tetapi bukan dia yang pertama kali dibuka.
      const last = settings.openTabs || [];
      const found = await Promise.all(last.map((t) => api.statFile(t.path, { quick: true })));
      for (const [i, t] of last.entries()) {
        if (!findTab(t.path) && (found[i].ok || found[i].away)) Object.assign(createTab(t.path), { startPage: t.page, away: Boolean(found[i].away) });
      }
      const was = findTab(settings.activeTab || '');
      const side = typeof settings.sideTab?.path === 'string' ? settings.sideTab : null;
      // Tanpa dokumen utamanya, yang tadi di samping tampil sendirian.
      if (was && !was.away) resumeSide = side;
      resumeTab = [was, side && findTab(side.path), ...R.tabs].find((t) => t && !t.away) || null;
      renderTabs();
      // Yang dipulihkan termasuk yang tadi dibaca: susunannya kembali seperti semula, bukan dokumen terakhir di daftar itu yang tampil.
      const back = [resumeTab?.filePath, resumeSide?.path].some((file) => file && opened.has(file.toLowerCase()));
      if (!pending.length && (back || R.isVisible())) resume(back);
    }
    restored = true;
    await drafts.finish(choice); // sesudah pembacanya tersusun, supaya alat yang dipulihkan yang tampil
    await openMany(pending);
  };

  // Tab dari pemakaian terakhir baru dimuat ketika pembaca dibuka, supaya aplikasi tetap cepat menyala.
  let resumeTab = null;
  /** `again`: juga bila sudah ada tab yang tampil, yaitu yang baru saja dipulihkan. */
  async function resume(again = false) {
    if ((R.active && !again) || !R.tabs.length) return;
    const main = R.tabs.includes(resumeTab) ? resumeTab : R.tabs[0];
    const last = resumeSide;
    const beside = last && findTab(last.path);
    resuming = true; // selama dokumen utamanya dibuka, sisi sampingnya tetap tercatat
    await R.activate(main);
    // Dokumen yang sementara itu dibuka dari Windows tampil sendirian. Yang masih menunggu passwordnya tetap mendapat sisi sampingnya.
    if (beside && !beside.away && R.active === main) R.openSide(beside, { page: last.page, quiet: true });
    resuming = false;
    if (resumeSide === last) resumeSide = null;
  }
  document.addEventListener('app:view', ({ detail }) => {
    if (detail === 'reader') resume();
    else R.commitPending?.(R.active);
  });

  Object.assign(R, { findTab, loadTab, renderTabs, rememberTabs, rememberReading, dirName, stem, confirm });
})();

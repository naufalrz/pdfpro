// ============================================================================
// Kerangka aplikasi: perintah menu, perpindahan antar-alat, bilah pekerjaan, dan alur keluar.
// Dimuat paling akhir karena menyambungkan semua modul lain.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { switchView, showToast } = S;
  const { el, icon, iconButton, say, progressTrack } = S.ui;
  const $ = (id) => document.getElementById(id);
  const tools = S.tools;
  const activeView = () => document.querySelector('.view-panel.active').id.slice('view-'.length);
  const isOpen = (view) => activeView() === view;
  /** Alat yang sedang dilihat, atau undefined di beranda, pembaca, dan riwayat. */
  const activeTool = () => tools[activeView()];

  // ---------------------------------------------------------------------------
  // Dokumen aktif & perpindahan antar-alat
  // ---------------------------------------------------------------------------
  /** Dokumen yang sedang dikerjakan pengguna: di alat yang terbuka, atau di pembaca. null bila tidak ada. */
  S.activeDocument = () => {
    const doc = activeTool()?.tool.doc || R.current();
    return doc ? { filePath: doc.filePath, password: doc.password, fileName: doc.fileName } : null;
  };

  /** Buka alat dengan dokumen yang sedang dibaca. Tanpa dokumen, hanya berpindah tampilan. */
  S.openTool = async (view, options = {}) => {
    const tool = tools[view];
    if (!R.current() || !tool || S.viewAlias[view]) {
      switchView(view);
      return;
    }
    // Alat yang masih mengerjakan file lain tidak akan memakai dokumen ini, jadi menyimpannya dulu tidak ada gunanya.
    const { tool: kit } = tool;
    if (kit.kind === 'single' && kit.busy && kit.filePath?.toLowerCase() !== R.current().filePath.toLowerCase()) {
      switchView(view);
      kit.refuseWhileBusy();
      return;
    }
    const file = await R.withSavedFile();
    if (!file) return;
    switchView(view);
    await tool.load(file, options);
  };

  /**
   * Pengguna memilih tampilan di bilah kiri, beranda, atau menu. Alat satu file yang masih kosong langsung memakai dokumen
   * yang sedang dibaca. Yang masih memegang file lain dibiarkan, hanya ditawari; alat untuk banyak file tidak diisi apa pun.
   */
  S.chooseTool = async (view) => {
    const tool = tools[view]?.tool;
    const tab = R.current();
    if (!tab || tool?.kind !== 'single' || S.viewAlias[view]) return switchView(view);
    const same = tool.filePath?.toLowerCase() === tab.filePath.toLowerCase();
    if (same) await R.settle(tab);
    // File yang sama tetap dibuka lagi bila kata sandinya sudah diketahui pembaca, atau bila perubahannya di pembaca belum
    // disimpan: tanpa pertanyaan dari S.openTool, alatnya memakai isi yang lama. Alat yang sedang bekerja atau punya pekerjaan
    // sendiri tetap memakai isi yang sudah dipegangnya, jadi di sana tidak ada yang perlu ditanyakan.
    const behind = tab.info.dirty && !tool.busy && !tool.dirty;
    if (['empty', 'failed'].includes(tool.state) || (same && (tool.state === 'locked' || behind))) return S.openTool(view);
    switchView(view);
    return same ? undefined : tool.offer(tab);
  };

  // ---------------------------------------------------------------------------
  // Perintah
  // ---------------------------------------------------------------------------
  async function save(as) {
    const tool = activeTool();
    if (tool?.hasFile()) return as && tool.saveAs ? tool.saveAs() : tool.run();
    if (isOpen('reader') && R.current()) return R.save(R.current(), { as });
    return showToast(tool || isOpen('reader') ? 'Belum ada dokumen yang terbuka.' : 'Tidak ada yang perlu disimpan di tampilan ini.', 'info');
  }

  const reading = () => isOpen('reader') && R.current();
  /** Tampilan halaman yang sedang dilihat, di pembaca (juga di sisi sampingnya) maupun di alat. */
  const pageView = () => (isOpen('reader') ? R.looking()?.view : activeTool()?.viewer());
  const onView = (fn) => () => {
    const view = pageView();
    if (view) fn(view);
  };
  /** Perintah untuk halaman yang sedang dilihat, tetapi hanya bisa di sisi utama. Dari sisi samping dijelaskan, supaya tidak diam-diam dikerjakan di dokumen sebelahnya. */
  const onMain = (fn, why) => () => reading() && (R.looking() === R.current() ? fn() : R.tellReadOnly(why));
  /** Urungkan/ulangi/pilih semua: teks yang sedang diketik didahulukan. */
  const edit = (command, inReader) => () => {
    const typing = document.activeElement?.textEditor;
    if (typing) typing[command]();
    else if (R.isTyping()) document.execCommand(command);
    else if (S.ui.isDialogOpen()) return;
    else if (reading()) inReader();
    else activeTool()?.[command]();
  };

  const ONLY_MAIN_QR = 'Kode QR hanya bisa dibaca di sisi yang dikerjakan. Untuk dokumen ini';

  const COMMANDS = {
    'open-pdf': () => (isOpen('editor') ? tools.editor.tool.pick() : R.pickAndOpen()),
    'create-pdf': () => switchView('create'),
    'scan-pdf': () => {
      switchView('create');
      tools.create.tool.hook('scan');
    },
    'web-pdf': () => {
      switchView('create');
      tools.create.tool.hook('web');
    },
    'save-pdf': () => save(false),
    'save-pdf-as': () => save(true),
    'close-tab': () => isOpen('reader') && R.close(R.active),
    'print-pdf': () => (activeTool()?.print && activeTool().viewer() ? activeTool().print() : R.print()),
    'inspect-active': () => S.showProperties(),
    'set-default-pdf': () => S.showDefaultApp(),
    'shell-menu': () => S.showShellMenu(),
    settings: () => S.showSettings(),
    undo: edit('undo', R.undo),
    redo: edit('redo', R.redo),
    'select-all': edit('selectAll', () => R.panelSelectAll() || R.selectAll()),
    'find-text': () => {
      if (activeTool()?.find) return activeTool().find();
      switchView('reader');
      R.openFind();
    },
    'find-next': (delta) => reading() && R.findNext(delta),
    'find-replace': () => (isOpen('editor') ? tools.editor.find() : S.openTool('editor', { find: '' })),
    'find-files': () => S.searchFiles(),
    'add-bookmark': onMain(() => R.addBookmark()),
    'send-to-editor': () => S.openTool('editor'),
    'send-to-sign': () => S.openTool('sign'),
    'switch-view': (view) => S.chooseTool(view),
    'zoom-in': onView((v) => v.zoomStep(1)),
    'zoom-out': onView((v) => v.zoomStep(-1)),
    'zoom-reset': onView((v) => v.setZoom(1)),
    'fit-page': () => (reading() ? R.setZoomMode('page') : pageView()?.setZoomMode('page')),
    'fit-width': () => (reading() ? R.setZoomMode('width') : pageView()?.setZoomMode('width')),
    'layout-single': () => R.setLayout({ columns: 1, scrolling: false }),
    'layout-continuous': () => R.setLayout({ columns: 1, scrolling: true }),
    'layout-two': () => R.setLayout({ columns: 2 }),
    'first-page': onView((v) => v.goTo(0)),
    'last-page': onView((v) => v.goTo(v.pages.length - 1)),
    'goto-page': () => reading() && R.focusPageInput(),
    'rotate-cw': () => reading() && R.rotateView(90),
    'rotate-ccw': () => reading() && R.rotateView(-90),
    // Sisi samping bisa ditutup atau diganti juga selama dokumen di sisi utama belum terbuka.
    'split-view': () => isOpen('reader') && R.toggleSplit(),
    'split-other': () => isOpen('reader') && R.chooseSide(),
    'toggle-side-panel': () => reading() && R.togglePanel(),
    'read-aloud': () => reading() && R.readAloud(),
    'read-qr': onMain(() => R.readCodes(), ONLY_MAIN_QR),
    'read-qr-area': onMain(() => R.setTool('qr'), ONLY_MAIN_QR),
    presentation: () => reading() && R.present(),
    'toggle-night-page': () => R.toggleNight(),
    'toggle-theme': () => $('btn-theme-toggle').click(),
    'show-shortcuts': () => S.showShortcuts(),
    'open-updater': () => S.showUpdater(),
  };
  const WHILE_DIALOG = new Set(['undo', 'redo', 'select-all']);
  S.run = (action, payload) => {
    if (S.ui.isDialogOpen() && !WHILE_DIALOG.has(action)) return undefined;
    return COMMANDS[action]?.(payload);
  };
  api.onMenuAction(({ action, payload }) => S.run(action, payload));

  // Tombol yang tidak bisa menjadi pintasan menu. Urungkan, ulangi, dan pilih semua termasuk di sini: di luar
  // kolom isian, Chromium mengerjakannya sendiri lebih dulu (misalnya membatalkan ketikan lama di kolom cari).
  const EDIT_KEYS = { z: 'undo', y: 'redo', a: 'select-all' };
  window.addEventListener('keydown', (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    const command = ctrl && !e.altKey && !R.isTyping() && EDIT_KEYS[e.key.toLowerCase()];
    if (command) S.run(command === 'undo' && e.shiftKey ? 'redo' : command);
    else if (e.key === 'F12') S.run('save-pdf-as');
    else if (e.key === 'F3' && !ctrl && !e.altKey) S.run('find-next', e.shiftKey ? -1 : 1);
    else if (ctrl && e.key === '/') S.run('show-shortcuts');
    else if (ctrl && e.code === 'NumpadAdd') S.run('zoom-in');
    else if (ctrl && e.code === 'NumpadSubtract') S.run('zoom-out');
    else if (ctrl && e.code === 'Numpad0') S.run('fit-page');
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------------------
  // Pekerjaan yang sedang berjalan
  // ---------------------------------------------------------------------------
  const jobs = new Map();
  const jobBox = el('div.jobs');
  document.body.append(jobBox);
  api.onEngineJob((event) => {
    const job = jobs.get(event.jobId);
    if (event.type === 'start' && event.label) {
      const text = el('span.job-text');
      const track = progressTrack(event.label);
      const node = el(
        'div.job',
        {},
        el('span.spinner'),
        el('div.job-main', {}, el('strong', {}, event.label), text, track),
        iconButton('close', `Batalkan ${event.label}`, (e) => {
          e.currentTarget.disabled = true;
          text.textContent = 'Membatalkan';
          say('Membatalkan.');
          api.cancelJob(event.jobId);
        })
      );
      // Pekerjaan kilat tidak perlu memunculkan bilah, begitu juga yang progresnya sudah tampil di alatnya.
      const owner = S.jobOwner(event.jobId);
      const show = () => {
        jobBox.append(node);
        // Pembaca layar cukup diberi tahu sekali; angkanya bisa dilihat di bilah kemajuannya.
        if (!node.hidden) say(`${event.label}, sedang berjalan.`);
      };
      const job = { node, text, track, owner, timer: setTimeout(show, 600) };
      node.hidden = owner === activeView();
      jobs.set(event.jobId, job);
    } else if (job && event.type === 'progress') {
      const known = event.total > 0 && event.current >= 0;
      job.text.textContent = event.message || (known ? `${event.current} dari ${event.total}` : '');
      job.track.show(known ? event.current / event.total : null);
      job.node.querySelector('button').hidden = Boolean(event.saved); // hasilnya sudah tertulis, tidak ada lagi yang bisa dibatalkan
    } else if (job && event.type === 'end') {
      clearTimeout(job.timer);
      job.node.remove();
      jobs.delete(event.jobId);
    }
  });

  document.addEventListener('app:view', ({ detail: view }) => {
    for (const job of jobs.values()) job.node.hidden = job.owner === view;
  });

  // ---------------------------------------------------------------------------
  // Pembaca yang lama tidak menjawab: pengguna yang memutuskan, tidak pernah dimulai ulang sendiri (reader-watch.js)
  // ---------------------------------------------------------------------------
  const stuckText = el('span');
  const stuckTitle = el('strong');
  const choose = (label, act) =>
    el('button.btn.btn-sm', {
      type: 'button',
      onclick() {
        stuckNote.remove();
        act();
      },
    }, label);
  const stuckNote = el(
    'div.job.job-stuck',
    {},
    icon('warning', 18),
    el(
      'div.job-main',
      {},
      stuckTitle,
      stuckText,
      el('span', {}, 'Dokumen lain ikut menunggu. Bila dimulai ulang, semua tab kembali beserta perubahan yang belum disimpan.'),
      el('div.job-actions', {}, choose('Tunggu', () => api.keepWaiting()), choose('Mulai Ulang Pembaca', () => api.restartReader()))
    )
  );
  api.onReaderStuck((info) => {
    if (!info) {
      stuckNote.remove();
      return;
    }
    const page = info.page !== null;
    stuckTitle.textContent = `${page ? 'Halaman' : 'Dokumen'} ini lama sekali diproses`;
    stuckText.textContent = [page && `Halaman ${info.page + 1}`, info.fileName].filter(Boolean).join(', ');
    if (!stuckNote.isConnected) jobBox.append(stuckNote);
  });

  // ---------------------------------------------------------------------------
  // Perubahan belum disimpan & keluar aplikasi
  // ---------------------------------------------------------------------------
  const dirtyTabs = () => R.tabs.filter((t) => t.state === 'open' && t.info.dirty);
  const dirtyTools = () => Object.values(tools).filter((tool) => tool.isDirty());
  const nameOf = ({ tool }) => `${tool.unfinished || tool.doc?.fileName || 'Dokumen'} (${tool.name})`;
  /** Yang belum disimpan, dan yang di antaranya hilang bila tampilannya berhenti sekarang. Perubahan di pembaca dicatat mesinnya sendiri. */
  S.reportUnsaved = () => {
    const waiting = dirtyTools();
    api.setUnsavedDocuments([...dirtyTabs().map((t) => t.fileName), ...waiting.map(nameOf)], waiting.filter(({ tool }) => !S.drafts.covers(tool)).map(nameOf));
  };
  /** Simpan semua yang belum tersimpan. Berhenti di yang pertama gagal atau dibatalkan, dan menampilkannya. */
  async function saveEverything() {
    for (const tab of dirtyTabs()) {
      if (await R.save(tab)) continue;
      R.activate(tab);
      return false;
    }
    for (const { tool, isDirty, run } of dirtyTools()) {
      switchView(tool.view);
      await run({ closing: true });
      if (isDirty()) return false;
    }
    return true;
  }
  // Jendela mau ditutup: ketikan yang masih terbuka ikut dihitung sebagai perubahan, dan halaman yang dibaca dicatat.
  api.onBeforeClose(async () => {
    api.beforeCloseStep({ done: false });
    try {
      for (const { tool } of Object.values(tools)) tool.settle();
      await R.settle(R.current());
      R.saveReading();
    } catch (err) {
      console.error(err);
      S.logError(err);
    }
    S.reportUnsaved();
    api.beforeCloseStep({ done: true });
  });
  api.onSaveAllAndClose(async () => {
    const done = await saveEverything().catch((err) => {
      S.logError(err);
      return false;
    });
    if (done) api.closeNow();
    else api.closeCancelled();
  });
  api.onDiscardAndClose(async () => {
    await Promise.all(R.tabs.filter((t) => t.sessionId).map((t) => api.sessionClose({ sessionId: t.sessionId })));
    api.closeNow();
  });

  // ---------------------------------------------------------------------------
  // Mulai
  // ---------------------------------------------------------------------------
  api.onOpenPdfFile((filePath) => {
    R.endPresentation();
    R.open(filePath);
  });
  api.onCombineFiles((paths) => {
    R.endPresentation();
    S.combineFiles(paths);
  });
  (async () => {
    const [pending, info] = await Promise.all([api.consumePendingFiles(), api.getAppInfo()]);
    await R.start(pending.open);
    R.author ||= info.userName;
    S.syncHomeCard();
    if (pending.combine.length) S.combineFiles(pending.combine);
  })();
})();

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
  const { el, iconButton } = S.ui;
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
    const file = await R.withSavedFile();
    if (!file) return;
    switchView(view);
    await tool.load(file, options);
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
  /** Tampilan halaman yang sedang dilihat, di pembaca maupun di alat. */
  const pageView = () => (isOpen('reader') ? R.current()?.view : activeTool()?.viewer());
  const onView = (fn) => () => {
    const view = pageView();
    if (view) fn(view);
  };
  /** Urungkan/ulangi/pilih semua: teks yang sedang diketik didahulukan. */
  const edit = (command, inReader) => () => {
    const typing = document.activeElement?.textEditor;
    if (typing) typing[command]();
    else if (R.isTyping()) document.execCommand(command);
    else if (S.ui.isDialogOpen()) return;
    else if (reading()) inReader();
    else activeTool()?.[command]();
  };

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
    'find-replace': () => (isOpen('editor') ? tools.editor.find() : S.openTool('editor', { find: '' })),
    'find-files': () => S.searchFiles(),
    'add-bookmark': () => reading() && R.addBookmark(),
    'send-to-editor': () => S.openTool('editor'),
    'send-to-sign': () => S.openTool('sign'),
    'switch-view': (view) => switchView(view),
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
    'toggle-side-panel': () => reading() && R.togglePanel(),
    'read-aloud': () => reading() && R.readAloud(),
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
  const jobBox = el('div.jobs', { role: 'status' });
  document.body.append(jobBox);
  api.onEngineJob((event) => {
    const job = jobs.get(event.jobId);
    if (event.type === 'start' && event.label) {
      const text = el('span.job-text');
      const fill = el('div.progress-fill');
      const node = el(
        'div.job',
        {},
        el('span.spinner'),
        el('div.job-main', {}, el('strong', {}, event.label), text, el('div.progress-track', { hidden: true }, fill)),
        iconButton('close', 'Batalkan', (e) => {
          e.currentTarget.disabled = true;
          text.textContent = 'Membatalkan';
          api.cancelJob(event.jobId);
        })
      );
      // Pekerjaan kilat tidak perlu memunculkan bilah, begitu juga yang progresnya sudah tampil di alatnya.
      const owner = S.jobOwner(event.jobId);
      const job = { node, text, fill, owner, timer: setTimeout(() => jobBox.append(node), 600) };
      node.hidden = owner === activeView();
      jobs.set(event.jobId, job);
    } else if (job && event.type === 'progress') {
      const known = event.total > 0 && event.current >= 0;
      job.text.textContent = event.message || (known ? `${event.current} dari ${event.total}` : '');
      job.fill.parentElement.hidden = !known;
      if (known) job.fill.style.width = `${Math.min(100, (event.current / event.total) * 100)}%`;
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
  // Perubahan belum disimpan & keluar aplikasi
  // ---------------------------------------------------------------------------
  const dirtyTabs = () => R.tabs.filter((t) => t.state === 'open' && t.info.dirty);
  const dirtyTools = () => Object.values(tools).filter((tool) => tool.isDirty());
  S.reportUnsaved = () => api.setUnsavedDocuments([...dirtyTabs().map((t) => t.fileName), ...dirtyTools().map(({ tool }) => `${tool.doc?.fileName || 'Dokumen'} (${tool.name})`)]);
  /** Simpan semua yang belum tersimpan. Berhenti di yang pertama gagal atau dibatalkan, dan menampilkannya. */
  async function saveEverything() {
    for (const tab of dirtyTabs()) {
      if (await R.save(tab)) continue;
      R.activate(tab);
      return false;
    }
    for (const { tool, isDirty, run } of dirtyTools()) {
      switchView(tool.view);
      await run();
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
    }
    S.reportUnsaved();
    api.beforeCloseStep({ done: true });
  });
  api.onSaveAllAndClose(async () => {
    const done = await saveEverything().catch(() => false);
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

(() => {
  'use strict';

  const state = {
    activeView: 'home',
    queue: [],
    outputMode: 'same', // 'same' | 'folder' | 'zip'
    customOutputFolder: null,
    lastOutputTarget: null,
    history: [],
    isProcessing: false,
    modal: {
      open: false,
      filePath: null,
      password: '',
      pageIndex: 0,
      pageCount: 0,
      scale: 1.4,
      inspectData: null,
    },
    verify: {
      filePath: null,
      report: null,
    },
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx++;
    }
    return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[idx]}`;
  }

  function formatTime(date) {
    return new Intl.DateTimeFormat('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(date);
  }

  function showToast(message, type = 'info') {
    const container = $('toast-container');
    while (container.children.length >= 4) {
      container.firstElementChild?.remove();
    }
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.25s ease';
      setTimeout(() => toast.remove(), 260);
    }, 3600);
  }

  // Theme
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('pdf-unlocker-theme', theme);
    const isDark = theme === 'dark';
    $('label-theme').textContent = isDark ? 'Terang' : 'Gelap';
    $('icon-theme').innerHTML = isDark
      ? '<circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line>'
      : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>';
  }

  // Navigation
  function switchView(viewName) {
    state.activeView = viewName;
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });
    document.querySelectorAll('.view-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `view-${viewName}`);
    });
  }

  // Permission labels
  const PERM_LABELS = [
    { key: 'print', label: 'Cetak Dokumen', short: 'Tanpa Cetak' },
    { key: 'printHighQuality', label: 'Cetak Resolusi Tinggi', short: 'Cetak Rendah' },
    { key: 'copy', label: 'Salin Teks/Gambar', short: 'Tanpa Salin' },
    { key: 'edit', label: 'Ubah Konten', short: 'Tanpa Edit' },
    { key: 'annotate', label: 'Komentar & Anotasi', short: 'Tanpa Anotasi' },
    { key: 'fillForms', label: 'Isi Formulir', short: 'Tanpa Form' },
  ];

  function getRestrictedTags(permissions) {
    if (!permissions) return [];
    const tags = [];
    for (const p of PERM_LABELS) {
      if (permissions[p.key] === false) {
        tags.push(p.short);
      }
    }
    return tags;
  }

  // Add files to queue
  async function addPdfPaths(rawPaths) {
    if (!rawPaths || rawPaths.length === 0) return;
    const pdfPaths = await window.pdfApi.collectPdfsFromPaths(rawPaths);
    if (pdfPaths.length === 0) {
      showToast('Tidak ada file PDF valid yang ditemukan.', 'warning');
      return;
    }

    const existingPaths = new Set(state.queue.map((item) => item.filePath.toLowerCase()));
    const newPaths = pdfPaths.filter((p) => !existingPaths.has(p.toLowerCase()));

    if (newPaths.length === 0) {
      showToast('Semua file yang dipilih sudah ada di daftar.', 'info');
      return;
    }

    const addedItems = newPaths.map((filePath) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      filePath,
      fileName: filePath.split(/[\\/]/).pop(),
      fileSize: 0,
      inspecting: true,
      inspectData: null,
      password: '',
      status: 'pending', // 'pending' | 'processing' | 'success' | 'error' | 'already-clean'
      message: '',
      outputPath: null,
      outputSize: null,
      verification: null,
    }));

    state.queue.push(...addedItems);
    renderQueue();

    // Inspect each newly added PDF
    for (const item of addedItems) {
      try {
        const info = await window.pdfApi.inspectPdf(item.filePath);
        item.inspecting = false;
        item.inspectData = info;
        item.fileSize = info.fileSize || 0;
        if (!info.ok) {
          item.status = 'error';
          item.message = info.error || 'Gagal membaca file PDF.';
        } else if (!info.isEncrypted && !info.needsUserPassword) {
          item.status = 'already-clean';
          item.message = 'PDF ini sudah bebas password & enkripsi.';
        }
      } catch (err) {
        item.inspecting = false;
        item.status = 'error';
        item.message = err?.message || 'Gagal menganalisis PDF.';
      }
      renderQueue();
    }
  }

  function updateSidebarBadges() {
    $('nav-queue-count').textContent = String(state.queue.length);
    $('nav-history-count').textContent = String(state.history.length);
  }

  function updateFooterControls() {
    const total = state.queue.length;
    const processable = state.queue.filter(
      (i) => !i.inspecting && i.inspectData?.ok && i.status !== 'success' && i.status !== 'already-clean'
    );
    const allCleanOnly = total > 0 && processable.length === 0;
    const doneCount = state.queue.filter((i) => i.status === 'success').length;

    const btnUnlockAll = $('btn-unlock-all');
    const btnLabel = $('btn-unlock-all-label');

    btnUnlockAll.disabled = state.isProcessing || total === 0 || (processable.length === 0 && state.outputMode !== 'zip');

    if (state.isProcessing) {
      btnLabel.textContent = 'Sedang Memproses...';
    } else if (state.outputMode === 'zip') {
      btnLabel.textContent =
        processable.length > 0
          ? `Hapus Password & Export ZIP (${processable.length})`
          : `Export PDF ke ZIP (${total})`;
    } else if (processable.length > 0) {
      btnLabel.textContent = `Hapus Password Semua (${processable.length})`;
    } else if (doneCount > 0) {
      btnLabel.textContent = 'Semua Selesai Dibuka';
    } else if (allCleanOnly) {
      btnLabel.textContent = 'Semua Sudah Bebas Password';
    } else {
      btnLabel.textContent = 'Hapus Password Semua';
    }

    if (!state.isProcessing) {
      if (total === 0) {
        $('progress-label').textContent = 'Tambahkan file PDF untuk memulai';
        $('progress-percent').textContent = '';
        $('progress-fill').style.width = '0%';
      } else if (doneCount === total) {
        $('progress-label').textContent = `Selesai! ${doneCount} file berhasil dibuka & terverifikasi`;
        $('progress-percent').textContent = '100%';
        $('progress-fill').style.width = '100%';
      } else if (doneCount > 0) {
        const pct = Math.round((doneCount / total) * 100);
        $('progress-label').textContent = `${doneCount} dari ${total} file selesai diproses`;
        $('progress-percent').textContent = `${pct}%`;
        $('progress-fill').style.width = `${pct}%`;
      } else {
        $('progress-label').textContent = `${total} file siap diproses (${processable.length} perlu dibuka kuncinya)`;
        $('progress-percent').textContent = '';
        $('progress-fill').style.width = '0%';
      }
    }

    $('btn-open-last-output').classList.toggle('hidden', !state.lastOutputTarget);
  }

  function renderQueue() {
    updateSidebarBadges();
    const listEl = $('file-list');
    const dropzone = $('unlock-dropzone');
    const queueHeader = $('queue-header');

    dropzone.classList.toggle('compact', state.queue.length > 0);
    queueHeader.classList.toggle('hidden', state.queue.length === 0);

    // Stats pills
    const lockedCount = state.queue.filter((i) => i.inspectData?.needsUserPassword && i.status !== 'success').length;
    const ownerCount = state.queue.filter((i) => i.inspectData?.hasOwnerRestrictionsOnly && i.status !== 'success').length;
    const doneCount = state.queue.filter((i) => i.status === 'success').length;
    const cleanCount = state.queue.filter((i) => i.status === 'already-clean').length;

    const pills = [`<span class="stat-pill">Total: ${state.queue.length}</span>`];
    if (lockedCount > 0) pills.push(`<span class="stat-pill locked">Butuh Password: ${lockedCount}</span>`);
    if (ownerCount > 0) pills.push(`<span class="stat-pill owner">Kunci Izin Saja: ${ownerCount}</span>`);
    if (cleanCount > 0) pills.push(`<span class="stat-pill done">Sudah Bebas: ${cleanCount}</span>`);
    if (doneCount > 0) pills.push(`<span class="stat-pill done">Berhasil Dibuka: ${doneCount}</span>`);
    $('queue-stats').innerHTML = pills.join('');

    const globalPw = $('global-password').value;

    listEl.innerHTML = state.queue
      .map((item) => {
        const info = item.inspectData;
        const previewSrc = item.verification?.previewDataUrl || info?.previewDataUrl || null;

        let statusClass = '';
        if (item.status === 'success' || item.status === 'already-clean') statusClass = 'status-success';
        else if (item.status === 'error') statusClass = 'status-error';

        // Security badge
        let badgeHtml = '<span class="badge badge-neutral"><span class="spinner"></span> Menganalisis...</span>';
        if (!item.inspecting) {
          if (item.status === 'processing') {
            badgeHtml = '<span class="badge badge-neutral"><span class="spinner"></span> Membuka...</span>';
          } else if (item.status === 'success') {
            badgeHtml = '<span class="badge badge-success">&#10003; Bebas Password &amp; Terverifikasi</span>';
          } else if (!info || !info.ok) {
            badgeHtml = '<span class="badge badge-danger">Tidak Valid</span>';
          } else if (info.needsUserPassword) {
            badgeHtml = `<span class="badge badge-danger">Terkunci Password &bull; ${escapeHtml(info.encryptionMethod)}</span>`;
          } else if (info.hasOwnerRestrictionsOnly) {
            badgeHtml = `<span class="badge badge-warning">Kunci Izin Saja &bull; ${escapeHtml(info.encryptionMethod)}</span>`;
          } else {
            badgeHtml = '<span class="badge badge-success">Sudah Bebas Password</span>';
          }
        }

        // Thumb content
        let thumbHtml = '';
        if (previewSrc) {
          thumbHtml = `<img src="${previewSrc}" alt="Pratinjau halaman 1" />`;
        } else if (item.inspecting) {
          thumbHtml = `<span class="spinner"></span>`;
        } else if (info?.needsUserPassword) {
          thumbHtml = `
            <div class="file-thumb-placeholder">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                <rect x="3" y="11" width="18" height="11" rx="2"></rect>
                <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
              </svg>
              <span>LOCKED</span>
            </div>`;
        } else {
          thumbHtml = `
            <div class="file-thumb-placeholder clean">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                <polyline points="14 2 14 8 20 8"></polyline>
              </svg>
              <span>PDF</span>
            </div>`;
        }

        // Meta line
        const metaParts = [];
        if (item.fileSize > 0) metaParts.push(`<span class="meta-mono">${formatBytes(item.fileSize)}</span>`);
        if (item.outputSize > 0) {
          metaParts.push(`<span class="meta-mono">&rarr; ${formatBytes(item.outputSize)}</span>`);
        }
        const pages = item.verification?.pageCount ?? info?.pageCount;
        if (Number.isInteger(pages) && pages > 0) {
          metaParts.push(`<span>${pages} halaman</span>`);
        }
        if (info?.pdfVersion) {
          metaParts.push(`<span class="meta-mono">PDF ${escapeHtml(info.pdfVersion)}</span>`);
        }

        // Restrictions chips
        let restrictionsHtml = '';
        if (info?.ok && info.isEncrypted && item.status !== 'success') {
          const tags = getRestrictedTags(info.permissions);
          if (tags.length > 0) {
            restrictionsHtml = `<div class="restriction-chips">${tags
              .map((t) => `<span class="r-chip">${escapeHtml(t)}</span>`)
              .join('')}</div>`;
          }
        }

        // Inline password input for locked PDFs
        let pwRowHtml = '';
        if (!item.inspecting && info?.ok && info.needsUserPassword && item.status !== 'success') {
          const placeholder = globalPw
            ? 'Kosongkan untuk pakai password bersama...'
            : 'Masukkan password buka PDF ini...';
          pwRowHtml = `
            <div class="file-inline-pw">
              <div class="input-group" style="flex: 1;">
                <input
                  type="password"
                  class="input with-eye file-pw-input"
                  data-id="${item.id}"
                  value="${escapeHtml(item.password)}"
                  placeholder="${escapeHtml(placeholder)}"
                  autocomplete="off"
                />
                <button class="eye-btn file-pw-eye" data-id="${item.id}" type="button" title="Tampilkan password">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                    <circle cx="12" cy="12" r="3"></circle>
                  </svg>
                </button>
              </div>
            </div>`;
        } else if (!item.inspecting && info?.hasOwnerRestrictionsOnly && item.status !== 'success') {
          pwRowHtml = `<div class="file-message info">Tidak butuh password &mdash; proteksi izin akan dihapus otomatis.</div>`;
        }

        // Message
        let msgHtml = '';
        if (item.message) {
          const msgClass = item.status === 'error' ? 'error' : item.status === 'success' || item.status === 'already-clean' ? 'success' : 'info';
          msgHtml = `<div class="file-message ${msgClass}">${escapeHtml(item.message)}</div>`;
        }

        // Action buttons
        let actionsHtml = '';
        if (item.status === 'success' && item.outputPath) {
          actionsHtml = `
            <button class="btn btn-sm" data-action="verify-output" data-id="${item.id}" title="Cek & verifikasi hasil PDF">
              Verifikasi
            </button>
            <button class="btn btn-sm" data-action="open-output" data-id="${item.id}" title="Buka file hasil">
              Buka
            </button>
            <button class="btn btn-sm btn-ghost btn-icon" data-action="show-folder" data-id="${item.id}" title="Tampilkan di Explorer">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
              </svg>
            </button>
            <button class="btn btn-sm btn-ghost btn-icon" data-action="remove" data-id="${item.id}" title="Hapus dari daftar">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>
              </svg>
            </button>`;
        } else {
          const canUnlockSingle = !item.inspecting && info?.ok && item.status !== 'processing' && item.status !== 'already-clean';
          actionsHtml = `
            <button class="btn btn-sm btn-ghost" data-action="preview" data-id="${item.id}" title="Pratinjau & Detail Keamanan" ${item.inspecting ? 'disabled' : ''}>
              Detail
            </button>
            ${
              canUnlockSingle
                ? `<button class="btn btn-sm btn-primary" data-action="unlock-one" data-id="${item.id}" ${state.isProcessing ? 'disabled' : ''}>Buka Kunci</button>`
                : ''
            }
            <button class="btn btn-sm btn-ghost btn-icon" data-action="remove" data-id="${item.id}" title="Hapus dari daftar" ${state.isProcessing ? 'disabled' : ''}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>
              </svg>
            </button>`;
        }

        return `
          <div class="file-card ${statusClass}" data-card-id="${item.id}">
            <div class="file-thumb" data-action="preview" data-id="${item.id}" title="Klik untuk pratinjau & detail keamanan">
              ${thumbHtml}
            </div>
            <div class="file-info">
              <div class="file-name-row">
                <span class="file-name" title="${escapeHtml(item.filePath)}">${escapeHtml(item.fileName)}</span>
                ${badgeHtml}
              </div>
              <div class="file-meta">${metaParts.join(' <span>&bull;</span> ')}</div>
              ${restrictionsHtml}
              ${pwRowHtml}
              ${msgHtml}
            </div>
            <div class="file-actions">
              ${actionsHtml}
            </div>
          </div>`;
      })
      .join('');

    updateFooterControls();
  }

  // Output destination helpers
  function setOutputMode(mode) {
    state.outputMode = mode;
    document.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.outputMode === mode);
    });
    $('same-folder-row').classList.toggle('hidden', mode !== 'same');
    $('custom-folder-row').classList.toggle('hidden', mode !== 'folder');
    $('zip-info-row').classList.toggle('hidden', mode !== 'zip');
    updateFooterControls();
  }

  async function ensureOutputTargetForMode(isBatch) {
    if (state.outputMode === 'folder') {
      if (!state.customOutputFolder) {
        const picked = await window.pdfApi.pickOutputFolder();
        if (!picked) return { canceled: true };
        state.customOutputFolder = picked;
        $('custom-folder-path').textContent = picked;
      }
      return { canceled: false, outputDir: state.customOutputFolder, zipPath: null };
    }
    if (state.outputMode === 'zip' && isBatch) {
      const defaultName = `pdf-bebas-password-${new Date().toISOString().slice(0, 10)}.zip`;
      const zipPath = await window.pdfApi.pickSaveZipPath(defaultName);
      if (!zipPath) return { canceled: true };
      return { canceled: false, outputDir: null, zipPath };
    }
    return { canceled: false, outputDir: null, zipPath: null };
  }

  function pushHistory(entry) {
    state.history.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date(),
      ...entry,
    });
    renderHistory();
    updateSidebarBadges();
  }

  function renderHistory() {
    const empty = $('history-empty');
    const list = $('history-list');
    empty.classList.toggle('hidden', state.history.length > 0);

    list.innerHTML = state.history
      .map((h) => {
        const badge =
          h.badgeText
            ? `<span class="badge badge-success">${escapeHtml(h.badgeText)}</span>`
            : h.kind === 'zip'
            ? `<span class="badge badge-success">Arsip ZIP &bull; ${h.count || 1} file</span>`
            : `<span class="badge badge-success">&#10003; Bebas Password</span>`;

        return `
          <div class="file-card status-success">
            <div class="file-thumb" style="cursor: default;">
              <div class="file-thumb-placeholder clean">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  ${
                    h.kind === 'zip'
                      ? '<path d="M21 8v13H3V8"></path><path d="M1 3h22v5H1z"></path><path d="M10 12h4"></path>'
                      : '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path><path d="m9 12 2 2 4-4"></path>'
                  }
                </svg>
                <span>${escapeHtml((h.kind || 'pdf').toUpperCase())}</span>
              </div>
            </div>
            <div class="file-info">
              <div class="file-name-row">
                <span class="file-name" title="${escapeHtml(h.outputPath)}">${escapeHtml(h.fileName)}</span>
                ${badge}
              </div>
              <div class="file-meta">
                <span>${formatTime(h.timestamp)}</span>
                <span>&bull;</span>
                <span class="meta-mono">${formatBytes(h.outputSize || 0)}</span>
                <span>&bull;</span>
                <span class="meta-mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:400px;">${escapeHtml(h.outputPath)}</span>
              </div>
            </div>
            <div class="file-actions">
              ${
                h.kind === 'pdf'
                  ? `<button class="btn btn-sm" data-hist-action="verify" data-path="${escapeHtml(h.outputPath)}">Verifikasi</button>`
                  : ''
              }
              <button class="btn btn-sm" data-hist-action="open" data-path="${escapeHtml(h.outputPath)}">Buka</button>
              <button class="btn btn-sm btn-ghost" data-hist-action="folder" data-path="${escapeHtml(h.outputPath)}">Explorer</button>
            </div>
          </div>`;
      })
      .join('');
  }

  // Unlock single file
  async function handleUnlockSingle(itemId) {
    const item = state.queue.find((i) => i.id === itemId);
    if (!item || state.isProcessing) return;

    const target = await ensureOutputTargetForMode(false);
    if (target.canceled) return;

    const effectivePassword = item.password || $('global-password').value || '';
    if (item.inspectData?.needsUserPassword && !effectivePassword) {
      showToast(`Masukkan password untuk "${item.fileName}" terlebih dahulu.`, 'warning');
      const input = document.querySelector(`.file-pw-input[data-id="${item.id}"]`);
      if (input) input.focus();
      return;
    }

    item.status = 'processing';
    item.message = 'Menghapus enkripsi & memverifikasi hasil...';
    renderQueue();

    try {
      const res = await window.pdfApi.unlockSingle({
        filePath: item.filePath,
        password: effectivePassword,
        outputMode: state.outputMode === 'folder' ? 'folder' : 'same',
        outputDir: target.outputDir,
      });

      if (res.ok) {
        item.status = 'success';
        item.outputPath = res.outputPath;
        item.outputSize = res.outputSize;
        item.verification = res.verification;
        item.message = `Berhasil disimpan ke ${res.outputFileName} (Terverifikasi 100% bebas password)`;
        state.lastOutputTarget = res.outputPath;
        pushHistory({
          kind: 'pdf',
          fileName: res.outputFileName,
          sourcePath: item.filePath,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
          verification: res.verification,
        });
        showToast(`"${item.fileName}" berhasil dibuka kuncinya!`, 'success');
      } else {
        item.status = 'error';
        item.message = res.error || 'Gagal menghapus password PDF.';
        showToast(item.message, 'error');
      }
    } catch (err) {
      item.status = 'error';
      item.message = err?.message || 'Terjadi kesalahan saat memproses PDF.';
      showToast(item.message, 'error');
    }

    renderQueue();
  }

  // Unlock batch
  async function handleUnlockAll() {
    if (state.isProcessing || state.queue.length === 0) return;

    const candidates = state.queue.filter((item) => {
      if (item.inspecting || !item.inspectData?.ok) return false;
      if (state.outputMode === 'zip') return true;
      return item.status !== 'success' && item.status !== 'already-clean';
    });

    if (candidates.length === 0) {
      showToast('Tidak ada file yang perlu dibuka kuncinya.', 'info');
      return;
    }

    const globalPassword = $('global-password').value || '';
    const missingPw = candidates.filter((i) => i.inspectData?.needsUserPassword && !i.password && !globalPassword);
    if (missingPw.length === candidates.length) {
      showToast('Masukkan password bersama atau password di masing-masing file terkunci terlebih dahulu.', 'warning');
      $('global-password').focus();
      return;
    }

    const target = await ensureOutputTargetForMode(true);
    if (target.canceled) return;

    state.isProcessing = true;
    $('progress-fill').style.width = '4%';
    $('progress-label').textContent = `Memproses ${candidates.length} file PDF...`;
    $('progress-percent').textContent = '0%';

    candidates.forEach((item) => {
      item.status = 'processing';
      item.message = 'Menunggu giliran...';
    });
    renderQueue();

    try {
      const payload = {
        items: candidates.map((item) => ({
          id: item.id,
          filePath: item.filePath,
          password: item.password || '',
        })),
        globalPassword,
        outputMode: state.outputMode,
        outputDir: target.outputDir,
        zipPath: target.zipPath,
      };

      const batchRes = await window.pdfApi.unlockBatch(payload);

      let successCount = 0;
      let failCount = 0;

      for (const r of batchRes.results || []) {
        const item = state.queue.find((q) => q.id === r.id);
        if (!item) continue;
        if (r.ok) {
          successCount++;
          item.status = 'success';
          item.outputPath = r.outputPath || batchRes.zipPath || null;
          item.outputSize = r.outputSize;
          item.verification = r.verification;
          item.message =
            state.outputMode === 'zip'
              ? `Masuk ke arsip ZIP (${r.outputFileName}) & terverifikasi bebas password`
              : `Disimpan ke ${r.outputFileName} (Terverifikasi 100% bebas password)`;

          if (state.outputMode !== 'zip' && r.outputPath) {
            pushHistory({
              kind: 'pdf',
              fileName: r.outputFileName,
              sourcePath: item.filePath,
              outputPath: r.outputPath,
              outputSize: r.outputSize,
              verification: r.verification,
            });
          }
        } else {
          failCount++;
          item.status = 'error';
          item.message = r.error || 'Gagal menghapus password.';
        }
      }

      if (state.outputMode === 'zip' && batchRes.zipPath && successCount > 0) {
        state.lastOutputTarget = batchRes.zipPath;
        pushHistory({
          kind: 'zip',
          fileName: batchRes.zipPath.split(/[\\/]/).pop(),
          outputPath: batchRes.zipPath,
          outputSize: batchRes.zipSize || 0,
          count: successCount,
        });
      } else if (successCount > 0) {
        const lastOk = (batchRes.results || []).findLast((r) => r.ok && r.outputPath);
        if (lastOk) state.lastOutputTarget = lastOk.outputPath;
      }

      if (failCount === 0 && successCount > 0) {
        showToast(
          state.outputMode === 'zip'
            ? `Selesai! ${successCount} PDF bebas password berhasil dikemas ke ZIP.`
            : `Selesai! ${successCount} PDF berhasil dibuka & terverifikasi.`,
          'success'
        );
      } else if (successCount > 0 && failCount > 0) {
        showToast(`${successCount} berhasil, ${failCount} gagal (periksa pesan tiap file).`, 'warning');
      } else {
        showToast(batchRes.error || 'Gagal membuka kunci file PDF. Periksa password yang dimasukkan.', 'error');
      }
    } catch (err) {
      showToast(err?.message || 'Terjadi kesalahan saat proses batch.', 'error');
    } finally {
      state.isProcessing = false;
      renderQueue();
    }
  }

  // Modal Preview & Security Inspector
  async function openPreviewModal(item) {
    const targetPath = item.status === 'success' && item.outputPath && state.outputMode !== 'zip'
      ? item.outputPath
      : item.filePath;
    const effectivePw = item.status === 'success' ? '' : (item.password || $('global-password').value || '');

    state.modal = {
      open: true,
      filePath: targetPath,
      password: effectivePw,
      pageIndex: 0,
      pageCount: 0,
      scale: 1.4,
      inspectData: null,
    };

    $('modal-file-title').textContent = targetPath.split(/[\\/]/).pop();
    $('modal-body-content').innerHTML = `
      <div style="grid-column: 1 / -1; text-align: center; padding: 48px; color: var(--text-muted);">
        <span class="spinner"></span> Memuat pratinjau &amp; analisis keamanan...
      </div>`;
    $('preview-modal').classList.add('open');

    const report = await window.pdfApi.verifyPdf(targetPath, effectivePw);
    state.modal.inspectData = report;
    state.modal.pageCount = report.pageCount || 0;
    renderModalContent();
  }

  async function renderModalContent() {
    const m = state.modal;
    const info = m.inspectData;
    if (!info) return;

    const canRenderPages = info.ok && (!info.needsUserPassword || info.authenticatedWithTestPassword) && info.pageCount > 0;
    let pageImgUrl = info.previewDataUrl || null;

    if (canRenderPages && (m.pageIndex > 0 || m.scale !== 1.4)) {
      const rendered = await window.pdfApi.renderPagePreview({
        filePath: m.filePath,
        password: m.password,
        pageIndex: m.pageIndex,
        scale: m.scale,
      });
      if (rendered.ok) pageImgUrl = rendered.dataUrl;
    }

    const permsHtml = PERM_LABELS.map((p) => {
      const allowed = info.permissions ? info.permissions[p.key] !== false : !info.needsUserPassword;
      return `<div class="perm-item ${allowed ? 'allowed' : 'denied'}">${allowed ? '&#10003;' : '&#10005;'} ${escapeHtml(p.label)}</div>`;
    }).join('');

    const meta = info.metadata || {};

    $('modal-body-content').innerHTML = `
      <div class="modal-viewer">
        <div class="modal-canvas-box">
          ${
            pageImgUrl
              ? `<img src="${pageImgUrl}" alt="Halaman ${m.pageIndex + 1}" />`
              : `<div style="text-align:center; padding: 24px; color: var(--text-muted);">
                  <div style="font-weight:700; color: var(--danger); margin-bottom: 6px;">Pratinjau Terkunci</div>
                  <div style="font-size:12.5px;">PDF ini memerlukan password buka untuk merender halaman.<br/>Masukkan password pada daftar file lalu buka detail lagi.</div>
                </div>`
          }
        </div>
        ${
          canRenderPages
            ? `<div class="page-nav">
                <button class="btn btn-sm" id="modal-prev-page" ${m.pageIndex <= 0 ? 'disabled' : ''}>&larr; Sebelumnya</button>
                <span class="meta-mono" style="font-size:12.5px;">Hal ${m.pageIndex + 1} / ${m.pageCount}</span>
                <button class="btn btn-sm" id="modal-next-page" ${m.pageIndex >= m.pageCount - 1 ? 'disabled' : ''}>Berikutnya &rarr;</button>
                <button class="btn btn-sm btn-ghost" id="modal-zoom-out" title="Perkecil">&minus;</button>
                <span class="meta-mono" style="font-size:12px;">${Math.round((m.scale / 1.4) * 100)}%</span>
                <button class="btn btn-sm btn-ghost" id="modal-zoom-in" title="Perbesar">+</button>
              </div>`
            : ''
        }
      </div>

      <div style="display:flex; flex-direction:column; gap:14px;">
        <div>
          <div class="card-label" style="margin-bottom:8px;">Status Keamanan</div>
          <div class="meta-table">
            <div class="meta-row"><span>Status</span><span>${escapeHtml(info.verdictTitle || '-')}</span></div>
            <div class="meta-row"><span>Enkripsi</span><span class="meta-mono">${escapeHtml(info.encryptionMethod || 'Tidak Terenkripsi')}</span></div>
            <div class="meta-row"><span>Password Buka</span><span>${info.needsUserPassword ? 'Ya (Terkunci)' : 'Tidak'}</span></div>
            <div class="meta-row"><span>Kamus /Encrypt</span><span>${info.isEncrypted ? 'Ada' : 'Tidak Ada (Bersih)'}</span></div>
            <div class="meta-row"><span>Jumlah Halaman</span><span class="meta-mono">${info.pageCount ?? '-'}</span></div>
            <div class="meta-row"><span>Ukuran File</span><span class="meta-mono">${formatBytes(info.fileSize || 0)}</span></div>
            <div class="meta-row"><span>Versi PDF</span><span class="meta-mono">${escapeHtml(info.pdfVersion || '-')}</span></div>
          </div>
        </div>

        <div>
          <div class="card-label" style="margin-bottom:8px;">Matriks Izin Dokumen</div>
          <div class="perm-grid" style="grid-template-columns: repeat(2, 1fr);">${permsHtml}</div>
        </div>

        <div>
          <div class="card-label" style="margin-bottom:8px;">Metadata Dokumen</div>
          <div class="meta-table">
            <div class="meta-row"><span>Judul</span><span>${escapeHtml(meta.title || '-')}</span></div>
            <div class="meta-row"><span>Penulis</span><span>${escapeHtml(meta.author || '-')}</span></div>
            <div class="meta-row"><span>Pembuat</span><span>${escapeHtml(meta.creator || '-')}</span></div>
            <div class="meta-row"><span>Produser</span><span>${escapeHtml(meta.producer || '-')}</span></div>
          </div>
        </div>
      </div>`;

    // Bind pagination / zoom
    $('modal-prev-page')?.addEventListener('click', () => {
      if (state.modal.pageIndex > 0) {
        state.modal.pageIndex--;
        renderModalContent();
      }
    });
    $('modal-next-page')?.addEventListener('click', () => {
      if (state.modal.pageIndex < state.modal.pageCount - 1) {
        state.modal.pageIndex++;
        renderModalContent();
      }
    });
    $('modal-zoom-out')?.addEventListener('click', () => {
      state.modal.scale = Math.max(0.7, Number((state.modal.scale - 0.35).toFixed(2)));
      renderModalContent();
    });
    $('modal-zoom-in')?.addEventListener('click', () => {
      state.modal.scale = Math.min(2.8, Number((state.modal.scale + 0.35).toFixed(2)));
      renderModalContent();
    });
  }

  function closeModal() {
    state.modal.open = false;
    $('preview-modal').classList.remove('open');
  }

  // Verification View
  async function runVerification(filePath, testPassword = '') {
    if (!filePath) return;
    state.verify.filePath = filePath;
    switchView('verify');

    const container = $('verify-report-container');
    container.classList.remove('hidden');
    container.innerHTML = `<div class="card" style="text-align:center; padding:32px; color:var(--text-muted);"><span class="spinner"></span> Menjalankan audit keamanan 6-poin...</div>`;

    const report = await window.pdfApi.verifyPdf(filePath, testPassword);
    state.verify.report = report;
    renderVerificationReport(report, testPassword);
  }

  function renderVerificationReport(report, testPassword = '') {
    const container = $('verify-report-container');
    if (!report) {
      container.classList.add('hidden');
      return;
    }

    const bannerKind = report.verdict === 'clean' ? 'clean' : report.verdict === 'owner-only' ? 'owner' : 'locked';
    const bannerIcon =
      bannerKind === 'clean'
        ? '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path><path d="m9 12 2 2 4-4"></path></svg>'
        : bannerKind === 'owner'
        ? '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>'
        : '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><rect x="3" y="11" width="18" height="11" rx="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>';

    const checksHtml = (report.checks || [])
      .map((c) => {
        const dotClass = c.status === 'pass' ? 'pass' : c.status === 'warn' ? 'warn' : 'fail';
        const symbol = c.status === 'pass' ? '&#10003;' : c.status === 'warn' ? '!' : '&#10005;';
        return `
          <div class="check-row">
            <div class="check-dot ${dotClass}">${symbol}</div>
            <div>
              <div style="font-weight:700; font-size:13px;">${escapeHtml(c.label)}</div>
              <div style="font-size:12px; color:var(--text-secondary);">${escapeHtml(c.detail)}</div>
            </div>
          </div>`;
      })
      .join('');

    const permsHtml = PERM_LABELS.map((p) => {
      const allowed = report.permissions ? report.permissions[p.key] !== false : !report.needsUserPassword;
      return `<div class="perm-item ${allowed ? 'allowed' : 'denied'}">${allowed ? '&#10003;' : '&#10005;'} ${escapeHtml(p.label)}</div>`;
    }).join('');

    const testPwBox =
      report.needsUserPassword
        ? `<div class="card">
            <div class="card-label"><span>Uji Password Buka (Opsional)</span></div>
            <div style="display:flex; gap:8px;">
              <input type="password" id="verify-test-pw" class="input" value="${escapeHtml(testPassword)}" placeholder="Masukkan password untuk mengetes keterbacaan isi..." />
              <button class="btn btn-primary" id="btn-run-verify-pw" type="button">Uji Password</button>
            </div>
            ${
              testPassword
                ? `<div class="file-message ${report.authenticatedWithTestPassword ? 'success' : 'error'}" style="margin-top:8px;">
                    ${
                      report.authenticatedWithTestPassword
                        ? 'Password cocok! Dokumen dapat didekripsi dan pratinjau ditampilkan.'
                        : 'Password tidak cocok dengan PDF ini.'
                    }
                  </div>`
                : ''
            }
          </div>`
        : '';

    const sendToUnlockBtn =
      report.isEncrypted || report.needsUserPassword
        ? `<button class="btn btn-primary btn-sm" id="btn-send-to-unlock" type="button">Kirim ke Buka Kunci</button>`
        : '';

    container.innerHTML = `
      <div class="verify-banner ${bannerKind}">
        <div class="verify-icon-lg">${bannerIcon}</div>
        <div style="flex:1; min-width:0;">
          <div style="font-size:16px; font-weight:800;">${escapeHtml(report.verdictTitle)}</div>
          <div style="font-size:13px; color:var(--text-secondary); margin-top:2px;">${escapeHtml(report.verdictSummary)}</div>
          <div class="meta-mono" style="font-size:11.5px; color:var(--text-muted); margin-top:4px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(report.filePath)}</div>
        </div>
        <div style="display:flex; gap:8px; flex-shrink:0;">
          ${sendToUnlockBtn}
          <button class="btn btn-sm" id="btn-verify-open-file" type="button">Buka File</button>
        </div>
      </div>

      ${testPwBox}

      <div class="verify-result">
        <div class="card preview-card">
          <div class="card-label" style="width:100%;"><span>Pratinjau Halaman 1</span><span class="meta-mono">${report.pageCount ? `${report.pageCount} hal` : '-'}</span></div>
          <div class="preview-frame">
            ${
              report.previewDataUrl
                ? `<img src="${report.previewDataUrl}" alt="Pratinjau halaman 1" />`
                : `<div style="padding:24px; text-align:center; color:var(--text-muted); font-size:12.5px;">
                    ${report.needsUserPassword ? 'Terkunci password — masukkan password di atas untuk melihat pratinjau.' : 'Pratinjau tidak tersedia.'}
                  </div>`
            }
          </div>
          <div class="meta-table" style="width:100%; margin-top:6px;">
            <div class="meta-row"><span>Ukuran</span><span class="meta-mono">${formatBytes(report.fileSize || 0)}</span></div>
            <div class="meta-row"><span>Enkripsi</span><span class="meta-mono">${escapeHtml(report.encryptionMethod || 'Tidak Ada')}</span></div>
            <div class="meta-row"><span>Versi PDF</span><span class="meta-mono">${escapeHtml(report.pdfVersion || '-')}</span></div>
          </div>
        </div>

        <div style="display:flex; flex-direction:column; gap:14px;">
          <div class="card">
            <div class="card-label"><span>Hasil Pemeriksaan 6 Kriteria</span></div>
            <div class="checklist">${checksHtml}</div>
          </div>

          <div class="card">
            <div class="card-label"><span>Status Izin Dokumen</span></div>
            <div class="perm-grid">${permsHtml}</div>
          </div>
        </div>
      </div>`;

    $('btn-verify-open-file')?.addEventListener('click', () => window.pdfApi.openPath(report.filePath));
    $('btn-send-to-unlock')?.addEventListener('click', async () => {
      switchView('unlock');
      await addPdfPaths([report.filePath]);
    });
    $('btn-run-verify-pw')?.addEventListener('click', () => {
      const pw = $('verify-test-pw').value;
      runVerification(report.filePath, pw);
    });
    $('verify-test-pw')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        runVerification(report.filePath, e.target.value);
      }
    });
  }

  // Event Wiring
  function setupEvents() {
    // Theme
    const savedTheme = localStorage.getItem('pdf-unlocker-theme') || 'light';
    applyTheme(savedTheme);
    $('btn-theme-toggle').addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      applyTheme(current === 'dark' ? 'light' : 'dark');
    });

    // Nav tabs & Home Hub jump buttons
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    document.querySelectorAll('[data-jump]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.jump));
    });

    // Pick files / folder
    const pickFilesHandler = async () => {
      const files = await window.pdfApi.pickPdfFiles();
      if (files.length > 0) await addPdfPaths(files);
    };
    const pickFolderHandler = async () => {
      const files = await window.pdfApi.pickPdfFolder();
      if (files.length > 0) await addPdfPaths(files);
      else showToast('Folder yang dipilih tidak berisi file PDF.', 'warning');
    };

    $('btn-add-files').addEventListener('click', pickFilesHandler);
    $('btn-drop-pick-files').addEventListener('click', (e) => {
      e.stopPropagation();
      pickFilesHandler();
    });
    $('btn-add-folder').addEventListener('click', pickFolderHandler);
    $('btn-drop-pick-folder').addEventListener('click', (e) => {
      e.stopPropagation();
      pickFolderHandler();
    });
    $('unlock-dropzone').addEventListener('click', pickFilesHandler);

    // Drag & Drop for Unlock view
    const unlockView = $('view-unlock');
    const unlockDz = $('unlock-dropzone');
    ['dragenter', 'dragover'].forEach((evt) => {
      unlockView.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        unlockDz.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      unlockView.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        unlockDz.classList.remove('drag-over');
      });
    });
    unlockView.addEventListener('drop', async (e) => {
      const files = Array.from(e.dataTransfer?.files || []);
      const paths = files.map((f) => window.pdfApi.getPathForFile(f)).filter(Boolean);
      if (paths.length > 0) await addPdfPaths(paths);
    });

    // Global password toggle & live update
    $('btn-toggle-global-pw').addEventListener('click', () => {
      const input = $('global-password');
      input.type = input.type === 'password' ? 'text' : 'password';
    });
    $('global-password').addEventListener('input', () => {
      const globalPw = $('global-password').value;
      document.querySelectorAll('.file-pw-input').forEach((input) => {
        input.placeholder = globalPw
          ? 'Kosongkan untuk pakai password bersama...'
          : 'Masukkan password buka PDF ini...';
      });
    });

    // Output mode segmented buttons
    document.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => setOutputMode(btn.dataset.outputMode));
    });
    $('btn-choose-output-folder').addEventListener('click', async () => {
      const dir = await window.pdfApi.pickOutputFolder();
      if (dir) {
        state.customOutputFolder = dir;
        $('custom-folder-path').textContent = dir;
      }
    });

    // Queue actions (delegated)
    $('file-list').addEventListener('input', (e) => {
      if (e.target.classList.contains('file-pw-input')) {
        const item = state.queue.find((q) => q.id === e.target.dataset.id);
        if (item) item.password = e.target.value;
      }
    });

    $('file-list').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.classList.contains('file-pw-input')) {
        handleUnlockSingle(e.target.dataset.id);
      }
    });

    $('file-list').addEventListener('click', async (e) => {
      const eyeBtn = e.target.closest('.file-pw-eye');
      if (eyeBtn) {
        const input = document.querySelector(`.file-pw-input[data-id="${eyeBtn.dataset.id}"]`);
        if (input) input.type = input.type === 'password' ? 'text' : 'password';
        return;
      }

      const actionEl = e.target.closest('[data-action]');
      if (!actionEl) return;
      const { action, id } = actionEl.dataset;
      const item = state.queue.find((q) => q.id === id);
      if (!item) return;

      if (action === 'remove') {
        state.queue = state.queue.filter((q) => q.id !== id);
        renderQueue();
      } else if (action === 'unlock-one') {
        await handleUnlockSingle(id);
      } else if (action === 'preview') {
        await openPreviewModal(item);
      } else if (action === 'open-output' && item.outputPath) {
        await window.pdfApi.openPath(item.outputPath);
      } else if (action === 'show-folder' && item.outputPath) {
        await window.pdfApi.showInFolder(item.outputPath);
      } else if (action === 'verify-output' && item.outputPath) {
        await runVerification(item.outputPath);
      }
    });

    // Queue clear buttons
    $('btn-clear-done').addEventListener('click', () => {
      state.queue = state.queue.filter((i) => i.status !== 'success' && i.status !== 'already-clean');
      renderQueue();
    });
    $('btn-clear-all').addEventListener('click', () => {
      if (state.isProcessing) return;
      state.queue = [];
      state.lastOutputTarget = null;
      renderQueue();
    });

    // Unlock All & Open Output
    $('btn-unlock-all').addEventListener('click', handleUnlockAll);
    $('btn-open-last-output').addEventListener('click', () => {
      if (state.lastOutputTarget) {
        window.pdfApi.showInFolder(state.lastOutputTarget);
      }
    });

    // Live batch progress from Main process
    window.pdfApi.onBatchProgress((prog) => {
      const pct = prog.total > 0 ? Math.round((prog.completed / prog.total) * 100) : 0;
      $('progress-fill').style.width = `${pct}%`;
      $('progress-percent').textContent = `${pct}%`;
      $('progress-label').textContent = prog.stage || `Memproses ${prog.completed} / ${prog.total} file...`;
    });

    // Verify View controls & drag-drop
    const pickVerifyFile = async () => {
      const file = await window.pdfApi.pickSinglePdf();
      if (file) await runVerification(file);
    };
    $('btn-verify-pick').addEventListener('click', pickVerifyFile);
    $('btn-verify-drop-pick').addEventListener('click', (e) => {
      e.stopPropagation();
      pickVerifyFile();
    });
    $('verify-dropzone').addEventListener('click', pickVerifyFile);

    const verifyView = $('view-verify');
    const verifyDz = $('verify-dropzone');
    ['dragenter', 'dragover'].forEach((evt) => {
      verifyView.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        verifyDz.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      verifyView.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        verifyDz.classList.remove('drag-over');
      });
    });
    verifyView.addEventListener('drop', async (e) => {
      const files = Array.from(e.dataTransfer?.files || []);
      const paths = files.map((f) => window.pdfApi.getPathForFile(f)).filter(Boolean);
      const pdfs = await window.pdfApi.collectPdfsFromPaths(paths);
      if (pdfs.length > 0) await runVerification(pdfs[0]);
      else showToast('Harap jatuhkan file PDF yang valid.', 'warning');
    });

    // History view actions
    $('history-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-hist-action]');
      if (!btn) return;
      const action = btn.dataset.histAction;
      const targetPath = btn.dataset.path;
      if (action === 'open') await window.pdfApi.openPath(targetPath);
      else if (action === 'folder') await window.pdfApi.showInFolder(targetPath);
      else if (action === 'verify') await runVerification(targetPath);
    });

    $('btn-clear-history').addEventListener('click', () => {
      state.history = [];
      renderHistory();
      updateSidebarBadges();
    });

    // Modal close
    $('btn-close-modal').addEventListener('click', closeModal);
    $('preview-modal').addEventListener('click', (e) => {
      if (e.target === $('preview-modal')) closeModal();
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.modal.open) closeModal();
    });
  }

  // Expose shared helpers for Acrobat Pro modules (pro-tools.js)
  window.pdfStudio = {
    switchView,
    showToast,
    pushHistory,
    formatBytes,
    escapeHtml,
    runVerification,
    addPdfPaths,
  };

  setupEvents();
  renderQueue();
  renderHistory();
})();

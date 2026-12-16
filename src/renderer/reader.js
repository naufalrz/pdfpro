(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const { switchView, showToast, pushHistory, escapeHtml, formatBytes, runVerification, addPdfPaths } = window.pdfStudio;

  const reader = {
    tabs: [], // { id, filePath, fileName, password, docInfo, pageIndex, zoom, rotation, thumbs, searchQuery, matches, matchCursor }
    activeTabId: null,
    sideMode: 'thumbs', // 'thumbs' | 'outline'
    sideCollapsed: false,
  };

  function getActiveTab() {
    return reader.tabs.find((t) => t.id === reader.activeTabId) || null;
  }

  function updateTabBadge() {
    $('nav-reader-count').textContent = String(reader.tabs.length);
  }

  function renderTabs() {
    updateTabBadge();
    const bar = $('reader-tabbar');
    const tabsHtml = reader.tabs
      .map(
        (t) => `
      <div class="reader-tab ${t.id === reader.activeTabId ? 'active' : ''}" data-rd-tab="${t.id}" title="${escapeHtml(t.filePath)}">
        <span style="font-size:11px;">${t.docInfo?.needsPassword ? '&#128274;' : '&#128196;'}</span>
        <span class="reader-tab-title">${escapeHtml(t.fileName)}</span>
        <button class="reader-tab-close" data-rd-close="${t.id}" type="button" title="Tutup tab">&times;</button>
      </div>`
      )
      .join('');

    bar.innerHTML = `${tabsHtml}<button class="btn btn-sm btn-ghost" id="btn-reader-new-tab" type="button" title="Buka PDF di tab baru (Ctrl+O)">+ Buka PDF</button>`;
    $('btn-reader-new-tab').addEventListener('click', pickAndOpenInReader);
  }

  function syncReaderToolbar() {
    const tab = getActiveTab();
    const readable = Boolean(tab && tab.docInfo?.ok && !tab.docInfo.needsPassword);
    const total = readable ? tab.docInfo.pageCount : 0;

    $('btn-rd-prev').disabled = !readable || tab.pageIndex <= 0;
    $('btn-rd-next').disabled = !readable || tab.pageIndex >= total - 1;
    $('rd-page-input').disabled = !readable;
    $('rd-page-input').value = readable ? String(tab.pageIndex + 1) : '1';
    $('rd-page-input').max = String(Math.max(1, total));
    $('rd-page-total').textContent = readable ? `/ ${total}` : '/ -';

    $('btn-rd-zoom-out').disabled = !readable;
    $('btn-rd-zoom-in').disabled = !readable;
    $('rd-zoom-label').textContent = readable ? `${Math.round(tab.zoom * 100)}%` : '100%';
    $('btn-rd-rotate').disabled = !readable;
    $('btn-rd-find').disabled = !readable;
    if ($('btn-rd-save-as')) $('btn-rd-save-as').disabled = !tab;
    $('btn-rd-print').disabled = !readable;
    $('btn-rd-to-edit').disabled = !readable;
    $('btn-rd-to-sign').disabled = !readable;
    $('btn-rd-props').disabled = !tab;

    const showUnlock = Boolean(tab && tab.docInfo?.isEncrypted);
    $('btn-rd-to-unlock').classList.toggle('hidden', !showUnlock);

    if (tab && tab.fileName) {
      document.title = `${tab.fileName} — PDF Studio Pro`;
    } else {
      document.title = 'PDF Studio Pro';
    }
  }

  function renderOutlineList(tab) {
    const list = $('rd-outline-list');
    const items = tab?.docInfo?.outline || [];
    if (!tab || items.length === 0) {
      list.innerHTML = `<div style="padding:14px; font-size:12px; color:var(--text-muted); text-align:center;">Dokumen ini tidak memiliki Daftar Isi / Bookmark.</div>`;
      return;
    }

    function walk(nodes, depth = 0) {
      return nodes
        .map((n) => {
          const pad = 8 + depth * 14;
          const self = `<button class="bookmark-btn" data-rd-goto="${n.page}" style="padding-left:${pad}px;" title="${escapeHtml(n.title)}">${escapeHtml(n.title)}</button>`;
          const children = n.down?.length ? walk(n.down, depth + 1) : '';
          return self + children;
        })
        .join('');
    }
    list.innerHTML = walk(items, 0);
  }

  function renderThumbsList(tab) {
    const list = $('rd-thumbs-list');
    if (!tab || tab.docInfo?.needsPassword) {
      list.innerHTML = `<div style="padding:14px; font-size:12px; color:var(--text-muted); text-align:center;">Belum ada halaman ditampilkan.</div>`;
      return;
    }
    if (!tab.thumbs) {
      list.innerHTML = `<div style="padding:18px; text-align:center; color:var(--text-muted);"><span class="spinner"></span></div>`;
      return;
    }
    list.innerHTML = tab.thumbs
      .map(
        (th) => `
      <div class="reader-thumb-item ${th.sourceIndex === tab.pageIndex ? 'active' : ''}" data-rd-goto="${th.sourceIndex}">
        <img src="${th.dataUrl}" alt="Hal ${th.pageNumber}" />
        <span class="meta-mono" style="font-size:11px; color:var(--text-secondary);">Halaman ${th.pageNumber}</span>
      </div>`
      )
      .join('');
  }

  async function renderActivePage() {
    const tab = getActiveTab();
    const viewport = $('rd-viewport');
    syncReaderToolbar();

    if (!tab) {
      viewport.innerHTML = `
        <div class="empty-state" style="max-width:480px; margin-top:60px;">
          <svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"></path></svg>
          <div style="font-weight:700; font-size:15px; color:var(--text-primary);">Pembaca PDF Multi-Tab</div>
          <div style="font-size:12.5px;">Klik <strong>+ Buka PDF</strong> (atau tekan <code>Ctrl+O</code>) maupun tarik file PDF ke jendela ini.</div>
          <button class="btn btn-primary btn-sm" id="btn-rd-empty-open" type="button" style="margin-top:8px;">Buka File PDF</button>
        </div>`;
      $('btn-rd-empty-open')?.addEventListener('click', pickAndOpenInReader);
      renderThumbsList(null);
      renderOutlineList(null);
      return;
    }

    if (tab.docInfo?.needsPassword) {
      viewport.innerHTML = `
        <div class="card form-stack" style="max-width:420px; width:100%; margin-top:70px; padding:22px;">
          <div style="font-weight:800; font-size:16px;">Dokumen Dilindungi Password</div>
          <div style="font-size:13px; color:var(--text-secondary);">Masukkan password untuk membuka <strong>${escapeHtml(tab.fileName)}</strong> (${escapeHtml(tab.docInfo.encryptionMethod || 'Terenkripsi')}).</div>
          <input type="password" id="rd-unlock-pw" class="input" placeholder="Masukkan password PDF..." autocomplete="off" />
          ${tab.docInfo.wrongPassword ? `<div class="file-message error">Password salah. Periksa kembali huruf besar/kecil.</div>` : ''}
          <div style="display:flex; justify-content:flex-end; gap:8px;">
            <button class="btn btn-sm" id="btn-rd-pw-strip" type="button">Hapus Password Permanen</button>
            <button class="btn btn-primary btn-sm" id="btn-rd-pw-open" type="button">Buka Dokumen</button>
          </div>
        </div>`;
      const input = $('rd-unlock-pw');
      input?.focus();
      const submitPw = async () => {
        tab.password = input.value;
        const reloaded = await window.pdfApi.readerLoad({ filePath: tab.filePath, password: tab.password });
        tab.docInfo = reloaded;
        renderTabs();
        if (!reloaded.needsPassword) {
          loadThumbsForTab(tab);
          renderOutlineList(tab);
        }
        await renderActivePage();
      };
      $('btn-rd-pw-open')?.addEventListener('click', submitPw);
      input?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') submitPw();
      });
      $('btn-rd-pw-strip')?.addEventListener('click', async () => {
        switchView('unlock');
        await addPdfPaths([tab.filePath]);
      });
      renderThumbsList(tab);
      renderOutlineList(tab);
      return;
    }

    viewport.innerHTML = `<div style="padding:80px; color:var(--text-muted);"><span class="spinner"></span> Merender halaman ${tab.pageIndex + 1}...</div>`;

    const res = await window.pdfApi.readerRenderPage({
      filePath: tab.filePath,
      password: tab.password,
      pageIndex: tab.pageIndex,
      scale: 1.35 * tab.zoom,
      rotation: tab.rotation,
    });

    if (!res.ok) {
      viewport.innerHTML = `<div class="file-message error" style="margin-top:40px;">${escapeHtml(res.error || 'Gagal merender halaman.')}</div>`;
      return;
    }

    // Highlight search matches on current page (when rotation === 0)
    let hlHtml = '';
    if (tab.rotation === 0 && tab.matches?.length > 0) {
      tab.matches.forEach((m, idx) => {
        if (m.pageIndex !== tab.pageIndex) return;
        const isCurrent = idx === tab.matchCursor;
        for (const r of m.rects) {
          hlHtml += `<div class="search-hl-box ${isCurrent ? 'current' : ''}" style="left:${r.xNorm * 100}%; top:${r.yNorm * 100}%; width:${r.wNorm * 100}%; height:${r.hNorm * 100}%;"></div>`;
        }
      });
    }

    viewport.innerHTML = `
      <div class="reader-page-wrap">
        <img src="${res.dataUrl}" alt="Halaman ${tab.pageIndex + 1}" />
        ${hlHtml}
      </div>`;

    renderThumbsList(tab);
    renderOutlineList(tab);
    syncReaderToolbar();
  }

  async function loadThumbsForTab(tab) {
    if (!tab || tab.thumbs || tab.docInfo?.needsPassword) return;
    const res = await window.pdfApi.getPageThumbnails({
      filePath: tab.filePath,
      password: tab.password,
      thumbMaxEdge: 150,
    });
    if (res.ok) {
      tab.thumbs = res.pages;
      if (getActiveTab()?.id === tab.id) {
        renderThumbsList(tab);
      }
    }
  }

  async function openPdfInReader(filePath) {
    if (!filePath) return;
    switchView('reader');

    const existing = reader.tabs.find((t) => t.filePath.toLowerCase() === filePath.toLowerCase());
    if (existing) {
      reader.activeTabId = existing.id;
      renderTabs();
      await renderActivePage();
      return;
    }

    const docInfo = await window.pdfApi.readerLoad({ filePath, password: '' });
    if (!docInfo.ok) {
      showToast(docInfo.error || 'Gagal membuka file PDF.', 'error');
      return;
    }

    const newTab = {
      id: `rd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      filePath,
      fileName: docInfo.fileName,
      password: '',
      docInfo,
      pageIndex: 0,
      zoom: 1.0,
      rotation: 0,
      thumbs: null,
      searchQuery: '',
      matches: [],
      matchCursor: -1,
    };

    reader.tabs.push(newTab);
    reader.activeTabId = newTab.id;
    renderTabs();
    await renderActivePage();
    if (!docInfo.needsPassword) {
      loadThumbsForTab(newTab);
    }
  }

  async function pickAndOpenInReader() {
    const files = await window.pdfApi.pickPdfFiles();
    for (const f of files) {
      await openPdfInReader(f);
    }
  }

  function closeTab(tabId) {
    const idx = reader.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;
    reader.tabs.splice(idx, 1);
    if (reader.activeTabId === tabId) {
      reader.activeTabId = reader.tabs[Math.min(idx, reader.tabs.length - 1)]?.id || null;
    }
    renderTabs();
    renderActivePage();
  }

  // Search inside Reader
  async function runReaderSearch() {
    const tab = getActiveTab();
    if (!tab || tab.docInfo?.needsPassword) return;
    const query = $('rd-find-input').value.trim();
    tab.searchQuery = query;
    if (!query) {
      tab.matches = [];
      tab.matchCursor = -1;
      $('rd-find-status').textContent = '';
      $('btn-rd-find-prev').disabled = true;
      $('btn-rd-find-next').disabled = true;
      await renderActivePage();
      return;
    }

    const res = await window.pdfApi.readerSearch({
      filePath: tab.filePath,
      password: tab.password,
      query,
    });
    if (!res.ok) {
      showToast(res.error || 'Gagal mencari teks.', 'error');
      return;
    }

    tab.matches = res.matches || [];
    tab.matchCursor = tab.matches.length > 0 ? 0 : -1;
    $('btn-rd-find-prev').disabled = tab.matches.length === 0;
    $('btn-rd-find-next').disabled = tab.matches.length === 0;

    if (tab.matches.length === 0) {
      $('rd-find-status').textContent = '0 hasil';
    } else {
      $('rd-find-status').textContent = `1 / ${tab.matches.length}`;
      tab.pageIndex = tab.matches[0].pageIndex;
    }
    await renderActivePage();
  }

  async function stepReaderMatch(delta) {
    const tab = getActiveTab();
    if (!tab || !tab.matches?.length) return;
    tab.matchCursor = (tab.matchCursor + delta + tab.matches.length) % tab.matches.length;
    $('rd-find-status').textContent = `${tab.matchCursor + 1} / ${tab.matches.length}`;
    tab.pageIndex = tab.matches[tab.matchCursor].pageIndex;
    await renderActivePage();
  }

  // ==================== PRO PRINT PREVIEW & PRINTER DIALOG (CTRL+P) ====================
  const printCtx = {
    source: 'reader', // 'reader' | 'editor'
    filePath: null,
    fileName: '',
    password: '',
    pageCount: 1,
    currentPage: 1,
    previewPageIdx: 0,
    edits: [],
    printers: [],
    printing: false,
  };

  async function renderPrintModalPreview() {
    if (!printCtx.filePath) return;
    $('prn-page-indicator').textContent = `Hal ${printCtx.previewPageIdx + 1} / ${printCtx.pageCount}`;
    $('btn-prn-prev').disabled = printCtx.previewPageIdx <= 0;
    $('btn-prn-next').disabled = printCtx.previewPageIdx >= printCtx.pageCount - 1;
    const res = await window.pdfApi.readerRenderPage({
      filePath: printCtx.filePath,
      password: printCtx.password,
      pageIndex: printCtx.previewPageIdx,
      scale: 0.9,
      rotation: 0,
    });
    if (res?.ok && res.dataUrl) {
      const img = $('prn-preview-img');
      img.src = res.dataUrl;
      img.classList.toggle('grayscale', $('prn-color').value === 'gray');
    }
  }

  function updateSelectedPrinterWarning() {
    const selName = $('prn-device').value;
    const info = printCtx.printers.find((p) => p.name === selName);
    const stEl = $('prn-printer-status');
    if (!stEl) return;
    if (!info) {
      stEl.textContent = '';
      return;
    }
    if (info.isOffline) {
      stEl.style.color = 'var(--warning)';
      stEl.textContent = '⚠ Printer ini sedang offline/tidak terhubung. Nyalakan printer atau pilih printer lain (mis. Microsoft Print to PDF).';
    } else {
      stEl.style.color = 'var(--success)';
      stEl.textContent = info.isDefault ? '✓ Printer Default Windows siap digunakan.' : '✓ Printer siap digunakan.';
    }
  }

  async function openPrintDialog(ctx) {
    if (!ctx?.filePath) {
      showToast('Buka file PDF terlebih dahulu untuk mencetak.', 'warning');
      return;
    }
    printCtx.source = ctx.source || 'reader';
    printCtx.filePath = ctx.filePath;
    printCtx.fileName = ctx.fileName || ctx.filePath.split(/[\\/]/).pop();
    printCtx.password = ctx.password || '';
    printCtx.pageCount = Math.max(1, Number(ctx.pageCount) || 1);
    printCtx.currentPage = Math.max(1, Math.min(printCtx.pageCount, Number(ctx.currentPage) || 1));
    printCtx.previewPageIdx = printCtx.currentPage - 1;
    printCtx.edits = Array.isArray(ctx.edits) ? ctx.edits : [];
    printCtx.printing = false;

    $('prn-doc-subtitle').textContent = `${printCtx.fileName} (${printCtx.pageCount} halaman)`;
    const editsNote = $('prn-edits-note');
    if (printCtx.edits.length > 0) {
      editsNote.textContent = `Termasuk ${printCtx.edits.length} perubahan edit terbaru`;
      editsNote.classList.remove('hidden');
    } else {
      editsNote.classList.add('hidden');
    }

    $('prn-page-mode').value = 'all';
    $('prn-range-wrap').classList.add('hidden');
    $('prn-range').value = `1-${printCtx.pageCount}`;
    $('prn-copies').value = '1';
    $('prn-paper').value = 'auto';
    $('prn-orient').value = 'auto';
    $('prn-color').value = 'color';
    $('prn-status-bar').textContent = '';

    // Load real Windows printers dynamically
    const prnRes = await window.pdfApi.listPrinters();
    printCtx.printers = prnRes?.printers || [];
    const sel = $('prn-device');
    sel.innerHTML = '';
    if (printCtx.printers.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Printer Default Sistem';
      sel.appendChild(opt);
    } else {
      for (const p of printCtx.printers) {
        const opt = document.createElement('option');
        opt.value = p.name;
        const tags = [];
        if (p.isDefault) tags.push('Default');
        if (p.isOffline) tags.push('Offline');
        opt.textContent = tags.length ? `${p.displayName} (${tags.join(' • ')})` : p.displayName;
        sel.appendChild(opt);
      }
      // Prefer online default printer; if default is offline, still show it first with clear warning
      sel.selectedIndex = 0;
    }
    updateSelectedPrinterWarning();

    $('print-modal').classList.add('open');
    await renderPrintModalPreview();
  }
  window.pdfStudio.openPrintDialog = openPrintDialog;

  async function executePrintJob(silentMode = true) {
    if (printCtx.printing || !printCtx.filePath) return;
    printCtx.printing = true;
    const btnRun = $('btn-prn-run');
    const btnSys = $('btn-prn-system');
    btnRun.disabled = true;
    btnSys.disabled = true;
    $('prn-status-bar').style.color = 'var(--accent)';
    $('prn-status-bar').textContent = silentMode
      ? 'Menyiapkan halaman & mengirim ke printer...'
      : 'Membuka dialog printer sistem Windows...';

    const mode = $('prn-page-mode').value;
    const pageRange =
      mode === 'current'
        ? String(printCtx.currentPage)
        : mode === 'custom'
        ? $('prn-range').value.trim()
        : '';

    const payload = {
      filePath: printCtx.filePath,
      password: printCtx.password,
      deviceName: $('prn-device').value || '',
      silent: Boolean(silentMode),
      pageRange,
      copies: Math.max(1, Math.min(99, parseInt($('prn-copies').value, 10) || 1)),
      color: $('prn-color').value !== 'gray',
      paperSize: $('prn-paper').value || 'auto',
      orientation: $('prn-orient').value || 'auto',
    };

    try {
      const res =
        printCtx.source === 'editor' && printCtx.edits.length > 0
          ? await window.pdfApi.printEditorCurrent({ ...payload, edits: printCtx.edits })
          : await window.pdfApi.readerPrint(payload);

      if (res.ok) {
        $('print-modal').classList.remove('open');
        showToast(`Dokumen (${res.printedPages || printCtx.pageCount} hal) berhasil dikirim ke "${res.deviceName || 'Printer'}"!`, 'success');
      } else if (res.canceled) {
        $('prn-status-bar').style.color = 'var(--text-muted)';
        $('prn-status-bar').textContent = 'Pencetakan dibatalkan.';
      } else {
        $('prn-status-bar').style.color = 'var(--danger)';
        $('prn-status-bar').textContent = res.error || 'Gagal mencetak dokumen.';
        showToast(res.error || 'Gagal mencetak dokumen.', 'error');
      }
    } finally {
      printCtx.printing = false;
      btnRun.disabled = false;
      btnSys.disabled = false;
    }
  }

  $('btn-close-print-modal')?.addEventListener('click', () => $('print-modal')?.classList.remove('open'));
  $('print-modal')?.addEventListener('click', (e) => {
    if (e.target === $('print-modal') && !printCtx.printing) $('print-modal').classList.remove('open');
  });
  $('prn-device')?.addEventListener('change', updateSelectedPrinterWarning);
  $('prn-page-mode')?.addEventListener('change', () => {
    $('prn-range-wrap').classList.toggle('hidden', $('prn-page-mode').value !== 'custom');
  });
  $('prn-color')?.addEventListener('change', () => {
    $('prn-preview-img')?.classList.toggle('grayscale', $('prn-color').value === 'gray');
  });
  $('btn-prn-prev')?.addEventListener('click', async () => {
    if (printCtx.previewPageIdx > 0) {
      printCtx.previewPageIdx--;
      await renderPrintModalPreview();
    }
  });
  $('btn-prn-next')?.addEventListener('click', async () => {
    if (printCtx.previewPageIdx < printCtx.pageCount - 1) {
      printCtx.previewPageIdx++;
      await renderPrintModalPreview();
    }
  });
  $('btn-prn-run')?.addEventListener('click', () => executePrintJob(true));
  $('btn-prn-system')?.addEventListener('click', () => executePrintJob(false));

  async function printActiveReaderTab() {
    const tab = getActiveTab();
    if (!tab || tab.docInfo?.needsPassword) {
      showToast('Buka file PDF terlebih dahulu di Pembaca PDF untuk mencetak.', 'warning');
      return;
    }
    await openPrintDialog({
      source: 'reader',
      filePath: tab.filePath,
      fileName: tab.fileName,
      password: tab.password,
      pageCount: tab.docInfo?.pageCount || 1,
      currentPage: tab.pageIndex + 1,
      edits: [],
    });
  }

  // ==================== DEFAULT PDF APP WINDOWS INTEGRATION ====================
  async function refreshDefaultPdfBanner() {
    const status = await window.pdfApi.getDefaultPdfStatus();
    const banner = $('default-app-banner');
    const title = $('default-app-title');
    const desc = $('default-app-desc');
    const btn = $('btn-set-default-pdf');

    if (status.isDefault) {
      banner.classList.add('is-default');
      title.textContent = 'PDF Studio Pro sudah menjadi Aplikasi PDF Default Windows';
      desc.textContent = 'Setiap file .pdf yang Anda klik dua kali di Explorer akan langsung terbuka di Pembaca Multi-Tab PDF Studio Pro.';
      btn.textContent = 'Kelola Default Apps';
    } else {
      banner.classList.remove('is-default');
      title.textContent = 'Jadikan PDF Studio Pro sebagai Aplikasi PDF Default Windows';
      desc.textContent = 'Klik dua kali file .pdf mana saja di Windows Explorer untuk membukanya langsung seperti Adobe Acrobat / Foxit / Nitro.';
      btn.textContent = 'Atur sebagai Default .PDF';
    }
    return status;
  }

  async function openDefaultPdfGuideModal() {
    const status = await refreshDefaultPdfBanner();
    const msg = $('default-modal-status-msg');
    if (status.isDefault) {
      msg.innerHTML = `<strong style="color:var(--success);">&#10003; Aktif:</strong> PDF Studio Pro saat ini sudah menjadi aplikasi default untuk ekstensi <code>.pdf</code> di Windows.`;
    } else if (!status.isPackaged) {
      msg.innerHTML = `Saat ini Anda sedang menjalankan versi pengembangan. Jalankan installer <strong>PDF Studio Pro Setup.exe</strong> di folder <code>dist\\</code> agar aplikasi terdaftar penuh di Windows Default Apps, lalu pilih <strong>PDF Studio Pro</strong> untuk ekstensi <code>.pdf</code>.`;
    } else {
      msg.innerHTML = `Windows 10/11 mewajibkan pemilihan aplikasi default dilakukan di halaman <strong>Default Apps</strong> Windows. Klik tombol di bawah untuk langsung membuka pengaturannya.`;
    }
    $('default-app-modal').classList.add('open');
  }

  // ==================== WIRE READER & OS EVENTS ====================
  $('btn-home-open-reader')?.addEventListener('click', pickAndOpenInReader);
  $('btn-reader-new-tab')?.addEventListener('click', pickAndOpenInReader);
  $('btn-rd-empty-open')?.addEventListener('click', pickAndOpenInReader);

  $('reader-tabbar').addEventListener('click', async (e) => {
    const closeBtn = e.target.closest('[data-rd-close]');
    if (closeBtn) {
      e.stopPropagation();
      closeTab(closeBtn.dataset.rdClose);
      return;
    }
    const tabEl = e.target.closest('[data-rd-tab]');
    if (tabEl) {
      reader.activeTabId = tabEl.dataset.rdTab;
      renderTabs();
      await renderActivePage();
    }
  });

  $('btn-rd-toggle-side').addEventListener('click', () => {
    reader.sideCollapsed = !reader.sideCollapsed;
    $('rd-sidepane').classList.toggle('collapsed', reader.sideCollapsed);
  });

  document.querySelectorAll('[data-rd-side]').forEach((btn) => {
    btn.addEventListener('click', () => {
      reader.sideMode = btn.dataset.rdSide;
      document.querySelectorAll('[data-rd-side]').forEach((b) => b.classList.toggle('active', b === btn));
      $('rd-thumbs-list').classList.toggle('hidden', reader.sideMode !== 'thumbs');
      $('rd-outline-list').classList.toggle('hidden', reader.sideMode !== 'outline');
    });
  });

  $('rd-sidepane').addEventListener('click', async (e) => {
    const target = e.target.closest('[data-rd-goto]');
    if (!target) return;
    const tab = getActiveTab();
    if (!tab) return;
    tab.pageIndex = Math.max(0, Math.min(Number(target.dataset.rdGoto) || 0, (tab.docInfo?.pageCount || 1) - 1));
    await renderActivePage();
  });

  $('btn-rd-prev').addEventListener('click', async () => {
    const tab = getActiveTab();
    if (tab && tab.pageIndex > 0) {
      tab.pageIndex--;
      await renderActivePage();
    }
  });
  $('btn-rd-next').addEventListener('click', async () => {
    const tab = getActiveTab();
    if (tab && tab.pageIndex < (tab.docInfo?.pageCount || 1) - 1) {
      tab.pageIndex++;
      await renderActivePage();
    }
  });
  $('rd-page-input').addEventListener('change', async () => {
    const tab = getActiveTab();
    if (!tab) return;
    const p = Math.max(1, Math.min(Number($('rd-page-input').value) || 1, tab.docInfo?.pageCount || 1));
    tab.pageIndex = p - 1;
    await renderActivePage();
  });

  $('btn-rd-zoom-in').addEventListener('click', async () => {
    const tab = getActiveTab();
    if (tab) {
      tab.zoom = Math.min(2.5, +(tab.zoom + 0.15).toFixed(2));
      await renderActivePage();
    }
  });
  $('btn-rd-zoom-out').addEventListener('click', async () => {
    const tab = getActiveTab();
    if (tab) {
      tab.zoom = Math.max(0.5, +(tab.zoom - 0.15).toFixed(2));
      await renderActivePage();
    }
  });
  $('btn-rd-rotate').addEventListener('click', async () => {
    const tab = getActiveTab();
    if (tab) {
      tab.rotation = (tab.rotation + 90) % 360;
      await renderActivePage();
    }
  });

  // Ctrl+Wheel zoom inside Reader viewport
  $('rd-viewport').addEventListener(
    'wheel',
    async (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const tab = getActiveTab();
      if (!tab || tab.docInfo?.needsPassword) return;
      tab.zoom = e.deltaY < 0 ? Math.min(2.5, +(tab.zoom + 0.12).toFixed(2)) : Math.max(0.5, +(tab.zoom - 0.12).toFixed(2));
      await renderActivePage();
    },
    { passive: false }
  );

  // Search controls
  $('btn-rd-find').addEventListener('click', () => {
    $('rd-find-bar').classList.toggle('hidden');
    if (!$('rd-find-bar').classList.contains('hidden')) $('rd-find-input').focus();
  });
  $('btn-rd-find-close').addEventListener('click', () => {
    $('rd-find-bar').classList.add('hidden');
    $('rd-find-input').value = '';
    runReaderSearch();
  });
  $('btn-rd-find-go').addEventListener('click', runReaderSearch);
  $('rd-find-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (e.shiftKey) stepReaderMatch(-1);
      else if (getActiveTab()?.searchQuery === $('rd-find-input').value.trim() && getActiveTab()?.matches?.length) {
        stepReaderMatch(1);
      } else {
        runReaderSearch();
      }
    } else if (e.key === 'Escape') {
      $('btn-rd-find-close').click();
    }
  });
  $('btn-rd-find-prev').addEventListener('click', () => stepReaderMatch(-1));
  $('btn-rd-find-next').addEventListener('click', () => stepReaderMatch(1));

  // Print, Save Copy & Quick-Send Actions
  async function saveActiveReaderCopy() {
    const tab = getActiveTab();
    if (!tab) {
      showToast('Buka file PDF terlebih dahulu untuk disimpan.', 'warning');
      return;
    }
    const base = tab.fileName.replace(/\.pdf$/i, '');
    const savePath = await window.pdfApi.pickSavePdfPath(`${base}_salinan.pdf`);
    if (!savePath) return;
    const res = await window.pdfApi.savePdfCopy({ sourcePath: tab.filePath, outputPath: savePath });
    if (res.ok) {
      pushHistory({
        kind: 'pdf',
        badgeText: 'Simpan Salinan',
        fileName: res.outputFileName,
        outputPath: res.outputPath,
        outputSize: res.outputSize,
      });
      showToast(`Salinan PDF berhasil disimpan ke "${res.outputFileName}"!`, 'success');
    } else {
      showToast(res.error || 'Gagal menyimpan salinan PDF.', 'error');
    }
  }

  async function refreshReaderIfOpen(filePath) {
    if (!filePath) return;
    const tab = reader.tabs.find((t) => t.filePath.toLowerCase() === filePath.toLowerCase());
    if (!tab) return;
    const reloaded = await window.pdfApi.readerLoad({ filePath: tab.filePath, password: tab.password });
    if (reloaded?.ok) {
      tab.docInfo = reloaded;
      tab.thumbs = null;
      tab.matches = [];
      tab.matchCursor = -1;
      if (tab.pageIndex >= reloaded.pageCount) tab.pageIndex = Math.max(0, reloaded.pageCount - 1);
      if (getActiveTab()?.id === tab.id) {
        await renderActivePage();
        loadThumbsForTab(tab);
      }
    }
  }
  window.pdfStudio.refreshReaderIfOpen = refreshReaderIfOpen;

  $('btn-rd-save-as')?.addEventListener('click', saveActiveReaderCopy);
  $('btn-rd-print').addEventListener('click', printActiveReaderTab);
  $('btn-rd-to-edit').addEventListener('click', () => {
    const tab = getActiveTab();
    if (tab && window.pdfStudio.openInEditor) window.pdfStudio.openInEditor(tab.filePath, tab.password);
  });
  $('btn-rd-to-sign').addEventListener('click', () => {
    const tab = getActiveTab();
    if (tab && window.pdfStudio.openInSign) window.pdfStudio.openInSign(tab.filePath, tab.password);
  });
  $('btn-rd-to-unlock').addEventListener('click', async () => {
    const tab = getActiveTab();
    if (tab) {
      switchView('unlock');
      await addPdfPaths([tab.filePath]);
    }
  });
  $('btn-rd-props').addEventListener('click', () => {
    const tab = getActiveTab();
    if (tab) runVerification(tab.filePath, tab.password);
  });

  // Drag & Drop directly onto Reader view
  const rdView = $('view-reader');
  ['dragenter', 'dragover'].forEach((ev) => rdView.addEventListener(ev, (e) => e.preventDefault()));
  rdView.addEventListener('drop', async (e) => {
    e.preventDefault();
    const paths = Array.from(e.dataTransfer?.files || [])
      .map((f) => window.pdfApi.getPathForFile(f))
      .filter(Boolean);
    const pdfs = await window.pdfApi.collectPdfsFromPaths(paths);
    for (const p of pdfs) await openPdfInReader(p);
  });

  // Default PDF App controls
  $('btn-set-default-pdf')?.addEventListener('click', openDefaultPdfGuideModal);
  $('btn-close-default-modal')?.addEventListener('click', () => $('default-app-modal').classList.remove('open'));
  $('btn-default-modal-cancel')?.addEventListener('click', () => $('default-app-modal').classList.remove('open'));
  $('btn-default-modal-open-win')?.addEventListener('click', async () => {
    await window.pdfApi.openDefaultAppsSettings();
    showToast('Pengaturan Default Apps Windows dibuka. Pilih "PDF Studio Pro" untuk ekstensi .pdf.', 'info');
  });

  function isViewActive(viewId) {
    return Boolean($(`view-${viewId}`)?.classList.contains('active'));
  }

  function openShortcutsModal() {
    $('shortcuts-modal')?.classList.add('open');
  }
  $('btn-close-shortcuts-modal')?.addEventListener('click', () => $('shortcuts-modal')?.classList.remove('open'));
  $('shortcuts-modal')?.addEventListener('click', (e) => {
    if (e.target === $('shortcuts-modal')) $('shortcuts-modal').classList.remove('open');
  });

  async function handleGlobalSave(isSaveAs = false) {
    const edActions = window.pdfStudio.editorActions;
    if (isViewActive('editor')) {
      if (edActions) await (isSaveAs ? edActions.saveAs() : edActions.save());
      return;
    }
    if (isViewActive('reader')) {
      await saveActiveReaderCopy();
      return;
    }
    if (!isSaveAs) {
      // Trigger primary Save / Run button in active Pro tool view
      const activeActionButtons = {
        protect: 'btn-protect-run',
        merge: 'btn-merge-run',
        split: 'btn-split-run',
        organize: 'btn-org-save',
        compress: 'btn-compress-run',
        sign: 'btn-sign-save',
        watermark: 'btn-wm-save',
        metadata: 'btn-meta-save',
        redact: 'btn-redact-apply',
        ocr: 'btn-ocr-run',
        forms: 'btn-form-save',
        compare: 'btn-cmp-export',
      };
      for (const [viewId, btnId] of Object.entries(activeActionButtons)) {
        if (isViewActive(viewId)) {
          const btn = $(btnId);
          if (btn && !btn.disabled) {
            btn.click();
            return;
          }
          showToast('Pilih file PDF terlebih dahulu sebelum menyimpan.', 'warning');
          return;
        }
      }
    }
    if (edActions?.hasFile?.()) {
      await (isSaveAs ? edActions.saveAs() : edActions.save());
    } else if (getActiveTab()) {
      await saveActiveReaderCopy();
    } else {
      showToast('Buka file PDF di Pembaca PDF atau Edit PDF terlebih dahulu.', 'info');
    }
  }

  async function handleGlobalPrint() {
    const edActions = window.pdfStudio.editorActions;
    if (isViewActive('editor') && edActions?.hasFile?.()) {
      await edActions.print();
      return;
    }
    if (getActiveTab()) {
      await printActiveReaderTab();
      return;
    }
    if (edActions?.hasFile?.()) {
      await edActions.print();
      return;
    }
    showToast('Buka file PDF terlebih dahulu untuk mencetak.', 'warning');
  }

  // Native Windows Menu Bar Actions (Context-Aware across Reader, Editor, and All Pro Views)
  window.pdfApi.onMenuAction(async ({ action, payload }) => {
    const edActions = window.pdfStudio.editorActions;
    if (action === 'open-pdf') {
      if (isViewActive('editor') && edActions) edActions.openFile();
      else await pickAndOpenInReader();
    } else if (action === 'save-pdf') {
      await handleGlobalSave(false);
    } else if (action === 'save-pdf-as') {
      await handleGlobalSave(true);
    } else if (action === 'close-tab') {
      const tab = getActiveTab();
      if (tab) closeTab(tab.id);
    } else if (action === 'print-pdf') {
      await handleGlobalPrint();
    } else if (action === 'find-text') {
      if (isViewActive('editor') && edActions) {
        edActions.openFindReplace();
      } else {
        switchView('reader');
        $('rd-find-bar').classList.remove('hidden');
        $('rd-find-input').focus();
      }
    } else if (action === 'find-replace') {
      switchView('editor');
      edActions?.openFindReplace();
    } else if (action === 'zoom-in') {
      if (isViewActive('editor') && edActions) edActions.zoomIn();
      else $('btn-rd-zoom-in').click();
    } else if (action === 'zoom-out') {
      if (isViewActive('editor') && edActions) edActions.zoomOut();
      else $('btn-rd-zoom-out').click();
    } else if (action === 'zoom-reset') {
      if (isViewActive('editor') && edActions) {
        edActions.zoomReset();
      } else {
        const tab = getActiveTab();
        if (tab) {
          tab.zoom = 1.0;
          await renderActivePage();
        }
      }
    } else if (action === 'rotate-cw') $('btn-rd-rotate').click();
    else if (action === 'toggle-theme') $('btn-theme-toggle').click();
    else if (action === 'switch-view' && payload) switchView(payload);
    else if (action === 'send-to-editor') {
      const tab = getActiveTab();
      if (tab && window.pdfStudio.openInEditor) window.pdfStudio.openInEditor(tab.filePath, tab.password);
      else switchView('editor');
    } else if (action === 'send-to-sign') {
      const tab = getActiveTab();
      if (tab && window.pdfStudio.openInSign) window.pdfStudio.openInSign(tab.filePath, tab.password);
      else switchView('sign');
    } else if (action === 'inspect-active') {
      if (isViewActive('editor') && edActions?.hasFile?.()) {
        runVerification(edActions.getFilePath(), edActions.getPassword());
      } else {
        const tab = getActiveTab();
        if (tab) runVerification(tab.filePath, tab.password);
        else switchView('verify');
      }
    } else if (action === 'set-default-pdf') {
      await openDefaultPdfGuideModal();
    } else if (action === 'open-updater') {
      await openUpdaterModal();
    } else if (action === 'show-shortcuts') {
      openShortcutsModal();
    }
  });

  // ==================== AUTO-UPDATER MODAL CONTROLLER (ZERO MANUAL CONFIG) ====================
  function renderUpdaterStatus(st) {
    if (!st) return;
    $('upd-current-version').textContent = `v${st.currentVersion || '2.0.1'}`;
    const msgEl = $('upd-status-msg');
    msgEl.textContent = st.message || '';
    msgEl.style.color =
      st.state === 'error'
        ? 'var(--danger)'
        : st.state === 'available' || st.state === 'downloaded' || st.state === 'not-available'
        ? 'var(--success)'
        : 'var(--text-secondary)';

    $('btn-upd-check').disabled = st.state === 'checking' || st.state === 'downloading';
    $('btn-upd-download').classList.toggle('hidden', st.state !== 'available');
    $('btn-upd-install').classList.toggle('hidden', st.state !== 'downloaded');

    const showProg = st.state === 'downloading';
    $('upd-progress-wrap').classList.toggle('hidden', !showProg);
    if (showProg) {
      $('upd-progress-fill').style.width = `${st.percent || 0}%`;
      $('upd-progress-detail').textContent = `${st.percent || 0}% (${formatBytes(st.transferred || 0)} / ${formatBytes(st.total || 0)})`;
      $('upd-progress-speed').textContent = st.bytesPerSecond ? `${formatBytes(st.bytesPerSecond)}/s` : '';
    }

    const updateBtn = $('btn-open-updater');
    const updateLabel = $('label-update-btn');
    const banner = $('global-update-banner');
    const bannerText = $('banner-upd-text');
    const bannerProg = $('banner-upd-prog');
    const bannerFill = $('banner-upd-fill');
    const btnBannerDl = $('btn-banner-download');
    const btnBannerInst = $('btn-banner-install');

    if (st.state === 'available' || st.state === 'downloading' || st.state === 'downloaded') {
      updateBtn.style.borderColor = 'var(--success)';
      updateBtn.style.color = 'var(--success)';
      updateLabel.textContent = st.latestVersion ? `v${st.latestVersion}!` : 'Update!';

      if (!reader.updateBannerDismissed || st.state === 'downloaded') {
        banner.classList.remove('hidden');
      }
      banner.classList.toggle('ready', st.state === 'downloaded');
      btnBannerDl.classList.toggle('hidden', st.state !== 'available');
      btnBannerInst.classList.toggle('hidden', st.state !== 'downloaded');
      bannerProg.classList.toggle('hidden', st.state !== 'downloading');

      if (st.state === 'available') {
        bannerText.textContent = `Pembaruan tersedia: PDF Studio Pro v${st.latestVersion} siap diunduh!`;
      } else if (st.state === 'downloading') {
        bannerText.textContent = `Mengunduh pembaruan v${st.latestVersion || ''} (${st.percent || 0}%${st.bytesPerSecond ? ` • ${formatBytes(st.bytesPerSecond)}/s` : ''})...`;
        bannerFill.style.width = `${st.percent || 0}%`;
      } else if (st.state === 'downloaded') {
        bannerText.textContent = `Pembaruan v${st.latestVersion || ''} selesai diunduh dan siap dipasang!`;
      }
    } else {
      updateBtn.style.borderColor = '';
      updateBtn.style.color = '';
      updateLabel.textContent = 'Update';
      banner.classList.add('hidden');
    }
  }

  $('btn-banner-download')?.addEventListener('click', () => window.pdfApi.updaterDownload());
  $('btn-banner-install')?.addEventListener('click', () => window.pdfApi.updaterInstall());
  $('btn-banner-detail')?.addEventListener('click', openUpdaterModal);
  $('btn-banner-dismiss')?.addEventListener('click', () => {
    reader.updateBannerDismissed = true;
    $('global-update-banner').classList.add('hidden');
  });

  async function openUpdaterModal() {
    const st = await window.pdfApi.updaterGetState();
    const cfg = st.config || {};
    $('upd-auto-startup').checked = cfg.autoCheckOnStartup !== false;
    renderUpdaterStatus(st);
    $('updater-modal').classList.add('open');
  }

  $('btn-open-updater')?.addEventListener('click', openUpdaterModal);
  $('btn-close-updater-modal')?.addEventListener('click', () => $('updater-modal').classList.remove('open'));
  $('updater-modal')?.addEventListener('click', (e) => {
    if (e.target === $('updater-modal')) $('updater-modal').classList.remove('open');
  });

  $('upd-auto-startup')?.addEventListener('change', async (e) => {
    await window.pdfApi.updaterSaveConfig({ autoCheckOnStartup: e.target.checked });
    showToast(e.target.checked ? 'Cek pembaruan otomatis diaktifkan.' : 'Cek pembaruan otomatis dimatikan.', 'info');
  });

  $('btn-upd-check')?.addEventListener('click', async () => {
    reader.updateBannerDismissed = false;
    await window.pdfApi.updaterCheck();
  });

  $('btn-upd-download')?.addEventListener('click', async () => {
    await window.pdfApi.updaterDownload();
  });

  $('btn-upd-install')?.addEventListener('click', async () => {
    const res = await window.pdfApi.updaterInstall();
    if (!res.ok) showToast(res.error || 'Gagal menjalankan pemasangan pembaruan.', 'error');
  });

  window.pdfApi.onUpdaterStatus((st) => {
    renderUpdaterStatus(st);
    if (st.state === 'available' && !$('updater-modal').classList.contains('open')) {
      showToast(`Pembaruan baru v${st.latestVersion} tersedia! Klik tombol Update untuk memasang.`, 'success');
    }
  });

  // Global & Reader keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    const inInput = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);

    if (e.key === 'Escape') {
      $('default-app-modal')?.classList.remove('open');
      $('updater-modal')?.classList.remove('open');
      $('shortcuts-modal')?.classList.remove('open');
      if (!printCtx.printing) $('print-modal')?.classList.remove('open');
      return;
    }

    // F12 -> Save As (Office / Adobe standard)
    if (e.key === 'F12') {
      e.preventDefault();
      handleGlobalSave(true);
      return;
    }

    // Ctrl+/ -> Keyboard Shortcuts modal
    if (ctrl && e.key === '/') {
      e.preventDefault();
      openShortcutsModal();
      return;
    }

    // Numpad & Shift+Plus Zoom shortcuts (Ctrl++ / NumpadAdd / NumpadSubtract / Numpad0)
    if (ctrl && (e.key === '+' || e.code === 'NumpadAdd')) {
      e.preventDefault();
      if (isViewActive('editor')) window.pdfStudio.editorActions?.zoomIn();
      else $('btn-rd-zoom-in')?.click();
      return;
    }
    if (ctrl && e.code === 'NumpadSubtract') {
      e.preventDefault();
      if (isViewActive('editor')) window.pdfStudio.editorActions?.zoomOut();
      else $('btn-rd-zoom-out')?.click();
      return;
    }
    if (ctrl && e.code === 'Numpad0') {
      e.preventDefault();
      if (isViewActive('editor')) window.pdfStudio.editorActions?.zoomReset();
      else {
        const tab = getActiveTab();
        if (tab) {
          tab.zoom = 1.0;
          renderActivePage();
        }
      }
      return;
    }

    // Ctrl+Tab / Ctrl+Shift+Tab -> switch open Reader tabs
    if (ctrl && e.key === 'Tab' && reader.tabs.length > 1) {
      e.preventDefault();
      const idx = reader.tabs.findIndex((t) => t.id === reader.activeTabId);
      const nextIdx = e.shiftKey
        ? (idx - 1 + reader.tabs.length) % reader.tabs.length
        : (idx + 1) % reader.tabs.length;
      reader.activeTabId = reader.tabs[nextIdx].id;
      switchView('reader');
      renderTabs();
      renderActivePage();
      return;
    }

    if (!$('view-reader').classList.contains('active')) return;
    if (inInput) return;

    const tab = getActiveTab();
    if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      if (!$('btn-rd-next').disabled) $('btn-rd-next').click();
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      if (!$('btn-rd-prev').disabled) $('btn-rd-prev').click();
    } else if (e.key === 'Home' && tab && tab.pageIndex > 0) {
      e.preventDefault();
      tab.pageIndex = 0;
      renderActivePage();
    } else if (e.key === 'End' && tab && tab.docInfo?.pageCount && tab.pageIndex < tab.docInfo.pageCount - 1) {
      e.preventDefault();
      tab.pageIndex = tab.docInfo.pageCount - 1;
      renderActivePage();
    }
  });

  // Open files passed from Windows Explorer double-click (cold start & second-instance!)
  window.pdfApi.onOpenPdfFile((filePath) => openPdfInReader(filePath));
  window.pdfStudio.openInReader = openPdfInReader;

  // Initialize on boot
  (async () => {
    await refreshDefaultPdfBanner();
    const pending = await window.pdfApi.consumePendingFiles();
    if (pending && pending.length > 0) {
      for (const p of pending) {
        await openPdfInReader(p);
      }
    }
  })();
})();

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const { switchView, showToast, escapeHtml, formatBytes, runVerification, addPdfPaths } = window.pdfStudio;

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

  async function printActiveReaderTab() {
    const tab = getActiveTab();
    if (!tab || tab.docInfo?.needsPassword) {
      showToast('Buka file PDF terlebih dahulu di Pembaca PDF untuk mencetak.', 'warning');
      return;
    }
    showToast('Menyiapkan dialog cetak Windows...', 'info');
    const res = await window.pdfApi.readerPrint({ filePath: tab.filePath, password: tab.password });
    if (res.ok) {
      showToast('Dokumen dikirim ke printer!', 'success');
    } else if (!res.canceled) {
      showToast(res.error || 'Gagal mencetak dokumen.', 'error');
    }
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

  // Print & Quick-Send Actions
  $('btn-rd-print').addEventListener('click', printActiveReaderTab);
  $('btn-rd-to-edit').addEventListener('click', () => {
    const tab = getActiveTab();
    if (tab && window.pdfStudio.openInEditor) window.pdfStudio.openInEditor(tab.filePath);
  });
  $('btn-rd-to-sign').addEventListener('click', () => {
    const tab = getActiveTab();
    if (tab && window.pdfStudio.openInSign) window.pdfStudio.openInSign(tab.filePath);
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

  // Native Windows Menu Bar Actions
  window.pdfApi.onMenuAction(async ({ action, payload }) => {
    if (action === 'open-pdf') await pickAndOpenInReader();
    else if (action === 'close-tab') {
      const tab = getActiveTab();
      if (tab) closeTab(tab.id);
    } else if (action === 'print-pdf') await printActiveReaderTab();
    else if (action === 'find-text') {
      switchView('reader');
      $('rd-find-bar').classList.remove('hidden');
      $('rd-find-input').focus();
    } else if (action === 'zoom-in') $('btn-rd-zoom-in').click();
    else if (action === 'zoom-out') $('btn-rd-zoom-out').click();
    else if (action === 'zoom-reset') {
      const tab = getActiveTab();
      if (tab) {
        tab.zoom = 1.0;
        await renderActivePage();
      }
    } else if (action === 'rotate-cw') $('btn-rd-rotate').click();
    else if (action === 'toggle-theme') $('btn-theme-toggle').click();
    else if (action === 'switch-view' && payload) switchView(payload);
    else if (action === 'send-to-editor') {
      const tab = getActiveTab();
      if (tab && window.pdfStudio.openInEditor) window.pdfStudio.openInEditor(tab.filePath);
      else switchView('editor');
    } else if (action === 'send-to-sign') {
      const tab = getActiveTab();
      if (tab && window.pdfStudio.openInSign) window.pdfStudio.openInSign(tab.filePath);
      else switchView('sign');
    } else if (action === 'inspect-active') {
      const tab = getActiveTab();
      if (tab) runVerification(tab.filePath, tab.password);
      else switchView('verify');
    } else if (action === 'set-default-pdf') {
      await openDefaultPdfGuideModal();
    } else if (action === 'open-updater') {
      await openUpdaterModal();
    }
  });

  // ==================== AUTO-UPDATER MODAL CONTROLLER ====================
  function syncUpdaterProviderFields() {
    const prov = $('upd-provider').value;
    $('upd-fields-github').classList.toggle('hidden', prov !== 'github');
    $('upd-fields-generic').classList.toggle('hidden', prov !== 'generic');
    $('upd-fields-local').classList.toggle('hidden', prov !== 'local');
  }

  function renderUpdaterStatus(st) {
    if (!st) return;
    $('upd-current-version').textContent = `v${st.currentVersion || '2.0.0'}`;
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
    $('upd-provider').value = cfg.provider || 'none';
    $('upd-gh-owner').value = cfg.githubOwner || '';
    $('upd-gh-repo').value = cfg.githubRepo || '';
    $('upd-generic-url').value = cfg.genericUrl || '';
    $('upd-local-folder').value = cfg.localFolder || '';
    $('upd-auto-startup').checked = cfg.autoCheckOnStartup !== false;
    syncUpdaterProviderFields();
    renderUpdaterStatus(st);
    $('updater-modal').classList.add('open');
  }

  $('btn-open-updater')?.addEventListener('click', openUpdaterModal);
  $('btn-close-updater-modal')?.addEventListener('click', () => $('updater-modal').classList.remove('open'));
  $('updater-modal')?.addEventListener('click', (e) => {
    if (e.target === $('updater-modal')) $('updater-modal').classList.remove('open');
  });

  $('upd-provider')?.addEventListener('change', syncUpdaterProviderFields);
  $('btn-upd-pick-folder')?.addEventListener('click', async () => {
    const dir = await window.pdfApi.pickOutputFolder();
    if (dir) $('upd-local-folder').value = dir;
  });

  $('btn-upd-save-config')?.addEventListener('click', async () => {
    const res = await window.pdfApi.updaterSaveConfig({
      provider: $('upd-provider').value,
      githubOwner: $('upd-gh-owner').value,
      githubRepo: $('upd-gh-repo').value,
      genericUrl: $('upd-generic-url').value,
      localFolder: $('upd-local-folder').value,
      autoCheckOnStartup: $('upd-auto-startup').checked,
    });
    if (res.ok) {
      showToast('Pengaturan pembaruan disimpan!', 'success');
    }
  });

  $('btn-upd-check')?.addEventListener('click', async () => {
    reader.updateBannerDismissed = false;
    // Save current form config automatically before checking so user never forgets!
    await window.pdfApi.updaterSaveConfig({
      provider: $('upd-provider').value,
      githubOwner: $('upd-gh-owner').value,
      githubRepo: $('upd-gh-repo').value,
      genericUrl: $('upd-generic-url').value,
      localFolder: $('upd-local-folder').value,
      autoCheckOnStartup: $('upd-auto-startup').checked,
    });
    await window.pdfApi.updaterCheck();
  });

  $('btn-upd-download')?.addEventListener('click', async () => {
    await window.pdfApi.updaterDownload();
  });

  $('btn-upd-install')?.addEventListener('click', async () => {
    const res = await window.pdfApi.updaterInstall();
    if (!res.ok) showToast(res.error || 'Gagal menjalankan pemasangan pembaruan.', 'error');
  });

  $('btn-upd-manual-exe')?.addEventListener('click', async () => {
    const exePath = await window.pdfApi.pickInstallerExe();
    if (!exePath) return;
    showToast('Menjalankan installer pembaruan...', 'info');
    await window.pdfApi.updaterInstall(exePath);
  });

  window.pdfApi.onUpdaterStatus((st) => {
    renderUpdaterStatus(st);
    if (st.state === 'available' && !$('updater-modal').classList.contains('open')) {
      showToast(`Pembaruan baru v${st.latestVersion} tersedia! Klik tombol Update untuk memasang.`, 'success');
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

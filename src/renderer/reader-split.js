// ============================================================================
// Dua sisi di pembaca: dua dokumen, atau dua tempat di satu dokumen, berdampingan.
//
// Sisi utama adalah pembaca seperti biasa (R.current()): hanya di sana dokumen diubah, disimpan, dicetak, dan ditutup.
// Sisi samping hanya untuk dibaca. Ia tidak membuka dokumennya sendiri, melainkan menumpang pada sesi tabnya lewat `peek`:
// objek yang mewarisi seluruh isi tab itu (teks, komentar, keadaan) dan hanya punya tampilan, pilihan teks, pencarian,
// dan riwayat lompatan sendiri. Karena itu perubahan di sisi utama langsung terbaca di sini.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { showToast } = S;
  const { el, icon, iconButton, menu, clamp, formatDate } = S.ui;
  const { dom } = R;

  const MIN = { w: 250, h: 180 }; // sisi terkecil yang masih enak dibaca
  const GRIP = 7;
  const REACH = 14; // sejauh ini dari garis tengahnya, jari masih memegang batasnya
  const DOUBLE_MS = 350;
  const ENDS = ['pointerup', 'pointercancel', 'lostpointercapture'];
  const WORK = 'Kerjakan yang ini';
  const LOOK = ['columns', 'scrolling', 'cover', 'rotation', 'annotations', 'zoomMode', 'zoom'];
  const READING = ['selection', 'find', 'trail', 'trailAt'];
  const pick = (from, keys) => Object.fromEntries(keys.map((key) => [key, from[key]]));

  // ---------------------------------------------------------------------------
  // Kerangka: bilah judul setiap sisi dan batas di antaranya
  // ---------------------------------------------------------------------------
  /** Bilah judul satu sisi. `look()` = yang tampil di sisi itu, atau null selama dokumennya belum terbuka. */
  function makeHead({ look, role, swap = null, close }) {
    const name = el('span.rd-head-name');
    const dot = el('span.rd-tab-dot', { title: 'Belum disimpan', role: 'img', 'aria-label': 'Belum disimpan', hidden: true });
    const input = el('input.rd-page', {
      type: 'text',
      'aria-label': 'Halaman di sisi ini',
      title: 'Nomor atau label halaman',
      onfocus: () => input.select(),
      onkeydown: (e) => {
        if (e.key !== 'Enter' || !look()) return;
        R.goToLabel(look(), input.value);
        look().view.root.focus({ preventScroll: true });
      },
      onblur: () => syncHeads(),
    });
    const total = el('span.rd-total');
    const zoom = el('button.tb.rd-zoom', { type: 'button', title: 'Perbesaran halaman di sisi ini', onclick: () => R.zoomMenu(zoom, look()) });
    const layout = iconButton('continuous', 'Tata letak halaman di sisi ini', () => R.layoutMenu(layout, look()));
    const buttons = [iconButton('minus', 'Perkecil', () => look()?.view.zoomStep(-1)), zoom, iconButton('plus', 'Perbesar', () => look()?.view.zoomStep(1)), layout];
    const root = el('div.rd-head', { hidden: true }, role, el('div.rd-head-title', {}, name, dot), swap, el('div.rd-group', {}, input, total, buttons), close);
    /** `tab` juga punya nama selama dokumennya belum terbuka; `now` belum. */
    function sync(tab) {
      const now = look();
      name.textContent = tab.fileName;
      name.title = tab.filePath;
      dot.hidden = !tab.info?.dirty;
      input.disabled = !now;
      for (const button of buttons) button.disabled = !now;
      const page = now?.info.pages[now.view.current];
      if (document.activeElement !== input) input.value = page?.label ?? '';
      const at = now ? now.view.current + 1 : 0;
      total.textContent = !now ? '' : page?.label === String(at) ? `/ ${now.info.pageCount}` : `(${at} / ${now.info.pageCount})`;
      zoom.textContent = now ? `${Math.round(now.view.shownZoom * 100)}%` : '';
      layout.replaceChildren(icon(now?.view.columns === 2 ? 'two' : now?.view.scrolling === false ? 'single' : 'continuous'));
    }
    return { root, input, sync };
  }

  const beside = () => (R.side?.tab.state === 'open' && R.side.begun ? R.side.peek : null);
  const mainHead = makeHead({
    look: R.current,
    role: el('span.rd-head-role.main', { title: 'Perubahan, simpan, cetak, dan urungkan berlaku untuk dokumen di sisi ini' }, 'Dikerjakan'),
    close: iconButton('close', 'Tutup sisi ini. Tabnya tetap terbuka.', () => closeMain()),
  });
  mainHead.root.classList.add('main');
  const sideHead = makeHead({
    look: beside,
    role: el('span.rd-head-role', { title: 'Sisi ini tidak mengubah dokumen' }, 'Hanya dibaca'),
    // Klik kedua dari sebuah klik ganda diabaikan: ia akan menukar kembali, dan yang dikerjakan tetap dokumen yang salah.
    swap: el('button.btn.btn-sm', { type: 'button', title: 'Sisi ini hanya untuk dibaca. Tukar kedua sisi supaya dokumen ini yang dikerjakan.', onclick: (e) => e.detail < 2 && R.swapSides() }, WORK),
    close: iconButton('close', 'Tutup sisi ini (Ctrl+\\). Tabnya tetap terbuka.', () => R.closeSide()),
  });
  const hint = el('div.rd-hint', { hidden: true });
  const tell = (text) => {
    hint.hidden = !text;
    hint.textContent = text || '';
  };
  R.sideHint = tell;
  const divider = el('div.rd-divide', { role: 'separator', tabIndex: 0, hidden: true, 'aria-label': 'Batas antara dua sisi', title: 'Geser untuk membagi tempat. Klik ganda untuk sama besar.' });
  dom.besideHost = el('div.rd-host', {}, hint);
  dom.beside = el('div.rd-pane.rd-beside', { hidden: true }, sideHead.root, dom.besideHost);
  dom.pane.prepend(mainHead.root);
  dom.stage.append(divider, dom.beside);
  sideHead.root.hidden = false;

  function syncHeads() {
    if (!R.side?.shown || !R.active) return;
    mainHead.sync(R.active);
    sideHead.sync(R.side.tab);
    dom.pane.setAttribute('aria-label', `Dikerjakan: ${R.active.fileName}`);
    dom.beside.setAttribute('aria-label', `Di samping, hanya dibaca: ${R.side.tab.fileName}`);
    R.side.peek.view.root.setAttribute('aria-label', `Isi ${R.side.tab.fileName}, di samping dan hanya dibaca`);
  }
  R.on('bar', syncHeads);

  // ---------------------------------------------------------------------------
  // Pembagian tempat
  // ---------------------------------------------------------------------------
  /** Berdampingan bila lebarnya cukup, kalau tidak bertumpuk; null bila keduanya tidak muat. */
  const wayFor = (w, h) => (w >= 2 * MIN.w + GRIP ? 'row' : w >= MIN.w && h >= 2 * MIN.h + GRIP ? 'column' : null);

  function setRatio(ratio, keep = true) {
    const { way } = R.side;
    const total = (way === 'row' ? dom.stage.clientWidth : dom.stage.clientHeight) - GRIP;
    const least = Math.min(0.5, (way === 'row' ? MIN.w : MIN.h) / total);
    const now = clamp(ratio, least, 1 - least);
    dom.pane.style.flexGrow = now;
    dom.beside.style.flexGrow = 1 - now;
    divider.setAttribute('aria-orientation', way === 'row' ? 'vertical' : 'horizontal');
    for (const [key, value] of [['now', now], ['min', least], ['max', 1 - least]]) divider.setAttribute(`aria-value${key}`, String(Math.round(value * 100)));
    if (keep) R.setPref({ splitRatio: now });
  }

  /** Susun kedua sisi menurut tempat yang ada. Bila jendelanya mengecil, sisi samping disembunyikan dulu dan kembali saat muat lagi. */
  function arrange() {
    const { side } = R;
    const { clientWidth: w, clientHeight: h } = dom.stage;
    if (side ? !w : !dom.stage.classList.contains('split')) return; // pembacanya sedang tidak tampil, atau tidak ada yang berubah
    const way = side ? wayFor(w, h) : null;
    const shown = Boolean(way);
    if (!shown && dom.beside.contains(document.activeElement)) focusMain();
    if (!shown) side?.peek.view.deactivate(); // tempat gulirnya dibaca sebelum areanya hilang
    dom.stage.classList.toggle('split', shown);
    dom.stage.classList.toggle('stacked', way === 'column');
    dom.beside.hidden = divider.hidden = mainHead.root.hidden = !shown;
    for (const pane of [dom.pane, dom.beside]) {
      if (shown) pane.setAttribute('role', 'region');
      else pane.removeAttribute('role');
      if (!shown) pane.removeAttribute('aria-label');
    }
    // Pemberitahuannya tentang dokumen yang dikerjakan, jadi letaknya di sisi itu.
    if (shown !== dom.pane.contains(dom.notices)) (shown ? mainHead.root : dom.bar2).after(dom.notices);
    if (!shown) dom.pane.style.flexGrow = '';
    if (!side) return;
    const changed = side.shown !== shown;
    Object.assign(side, { way, shown });
    if (shown) setRatio(R.prefs.splitRatio || 0.5, false);
    if (!changed) return;
    if (shown) R.active?.dismissed?.delete('beside');
    showSide();
    R.renderNotices();
  }
  new ResizeObserver(() => requestAnimationFrame(arrange)).observe(dom.stage);

  R.noticeItems.push(() =>
    R.side && !R.side.shown
      ? { id: 'beside', icon: 'split', text: `"${R.side.tab.fileName}" di samping disembunyikan karena tempatnya tidak cukup. Ia muncul lagi begitu jendelanya lebih lebar.`, actions: [['Tutup Tampilan Samping', () => R.closeSide()]] }
      : null
  );

  function tellNoRoom(retry) {
    const panel = R.prefs.panelOpen ? dom.side.querySelector('.rd-panel').offsetWidth : 0;
    const helps = panel && wayFor(dom.stage.clientWidth + panel, dom.stage.clientHeight);
    const smaller = api.getUiScale() > 1 ? ' atau kecilkan ukuran tampilan di Preferensi' : '';
    if (helps) showToast('Tempatnya tidak cukup untuk dua sisi. Tutup panel samping dulu (F4), atau perlebar jendelanya.', 'warning', { action: ['Tutup Panel', () => { R.togglePanel(false); requestAnimationFrame(retry); }] });
    else showToast(`Jendela ini terlalu sempit untuk dua sisi. Perlebar jendelanya${smaller}, lalu coba lagi.`, 'warning');
  }

  /** Letak penunjuk sepanjang arah pembagian, dan garis tengah batasnya di arah yang sama. */
  const across = (e) => (R.side.way === 'row' ? e.clientX : e.clientY);
  function middle() {
    const box = divider.getBoundingClientRect();
    return R.side.way === 'row' ? box.left + box.width / 2 : box.top + box.height / 2;
  }
  let held = null; // penunjuk yang sedang menggeser batasnya; jari kedua tidak ikut campur
  let tapped = -Infinity; // ketukan terakhir yang tidak menggeser
  divider.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || held !== null || !R.side?.shown) return;
    e.preventDefault();
    divider.focus({ preventScroll: true });
    if (e.pointerType === 'touch' && e.timeStamp - tapped < DOUBLE_MS) setRatio(0.5);
    held = e.pointerId;
    divider.setPointerCapture(held);
    divider.classList.add('held');
    const box = dom.stage.getBoundingClientRect();
    const [start, length] = R.side.way === 'row' ? [box.left, box.width] : [box.top, box.height];
    const from = across(e);
    const off = from - middle(); // ujung jari jarang tepat di garisnya, dan batasnya tidak boleh melompat ke sana
    let moved = false;
    const move = (ev) => {
      if (ev.pointerId !== held || !R.side?.shown) return;
      moved ||= Math.abs(across(ev) - from) > (e.pointerType === 'touch' ? 8 : 0);
      if (moved) setRatio((across(ev) - off - start) / length);
    };
    const up = (ev) => {
      if (ev.pointerId !== held) return;
      tapped = moved ? -Infinity : ev.timeStamp;
      held = null;
      for (const name of ENDS) divider.removeEventListener(name, up);
      divider.removeEventListener('pointermove', move);
      divider.classList.remove('held');
      if (divider.hasPointerCapture(ev.pointerId)) divider.releasePointerCapture(ev.pointerId);
    };
    divider.addEventListener('pointermove', move);
    for (const name of ENDS) divider.addEventListener(name, up);
  });
  divider.addEventListener('dblclick', () => setRatio(0.5));
  /** Batasnya terlalu tipis untuk ujung jari, jadi jari yang mendarat di dekatnya juga memegangnya. Aturan untuk touch.js. */
  R.gripAt = (x, y) => (R.side?.shown && Math.abs((R.side.way === 'row' ? x : y) - middle()) <= REACH ? { use: 'tool', node: divider } : null);
  divider.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const now = Number(dom.pane.style.flexGrow);
    const step = { ArrowLeft: -0.02, ArrowUp: -0.02, ArrowRight: 0.02, ArrowDown: 0.02 }[e.key];
    if (step) setRatio(now + step * (e.shiftKey ? 5 : 1));
    else if (e.key === 'Home') setRatio(0);
    else if (e.key === 'End') setRatio(1);
    else if (e.key === 'Enter') setRatio(0.5);
    else return;
    e.preventDefault();
    e.stopPropagation(); // tombol yang sama menggulir dokumen
  });

  // ---------------------------------------------------------------------------
  // Membuka, menukar, menutup
  // ---------------------------------------------------------------------------
  /** Cara dan tempat membaca di satu sisi, untuk dipakai sisi yang lain. */
  const lookOf = (look) => ({ view: pick(look.view, LOOK), at: look.view.position(), reading: pick(look, READING) });

  function wear(look, { view: how, at, reading }) {
    const { view } = look;
    const { active } = view;
    view.deactivate();
    Object.assign(view, how, { fits: null });
    if (view.pages.length) view.buildRows();
    view.restore(at);
    Object.assign(look, reading);
    if (active) view.activate();
  }

  /** Tautan, komentar, dan kolom di halaman; tautannya juga dipasang untuk papan ketik dan pembaca layar. */
  const readObjects = (peek, page) => R.objects(peek, page.index).then(() => R.access.draw(peek, page));

  /** Taruh sebuah tab di samping. Halamannya baru dipasang begitu dokumennya terbuka (showSide). */
  function seat(tab, { page = null, asked = false, reading = {} } = {}) {
    const peek = Object.create(tab);
    const view = new S.DocView({ render: (request) => R.call(tab, 'sessionRender', request), retry: (pageIndex) => R.retryPage(tab, pageIndex) });
    Object.assign(peek, { owner: tab, view, selection: null, find: null, trail: [], trailAt: -1 }, reading);
    view.peers = () => R.shownViews(view);
    view.root.hidden = true;
    dom.besideHost.append(view.root);
    view
      .on('mount', (page) => {
        R.access.mount(peek, page);
        R.drawMatches(peek, page);
        readObjects(peek, page);
      })
      .on('unmount', (page) => R.access.unmount(peek, page))
      .on('painted', (page) => {
        R.access.load(peek, page);
        R.text(peek, page.index).then(() => {
          const now = view.mounted.get(page.index);
          if (now) R.drawSelection(peek, now);
        });
      })
      .on('page', () => {
        syncHeads();
        R.access.tell(peek);
        R.rememberReading();
      })
      .on('zoom', syncHeads)
      .on('layout', syncHeads)
      .on('place', placeCard)
      .on('scroll', placeCard);
    R.bindPointer(peek);
    R.side = { tab, peek, page, asked, begun: false, shown: false, way: null };
  }

  /** Lepaskan sisi samping. `keep`: tabnya meneruskan dari tempat yang tadi dibaca di sini. */
  function unseat(keep) {
    const { side } = R;
    closeCard();
    tell('');
    if (keep && side.begun) wear(side.tab, lookOf(side.peek));
    R.side = null;
    side.peek.view.destroy();
    dom.besideHost.querySelector('.rd-card-wrap')?.remove();
  }

  /** Isi sisi samping sesuai keadaan dokumennya: halaman, permintaan password, atau alasan ia belum terbuka. */
  function showSide() {
    const { side } = R;
    const { tab, peek } = side;
    const open = tab.state === 'open' && side.shown;
    side.held ||= dom.besideHost.contains(document.activeElement); // yang memegang fokus di sini sebentar lagi disembunyikan
    dom.besideHost.querySelector('.rd-card-wrap')?.remove();
    if (!open) peek.view.deactivate();
    peek.view.root.hidden = !open;
    if (open) {
      if (!side.begun) {
        peek.view.setPages(tab.info.pages);
        wear(peek, { ...lookOf(tab), reading: {} });
        if (side.page !== null) peek.view.goTo(side.page);
        Object.assign(side, { begun: true, page: null });
      }
      peek.view.activate();
      if (side.held && document.activeElement === document.body) focusSide();
      side.held = false;
    } else if (side.shown && tab.state !== 'asleep') {
      // Satu dokumen di kedua sisi: cukup ditanyakan sekali, di sisi utama.
      const twice = tab === R.active && tab.state !== 'opening';
      const focus = side.asked && tab.state === 'locked';
      side.held ||= focus && !twice; // passwordnya akan diketik di sini
      dom.besideHost.append(twice ? el('div.rd-card-wrap', {}, el('div.rd-wait', {}, 'Menunggu dokumen ini terbuka lagi di sebelah.')) : R.stateCard(tab, { focus }));
    }
    syncHeads();
  }

  /** Dipanggil setelah isi salah satu sisi berganti. `swapped`: sisi utama juga berganti tempat membaca. */
  function settled(swapped = false) {
    arrange();
    R.renderTabs();
    R.renderNotices();
    R.emit('beside', swapped);
    R.rememberTabs();
  }

  const focusMain = () => (R.current()?.view.root || dom.host.querySelector('input, button'))?.focus({ preventScroll: true });
  const focusSide = () => (beside()?.view.root || dom.besideHost.querySelector('input, button'))?.focus({ preventScroll: true });

  /** `quiet`: dibuka kembali saat aplikasi mulai, jadi tidak ada yang ditanyakan atau diberitahukan. */
  R.openSide = async (tab, { page = null, quiet = false } = {}) => {
    if (!R.active || !R.tabs.includes(tab)) return false;
    R.organize(false);
    if (R.side?.tab === tab && R.side.shown) {
      if (page !== null) beside()?.view.goTo(page);
      focusSide();
      return true;
    }
    if (!quiet && !wayFor(dom.stage.clientWidth, dom.stage.clientHeight)) {
      tellNoRoom(() => R.openSide(tab, { page }));
      return false;
    }
    if (R.side) unseat(R.side.tab !== R.active);
    seat(tab, { page, asked: !quiet });
    settled();
    if (tab.state === 'asleep' || tab.loading) await R.loadTab(tab);
    return R.side?.tab === tab;
  };

  R.closeSide = () => {
    if (!R.side) return;
    const held = dom.beside.contains(document.activeElement);
    unseat(R.side.tab !== R.active);
    settled();
    if (held) focusMain();
  };

  async function closeMain() {
    await R.swapSides();
    R.closeSide();
  }

  /** Kedua sisi bertukar tempat: yang tadi hanya dibaca sekarang dikerjakan. Riwayat urungkan dan perubahan yang belum disimpan ada di tabnya masing-masing. */
  R.swapSides = async () => {
    const { side } = R;
    const main = R.active;
    if (!side || !main) return;
    await R.settle(main);
    if (R.side !== side || R.active !== main) return;
    if (side.tab !== main) {
      await R.activate(side.tab);
      return;
    }
    if (!beside()) return;
    const [here, there] = [lookOf(main), lookOf(side.peek)];
    closeCard();
    R.emit('leave', main); // kartu dan pilihan komentar milik tempat yang ditinggalkan
    wear(main, there);
    wear(side.peek, here);
    R.syncBar();
    settled(true);
    for (const what of ['page', 'found']) R.emit(what, main); // panel kiri mengikuti tempat yang baru
    focusMain();
  };

  // Tab yang tampil di samping dipilih sebagai tab utama, lewat jalan mana pun: keduanya bertukar.
  R.on('switch', (tab, before) => {
    if (R.side?.tab !== tab) return;
    unseat(true);
    if (before) seat(before, { reading: pick(before, READING) });
    settled(true);
  });
  R.on('closed', (tab) => {
    if (R.side?.tab !== tab) return;
    const held = dom.beside.contains(document.activeElement);
    unseat(false);
    settled();
    if (held) focusMain();
  });
  R.on('state', (tab) => R.side && R.side.tab === tab && showSide());

  R.toggleSplit = () => {
    if (document.querySelector('.present')) return;
    if (R.side) R.closeSide();
    else R.openSide(R.current());
  };
  /** Pilih tab lain untuk ditaruh di samping. */
  R.chooseSide = (anchor = dom.layoutButton) => {
    if (document.querySelector('.present')) return;
    const others = R.tabs.filter((tab) => tab !== R.active && tab !== R.side?.tab);
    if (!others.length) showToast(R.side ? 'Tidak ada tab lain lagi. Buka dokumennya dulu dengan Ctrl+O.' : 'Baru satu dokumen yang terbuka. Buka dokumen kedua dulu dengan Ctrl+O.', 'info');
    else if (others.length === 1) R.openSide(others[0]);
    else menu(anchor, [{ heading: 'Buka di samping' }, ...others.map((tab) => ({ label: tab.fileName, icon: 'file', title: tab.filePath, action: () => R.openSide(tab) }))]);
  };

  const splitItem = () => ({ label: 'Belah Dokumen Ini', icon: 'split', shortcut: 'Ctrl+\\', disabled: !R.current(), action: () => R.openSide(R.current()) });
  const closeItem = () => ({ label: 'Tutup Tampilan Samping', icon: 'close', shortcut: 'Ctrl+\\', action: R.closeSide });
  const workItem = () => ({ label: WORK, icon: 'edit', action: R.swapSides });
  /** Butir menu tata letak di sisi utama. */
  R.splitItems = (anchor) => [R.side ? closeItem() : splitItem(), { label: 'Buka Tab Lain di Samping', icon: 'two', disabled: R.tabs.length < 2, action: () => R.chooseSide(anchor) }];
  /** Butir menu klik kanan sebuah tab. */
  R.sideItems = (tab) => {
    if (R.side?.tab === tab) return tab === R.active ? [closeItem()] : [workItem(), closeItem()];
    return [tab === R.active ? splitItem() : { label: 'Buka di Samping', icon: 'split', disabled: !R.active, action: () => R.openSide(tab) }];
  };

  R.isBeside = (tab) => Boolean(R.isVisible() && R.side?.shown && R.side.tab === tab && tab !== R.active);
  /** Halaman yang sedang dibaca di samping, juga sebelum dokumennya terbuka. */
  R.sidePage = () => (R.side.begun ? R.side.peek.view.current : R.side.page ?? R.side.tab.view.current);
  R.sidePageInput = () => (R.looking()?.owner ? sideHead.input : null);
  /** Tampilan yang berbagi jatah gambar dengan `view`; yang utama lebih dulu. */
  R.shownViews = (view) => {
    const both = R.side?.shown ? [R.active?.view, R.side.peek.view] : [];
    return both.includes(view) ? both.filter((v) => v === view || v?.active) : [view];
  };

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'F6' || e.ctrlKey || e.altKey || e.metaKey) return;
    if (!R.side?.shown || !R.isVisible() || R.organizing || S.ui.isDialogOpen() || document.querySelector('.present')) return;
    e.preventDefault();
    if (dom.beside.contains(document.activeElement)) focusMain();
    else focusSide();
    R.access.tell(R.looking());
  });

  // ---------------------------------------------------------------------------
  // Mengikuti perubahan dokumen
  // ---------------------------------------------------------------------------
  /** Tempat baru halaman `page`. Yang dihapus digantikan halaman sesudahnya, atau sebelumnya bila ia yang terakhir. */
  function newPlace(places, page, count) {
    if (!places) return Math.min(page, count - 1);
    const at = places.indexOf(page);
    if (at >= 0) return at;
    const after = places.filter((old) => old > page);
    const near = after.length ? Math.min(...after) : Math.max(...places);
    return Math.max(0, places.indexOf(near));
  }

  function rearrange(peek, places) {
    const { view } = peek;
    const { pages } = peek.info;
    const here = view.position();
    const page = newPlace(places, here.page, pages.length);
    const kept = !places || places[page] === here.page;
    const same = page === here.page && pages.length === view.pages.length && pages.every((p, i) => p.width === view.pages[i].width && p.height === view.pages[i].height);
    R.clearSelection(peek);
    peek.trail = peek.trail.map((at) => ({ ...at, page: newPlace(places, at.page, pages.length) }));
    if (same) {
      view.pages = pages; // tanpa memasang ulang: halamannya tidak berkedip
      return;
    }
    const { active } = view;
    view.deactivate();
    view.setPages(pages);
    view.restore({ ...here, page, y: kept ? here.y : 0 });
    if (active) view.activate();
  }

  R.on('change', (tab, { affected, structure, places }) => {
    if (R.side?.tab !== tab || !R.side.begun) return;
    const { peek } = R.side;
    if (structure) rearrange(peek, places);
    peek.view.refresh(affected, tab.info.revision);
    for (const page of peek.view.mounted.values()) if (affected === 'all' || affected.includes(page.index)) readObjects(peek, page);
    if (structure) R.access.rearranged(peek);
    if (structure) closeCard();
    else refreshCard();
    syncHeads();
  });

  // Isi tab dipasang ulang: sesudah disimpan, dimuat ulang dari disk, atau dipulihkan sesudah mesinnya mati.
  R.on('document', (tab) => {
    if (R.side?.tab !== tab || !R.side.begun) return;
    const { peek } = R.side;
    const { view } = peek;
    view.minRevision = 0;
    if (view.pages.length === tab.info.pages.length) view.pages = tab.info.pages;
    else rearrange(peek, null);
    view.refresh('all', 0);
    view.relayout();
    R.access.renumber(peek);
    for (const page of view.mounted.values()) readObjects(peek, page);
    closeCard();
    syncHeads();
  });

  // ---------------------------------------------------------------------------
  // Membaca di samping: pilih teks, tautan, komentar, dan isi formulir
  // ---------------------------------------------------------------------------
  R.tellReadOnly = (why = 'Sisi ini hanya untuk dibaca. Untuk mengubah dokumennya') => {
    const { side } = R;
    // Pesannya bisa masih tampil sesudah sisinya ditutup atau diganti dokumen lain.
    showToast(`${why}, tekan "${WORK}" dulu.`, 'info', { action: [WORK, () => R.side === side && R.swapSides()] });
  };

  const contains = (r, at) => at.x >= r.xNorm && at.x <= r.xNorm + r.wNorm && at.y >= r.yNorm && at.y <= r.yNorm + r.hNorm;
  /** Nama dan isi kolom formulir; di kolom yang sempit, isinya sering tidak terbaca utuh di halaman. */
  function fieldText(peek, at) {
    const w = R.objectsNow(peek, at.page)?.widgets.find((x) => !x.hidden && contains(x, at));
    if (!w || w.type === 'button') return '';
    const name = w.tooltip || w.name;
    if (w.password) return name;
    if (w.type === 'signature') return `${name}: ${w.value ? 'sudah' : 'belum'} ditandatangani`;
    if (w.type === 'checkbox' || w.type === 'radio') return `${name}: ${w.checked ?? !['', 'Off', 'off', null, undefined, false].includes(w.value) ? 'dipilih' : 'tidak dipilih'}`;
    return `${name}: ${[].concat(w.value ?? []).join(', ') || 'kosong'}`;
  }

  // Memilih teks sama dengan di sisi utama; yang lain diganti supaya tidak ada yang bisa mengubah dokumen.
  R.sideTool = Object.assign(Object.create(R.tools.select), {
    down(peek, at, e) {
      closeCard();
      // Jari baru sampai ke sini sesudah mengetuk atau menekan lama (`detail`), jadi ia tidak sedang menggambar: yang bisa dibaca
      // di bawahnya tetap dibuka, juga selama alat gambar dipilih.
      const reads = e.pointerType === 'touch' && (e.detail > 1 || R.linkAt(peek, at) || (at?.inside && (R.annot.hit(peek, at) || fieldText(peek, at))));
      if (R.tool === 'select' || R.tool === 'hand' || reads) R.tools.select.down(peek, at, e, true);
      else R.tellReadOnly();
    },
    click(peek, at) {
      const ann = at?.inside ? R.annot.hit(peek, at) : null;
      const link = ann ? null : R.linkAt(peek, at);
      tell(ann || link || !at?.inside ? '' : fieldText(peek, at)); // jari tidak pernah hanya lewat di atasnya
      if (ann) openCard(peek, ann);
      else if (link) R.follow(peek, link);
    },
    double() {},
    hover(peek, at) {
      const { root } = peek.view;
      const grab = R.space || R.tool === 'hand';
      const ann = at?.inside ? R.annot.hit(peek, at) : null;
      const link = ann ? null : R.linkAt(peek, at);
      tell(link ? R.linkHint(peek, link) : at?.inside && !ann ? fieldText(peek, at) : '');
      const caret = grab || ann || link || !at?.inside ? null : R.caretAt(peek, at);
      root.style.cursor = grab ? 'grab' : ann || link ? 'pointer' : caret && caret.distance < 3 ? 'text' : '';
    },
    /** Hanya Escape yang punya arti di sini. Tombol lain, seperti Delete, tidak boleh sampai ke komentar di sebelah. */
    key(peek, e) {
      if (e.key !== 'Escape') return false;
      if (card) closeCard();
      else R.clearSelection(peek);
      return true;
    },
  });

  R.sideMenu = (peek, at, e) => {
    const ann = at?.inside ? R.annot.hit(peek, at) : null;
    const link = R.linkAt(peek, at);
    menu({ x: e.clientX, y: e.clientY }, [
      ann && { label: 'Lihat Komentar', icon: 'comment', action: () => openCard(peek, ann) },
      ann?.type === 'attachment' && { label: 'Simpan Lampiran', icon: 'download', action: () => R.saveAttachment(peek, ann) },
      link && { label: link.kind === 'page' ? R.linkHint(peek, link) : 'Buka Tautan', icon: 'link', action: () => R.follow(peek, link) },
      link && link.kind !== 'page' && { label: 'Salin Alamat Tautan', icon: 'copy', action: () => api.copyText(link.uri) },
      peek.selection && { label: 'Salin', icon: 'copy', shortcut: 'Ctrl+C', action: () => R.copySelection(peek) },
      peek.selection && { label: 'Salin sebagai Tabel', icon: 'grid', action: () => R.copySelection(peek, true) },
      !peek.selection && { label: 'Pilih Semua', shortcut: 'Ctrl+A', action: () => R.selectAll(peek) },
      '-',
      { label: 'Muat Lebar', icon: 'fitWidth', action: () => R.setZoomMode('width', peek) },
      { label: 'Muat Satu Halaman', icon: 'fitPage', action: () => R.setZoomMode('page', peek) },
      { label: 'Putar Tampilan', icon: 'rotateCw', action: () => R.rotateView(90, peek) },
      '-',
      workItem(),
      closeItem(),
    ]);
  };

  // Kartu komentar tanpa apa pun yang bisa diubah
  let card = null; // { node, tab, ann }
  function closeCard() {
    if (!card) return;
    const held = card.node.contains(document.activeElement);
    card.node.remove();
    card = null;
    if (held) focusSide();
  }
  function placeCard() {
    if (!card || !R.side?.shown) return;
    card.node.style.maxWidth = `${dom.besideHost.clientWidth - 12}px`;
    R.annot.placeCard(card);
  }
  function openCard(peek, ann) {
    closeCard();
    const head = (from, ...rest) => el('div.ann-card-head', {}, el('strong', {}, from.author || 'Tanpa nama'), el('span', {}, formatDate(from.modifiedAt || from.createdAt)), rest);
    const status = ann.status && ann.status !== 'none' ? R.annotStatus.find(([value]) => value === ann.status)?.[1] : '';
    const node = el(
      'div.ann-card',
      { role: 'dialog', 'aria-label': 'Komentar, hanya dibaca' },
      head(ann, iconButton('close', 'Tutup', closeCard)),
      ann.contents ? el('p.ann-said', {}, ann.contents) : el('p.ann-said.none', {}, `${R.annotLabel(ann.type)} tanpa tulisan.`),
      status ? el('p.ann-status', {}, `Status: ${status}`) : null,
      (ann.replies || []).map((r) => el('div.ann-reply', {}, head(r), el('p', {}, r.contents)))
    );
    dom.beside.append(node);
    card = { node, tab: peek, ann };
    placeCard();
  }
  async function refreshCard() {
    const mine = card;
    if (!mine) return;
    const { annotations } = await R.objects(mine.tab, mine.ann.pageIndex);
    if (card !== mine) return;
    const fresh = annotations.find((a) => a.id === mine.ann.id);
    if (fresh) openCard(mine.tab, fresh);
    else closeCard();
  }
})();

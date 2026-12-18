// ============================================================================
// Mengisi formulir langsung di halaman.
// Halaman tetap digambar mesin PDF; kontrol HTML tembus pandang diletakkan tepat di atas
// setiap kolom dan baru menutupi gambar saat sedang diisi.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const { showToast } = S;
  const { el, icon } = S.ui;

  const OFF = new Set(['', 'Off', 'off', null, undefined, false]);

  /** Simpan nilai sebuah kolom ke dokumen; kolom senama ikut berubah di mesin. */
  async function commit(tab, page, w, value) {
    const res = await R.change(tab, 'sessionSetField', { pageIndex: page.index, widgetIndex: w.widgetIndex, value });
    if (!res.ok) R.loadObjects(tab, page.index).then((data) => draw(tab, page, data));
    return res.ok;
  }

  const ARROWS = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  /** Tombol panah berpindah di antara pilihan sekelompok, seperti tombol radio di Windows. */
  function stepRadio(e, page, w) {
    const by = ARROWS[e.key];
    if (!by || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    const group = [...page.widgets.querySelectorAll('[role="radio"]:enabled')].filter((n) => n.dataset.group === w.name);
    const next = group[(group.indexOf(e.currentTarget) + by + group.length) % group.length];
    next.focus();
    next.click();
  }

  function control(tab, page, w) {
    const locked = w.readOnly || !tab.info.permissions.form;
    const common = { title: w.tooltip || w.name, 'aria-label': w.tooltip || w.name, disabled: locked };
    if (w.type === 'checkbox' || w.type === 'radio') {
      const on = w.checked ?? !OFF.has(w.value);
      const node = el('button.wg-check', { type: 'button', role: w.type, 'aria-checked': String(on), ...common });
      node.addEventListener('click', () => {
        if (w.type === 'radio' && on) return;
        commit(tab, page, w, !on);
      });
      if (w.type === 'radio') {
        node.dataset.group = w.name;
        node.addEventListener('keydown', (e) => stepRadio(e, page, w));
      }
      return node;
    }
    if (w.type === 'combobox' || w.type === 'listbox' || w.type === 'dropdown') {
      const options = (w.options || []).map((o) => (typeof o === 'string' ? { value: o, label: o } : o));
      if (w.type !== 'listbox' && w.editable) {
        const id = `wg-${tab.id}-${page.index}-${w.widgetIndex}`;
        return el('span.wg-combo', {}, textInput(tab, page, w, common, { list: id }), el('datalist', { id }, options.map((o) => el('option', { value: o.label }))));
      }
      const node = el(`select.wg-text${w.type === 'listbox' ? '.wg-list' : ''}`, { ...common, multiple: Boolean(w.multiSelect), size: w.type === 'listbox' ? Math.max(2, options.length) : 1 });
      const chosen = new Set([].concat(w.value ?? []));
      if (w.type !== 'listbox' && !options.some((o) => chosen.has(o.value) || chosen.has(o.label))) node.append(el('option', { value: '', selected: true }, ''));
      for (const o of options) node.append(el('option', { value: o.value, selected: chosen.has(o.value) || chosen.has(o.label) }, o.label));
      node.addEventListener('change', () => commit(tab, page, w, w.multiSelect ? [...node.selectedOptions].map((o) => o.value) : node.value));
      return node;
    }
    if (w.type === 'signature') {
      if (w.value) return el('button.wg-signed', { type: 'button', ...common, disabled: false, title: 'Sudah ditandatangani. Klik untuk memeriksa.', onclick: () => R.openPanel('signatures') });
      return el('button.wg-sign', { type: 'button', ...common, title: locked ? 'Kolom tanda tangan' : 'Tanda tangani di sini', onclick: () => S.openTool('digisign', { field: w.name, pageIndex: page.index, rect: w }) }, icon('sign', 14), el('span', {}, 'Tanda tangani'));
    }
    if (w.type === 'button') {
      return el('button.wg-button', { type: 'button', ...common, onclick: () => pushButton(tab, w) });
    }
    return textInput(tab, page, w, common);
  }

  function textInput(tab, page, w, common, extra = {}) {
    const multiline = Boolean(w.multiline);
    const node = el(`${multiline ? 'textarea' : 'input'}.wg-text`, {
      ...(multiline ? {} : { type: w.password ? 'password' : 'text' }),
      ...common,
      ...extra,
      value: w.value ?? '',
      maxLength: w.maxLength > 0 ? w.maxLength : undefined,
      spellcheck: false,
      autocomplete: 'off',
    });
    if (w.align) node.style.textAlign = ['left', 'center', 'right'][w.align] || w.align;
    let saved = node.value;
    const save = async () => {
      if (node.value === saved) return;
      const before = saved;
      saved = node.value;
      if (!(await commit(tab, page, w, node.value))) saved = before;
    };
    node.addEventListener('blur', save);
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !multiline) {
        e.preventDefault();
        node.blur();
      } else if (e.key === 'Escape') {
        node.value = saved;
        node.blur();
        e.stopPropagation();
      }
    });
    return node;
  }

  async function pushButton(tab, w) {
    const action = w.action || {};
    const { current } = tab.view;
    const target = { page: action.pageIndex, nextPage: current + 1, prevPage: current - 1, firstPage: 0, lastPage: tab.info.pageCount - 1 }[action.type];
    if (action.type === 'reset') {
      const res = await R.change(tab, 'sessionResetForm', { fieldNames: action.fields, exclude: action.exclude });
      if (res.ok) showToast('Formulir dikosongkan. Ctrl+Z untuk mengembalikan.', 'info');
    } else if (Number.isInteger(target)) tab.view.goTo(Math.min(Math.max(target, 0), tab.info.pageCount - 1));
    else if (action.type === 'url' && action.uri) {
      const res = await window.pdfApi.openLink(action.uri);
      if (!res.ok && !res.cancelled) showToast(res.error, 'error');
    } else if (action.type === 'print') R.print();
    else showToast('Tombol ini menjalankan skrip di dokumen. Demi keamanan, skrip tidak dijalankan.', 'info');
  }

  const controlsOf = (page) => [...(page?.widgets?.querySelectorAll('input, textarea, select, button') || [])].filter((n) => !n.disabled);

  /** Tab di kolom terakhir sebuah halaman berlanjut ke halaman berikutnya yang punya kolom, seperti satu formulir utuh. */
  async function tabOnward(e, tab, page) {
    if (e.key !== 'Tab' || e.ctrlKey || e.altKey) return;
    const back = e.shiftKey;
    const list = controlsOf(page);
    if (list[list.indexOf(e.target) + (back ? -1 : 1)]) return;
    const ahead = back ? tab.info.fieldPages.filter((i) => i < page.index).reverse() : tab.info.fieldPages.filter((i) => i > page.index);
    if (!ahead.length) return;
    e.preventDefault();
    const next = await showControls(tab, ahead[0]);
    const node = back ? next.at(-1) : next[0];
    if (!node) return;
    node.focus();
    if (node.matches('input')) node.select();
  }
  /** Tampilkan halaman itu dan tunggu sampai kolomnya siap dipakai. */
  async function showControls(tab, i) {
    R.jump(tab, i);
    const ready = () => controlsOf(tab.view.mounted.get(i));
    for (let n = 0; n < 40 && !ready().length; n++) await new Promise((done) => setTimeout(done, 50));
    return ready();
  }

  function draw(tab, page, data) {
    const focused = page.widgets?.contains(document.activeElement) ? document.activeElement.closest('.wg')?.dataset.w : null;
    page.widgets?.remove();
    page.widgets = null;
    if (!data?.widgets?.length) return;
    page.widgets = el(
      `div.dv-widgets${R.prefs.highlightFields ? '.lit' : ''}`,
      { onkeydown: (e) => tabOnward(e, tab, page) },
      // Urutan elemen di sini adalah urutan tombol Tab.
      [...data.widgets]
        .sort((a, b) => a.tabIndex - b.tabIndex)
        .filter((w) => !w.hidden)
        .map((w) =>
          el(
            `div.wg.keep${w.required ? '.required' : ''}${w.type === 'signature' ? (w.value ? '.signed' : '.sign') : ''}`,
            {
              dataset: { w: w.widgetIndex },
              style: { left: `${w.xNorm * 100}%`, top: `${w.yNorm * 100}%`, width: `${w.wNorm * 100}%`, height: `${w.hNorm * 100}%`, '--size': w.fontSize || 0 },
            },
            control(tab, page, w)
          )
        )
    );
    for (const node of page.widgets.children) {
      const w = data.widgets.find((x) => String(x.widgetIndex) === node.dataset.w);
      node.style.setProperty('--size', w.fontSize > 0 ? w.fontSize : Math.min(12, Math.max(6, w.hNorm * tab.info.pages[page.index].height * 0.62)));
    }
    page.overlay.append(page.widgets);
    if (focused !== null) page.widgets.querySelector(`[data-w="${focused}"] :is(input, textarea, select, button)`)?.focus({ preventScroll: true });
  }

  R.on('objects', (tab, page, data) => draw(tab, page, data));

  /** Isian yang masih terbuka ditulis dulu sebelum simpan, cetak, urungkan, atau tutup. */
  const previous = R.commitPending;
  R.commitPending = async (tab) => {
    const node = document.activeElement;
    if (node?.closest('.dv-widgets')) node.blur();
    await previous?.(tab);
  };

  function syncHighlight() {
    document.querySelectorAll('.dv-widgets').forEach((n) => n.classList.toggle('lit', R.prefs.highlightFields));
    R.renderNotices();
  }
  R.on('prefs', syncHighlight);

  /** Lompat ke kolom tanda tangan kosong; ditekan lagi, lanjut ke yang berikutnya. */
  async function showUnsigned(tab) {
    const fields = tab.info.unsignedFields;
    tab.unsignedAt = ((tab.unsignedAt ?? -1) + 1) % fields.length;
    const { pageIndex, name } = fields[tab.unsignedAt];
    const { widgets } = await R.loadObjects(tab, pageIndex);
    const w = widgets.find((x) => x.type === 'signature' && x.name === name);
    R.jump(tab, pageIndex, w ? { x: w.xNorm + w.wNorm / 2, y: w.yNorm + w.hNorm / 2, center: true } : {});
    const find = () => tab.view.mounted.get(pageIndex)?.widgets?.querySelector(`[data-w="${w?.widgetIndex}"] .wg-sign`);
    for (let i = 0; i < 20 && w && !find(); i++) await new Promise((done) => setTimeout(done, 50));
    find()?.focus({ preventScroll: true });
  }

  R.noticeItems.push((tab) => {
    const count = tab.info.unsignedFields?.length;
    if (!count) return null;
    const page = tab.info.pages[tab.info.unsignedFields[0].pageIndex];
    return {
      id: 'unsigned',
      icon: 'sign',
      text: count === 1 ? `Ada kolom tanda tangan yang masih kosong di halaman ${page.label}.` : `Ada ${count} kolom tanda tangan yang masih kosong.`,
      actions: [[count === 1 ? 'Ke Kolom' : 'Ke Kolom Berikutnya', () => showUnsigned(tab)]],
    };
  });

  R.noticeItems.push((tab) =>
    tab.info.hasForm
      ? {
          id: 'form',
          icon: 'form',
          text: tab.info.permissions.form ? 'Dokumen ini berisi formulir yang bisa diisi langsung di halaman.' : 'Dokumen ini berisi formulir, tetapi pembuatnya melarang pengisian.',
          actions: [
            [R.prefs.highlightFields ? 'Sembunyikan Sorotan Kolom' : 'Sorot Kolom', () => {
              R.setPref({ highlightFields: !R.prefs.highlightFields });
              syncHighlight();
            }],
            ['Alat Formulir', () => S.openTool('forms')],
          ],
        }
      : null
  );
})();

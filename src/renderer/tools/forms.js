// Formulir: merancang kolom langsung di halaman, menukar datanya, dan mengisi banyak formulir dari satu tabel.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { kit, showToast } = S;
  const { el, icon, iconButton, menu, dialog, prompt, announce, debounce, clamp, parseRange } = S.ui;

  const MM = 25.4 / 72;
  const NUMBER = { type: 'number', decimals: 0, separatorStyle: 2, negative: 'minus', currency: '', currencyPosition: 'before' };
  const FORMATS = { none: null, number: NUMBER, percent: { type: 'percent', decimals: 0, separatorStyle: 2 }, date: { type: 'date', pattern: 'dd/mm/yyyy' }, time: { type: 'time', pattern: 'HH:MM' } };
  const PLAIN = {
    ...{ tooltip: '', required: false, readOnly: false, visibility: 'visible', locked: false, value: '', checked: false, exportValue: '', optionItems: [], format: null, calculation: null },
    ...{ multiline: false, password: false, comb: false, maxLength: 0, editable: false, multiSelect: false, sort: false, allowNone: false, caption: '', action: null },
    ...{ fontFamily: 'Helvetica', bold: false, italic: false, fontSize: 11, align: 0, textColor: '#000000', borderColor: '#64748b', backgroundColor: null, borderWidth: 1, borderStyle: 'solid' },
  };
  const TWO_OPTIONS = [{ label: 'Pilihan 1', value: 'Pilihan 1' }, { label: 'Pilihan 2', value: 'Pilihan 2' }];

  // Yang bisa ditaruh di halaman: [kunci, ikon, nama, nama kolom, ukuran awal (titik), sifat awal]
  const TOOLS = [
    ['text', 'text', 'Teks', 'Kolom', [167, 22], { type: 'text' }],
    ['area', 'paragraph', 'Paragraf', 'Kolom', [240, 72], { type: 'text', multiline: true }],
    ['number', 'number', 'Angka', 'Angka', [120, 22], { type: 'text', align: 2, format: NUMBER }],
    ['date', 'calendar', 'Tanggal', 'Tanggal', [110, 22], { type: 'text', format: FORMATS.date }],
    ['checkbox', 'checkbox', 'Centang', 'Centang', [14, 14], { type: 'checkbox', checkStyle: 'check', exportValue: 'Ya' }],
    ['radio', 'radio', 'Pilihan', 'Pilihan', [14, 14], { type: 'radio', checkStyle: 'circle', exportValue: 'Pilihan1' }],
    ['dropdown', 'dropdown', 'Dropdown', 'Dropdown', [167, 22], { type: 'dropdown', optionItems: TWO_OPTIONS }],
    ['listbox', 'list', 'Daftar', 'Daftar', [167, 72], { type: 'listbox', optionItems: TWO_OPTIONS }],
    ['button', 'button', 'Tombol', 'Tombol', [108, 26], { type: 'button', caption: 'Tombol', backgroundColor: '#e2e8f0', fontSize: 0 }],
    ['signature', 'sign', 'Ttd', 'TandaTangan', [180, 56], { type: 'signature' }],
  ];

  const isToggle = (b) => b.type === 'checkbox' || b.type === 'radio';
  const isText = (b) => b.type === 'text';
  const isList = (b) => b.type === 'dropdown' || b.type === 'listbox';
  const isFillable = (b) => isToggle(b) || isText(b) || isList(b);
  const hasWords = (b) => !isToggle(b) && b.type !== 'signature';
  const fixed = (b) => Boolean(b.signed || b.locked);

  const toolOf = (b) => {
    const key = !isText(b) ? b.type : b.multiline ? 'area' : ['number', 'date'].includes(b.format?.type) ? b.format.type : 'text';
    return TOOLS.find(([k]) => k === key);
  };
  const NAMES = { text: 'Kolom teks', area: 'Kolom paragraf', number: 'Kolom angka', date: 'Kolom tanggal', checkbox: 'Kotak centang', radio: 'Tombol pilihan', dropdown: 'Dropdown', listbox: 'Daftar pilihan', button: 'Tombol', signature: 'Kolom tanda tangan' };

  const same = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');
  /** Nama yang belum dipakai: "Kolom3" → "Kolom4", "Alamat" → "Alamat_2". */
  function freeName(name, taken) {
    const used = new Set(taken.map((n) => String(n).toLowerCase()));
    if (!used.has(name.toLowerCase())) return name;
    const [, stem, digits] = /^(.*?)(\d*)$/.exec(name);
    const base = digits ? stem : `${name}_`;
    let n = digits ? Number(digits) + 1 : 2;
    while (used.has(`${base}${n}`.toLowerCase())) n++;
    return `${base}${n}`;
  }

  // ---------------------------------------------------------------------------
  // Data kolom: yang ada di file dibandingkan dengan yang ada di layar
  // ---------------------------------------------------------------------------
  const LOOK = ['borderColor', 'backgroundColor', 'borderWidth', 'borderStyle', 'rotation', 'visibility', 'locked'];
  const WORDS = ['fontFamily', 'bold', 'italic', 'fontSize', 'align', 'textColor'];
  const SHARED = ['name', 'tooltip', 'required', 'readOnly'];
  const KEYS = {
    text: [...SHARED, ...LOOK, ...WORDS, 'multiline', 'password', 'maxLength', 'comb', 'format', 'calculation', 'value'],
    checkbox: [...SHARED, ...LOOK, 'textColor', 'checkStyle', 'exportValue', 'checked'],
    radio: [...SHARED, ...LOOK, 'textColor', 'checkStyle', 'exportValue', 'checked', 'allowNone'],
    dropdown: [...SHARED, ...LOOK, ...WORDS, 'optionItems', 'editable', 'sort', 'format', 'value'],
    listbox: [...SHARED, ...LOOK, ...WORDS, 'optionItems', 'multiSelect', 'sort', 'value'],
    button: [...SHARED, ...LOOK, ...WORDS, 'caption', 'action'],
    signature: [...SHARED, ...LOOK],
  };
  const PLACE = ['pageIndex', 'xNorm', 'yNorm', 'wNorm', 'hNorm'];
  const pick = (b, keys) => Object.fromEntries(keys.filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));
  /** Isi awal sekaligus menjadi nilai yang kembali saat formulir dikosongkan. */
  const withDefault = (b, props) => ('value' in props && b.format?.type !== 'custom' ? { ...props, defaultValue: b.value } : 'checked' in props ? { ...props, defaultValue: b.checked ? b.exportValue : '' } : props);

  function changes(t) {
    const { boxes } = t.boxes;
    const kept = new Set(boxes.map((b) => b.uid).filter(Boolean));
    const deletions = [...t.base.keys()].filter((uid) => !kept.has(uid)).map((uid) => ({ uid }));
    const edits = [];
    const newFields = [];
    const groups = new Map();
    for (const b of boxes) {
      const before = b.uid && t.base.get(b.uid);
      if (before) {
        const changed = KEYS[b.type].filter((k) => !same(b[k], before[k]));
        const moved = PLACE.some((k) => b[k] !== before[k]);
        if (changed.length || moved) edits.push({ uid: b.uid, ...withDefault(b, pick(b, changed)), ...(moved ? pick(b, PLACE) : {}) });
      } else if (isToggle(b)) {
        // Semua kotak dalam satu kelompok pilihan dikirim sebagai satu kolom.
        const key = `${b.type} ${b.name.trim()}`;
        let group = groups.get(key);
        if (!group) {
          group = { type: b.type, ...pick(b, [...SHARED, 'allowNone']), defaultValue: '', items: [] };
          groups.set(key, group);
          newFields.push(group);
        }
        group.items.push(pick(b, [...PLACE, ...LOOK, 'textColor', 'checkStyle', 'exportValue', 'checked']));
        if (b.checked) group.defaultValue = b.exportValue;
      } else newFields.push({ type: b.type, ...withDefault(b, pick(b, KEYS[b.type])), ...pick(b, PLACE) });
    }
    return { newFields, edits, deletions };
  }

  // ---------------------------------------------------------------------------
  // Draf untuk pemulihan
  //
  // Nomor kolom (uid) hanya urutannya di halaman. Karena itu ciri kolomnya ikut dicatat, dan yang dicatat hanya bedanya dari
  // isi file: kolom yang cirinya tidak lagi sama dibiarkan, dan kolom yang belum ada waktu itu tidak dianggap dihapus.
  // ---------------------------------------------------------------------------
  const markOf = (f) => ({ type: f.type, name: f.name, page: f.pageIndex, at: [f.xNorm, f.yNorm, f.wNorm, f.hNorm].map((v) => Math.round(v * 1e4)), exportValue: f.exportValue || '' });

  function draftOf(t) {
    const { base, boxes: { boxes } } = t;
    const order = t.design?.order.value || '';
    const added = boxes.filter((b) => !base.has(b.uid)).map(({ id, ...b }) => b);
    const deleted = changes(t).deletions.map(({ uid }) => ({ uid, mark: markOf(base.get(uid)) }));
    const edits = [];
    for (const b of boxes) {
      const before = base.get(b.uid);
      const keys = before ? [...KEYS[b.type], ...PLACE].filter((k) => !same(b[k], before[k])) : [];
      if (keys.length) edits.push({ uid: b.uid, mark: markOf(before), patch: pick(b, keys) });
    }
    return order || added.length || deleted.length || edits.length ? { order, added, edits, deleted } : null;
  }

  function restoreDraft(t, { order, added, edits, deleted }) {
    t.setMode('design');
    const twinOf = ({ uid, mark }) => {
      const twins = [...t.base.values()].filter((f) => same(markOf(f), mark));
      return (twins.find((f) => f.uid === uid) || (twins.length === 1 ? twins[0] : null))?.uid;
    };
    const { fits, lost } = S.drafts.sift(t, added, (b) => `kolom baru "${b.name}"`);
    const patches = new Map();
    const gone = new Set();
    for (const [list, what, use] of [[edits, 'perubahan', (uid, { patch }) => patches.set(uid, patch)], [deleted, 'penghapusan', (uid) => gone.add(uid)]]) {
      for (const item of list) {
        const uid = twinOf(item);
        if (uid) use(uid, item);
        else lost.push(`Halaman ${item.mark.page + 1}: ${what} kolom "${item.mark.name}"`);
      }
    }
    if (order) {
      t.design.order.value = order;
      t.setDirty(true);
    }
    if (fits.length || patches.size || gone.size) t.boxes.restore([...t.boxes.boxes.filter((b) => !gone.has(b.uid)).map((b) => ({ ...b, ...patches.get(b.uid) })), ...fits]);
    return lost;
  }

  async function readFields(t) {
    const { doc } = t;
    const res = await t.job('inspectFormFields', t.source);
    if (t.doc !== doc) return;
    if (!res.ok) showToast(res.error, 'error');
    const fields = (res.fields || []).filter((f) => KEYS[f.type] && f.wNorm > 0.001 && f.hNorm > 0.0005);
    t.fields = fields;
    t.base = new Map(fields.map((f) => [f.uid, f]));
    t.boxes.set(fields.map((f) => ({ ...f, value: f.value ?? '', removable: !f.signed })));
    t.order = [...new Set((res.tabOrder || []).map((o) => o.mode))];
    t.design.order.value = '';
    for (const w of res.warnings || []) showToast(w, 'warning');
    t.setDirty(false);
    showData(t);
    t.sync();
  }

  // ---------------------------------------------------------------------------
  // Menaruh kolom
  // ---------------------------------------------------------------------------
  function make(t, area, [key, , , base, , props] = t.tool) {
    const others = t.boxes.boxes;
    const box = { ...PLAIN, ...props, ...area };
    if (key === 'radio') {
      // Klik beruntun dengan alat yang sama membentuk satu kelompok pilihan.
      t.group ||= freeName(`${base}1`, others.map((b) => b.name));
      box.name = t.group;
      box.exportValue = freeName('Pilihan1', others.filter((b) => b.name === box.name).map((b) => b.exportValue));
    } else box.name = freeName(`${base}1`, others.map((b) => b.name));
    return box;
  }

  /** Letak untuk satu klik: kolom mulai di titik yang diklik; kotak kecil berpusat di sana. */
  function areaAt(t, { page, x, y }) {
    const { width, height } = t.viewer.pages[page];
    const [w, h] = t.tool[4];
    const [wNorm, hNorm] = [Math.min(0.9, w / width), Math.min(0.9, h / height)];
    const left = w < 30 ? x - wNorm / 2 : x;
    const area = { pageIndex: page, xNorm: clamp(left, 0, 1 - wNorm), yNorm: clamp(y - hNorm / 2, 0, 1 - hNorm), wNorm, hNorm };
    const { dx, dy } = t.boxes.snap(area);
    return { ...area, xNorm: clamp(area.xNorm + dx, 0, 1 - wNorm), yNorm: clamp(area.yNorm + dy, 0, 1 - hNorm) };
  }

  function arm(t, tool) {
    t.tool = tool;
    t.group = null;
    t.boxes.draw(tool ? (area) => make(t, area) : null);
    t.ghost.remove();
    t.boxes.guides(null);
    for (const b of t.design.palette.children) {
      b.classList.toggle('on', b.dataset.key === tool?.[0]);
      b.setAttribute('aria-pressed', String(b.dataset.key === tool?.[0]));
    }
    t.sync();
  }

  function place(t, at) {
    t.ghost.remove();
    t.boxes.add(make(t, areaAt(t, at)));
    t.boxes.guides(null);
    t.viewer.root.focus({ preventScroll: true });
  }

  function follow(t, e) {
    if (!t.tool || t.boxes.drag) return;
    const at = t.viewer.locate(e.clientX, e.clientY);
    const page = at?.inside && !e.target.closest('.bx') && t.viewer.mounted.get(at.page);
    if (!page) {
      t.ghost.remove();
      t.boxes.guides(null);
      return;
    }
    if (t.ghost.parentElement !== page.overlay) page.overlay.append(t.ghost);
    t.boxes.place(areaAt(t, at), t.ghost);
  }

  /** Mouse: pilih jenis lalu klik di halaman. Enter di papan ketik: langsung ditaruh di tengah layar. */
  const choose = (t, tool) => (e) => {
    if (t.state !== 'ready' || t.previewing) return;
    if (e.detail === 0) {
      const r = t.viewer.root.getBoundingClientRect();
      const at = t.viewer.locate(r.left + r.width / 2, r.top + r.height / 2);
      if (t.tool !== tool) arm(t, tool);
      if (at) place(t, { page: at.page, x: clamp(at.x, 0, 1), y: clamp(at.y, 0, 1) });
    } else arm(t, t.tool === tool ? null : tool);
  };

  // ---------------------------------------------------------------------------
  // Deteksi otomatis
  // ---------------------------------------------------------------------------
  async function detect(t, pageRange) {
    const work = async () => {
      const res = await t.job('detectFormFields', { ...t.source, pageRange });
      if (!res.ok) return res;
      const here = t.boxes.boxes;
      const covered = (s) => here.some((b) => b.pageIndex === s.pageIndex && s.xNorm + s.wNorm / 2 > b.xNorm && s.xNorm + s.wNorm / 2 < b.xNorm + b.wNorm && s.yNorm + s.hNorm / 2 > b.yNorm && s.yNorm + s.hNorm / 2 < b.yNorm + b.hNorm);
      const taken = here.map((b) => b.name);
      const made = [];
      for (const { items, kind, source, ...spec } of res.suggestions) {
        const [, , , , , props] = TOOLS.find(([key]) => key === (kind === 'multiline' ? 'area' : kind)) || TOOLS[0];
        const free = (items || [spec]).filter((s) => !covered(s));
        if (!free.length) continue;
        const name = freeName(spec.name, taken);
        taken.push(name);
        for (const s of free) made.push({ ...PLAIN, ...props, ...spec, ...pick(s, [...PLACE, 'exportValue']), name, borderColor: null });
      }
      if (!made.length) return { ok: true, title: 'Tidak ada tempat isian baru yang ditemukan', detail: 'Yang dicari: garis kosong, titik-titik, kotak, dan sel tabel yang belum diisi.', warnings: res.warnings };
      arm(t, null);
      t.boxes.add(made, { select: false });
      t.viewer.reveal(made[0].pageIndex, made[0]);
      const pages = new Set(made.map((b) => b.pageIndex)).size;
      return { ok: true, title: `${made.length} kolom ditemukan${pages > 1 ? ` di ${pages} halaman` : ''}`, detail: 'Periksa letak dan namanya sebelum disimpan.', warnings: res.warnings };
    };
    await t.work(work, { describe: (res) => res.detail, keepDirty: true });
  }

  // ---------------------------------------------------------------------------
  // Gambar kolom di layar
  // ---------------------------------------------------------------------------
  const CSS_FONT = { Helvetica: 'Arial', 'Times Roman': 'Times New Roman', Courier: 'Courier New' };
  const MARK = { check: '✓', cross: '✕', circle: '●', square: '■', diamond: '◆', star: '★' };
  const BORDER = { solid: 'solid', dashed: 'dashed', beveled: 'outset', inset: 'inset', underline: 'solid' };
  function draw(t, b, node) {
    const { width, height } = t.viewer.pages[b.pageIndex];
    const turned = (b.rotation || 0) % 180 !== 0;
    const tall = (turned ? b.wNorm * width : b.hNorm * height) || 1;
    const size = b.fontSize > 0 ? b.fontSize : clamp(tall * 0.62, 5, 12);
    const line = `calc(var(--pt) * ${b.borderWidth || 0}) ${BORDER[b.borderStyle] || 'solid'} ${b.borderColor || 'transparent'}`;
    const shown = isToggle(b) ? (b.checked ? MARK[b.checkStyle] || MARK.check : '') : b.type === 'button' ? b.caption : b.type === 'signature' ? '' : [].concat(b.displayValue && same(b.value, t.base.get(b.uid)?.value) ? b.displayValue : b.value ?? '').join(', ');
    const face = el(
      'div.fm-face',
      {
        style: {
          ...(b.borderStyle === 'underline' ? { borderBottom: line } : { border: line }),
          background: b.backgroundColor || '',
          color: b.textColor || '#000',
          fontFamily: `"${CSS_FONT[b.fontFamily] || b.fontFamily || 'Arial'}", Arial, sans-serif`,
          fontSize: `calc(var(--pt) * ${isToggle(b) ? tall * 0.8 : size})`,
          fontWeight: b.bold ? '700' : '400',
          fontStyle: b.italic ? 'italic' : 'normal',
          textAlign: ['left', 'center', 'right'][b.align] || 'left',
        },
      },
      shown ? el('span.fm-value', {}, shown) : null
    );
    node.append(face);
    if (b.type === 'dropdown') node.append(el('i.fm-arrow', {}, icon('down', 12)));
    if (!shown && !isToggle(b)) node.append(el('span.fm-name', {}, b.tooltip || b.name));
    if (b.required) node.append(el('i.fm-star', { title: 'Wajib diisi' }, '*'));
    if (b.locked || b.signed) node.append(el('i.fm-lock', {}, icon('lock', 10)));
  }

  // ---------------------------------------------------------------------------
  // Lembar sifat: setiap baris tahu untuk kolom apa ia berlaku, cara membaca, dan cara menulisnya
  // ---------------------------------------------------------------------------
  const linesOf = (items) => (items || []).map((o) => (o.label === o.value ? o.label : `${o.label} = ${o.value}`)).join('\n');
  /** Satu pilihan per baris; "Jakarta = JKT" atau dua kolom dari Excel menjadi label dan nilai. Baris lama dipertahankan apa adanya. */
  function parseOptions(text, known = []) {
    return text
      .split(/\r?\n/)
      .map((line) => {
        const old = known.find((o) => linesOf([o]) === line);
        if (old) return old;
        const at = line.includes('\t') ? line.indexOf('\t') : line.lastIndexOf(' = ');
        const label = (at > 0 ? line.slice(0, at) : line).trim();
        const value = (at > 0 ? line.slice(at).replace(/^[\t =]+/, '') : '').trim();
        return { label, value: value || label };
      })
      .filter((o) => o.label);
  }

  /** Kolom lain yang dihitung; `.value` berisi daftar namanya. */
  function fieldPicker(t) {
    let value = [];
    const text = el('span.tl-path');
    const choice = async () => {
      const own = new Set(t.boxes.selected().map((b) => b.name));
      const names = [...new Set(t.boxes.boxes.filter((b) => isText(b) && !own.has(b.name)).map((b) => b.name))];
      const checks = names.map((n) => kit.check(n, value.includes(n)));
      const done = await dialog({
        title: 'Kolom yang Dihitung',
        width: 420,
        body: names.length ? el('div.fm-pick', {}, checks) : el('p.dlg-text', {}, 'Belum ada kolom teks lain di dokumen ini.'),
        actions: [{ label: 'Batal', value: null }, ...(names.length ? [{ label: 'Pakai', value: true, primary: true }] : [])],
      });
      if (!done) return;
      node.value = names.filter((_, i) => checks[i].value);
      announce(node);
    };
    const node = el('div.field', {}, el('span.tl-label', {}, 'Kolom yang dihitung'), el('div.tl-row', {}, text, el('button.btn.btn-sm', { type: 'button', onclick: choice }, 'Pilih')));
    return Object.defineProperty(node, 'value', {
      get: () => value,
      set(v) {
        value = v || [];
        text.textContent = value.join(', ') || 'Belum dipilih';
        text.title = text.textContent;
      },
    });
  }

  /** Rumus kolom lain ikut memakai nama barunya. */
  function followName(t, from, to) {
    if (!from || from === to || t.boxes.boxes.filter((b) => b.name === from).length > 1) return;
    for (const b of t.boxes.boxes) if (b.calculation?.fields?.includes(from)) b.calculation = { ...b.calculation, fields: b.calculation.fields.map((n) => (n === from ? to : n)) };
  }

  const numberOrNothing = (text) => (text.trim() === '' || !Number.isFinite(Number(text.replace(',', '.'))) ? undefined : Number(text.replace(',', '.')));
  const refill = (control, options) => {
    const { input } = control;
    input.replaceChildren(...options.map(([value, text]) => el('option', { value }, text)));
  };
  /** Nilai yang tidak ada di daftar (misalnya buatan aplikasi lain) tetap ditampilkan. */
  const keepOption = (control, value) => value && ![...control.input.options].some((o) => o.value === String(value)) && control.input.append(el('option', { value }, String(value)));

  function buildSheet(t) {
    const rows = [];
    const bind = (key, control, { when = () => true, get = (b) => b[key], put = (value) => ({ [key]: value }), shared = false, typing = false, fill = null } = {}) => {
      const write = (event) => {
        const list = t.boxes.selected().filter((b) => !b.signed);
        const { value } = control;
        if (!list.length || list.every((b) => same(get(b), value))) return;
        const targets = shared ? t.boxes.boxes.filter((b) => list.some((l) => l === b || (l.name === b.name && l.type === b.type))) : list;
        t.boxes.update(targets.map((b) => b.id), (b) => put(value, b), { merge: typing && event.type === 'input' ? key : null });
      };
      control.addEventListener('input', write);
      control.addEventListener('change', write);
      rows.push({ control, when, get, fill });
      return control;
    };
    const part = (title, ...nodes) => el('div.fm-part', {}, title ? el('h3', {}, title) : null, nodes);
    const typing = { typing: true };
    const field = { shared: true };
    const format = (type, key, control, extra = {}) =>
      bind(key, control, { shared: true, when: (b) => isText(b) && [].concat(type).includes(b.format?.type), get: (b) => b.format?.[key] ?? '', put: (v, b) => ({ format: { ...b.format, [key]: v } }), ...extra });
    const measure = (key, label, axis) =>
      bind(key, kit.number({ label, value: 0, min: 0, max: 5000, step: 0.1, unit: 'mm' }), {
        when: (b) => !b.locked && (t.boxes.selection.size === 1 || key === 'wNorm' || key === 'hNorm'),
        get: (b) => Math.round(b[key] * t.viewer.pages[b.pageIndex][axis] * MM * 10) / 10,
        put: (v, b) => {
          const side = { xNorm: 'wNorm', yNorm: 'hNorm', wNorm: 'xNorm', hNorm: 'yNorm' }[key];
          return { [key]: clamp(v / MM / t.viewer.pages[b.pageIndex][axis], key[0] === 'w' || key[0] === 'h' ? 0.002 : 0, 1 - b[side]) };
        },
      });
    const calc = (b) => (b.calculation ? (b.calculation.expression !== undefined ? 'expression' : b.calculation.type) : 'none');
    const actionOf = (b) => b.action?.type || 'none';

    const name = bind('name', kit.text({ label: 'Nama kolom', maxLength: 120 }), {
      typing: true,
      put: (value, b) => {
        followName(t, b.name, value);
        return { name: value };
      },
    });
    const general = part(
      null,
      name,
      bind('tooltip', kit.text({ label: 'Petunjuk pengisian', maxLength: 240, placeholder: 'Muncul saat kursor di atas kolom' }), { ...field, ...typing }),
      el('div.tl-inline', {}, bind('required', kit.check('Wajib diisi'), { ...field, when: (b) => b.type !== 'button' }), bind('readOnly', kit.check('Hanya dibaca'), field))
    );

    const value = { shared: true, put: (v) => ({ value: v }), get: (b) => (Array.isArray(b.value) ? b.value[0] : b.value) ?? '' };
    const text = part(
      'Isi',
      bind('value', kit.text({ label: 'Isi awal', placeholder: 'Kosong' }), { ...value, typing: true, when: (b) => isText(b) && !b.multiline && !b.password }),
      bind('valueLong', kit.text({ label: 'Isi awal', rows: 3, placeholder: 'Kosong' }), { ...value, typing: true, when: (b) => isText(b) && b.multiline }),
      bind('formatType', kit.select({ label: 'Jenis isian', options: [['none', 'Bebas'], ['number', 'Angka'], ['percent', 'Persen'], ['date', 'Tanggal'], ['time', 'Jam']] }), {
        ...field,
        when: (b) => isText(b) && !b.multiline && !b.password,
        get: (b) => b.format?.type || 'none',
        put: (v) => ({ format: FORMATS[v] ?? null }),
        fill: (control, [b]) => {
          const foreign = { special: 'Format khusus Acrobat', custom: 'Skrip dari aplikasi lain' }[b.format?.type];
          control.input.querySelector('[data-foreign]')?.remove();
          if (foreign) control.input.append(el('option', { value: b.format.type, dataset: { foreign: '1' } }, foreign));
        },
      }),
      kit.pair(
        format(['number', 'percent'], 'decimals', kit.number({ label: 'Angka desimal', value: 0, min: 0, max: 10 })),
        format(['number', 'percent'], 'separatorStyle', kit.select({ label: 'Penulisan', options: [['2', '1.234,56'], ['3', '1234,56'], ['0', '1,234.56'], ['1', '1234.56'], ['4', "1'234.56"]] }), { put: (v, b) => ({ format: { ...b.format, separatorStyle: Number(v) } }), get: (b) => String(b.format?.separatorStyle ?? 2) })
      ),
      format('number', 'currency', kit.text({ label: 'Mata uang atau awalan', placeholder: 'Misalnya Rp', maxLength: 12 }), typing),
      kit.pair(
        format('number', 'min', kit.text({ label: 'Paling kecil', placeholder: 'Bebas' }), { typing: true, get: (b) => String(b.format?.min ?? ''), put: (v, b) => ({ format: { ...b.format, min: numberOrNothing(v) } }) }),
        format('number', 'max', kit.text({ label: 'Paling besar', placeholder: 'Bebas' }), { typing: true, get: (b) => String(b.format?.max ?? ''), put: (v, b) => ({ format: { ...b.format, max: numberOrNothing(v) } }) })
      ),
      format('date', 'pattern', kit.select({ label: 'Penulisan tanggal', options: [['dd/mm/yyyy', '17/12/2026'], ['d mmmm yyyy', '17 Desember 2026'], ['d mmm yyyy', '17 Des 2026'], ['dd-mm-yyyy', '17-12-2026'], ['yyyy-mm-dd', '2026-12-17']] }), { fill: (control, [b]) => keepOption(control, b.format?.pattern) }),
      format('time', 'pattern', kit.select({ label: 'Penulisan jam', options: [['HH:MM', '14:30'], ['HH:MM:ss', '14:30:00'], ['h:MM tt', '2:30 pm']] }), { fill: (control, [b]) => keepOption(control, b.format?.pattern) }),
      bind('maxLength', kit.number({ label: 'Batas jumlah karakter', value: 0, min: 0, max: 32000, hint: '0 berarti tanpa batas.' }), { ...field, when: isText, put: (v, b) => ({ maxLength: v, comb: v > 0 && b.comb }) }),
      bind('comb', kit.check('Satu kotak untuk setiap huruf'), { ...field, when: (b) => isText(b) && b.maxLength > 0 && !b.multiline && !b.password }),
      bind('multiline', kit.check('Boleh beberapa baris'), { ...field, when: (b) => isText(b) && !b.comb && !b.password }),
      bind('password', kit.check('Sembunyikan ketikan seperti password'), { ...field, when: (b) => isText(b) && !b.comb && !b.multiline, put: (v) => ({ password: v, ...(v ? { value: '', format: null } : {}) }) }),
      bind('calcType', kit.select({ label: 'Hitung otomatis', options: [['none', 'Tidak'], ['sum', 'Jumlahkan kolom lain'], ['product', 'Kalikan kolom lain'], ['average', 'Rata-rata kolom lain'], ['min', 'Nilai terkecil'], ['max', 'Nilai terbesar'], ['expression', 'Rumus sendiri']] }), {
        ...field,
        when: (b) => isText(b) && !b.multiline && !b.password,
        get: calc,
        put: (v, b) => ({ calculation: v === 'none' ? null : v === 'expression' ? { expression: b.calculation?.expression || '' } : { type: v, fields: b.calculation?.fields || [] } }),
        fill: (control, [b]) => {
          control.input.querySelector('[data-foreign]')?.remove();
          if (calc(b) === 'custom') control.input.append(el('option', { value: 'custom', dataset: { foreign: '1' } }, 'Skrip dari aplikasi lain'));
        },
      }),
      bind('calcFields', fieldPicker(t), { ...field, when: (b) => isText(b) && Boolean(b.calculation?.fields), get: (b) => b.calculation?.fields || [], put: (v, b) => ({ calculation: { ...b.calculation, fields: v } }) }),
      bind('calcText', kit.text({ label: 'Rumus', placeholder: 'harga * jumlah', hint: 'Nama kolom yang mengandung spasi ditulis [harga satuan].' }), { ...field, typing: true, when: (b) => calc(b) === 'expression', get: (b) => b.calculation?.expression ?? '', put: (v) => ({ calculation: { expression: v } }) })
    );

    const options = part(
      'Pilihan',
      bind('optionItems', kit.text({ label: 'Satu pilihan per baris', rows: 5, hint: 'Nilai data yang berbeda ditulis setelah tanda =, misalnya Jakarta = JKT.' }), { ...field, typing: true, when: isList, get: (b) => linesOf(b.optionItems), put: (v, b) => ({ optionItems: parseOptions(v, b.optionItems) }) }),
      bind('choice', kit.select({ label: 'Terpilih sejak awal', options: [['', 'Belum ada']] }), {
        ...value,
        when: (b) => isList(b) && !b.multiSelect,
        fill: (control, [b]) => refill(control, [['', 'Belum ada'], ...b.optionItems.map((o) => [o.label, o.label]), ...(value.get(b) && !b.optionItems.some((o) => o.label === value.get(b)) ? [[value.get(b), value.get(b)]] : [])]),
      }),
      bind('editable', kit.check('Boleh mengetik pilihan lain'), { ...field, when: (b) => b.type === 'dropdown' }),
      bind('multiSelect', kit.check('Boleh memilih lebih dari satu'), { ...field, when: (b) => b.type === 'listbox' }),
      bind('sort', kit.check('Urutkan menurut abjad'), { ...field, when: isList })
    );

    const toggle = part(
      'Tanda',
      bind('exportValue', kit.text({ label: 'Nilai data', maxLength: 120, hint: 'Yang tercatat di data formulir bila kotak ini dipilih.' }), { typing: true, when: isToggle }),
      bind('checkStyle', kit.select({ label: 'Bentuk tanda', options: [['check', 'Centang'], ['cross', 'Silang'], ['circle', 'Bulatan'], ['square', 'Kotak penuh'], ['diamond', 'Wajik'], ['star', 'Bintang']] }), { when: isToggle }),
      bind('checked', kit.check('Terpilih sejak awal'), {
        when: isToggle,
        put: (v, b) => {
          // Hanya satu tombol dalam kelompok yang bisa terpilih.
          if (v) for (const o of t.boxes.boxes) if (o !== b && o.name === b.name && o.type === b.type) o.checked = false;
          return { checked: v };
        },
      }),
      bind('allowNone', kit.check('Pilihan boleh dibatalkan'), { ...field, when: (b) => b.type === 'radio' })
    );

    const button = part(
      'Tombol',
      bind('caption', kit.text({ label: 'Tulisan di tombol', maxLength: 80 }), { typing: true, when: (b) => b.type === 'button' }),
      bind('actionType', kit.select({ label: 'Saat diklik', options: [['none', 'Tidak ada'], ['reset', 'Kosongkan formulir'], ['print', 'Cetak dokumen'], ['url', 'Buka alamat web'], ['page', 'Lompat ke halaman'], ['nextPage', 'Halaman berikutnya'], ['prevPage', 'Halaman sebelumnya']] }), {
        when: (b) => b.type === 'button',
        get: actionOf,
        put: (v, b) => ({ action: v === 'none' ? null : v === 'url' ? { type: 'url', uri: b.action?.uri || '' } : v === 'page' ? { type: 'page', pageIndex: b.pageIndex } : { type: v } }),
        fill: (control, [b]) => {
          control.input.querySelector('[data-foreign]')?.remove();
          if (![...control.input.options].some((o) => o.value === actionOf(b))) control.input.append(el('option', { value: actionOf(b), dataset: { foreign: '1' } }, { submit: 'Kirim data (dari aplikasi lain)', script: 'Skrip dari aplikasi lain' }[actionOf(b)] || 'Tindakan dari aplikasi lain'));
        },
      }),
      bind('uri', kit.text({ label: 'Alamat web', placeholder: 'https://' }), { typing: true, when: (b) => actionOf(b) === 'url', get: (b) => b.action?.uri ?? '', put: (v) => ({ action: { type: 'url', uri: v } }) }),
      bind('target', kit.number({ label: 'Nomor halaman', value: 1, min: 1 }), { typing: true, when: (b) => actionOf(b) === 'page', get: (b) => (b.action?.pageIndex ?? 0) + 1, put: (v) => ({ action: { type: 'page', pageIndex: clamp(v, 1, t.doc.pageCount) - 1 } }) })
    );

    const look = part(
      'Tampilan',
      kit.pair(bind('fontFamily', kit.font({ value: 'Helvetica' }), { when: hasWords }), bind('fontSize', kit.number({ label: 'Ukuran', value: 11, min: 0, max: 300, unit: 'pt' }), { typing: true, when: hasWords })),
      el('div.tl-inline', {}, bind('bold', kit.check('Tebal'), { when: hasWords }), bind('italic', kit.check('Miring'), { when: hasWords })),
      bind('align', kit.segments({ label: 'Perataan', options: [['0', 'Kiri'], ['1', 'Tengah'], ['2', 'Kanan']] }), { when: (b) => hasWords(b) && !b.comb, get: (b) => String(b.align ?? 0), put: (v) => ({ align: Number(v) }) }),
      bind('textColor', kit.color({ label: 'Warna isi', value: '#000000' }), { when: (b) => b.type !== 'signature' }),
      bind('backgroundColor', kit.color({ label: 'Warna latar', value: null, allowNone: true })),
      bind('borderColor', kit.color({ label: 'Warna bingkai', value: null, allowNone: true }), { put: (v, b) => ({ borderColor: v, borderWidth: v && !b.borderWidth ? 1 : b.borderWidth }) }),
      kit.pair(
        bind('borderWidth', kit.number({ label: 'Tebal bingkai', value: 1, min: 0, max: 20, step: 0.5, unit: 'pt' }), { typing: true, when: (b) => Boolean(b.borderColor) }),
        bind('borderStyle', kit.select({ label: 'Bentuk bingkai', options: [['solid', 'Garis penuh'], ['dashed', 'Putus-putus'], ['beveled', 'Timbul'], ['inset', 'Cekung'], ['underline', 'Garis bawah']] }), { when: (b) => Boolean(b.borderColor) })
      )
    );
    const position = part(
      'Letak dan ukuran',
      kit.pair(measure('xNorm', 'Dari kiri', 'width'), measure('yNorm', 'Dari atas', 'height')),
      kit.pair(measure('wNorm', 'Lebar', 'width'), measure('hNorm', 'Tinggi', 'height')),
      bind('visibility', kit.select({ label: 'Tampil', options: [['visible', 'Di layar dan cetakan'], ['screen', 'Hanya di layar'], ['print', 'Hanya di cetakan'], ['hidden', 'Tersembunyi']] })),
      bind('locked', kit.check('Kunci letak dan ukurannya'))
    );

    const arrange = (glyph, label, kind) => iconButton(glyph, label, () => t.boxes.arrange(kind));
    const align = el(
      'div.fm-align',
      { role: 'group', 'aria-label': 'Rapikan' },
      ...[['alignLeft', 'Rata kiri', 'left'], ['alignCenter', 'Rata tengah', 'center'], ['alignRight', 'Rata kanan', 'right'], ['alignTop', 'Rata atas', 'top'], ['alignMiddle', 'Rata tengah mendatar', 'middle'], ['alignBottom', 'Rata bawah', 'bottom'], ['sameWidth', 'Samakan lebar', 'width'], ['sameHeight', 'Samakan tinggi', 'height'], ['spreadX', 'Samakan jarak mendatar', 'spreadX'], ['spreadY', 'Samakan jarak tegak', 'spreadY']].map((a) => arrange(...a))
    );
    const title = el('h2');
    const more = iconButton('more', 'Tindakan lain', () =>
      menu(more, [
        { label: 'Salin ke Halaman Lain', icon: 'copy', action: () => spread(t) },
        { label: 'Pilih Semua Kolom di Halaman Ini', icon: 'grid', action: () => t.boxes.select(t.boxes.boxes.filter((b) => b.pageIndex === t.viewer.current).map((b) => b.id)) },
      ])
    );
    const signed = el('p.tl-hint', {}, 'Kolom ini sudah ditandatangani, jadi tidak bisa diubah.');
    const parts = [general, text, options, toggle, button, look, position];
    const node = el('div.tl-sec.fm-sheet', { hidden: true }, el('div.tl-sec-head', {}, title, iconButton('copy', 'Gandakan (Ctrl+D)', () => t.boxes.duplicate()), more, iconButton('trash', 'Hapus (Delete)', () => t.boxes.remove(t.boxes.selected().filter((b) => b.removable !== false).map((b) => b.id)))), align, signed, parts);

    return {
      node,
      focus: () => {
        name.input.focus();
        name.input.select();
      },
      show(list) {
        node.hidden = !list.length;
        if (!list.length) return;
        const kinds = [...new Set(list.map((b) => toolOf(b)[0]))];
        title.textContent = list.length > 1 ? `${list.length} kolom dipilih` : NAMES[kinds[0]];
        align.hidden = list.length < 2;
        signed.hidden = !list.some((b) => b.signed);
        for (const p of parts) p.hidden = list.every((b) => b.signed);
        for (const { control, when, get, fill } of rows) {
          control.hidden = !list.every(when);
          if (control.hidden || kit.isTypingIn(control)) continue;
          fill?.(control, list);
          const [first, ...rest] = list.map(get);
          kit.fill(control, rest.every((v) => same(v, first)) ? first ?? '' : undefined);
        }
        // Bagian dan baris yang semua isinya tidak berlaku ikut disembunyikan.
        for (const row of node.querySelectorAll('.field-row, .tl-inline')) row.hidden = [...row.children].every((c) => c.hidden);
        for (const p of parts) p.hidden ||= [...p.children].every((c) => c.hidden || c.tagName === 'H3');
      },
    };
  }

  /** Kolom yang sama di halaman lain: namanya sama, jadi isinya selalu ikut sama. */
  async function spread(t) {
    const list = t.boxes.selected().filter((b) => !b.signed);
    if (!list.length) return;
    const typed = await prompt('Salin ke Halaman Lain', {
      label: 'Nomor halaman',
      value: `1-${t.doc.pageCount}`,
      ok: 'Salin',
      hint: 'Salinannya memakai nama yang sama, jadi cukup diisi sekali.',
      validate: (text) => (parseRange(text, t.doc.pageCount) ? '' : `Isi nomor 1 sampai ${t.doc.pageCount}, contoh: 1-3, 7.`),
    });
    if (typed === null) return;
    const copies = parseRange(typed, t.doc.pageCount).flatMap((pageIndex) => list.filter((b) => !t.boxes.boxes.some((o) => o.name === b.name && o.exportValue === b.exportValue && o.pageIndex === pageIndex)).map(({ uid, widgetIndex, tabIndex, ...b }) => ({ ...b, pageIndex })));
    if (copies.length) t.boxes.add(copies, { select: false });
    showToast(copies.length ? `${copies.length} kolom disalin.` : 'Kolom itu sudah ada di semua halaman tersebut.', copies.length ? 'success' : 'info');
  }

  // ---------------------------------------------------------------------------
  // Tugas 1: merancang kolom
  // ---------------------------------------------------------------------------
  /** Di luar tugas merancang, kolom tampil apa adanya dari halaman. */
  function showBoxes(t, on) {
    t.boxes.disabled = !on;
    t.viewer.root.classList.toggle('fm-off', !on);
  }
  function showList(t) {
    const { list, count } = t.design;
    const boxes = [...t.boxes.boxes].sort((a, b) => a.pageIndex - b.pageIndex || a.yNorm - b.yNorm || a.xNorm - b.xNorm);
    count.textContent = boxes.length ? `Daftar kolom (${boxes.length})` : 'Daftar kolom';
    const rows = [];
    let page = -1;
    for (const b of boxes) {
      if (b.pageIndex !== page && t.doc?.pageCount > 1) rows.push(el('h4', {}, `Halaman ${b.pageIndex + 1}`));
      page = b.pageIndex;
      rows.push(
        el(`button.fm-item${t.boxes.selection.has(b.id) ? '.on' : ''}`, { type: 'button', title: b.tooltip || b.name, dataset: { id: b.id }, onclick: () => { t.boxes.select([b.id]); t.viewer.reveal(b.pageIndex, b); } }, icon(toolOf(b)[1], 14), el('span', {}, b.name || 'Tanpa nama'), isToggle(b) ? el('small', {}, b.exportValue) : null)
      );
    }
    list.replaceChildren(...(rows.length ? rows : [kit.hint('Belum ada kolom.')]));
  }

  const toReader = async (t) => {
    let path = t.doc.filePath;
    if (t.dirty) {
      const res = await t.execute();
      if (!res?.ok) return;
      path = res.outputPath;
    }
    R.open(path, { password: t.doc.password });
  };

  const design = {
    label: 'Rancang Kolom',
    icon: 'form',
    faces: [['source', 'Rancang'], ['result', 'Pratinjau']],
    layer: () => ({ fields: false }),
    runLabel: 'Simpan Formulir',
    actions: (t) => kit.button('Isi di Pembaca', 'book', () => toReader(t), { className: 'btn' }),
    options(t) {
      const palette = el('div.fm-tools', { role: 'group', 'aria-label': 'Tambah kolom' }, TOOLS.map((tool) => el('button', { type: 'button', dataset: { key: tool[0] }, title: `${NAMES[tool[0]]}: klik, lalu klik atau seret di halaman`, 'aria-pressed': 'false', onclick: choose(t, tool) }, icon(tool[1], 17), el('span', {}, tool[2]))));
      const find = kit.button('Deteksi Otomatis', 'search', () =>
        t.doc.pageCount === 1 ? detect(t, '') : menu(find, [{ label: 'Di Halaman Ini', action: () => detect(t, String(t.viewer.current + 1)) }, { label: 'Di Semua Halaman', action: () => detect(t, '') }])
      );
      const hint = kit.hint('');
      const count = el('span', {}, 'Daftar kolom');
      const list = el('div.fm-list');
      const order = kit.select({ label: 'Urutan tombol Tab', options: [['', 'Biarkan seperti sekarang'], ['row', 'Kiri ke kanan, lalu ke bawah'], ['column', 'Atas ke bawah, lalu ke kanan']] });
      order.addEventListener('change', () => t.setDirty(t.boxes.past.length > 0 || Boolean(order.value)));
      t.sheet = buildSheet(t);
      t.design = { palette, hint, list, count, order };
      return [kit.section('Tambah kolom', palette, hint, find), t.sheet.node, el('details.tl-more', { open: true }, el('summary', {}, icon('right', 14), count), el('div.tl-sec', {}, list, order))];
    },
    enter: (t) => t.sheet.show(t.boxes.selected()),
    leave: (t) => arm(t, null),
    sync(t) {
      const { previewing, tool } = t;
      showBoxes(t, !previewing);
      t.design.palette.classList.toggle('off', previewing);
      t.design.hint.textContent = !tool ? 'Pilih jenisnya, lalu klik atau seret di halaman.' : tool[0] === 'radio' ? 'Klik di setiap pilihan jawaban; semuanya menjadi satu kelompok. Esc untuk selesai.' : 'Klik atau seret di halaman. Esc untuk selesai.';
    },
    problem(t) {
      const { boxes } = t.boxes;
      if (!t.boxes.past.length && !t.design.order.value) return boxes.length ? 'Ubah atau tambahkan kolom dulu.' : 'Tambahkan kolom di halaman, atau pakai Deteksi Otomatis.';
      const types = new Map();
      for (const b of boxes) {
        const name = b.name.trim();
        if (!name) return 'Setiap kolom harus punya nama.';
        if (types.has(name) && types.get(name) !== b.type) return `Nama "${name}" dipakai dua jenis kolom yang berbeda.`;
        types.set(name, b.type);
        if (isList(b) && !b.optionItems.length) return `Kolom "${name}" belum punya pilihan.`;
        if (b.calculation?.fields && !b.calculation.fields.length) return `Pilih kolom yang dihitung untuk "${name}".`;
        if (b.calculation?.expression === '') return `Isi rumus untuk "${name}".`;
        if (b.action?.type === 'url' && !b.action.uri.trim()) return `Isi alamat web untuk tombol "${name}".`;
        if (isToggle(b) && !String(b.exportValue).trim()) return `Isi nilai data untuk "${name}".`;
      }
      return '';
    },
    note: (t) => `${new Set(t.boxes.boxes.map((b) => b.name)).size} kolom di ${new Set(t.boxes.boxes.map((b) => b.pageIndex)).size} halaman`,
    preview: (t, { pageIndex, maxEdge }) => api.fillAndCreateFormFields({ ...t.source, ...changes(t), previewOnly: true, previewPageIndex: pageIndex, previewMaxEdge: maxEdge }),
    async run(t) {
      const outputPath = await t.saveAs('_formulir');
      return outputPath && t.job('fillAndCreateFormFields', { ...t.source, ...changes(t), tabOrder: t.design.order.value || undefined, outputPath });
    },
    describe: (t, res) => [[res.createdCount, 'kolom baru'], [res.editedCount, 'diubah'], [res.deletedCount, 'dihapus']].filter(([n]) => n).map(([n, what]) => `${n} ${what}`).join(', ') || 'Formulir disimpan',
  };

  // ---------------------------------------------------------------------------
  // Tugas 2: menukar data isian
  // ---------------------------------------------------------------------------
  const DATA_FILES = [{ name: 'Data formulir', extensions: ['fdf', 'xfdf', 'csv', 'json'] }];
  /** Isian sekarang per nama kolom; kelompok pilihan ditulis satu kali. */
  function entries(t) {
    const out = new Map();
    for (const f of t.fields || []) {
      if (!isFillable(f) || !f.name) continue;
      const value = isToggle(f) ? (f.checked ? f.exportValue : '') : [].concat(f.displayValue || f.value || '').join(', ');
      if (!out.get(f.name)) out.set(f.name, value);
    }
    return [...out];
  }
  function showData(t) {
    if (!t.data) return;
    const rows = entries(t);
    const filled = rows.filter(([, v]) => v).length;
    t.data.title.textContent = rows.length ? `Isian sekarang (${filled} dari ${rows.length} terisi)` : 'Isian sekarang';
    t.data.now.replaceChildren(...(rows.length ? rows.map(([name, v]) => [el('dt', { title: name }, name), el(v ? 'dd' : 'dd.none', { title: v }, v || 'kosong')]).flat() : [kit.hint('Dokumen ini belum punya kolom formulir.')]));
  }
  const noFields = (t) => (entries(t).length ? '' : 'Dokumen ini belum punya kolom formulir. Buat dulu lewat Rancang Kolom.');

  const data = {
    label: 'Data Isian',
    icon: 'refresh',
    runLabel: (t) => ({ export: 'Ekspor Data', import: 'Impor Data', reset: 'Kosongkan Isian' })[t.data?.task.value] || '',
    options(t) {
      const task = kit.choice({ label: 'Yang dikerjakan', options: [['export', 'Ekspor isian', 'Simpan data formulir ke file tersendiri'], ['import', 'Impor isian', 'Isi formulir dari file data'], ['reset', 'Kosongkan isian', 'Kembalikan semua kolom ke keadaan awal']] });
      const format = kit.select({ label: 'Format', options: [['fdf', 'FDF, untuk Acrobat dan Foxit'], ['xfdf', 'XFDF, berbasis XML'], ['csv', 'CSV, untuk Excel'], ['json', 'JSON, untuk aplikasi lain']] });
      const empty = kit.check('Sertakan kolom yang kosong', true);
      const file = kit.file({ label: 'File data', title: 'Pilih File Data', filters: DATA_FILES, empty: 'FDF, XFDF, CSV, atau JSON' });
      const flatten = kit.check('Kunci isiannya', false, 'Hasilnya tampak sama, tetapi tidak bisa diubah lagi.');
      const title = el('h2');
      const now = el('dl.fm-data');
      t.data = { task, format, empty, file, flatten, title, now, exporting: el('div.tl-sec', {}, format, empty), importing: el('div.tl-sec', {}, file, flatten) };
      showData(t);
      return [kit.section('Data isian', task, t.data.exporting, t.data.importing), el('section.tl-sec', {}, title, now)];
    },
    sync(t) {
      showBoxes(t, false);
      t.data.exporting.hidden = t.data.task.value !== 'export';
      t.data.importing.hidden = t.data.task.value !== 'import';
    },
    problem: (t) => noFields(t) || (t.data.task.value === 'import' && !t.data.file.value ? 'Pilih file datanya.' : ''),
    async run(t) {
      const { task, format, empty, file, flatten } = t.data;
      if (task.value === 'export') {
        const outputPath = await t.saveAs('_data', { ext: format.value });
        return outputPath && t.job('exportFormData', { ...t.source, format: format.value, includeEmpty: empty.value, outputPath });
      }
      const outputPath = await t.saveAs(task.value === 'import' ? '_terisi' : '_kosong');
      return outputPath && (task.value === 'import' ? t.job('importFormData', { ...t.source, dataPath: file.value, flatten: flatten.value, outputPath }) : t.job('resetForm', { ...t.source, outputPath }));
    },
    describe: (t, res) => (res.fieldCount !== undefined ? `Data ${res.fieldCount} kolom diekspor` : res.importedCount !== undefined ? `${res.importedCount} kolom terisi` : `${res.resetCount} kolom dikosongkan`),
  };

  // ---------------------------------------------------------------------------
  // Tugas 3: satu formulir untuk setiap baris tabel
  // ---------------------------------------------------------------------------
  const TABLES = [{ name: 'Tabel', extensions: ['xlsx', 'xlsm', 'csv', 'tsv'] }];
  const request = (t) => ({ ...t.source, tablePath: t.table.file.value, sheetName: t.table.sheet.value, nameColumn: t.table.naming.value, mapping: t.table.mapping, flatten: t.table.flatten.value });

  async function readTable(t) {
    const f = t.table;
    const turn = (f.turn = (f.turn || 0) + 1);
    Object.assign(f, { info: null, mapping: {}, row: 0, error: '' });
    showTable(t);
    if (!f.file.value || !t.doc) return;
    const res = await api.fillFromTable({ ...request(t), nameColumn: '', previewOnly: true });
    if (turn !== f.turn) return;
    f.info = res.ok ? res : null;
    f.error = res.ok ? '' : res.error;
    if (res.ok) f.mapping = Object.fromEntries(res.headers.map((h) => [h, res.pairs.find((p) => p.header === h)?.name || null]));
    showTable(t);
    t.changed();
  }
  function showTable(t) {
    const { info, sheet, naming, map, rows, output, flatten } = t.table;
    for (const part of [naming, map, output, flatten]) part.hidden = !info;
    sheet.hidden = !info || info.sheets.length < 2;
    rows.hidden = !info;
    if (!info) return;
    refill(sheet, info.sheets.map((s) => [s, s]));
    sheet.value = info.sheetName;
    const keep = naming.value;
    refill(naming, [['', 'Nomor urut'], ...info.headers.map((h) => [h, h])]);
    naming.value = info.headers.includes(keep) ? keep : '';
    const names = entries(t).map(([name]) => name);
    map.replaceChildren(
      el('div.fm-map-head', {}, el('span', {}, 'Kolom tabel'), el('span', {}, 'Mengisi kolom formulir')),
      ...info.headers.map((h) => {
        const choice = S.ui.select([['', 'Tidak dipakai'], ...names.map((n) => [n, n])], t.table.mapping[h] || '', (v) => {
          // Satu kolom formulir hanya diisi dari satu kolom tabel.
          for (const other of info.headers) if (v && t.table.mapping[other] === v) t.table.mapping[other] = null;
          t.table.mapping[h] = v || null;
          showTable(t);
        });
        choice.setAttribute('aria-label', `Kolom formulir untuk ${h}`);
        return el('div.fm-map-row', {}, el('span', { title: h }, h), choice);
      })
    );
    t.table.place.textContent = `Baris ${t.table.row + 1} dari ${info.totalRows}`;
    t.table.prev.disabled = t.table.row <= 0;
    t.table.next.disabled = t.table.row >= info.totalRows - 1;
  }

  const table = {
    label: 'Isi dari Tabel',
    icon: 'table',
    runLabel: (t) => (t.table?.info ? `Buat ${t.table.info.totalRows} PDF` : 'Buat PDF'),
    options(t) {
      const step = (by) => () => {
        t.table.row = clamp(t.table.row + by, 0, t.table.info.totalRows - 1);
        showTable(t);
        t.changed();
      };
      const f = (t.table = {
        file: kit.file({ label: 'Tabel data', title: 'Pilih Tabel', filters: TABLES, empty: 'Excel atau CSV' }),
        sheet: kit.select({ label: 'Lembar', options: [['', '']] }),
        naming: kit.select({ label: 'Nama file hasil', options: [['', 'Nomor urut']] }),
        flatten: kit.check('Kunci isiannya', false, 'Hasilnya tampak sama, tetapi tidak bisa diubah lagi.'),
        output: kit.output({ modes: ['same', 'folder'] }),
        map: el('div.fm-map'),
        prev: iconButton('left', 'Baris sebelumnya', step(-1)),
        next: iconButton('right', 'Baris berikutnya', step(1)),
        place: el('span.rd-total'),
        info: null,
        mapping: {},
        row: 0,
      });
      f.rows = el('div.rd-group', { hidden: true }, f.prev, f.place, f.next);
      f.file.addEventListener('change', () => {
        f.sheet.value = '';
        readTable(t);
      });
      f.sheet.addEventListener('change', () => readTable(t));
      const template = kit.button('Buat Tabel Kosong', 'table', async () => {
        const outputPath = await t.saveAs('_tabel', { ext: 'csv' });
        if (outputPath) await t.work(() => t.job('exportFormData', { ...t.source, format: 'csv', outputPath }), { describe: () => 'Judul kolomnya sudah cocok dengan formulir ini', keepDirty: true });
      });
      showTable(t);
      return [
        kit.section('Tabel', kit.hint('Baris pertama berisi judul kolom. Setiap baris berikutnya menjadi satu PDF terisi.'), f.file, template, f.sheet),
        kit.section('', f.map, f.naming, f.flatten, f.output),
      ];
    },
    enter: (t) => {
      t.dom.tools.replaceChildren(t.table.rows);
      if (t.table.file.value && !t.table.info) readTable(t);
    },
    leave: (t) => t.dom.tools.replaceChildren(),
    sync: (t) => showBoxes(t, false),
    problem(t) {
      const { file, info, error, mapping } = t.table;
      return noFields(t) || (!file.value ? 'Pilih tabel Excel atau CSV.' : error || (!info ? 'Membaca tabel' : Object.values(mapping).some(Boolean) ? '' : 'Pasangkan sedikitnya satu kolom tabel.'));
    },
    note: (t) => `${Object.values(t.table.mapping).filter(Boolean).length} kolom terisi dari tabel`,
    previewOff: (t) => !t.table.info,
    preview: (t, { pageIndex, maxEdge }) => t.table.info && api.fillFromTable({ ...request(t), previewOnly: true, previewRowIndex: t.table.row, previewPageIndex: pageIndex, previewMaxEdge: maxEdge }),
    async run(t) {
      const where = await t.table.output.resolve();
      if (!where) return null;
      const res = await t.job('fillFromTable', { ...request(t), outputDir: where.outputDir || undefined });
      return res.ok ? { ...res, outputPath: null, title: `${res.createdCount} PDF dibuat` } : res;
    },
    describe: (t, res) => (res.failedCount ? `${res.failedCount} baris gagal` : ''),
  };

  // ---------------------------------------------------------------------------
  S.tool('forms', {
    startTitle: 'Pilih PDF untuk dibuat atau diolah formulirnya',
    modes: { design, data, table },

    setup(t) {
      Object.assign(t, { base: new Map(), fields: [], tool: null, ghost: el('div.bx-new.fm-ghost') });
      const listSoon = debounce(() => showList(t), 80);
      t.boxes = new S.BoxLayer(t.viewer, {
        multi: true,
        minPt: 6,
        className: (b) => `fm fm-${b.type}${b.multiline || b.type === 'listbox' ? ' fm-tall' : ''}`,
        label: (b) => `${NAMES[toolOf(b)[0]]} ${b.name}`,
        content: (b, node) => draw(t, b, node),
        movable: (b) => !fixed(b),
        resizable: (b) => !fixed(b),
        clone: ({ uid, widgetIndex, tabIndex, signed, removable, ...b }, made) => {
          const others = [...t.boxes.boxes, ...made];
          if (b.type === 'radio') return { ...b, checked: false, exportValue: freeName(b.exportValue || 'Pilihan1', others.filter((o) => o.name === b.name).map((o) => o.exportValue)) };
          return { ...b, locked: false, name: freeName(b.name, others.map((o) => o.name)) };
        },
        onSelect: (list) => {
          t.sheet?.show(list);
          t.design?.list.querySelectorAll('.fm-item').forEach((n) => n.classList.toggle('on', t.boxes.selection.has(n.dataset.id)));
        },
        onDrag: () => t.sheet.show(t.boxes.selected()),
        onChange: (kind) => {
          t.sheet.show(t.boxes.selected());
          listSoon();
          t.setDirty(t.boxes.past.length > 0 || Boolean(t.design.order.value));
          if (kind !== 'undo' || t.boxes.past.length) t.hideResult();
          t.sync();
        },
        onEmptyClick: (at) => t.tool && place(t, at),
        onOpen: () => t.sheet.focus(),
      });
      const { root } = t.viewer;
      root.addEventListener('pointermove', (e) => follow(t, e));
      root.addEventListener('pointerleave', () => {
        t.ghost.remove();
        if (t.tool) t.boxes.guides(null);
      });
      t.panel.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !t.tool || t.boxes.drag) return;
        e.stopPropagation();
        arm(t, null);
      }, true);
    },

    async opened(t) {
      arm(t, null);
      t.boxes.set([]);
      t.base = new Map();
      t.fields = [];
      showList(t);
      await readFields(t);
      showList(t);
      if (t.mode === 'table' && t.table.file.value) readTable(t);
    },
    cleared: (t) => t.boxes.set([]),
    hidden: (t) => arm(t, null),
    draft: draftOf,
    restore: restoreDraft,

    undo: ({ boxes, mode }) => mode === 'design' && boxes.undo(),
    redo: ({ boxes, mode }) => mode === 'design' && boxes.redo(),
    selectAll: ({ boxes, mode, viewer }) => mode === 'design' && boxes.select(boxes.boxes.filter((b) => b.pageIndex === viewer.current).map((b) => b.id)),
  });
})();

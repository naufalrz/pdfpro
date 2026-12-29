// ============================================================================
// Pembangun antarmuka bersama: elemen, ikon, menu, dialog, dan bilah pekerjaan.
// Semua teks dari dokumen/nama file dipasang lewat textContent, bukan innerHTML.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;

  // ---------------------------------------------------------------------------
  // Elemen & ikon
  // ---------------------------------------------------------------------------
  /** el('button.btn.btn-sm', { title, onclick, dataset }, 'teks', elemenLain) */
  function el(spec, props = {}, ...children) {
    const [tag, ...classes] = spec.split('.');
    const node = document.createElement(tag || 'div');
    if (classes.length) node.className = classes.join(' ');
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null) continue;
      if (value === false) {
        if (node[key] === true) node[key] = false; // bawaannya menyala, seperti draggable pada gambar
        continue;
      }
      if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else if (key in node && !['list', 'form', 'width', 'height'].includes(key)) node[key] = value;
      else node.setAttribute(key, value === true ? '' : value);
    }
    add(node, children);
    return node;
  }

  function add(node, children) {
    for (const child of children.flat(4)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const ICONS = {
    panel: 'M3 4h18v16H3zM9 4v16',
    left: 'M15 18l-6-6 6-6',
    right: 'M9 18l6-6-6-6',
    up: 'M18 15l-6-6-6 6',
    down: 'M6 9l6 6 6-6',
    plus: 'M12 5v14M5 12h14',
    minus: 'M5 12h14',
    close: 'M18 6L6 18M6 6l12 12',
    check: 'M20 6L9 17l-5-5',
    more: 'M12 5h.01M12 12h.01M12 19h.01',
    search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3',
    save: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2zM17 21v-8H7v8M7 3v5h8',
    print: 'M6 9V2h12v7M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M6 14h12v8H6z',
    undo: 'M3 7v6h6M21 17a9 9 0 0 0-15-6.7L3 13',
    redo: 'M21 7v6h-6M3 17a9 9 0 0 1 15-6.7l3 2.7',
    fitWidth: 'M3 5v14M21 5v14M7 12h10M10 9l-3 3 3 3M14 9l3 3-3 3',
    fitPage: 'M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3',
    layout: 'M4 3h7v8H4zM13 3h7v8h-7zM4 13h7v8H4zM13 13h7v8h-7z',
    single: 'M6 3h12v18H6z',
    continuous: 'M6 2h12v8H6zM6 14h12v8H6z',
    two: 'M3 5h8v14H3zM13 5h8v14h-8z',
    split: 'M3 4h18v16H3zM12 4v16',
    rotateCw: 'M21 2v6h-6M21 13a9 9 0 1 1-3-7.7L21 8',
    rotateCcw: 'M3 2v6h6M3 13a9 9 0 1 0 3-7.7L3 8',
    cursor: 'M4 3l7.5 18 2.3-7.2L21 11.500z',
    hand: 'M18 11V6a2 2 0 0 0-4 0M14 10V4a2 2 0 0 0-4 0v2M10 10.500V6a2 2 0 0 0-4 0v8M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.800 0-4.500-.860-5.990-2.340l-3.600-3.600a2 2 0 0 1 2.830-2.820L7 15',
    camera: 'M14.500 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3zM12 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    comment: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
    highlight: 'M9 11l-6 6v3h9l3-3M22 12l-4.600 4.600a2 2 0 0 1-2.800 0l-5.200-5.200a2 2 0 0 1 0-2.800L14 4z',
    underline: 'M6 4v6a6 6 0 0 0 12 0V4M4 20h16',
    strikeout: 'M16 4H9a3 3 0 0 0-2.830 4M14 12a4 4 0 0 1 0 8H6M4 12h16',
    squiggly: 'M7 4v6a5 5 0 0 0 10 0V4M3 20c1.500-2 3-2 4.500 0s3 2 4.500 0 3-2 4.500 0 3 2 4.500 0',
    text: 'M4 7V4h16v3M9 20h6M12 4v16',
    callout: 'M9 4h12v10H9zM9 12l-6 8M3 20v-4.500M3 20l4.200-1',
    pen: 'M12 19l7-7 3 3-7 7zM18 13l-1.500-7.500L2 2l3.500 14.500L13 18zM2 2l7.600 7.600M11 13a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
    line: 'M5 19L19 5',
    arrow: 'M7 17L17 7M8 7h9v9',
    rectangle: 'M3 5h18v14H3z',
    ellipse: 'M12 19c5 0 9-3.100 9-7s-4-7-9-7-9 3.100-9 7 4 7 9 7z',
    polygon: 'M12 3l9 6.500-3.400 10.500H6.400L3 9.500z',
    polyline: 'M3 17l5-9 5 6 8-10',
    cloud: 'M7 18a4 4 0 0 1-.600-7.950A6 6 0 0 1 18 9.500 4.300 4.300 0 0 1 17.500 18z',
    stamp: 'M5 22h14M19.300 13.700A2.500 2.500 0 0 0 17.500 13H15l-1-5a3 3 0 1 0-4 0l-1 5H6.500A2.500 2.500 0 0 0 4 15.500V18h16v-2.500a2.500 2.500 0 0 0-.700-1.800z',
    image: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM8.500 10a1.500 1.500 0 1 0 0-3 1.500 1.500 0 0 0 0 3zM21 15l-5-5L5 21',
    ruler: 'M21.300 15.300a2.400 2.400 0 0 1 0 3.400l-2.600 2.600a2.400 2.400 0 0 1-3.400 0L2.700 8.700a2.400 2.400 0 0 1 0-3.400l2.600-2.600a2.400 2.400 0 0 1 3.400 0zM14.500 12.500l2-2M11.500 9.500l2-2M8.500 6.500l2-2M17.500 15.500l2-2',
    area: 'M4 4h16v16H4zM4 9h5V4M9 20v-5h6v5',
    trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6',
    edit: 'M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M18.500 2.500a2.100 2.100 0 0 1 3 3L12 15l-4 1 1-4z',
    reply: 'M9 17l-5-5 5-5M4 12h11a5 5 0 0 1 5 5v2',
    lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
    unlock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 7.800-1.200',
    bookmark: 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z',
    book: 'M4 19.500A2.500 2.500 0 0 1 6.500 17H20M6.500 2H20v20H6.500A2.500 2.500 0 0 1 4 19.500v-15A2.500 2.500 0 0 1 6.500 2z',
    attach: 'M21.400 11.600l-8.500 8.500a6 6 0 0 1-8.500-8.500l8.600-8.500a4 4 0 0 1 5.600 5.700l-8.500 8.500a2 2 0 0 1-2.800-2.900l7.800-7.700',
    layers: 'M12 2L2 7l10 5 10-5zM2 17l10 5 10-5M2 12l10 5 10-5',
    person: 'M12 5.500a1.700 1.700 0 1 0 0-3.400 1.700 1.700 0 0 0 0 3.400zM4 8l8 1.500L20 8M12 9.500v5M12 14.500L8 22M12 14.500L16 22',
    shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4',
    sign: 'M3 18c3-6 5-9 7-9 3 0-2 8 1 8 2 0 3-3 5-3 1.500 0 1 2 5 2M3 21h18',
    moon: 'M21 12.800A9 9 0 1 1 11.200 3 7 7 0 0 0 21 12.800z',
    present: 'M2 3h20v13H2zM12 16v5M8 21h8M10 7l5 2.500-5 2.500z',
    speaker: 'M11 5L6 9H2v6h4l5 4zM15.500 8.500a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14',
    pause: 'M7 4h3v16H7zM14 4h3v16h-3z',
    play: 'M6 4l14 8-14 8z',
    stop: 'M6 6h12v12H6z',
    info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-4M12 8h.01',
    warning: 'M10.300 3.900L1.800 18a2 2 0 0 0 1.700 3h17a2 2 0 0 0 1.700-3L13.700 3.900a2 2 0 0 0-3.400 0zM12 9v4M12 17h.01',
    globe: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM2 12h20M12 2a15.300 15.300 0 0 1 0 20 15.300 15.300 0 0 1 0-20z',
    folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
    file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6',
    filePlus: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M12 11v7M8.500 14.500h7',
    clipboard: 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2M9 2h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z',
    sparkle: 'M12 3l1.900 5.100L19 10l-5.100 1.900L12 17l-1.900-5.100L5 10l5.100-1.900zM19 15v4M17 17h4M5 3v4M3 5h4',
    scanner: 'M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M3 12h18',
    qr: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3M21 14v3M14 21h3M21 21h.01',
    copy: 'M9 9h12v12H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
    download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
    upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
    eye: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    eyeOff: 'M17.900 17.900A10 10 0 0 1 12 20c-7 0-11-8-11-8a18 18 0 0 1 5.100-5.900M9.900 4.200A9 9 0 0 1 12 4c7 0 11 8 11 8a18 18 0 0 1-2.200 3.200M1 1l22 22',
    pin: 'M12 17v5M9 3h6l-1 7 4 4H6l4-4z',
    link: 'M10 13a5 5 0 0 0 7.500.500l3-3a5 5 0 0 0-7-7l-1.700 1.700M14 11a5 5 0 0 0-7.500-.500l-3 3a5 5 0 0 0 7 7l1.700-1.700',
    form: 'M3 4h18v16H3zM7 9h10M7 14h5',
    paragraph: 'M4 6h16M4 10h16M4 14h16M4 18h9',
    number: 'M4 9h16M4 15h16M10 3L8 21M16 3l-2 18',
    calendar: 'M4 5h16v16H4zM4 10h16M8 3v4M16 3v4',
    checkbox: 'M4 4h16v16H4zM8 12l3 3 5-6',
    radio: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
    dropdown: 'M2 7h20v10H2zM13.5 11l2.500 2.500 2.500-2.500',
    list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
    button: 'M2 8h20v8H2zM8 12h8',
    table: 'M3 4h18v16H3zM3 10h18M3 15h18M10 4v16',
    italic: 'M19 4h-9M14 20H5M15 4L9 20',
    textLeft: 'M4 5h16M4 10h10M4 15h16M4 20h8',
    textCenter: 'M4 5h16M7 10h10M4 15h16M8 20h8',
    textRight: 'M4 5h16M10 10h10M4 15h16M12 20h8',
    textJustify: 'M4 5h16M4 10h16M4 15h16M4 20h16',
    eraser: 'M7 21l-4.300-4.300a2 2 0 0 1 0-2.800L13 3.600a2 2 0 0 1 2.800 0l5.600 5.600a2 2 0 0 1 0 2.800L12 21M22 21H7M5.500 11l8.500 8.500',
    crop: 'M6 2v16h16M2 6h16v16',
    flipH: 'M12 3v18M8 7l-5 10h5zM16 7l5 10h-5z',
    flipV: 'M3 12h18M7 8l10-5v5zM7 16l10 5v-5z',
    toFront: 'M8 8h12v12H8zM16 4H4v12',
    toBack: 'M4 4h12v12H4zM20 8v12H8',
    alignLeft: 'M4 3v18M8 7h12M8 16h7',
    alignCenter: 'M12 3v18M6 7h12M8 16h8',
    alignRight: 'M20 3v18M4 7h12M9 16h7',
    alignTop: 'M3 4h18M7 8v12M16 8v7',
    alignMiddle: 'M3 12h18M7 6v12M16 8v8',
    alignBottom: 'M3 20h18M7 4v12M16 9v7',
    sameWidth: 'M4 4v16M20 4v16M4 8h16M7 16h10M9.500 13.500L7 16l2.500 2.500M14.500 13.500L17 16l-2.500 2.500',
    sameHeight: 'M4 4h16M4 20h16M8 4v16M16 7v10M13.500 9.500L16 7l2.500 2.500M13.500 14.500L16 17l2.500-2.500',
    spreadX: 'M3 3v18M21 3v18M9 8h6v8H9z',
    spreadY: 'M3 3h18M3 21h18M8 9h8v6H8z',
    grip: 'M9 5h.01M9 12h.01M9 19h.01M15 5h.01M15 12h.01M15 19h.01',
    grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    tools: 'M14.700 6.300a4 4 0 0 0 5 5L12 19a2.100 2.100 0 0 1-3-3l7.700-7.700M14.700 6.300L17 4',
    refresh: 'M23 4v6h-6M1 20v-6h6M3.500 9a9 9 0 0 1 14.900-3.400L23 10M1 14l4.600 4.400A9 9 0 0 0 20.500 15',
    bold: 'M6 4h8a4 4 0 0 1 0 8H6zM6 12h9a4 4 0 0 1 0 8H6z',
    filter: 'M3 4h18l-7 8.500V19l-4 2v-8.500z',
    settings: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
  };

  function icon(name, size = 16) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', size);
    svg.setAttribute('height', size);
    svg.setAttribute('class', 'ico');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[name] || ICONS.file);
    svg.append(path);
    return svg;
  }

  /** Tooltip sekaligus nama aksesibel, tanpa pintasannya. Tombol yang artinya berganti diberi nama baru di sini juga. */
  function rename(node, label) {
    node.title = label;
    node.setAttribute('aria-label', label.replace(/\s*\(.*\)$/, ''));
  }

  function iconButton(name, label, onclick, props = {}) {
    const { text, ...rest } = props;
    const node = el('button.tb', { type: 'button', onclick, ...rest }, icon(name), text ? el('span', {}, text) : null);
    rename(node, label);
    return node;
  }

  /** Tombol yang bisa menyala: tampak dari warnanya dan disebut "ditekan" oleh pembaca layar. */
  function press(node, on) {
    node.classList.toggle('on', on);
    node.setAttribute('aria-pressed', String(on));
  }

  const spoken = el('div.sr', { 'aria-live': 'polite' });
  document.body.append(spoken);
  let toSay = [];
  let sayTimer = 0;
  /** Kabar yang hanya untuk pembaca layar. Yang datang hampir bersamaan digabung, dan setiap kabar diucapkan sekali. */
  function say(text) {
    toSay.push(text);
    clearTimeout(sayTimer);
    sayTimer = setTimeout(() => {
      spoken.textContent = toSay.join(' ');
      toSay = [];
      sayTimer = setTimeout(() => (spoken.textContent = ''), 4000); // supaya kabar yang sama nanti terdengar lagi
    }, 120);
  }

  /** Bilah kemajuan; show(0..1), atau show(null) selama jumlahnya belum diketahui. */
  function progressTrack(label) {
    const fill = el('div.progress-fill');
    const node = el('div.progress-track', { role: 'progressbar', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, hidden: true }, fill);
    node.show = (part) => {
      node.hidden = part === null;
      const percent = Math.min(100, (part || 0) * 100);
      fill.style.width = `${percent}%`;
      node.setAttribute('aria-valuenow', Math.round(percent));
    };
    return node;
  }

  const debounce = (fn, ms) => {
    let timer;
    const run = (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
    run.cancel = () => clearTimeout(timer);
    return run;
  };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const baseName = (filePath) => String(filePath || '').split(/[\\/]/).pop();
  const stem = (filePath) => baseName(filePath).replace(/\.[^.]+$/, '');
  const dirName = (filePath) => String(filePath || '').replace(/[\\/][^\\/]*$/, '');
  const formatDate = (value, withTime = true) => {
    const d = value ? new Date(value) : null;
    if (!d || Number.isNaN(+d)) return '';
    return new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}) }).format(d);
  };

  const timeOnly = new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit' });
  /** Waktu yang dekat dalam bahasa sehari-hari: "Hari ini 21.46", "Kemarin 08.10", selebihnya tanggal. */
  const formatWhen = (value, { short = false } = {}) => {
    const d = value ? new Date(value) : null;
    if (!d || Number.isNaN(+d)) return '';
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
    if (days === 0) return short ? timeOnly.format(d) : `Hari ini ${timeOnly.format(d)}`;
    if (days === 1) return short ? 'Kemarin' : `Kemarin ${timeOnly.format(d)}`;
    return formatDate(d, false);
  };

  // ---------------------------------------------------------------------------
  // Menu pop-up
  // ---------------------------------------------------------------------------
  let openMenuNode = null;
  function closeMenu() {
    openMenuNode?.cleanup();
    openMenuNode = null;
  }

  const menuItems = (items) =>
    items.filter(Boolean).map((item) => {
      if (item === '-') return el('div.pop-sep');
      if (item.node) return item.node;
      if (item.heading) return el('div.pop-heading', {}, item.heading);
      if (item.columns) return el('div.pop-columns', {}, item.columns.map((group) => el('div.pop-group', {}, menuItems(group))));
      return el(
        `button.pop-item${item.danger ? '.danger' : ''}`,
        {
          type: 'button',
          role: item.checked === undefined ? 'menuitem' : 'menuitemcheckbox',
          'aria-checked': item.checked === undefined ? null : String(Boolean(item.checked)),
          disabled: Boolean(item.disabled),
          title: item.title,
          onclick: () => {
            closeMenu();
            item.action?.();
          },
        },
        el('span.pop-icon', {}, item.checked ? icon('check', 14) : item.icon ? icon(item.icon, 15) : null),
        el('span.pop-label', {}, item.label),
        item.shortcut ? el('kbd', {}, item.shortcut) : null
      );
    });

  /**
   * @param at  elemen jangkar atau { x, y } layar
   * @param items [{ label, icon, shortcut, checked, disabled, danger, action } | '-' | { heading } | { node } | { columns: [items, …] }]
   */
  function menu(at, items) {
    const sameAnchor = openMenuNode?.anchor && openMenuNode.anchor === at;
    closeMenu();
    if (sameAnchor) return;
    const anchor = at instanceof Element ? at : null;
    const list = el('div.pop-menu', { role: 'menu', tabIndex: -1, 'aria-label': anchor?.getAttribute('aria-label') || anchor?.textContent.trim() || 'Pilihan' }, menuItems(items));
    anchor?.setAttribute('aria-expanded', 'true');
    document.body.append(list);
    const anchorRect = at instanceof Element ? at.getBoundingClientRect() : null;
    const box = list.getBoundingClientRect();
    let x = anchorRect ? anchorRect.left : at.x;
    let y = anchorRect ? anchorRect.bottom + 4 : at.y;
    if (x + box.width > innerWidth - 8) x = anchorRect ? Math.max(8, anchorRect.right - box.width) : innerWidth - box.width - 8;
    if (y + box.height > innerHeight - 8) y = anchorRect && anchorRect.top - box.height - 4 > 8 ? anchorRect.top - box.height - 4 : Math.max(8, innerHeight - box.height - 8);
    list.style.left = `${Math.max(8, x)}px`;
    list.style.top = `${y}px`;
    const previousFocus = document.activeElement;
    const onDown = (e) => {
      if (!list.contains(e.target) && !(at instanceof Element && at.contains(e.target))) closeMenu();
    };
    const onKey = (e) => {
      const buttons = [...list.querySelectorAll('.pop-item:not(:disabled)')];
      const index = buttons.indexOf(document.activeElement);
      if (e.key === 'Escape') closeMenu();
      else if (e.key === 'ArrowDown') buttons[(index + 1) % buttons.length]?.focus();
      else if (e.key === 'ArrowUp') buttons[(index - 1 + buttons.length) % buttons.length]?.focus();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('blur', closeMenu);
    list.addEventListener('keydown', onKey);
    list.focus({ preventScroll: true });
    openMenuNode = {
      anchor,
      cleanup() {
        anchor?.removeAttribute('aria-expanded');
        document.removeEventListener('pointerdown', onDown, true);
        window.removeEventListener('blur', closeMenu);
        if (list.contains(document.activeElement)) previousFocus?.focus?.({ preventScroll: true });
        list.remove();
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Dialog
  // ---------------------------------------------------------------------------
  const dialogs = [];
  let nextField = 1; // nomor untuk id yang menghubungkan isian dan pesan dengan labelnya

  /**
   * Dialog modal. `actions` [{ label, primary, danger, value, run }]; run yang mengembalikan false
   * menahan dialog tetap terbuka. Promise selesai dengan value tombol, atau null bila ditutup.
   */
  function dialog({ title, body, actions = [{ label: 'Tutup', value: null }], width = 480, onOpen, className = '' }) {
    return new Promise((resolve) => {
      closeMenu();
      const previousFocus = document.activeElement;
      let finished = false;
      const finish = (value) => {
        if (finished) return;
        finished = true;
        dialogs.splice(dialogs.indexOf(entry), 1);
        backdrop.remove();
        previousFocus?.focus?.({ preventScroll: true });
        resolve(value);
      };
      const buttons = actions.map((a) =>
        el(
          `button.btn${a.primary ? '.btn-primary' : ''}${a.danger ? '.btn-danger' : ''}`,
          {
            type: 'button',
            onclick: async (e) => {
              const button = e.currentTarget;
              if (a.run) {
                button.disabled = true;
                try {
                  if ((await a.run(entry)) === false) return;
                } finally {
                  button.disabled = false;
                }
              }
              finish(a.value === undefined ? a.label : a.value);
            },
          },
          a.label
        )
      );
      const head = el('h2.modal-title', {}, title);
      const panel = el(
        'div.modal.dlg',
        { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, style: { maxWidth: `${width}px` } },
        el('div.modal-header', {}, head, iconButton('close', 'Tutup', () => finish(null))),
        el(`div.dlg-body${className ? `.${className}` : ''}`, {}, body),
        buttons.length ? el('div.dlg-actions', {}, buttons) : null
      );
      // Fokusnya langsung ke tombol atau isian, jadi isi pesannya harus ikut dibacakan bersama judulnya.
      const messages = [...panel.querySelectorAll('.dlg-body > .dlg-text')];
      for (const node of messages) node.id ||= `pesan-${nextField++}`;
      if (messages.length) panel.setAttribute('aria-describedby', messages.map((node) => node.id).join(' '));
      const backdrop = el('div.modal-backdrop.open', { onpointerdown: (e) => (backdrop.pressed = e.target === backdrop), onclick: (e) => e.target === backdrop && backdrop.pressed && finish(null) }, panel);
      const entry = { close: finish, panel, title: head };
      // Klik kedua dari klik ganda yang membuka dialog ini bukan jawaban, di latar maupun di tombol yang kebetulan ada di bawah penunjuk.
      let clicked = false;
      backdrop.addEventListener(
        'click',
        (e) => {
          clicked ||= e.detail < 2;
          if (clicked) return;
          e.preventDefault();
          e.stopPropagation();
        },
        true
      );
      panel.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.matches('input:not([type=checkbox]):not([type=radio]), select')) {
          const primary = panel.querySelector('.dlg-actions .btn-primary:not(:disabled)');
          if (primary) {
            e.preventDefault();
            primary.click();
          }
        }
        if (e.key === 'Tab') trapFocus(e, panel);
      });
      dialogs.push(entry);
      document.body.append(backdrop);
      onOpen?.(entry);
      if (!panel.contains(document.activeElement)) {
        (panel.querySelector('[autofocus], .dlg-body input:not([type=hidden]), .dlg-body select, .dlg-body textarea') || panel.querySelector('.dlg-actions .btn-primary') || panel.querySelector('.dlg-actions .btn:last-child') || panel.querySelector('button'))?.focus();
      }
    });
  }

  function trapFocus(e, root) {
    const items = [...root.querySelectorAll('button, input, select, textarea, a[href], [tabindex="0"]')].filter((n) => !n.disabled && n.offsetParent !== null);
    if (!items.length) return;
    const edge = e.shiftKey ? items[0] : items[items.length - 1];
    if (document.activeElement === edge) {
      e.preventDefault();
      (e.shiftKey ? items[items.length - 1] : items[0]).focus();
    }
  }

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape') return;
      if (openMenuNode) closeMenu();
      else if (dialogs.length) dialogs[dialogs.length - 1].close(null);
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true
  );

  /** Konfirmasi singkat. Mengembalikan true bila tombol utama dipilih. */
  const confirm = (title, message, { ok = 'Lanjutkan', cancel = 'Batal', danger = false } = {}) =>
    dialog({
      title,
      body: el('p.dlg-text', {}, message),
      width: 440,
      actions: [
        { label: cancel, value: false },
        { label: ok, value: true, primary: !danger, danger },
      ],
    }).then(Boolean);

  /** Minta satu nilai teks. Mengembalikan null bila dibatalkan. */
  async function prompt(title, { label, value = '', placeholder = '', type = 'text', ok = 'OK', hint = '', validate } = {}) {
    const input = el('input.input', { type, value, placeholder, autocomplete: 'off', id: `isian-${nextField++}`, 'aria-label': label ? null : title });
    const error = el('div.field-error', { role: 'alert' });
    const done = await dialog({
      title,
      width: 420,
      body: [el('div.field', {}, label ? el('label', { htmlFor: input.id }, label) : null, input, hint ? el('div.field-hint', {}, hint) : null, error)],
      onOpen: () => setTimeout(() => input.select(), 0),
      actions: [
        { label: 'Batal', value: false },
        {
          label: ok,
          value: true,
          primary: true,
          run: async () => {
            const message = await validate?.(input.value);
            error.textContent = message || '';
            return !message;
          },
        },
      ],
    });
    return done ? input.value : null;
  }

  // ---------------------------------------------------------------------------
  // Kotak isian siap pakai
  // ---------------------------------------------------------------------------
  const field = (label, control, hint) => {
    const input = control.matches('input, select, textarea') ? control : control.querySelector('input, select, textarea');
    if (input) input.id ||= `isian-${nextField++}`;
    return el('div.field', {}, el('label', { htmlFor: input?.id }, label), control, hint ? el('div.field-hint', {}, hint) : null);
  };
  const select = (options, value, onchange) => {
    const node = el('select.select', { onchange: () => onchange?.(node.value) }, options.map(([v, text]) => el('option', { value: v }, text)));
    node.value = String(value);
    return node;
  };
  const checkbox = (label, checked, onchange) => {
    const input = el('input', { type: 'checkbox', checked: Boolean(checked), onchange: () => onchange?.(input.checked) });
    const node = el('label.check-line', {}, input, el('span', {}, label));
    node.input = input;
    return node;
  };

  /** Kendali buatan sendiri mengabarkan perubahan seperti input biasa, sehingga cukup didengarkan dari induknya. */
  const announce = (node) => node.dispatchEvent(new Event('change', { bubbles: true }));

  /** Pilihan berbentuk tombol berjajar. */
  function segments(label, options, value, onchange) {
    const node = el(
      'div.seg',
      { role: 'radiogroup', 'aria-label': label },
      options.map(([key, text]) =>
        el('button.seg-item', { type: 'button', role: 'radio', dataset: { key }, onclick: () => pick(key) }, text)
      )
    );
    const pick = (key, quiet = false) => {
      node.value = key;
      for (const b of node.children) {
        b.classList.toggle('on', b.dataset.key === key);
        b.setAttribute('aria-checked', String(b.dataset.key === key));
      }
      if (quiet) return;
      onchange?.(key);
      announce(node);
    };
    node.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const at = options.findIndex(([key]) => key === node.value);
      const next = options[(at + step + options.length) % options.length][0];
      pick(next);
      node.querySelector('.on').focus();
    });
    node.set = (key) => pick(key, true);
    pick(value, true);
    return node;
  }

  const COLORS = [['#facc15', 'Kuning'], ['#4ade80', 'Hijau muda'], ['#38bdf8', 'Biru langit'], ['#f472b6', 'Merah muda'], ['#fb923c', 'Jingga'], ['#dc2626', 'Merah'], ['#2563eb', 'Biru'], ['#059669', 'Hijau'], ['#7c3aed', 'Ungu'], ['#111827', 'Hitam'], ['#6b7280', 'Abu-abu'], ['#ffffff', 'Putih']];
  const HUES = [[15, 'Merah'], [42, 'Jingga'], [68, 'Kuning'], [165, 'Hijau'], [192, 'Toska'], [255, 'Biru'], [292, 'Ungu'], [340, 'Merah muda'], [361, 'Merah']];
  /** Nama warna untuk tooltip dan pembaca layar. Warna di luar daftar cepat dinamai menurut rona dan terangnya. */
  function colorName(hex) {
    if (!hex) return 'Tanpa warna';
    const listed = COLORS.find(([value]) => value === hex.toLowerCase());
    if (listed) return listed[1];
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
    const [top, low] = [Math.max(r, g, b), Math.min(r, g, b)];
    const [light, spread] = [(top + low) / 2, top - low];
    if (light > 0.96) return 'Putih';
    if (light < 0.08) return 'Hitam';
    if (spread < 0.09) return light < 0.3 ? 'Abu-abu tua' : light > 0.75 ? 'Abu-abu muda' : 'Abu-abu';
    const hue = (60 * (top === r ? (g - b) / spread + 6 : top === g ? (b - r) / spread + 2 : (r - g) / spread + 4)) % 360;
    const [, name] = HUES.find(([end]) => hue < end);
    return light < 0.3 ? `${name} tua` : light > 0.78 && name !== 'Merah muda' ? `${name} pucat` : name;
  }

  /** Tombol warna dengan pilihan cepat dan pemilih warna sistem. `allowNone` menambah "tanpa warna". */
  function colorButton({ label, value, allowNone = false, onchange }) {
    const swatch = el('span.swatch');
    const paint = (v) => {
      swatch.style.background = v || 'transparent';
      swatch.classList.toggle('none', !v);
      node.title = `${label}: ${v === undefined ? 'Beragam' : colorName(v)}`;
      node.setAttribute('aria-label', node.title);
    };
    const node = el(
      'button.tb.color-btn',
      {
        type: 'button',
        onclick: () => {
          const pick = (v) => {
            closeMenu();
            node.value = v;
            paint(v);
            onchange?.(v);
            announce(node);
          };
          const custom = el('input', { type: 'color', value: node.value || '#2563eb', onchange: () => pick(custom.value) });
          const grid = el(
            'div.color-grid',
            {},
            [...COLORS.map(([value]) => value), ...(allowNone ? [null] : [])].map((c) => el(`button.swatch${c ? '' : '.none'}`, { type: 'button', title: colorName(c), 'aria-label': colorName(c), style: { background: c || '' }, onclick: () => pick(c) }))
          );
          menu(node, [{ heading: label }, { node: grid }, { node: el('label.color-custom', {}, 'Warna lain', custom) }]);
        },
      },
      swatch
    );
    node.value = value;
    node.set = (v) => {
      node.value = v;
      paint(v);
    };
    paint(value);
    return node;
  }

  /** Gambar RGBA (atau gambar jadi) dari mesin PDF ke canvas. */
  function paintCanvas(canvas, { width, height, data, image }) {
    canvas.width = width;
    canvas.height = height;
    if (image) {
      canvas.getContext('2d').drawImage(image, 0, 0, width, height);
      return canvas;
    }
    const pixels = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data.buffer ?? data, data.byteOffset ?? 0, width * height * 4);
    canvas.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0);
    return canvas;
  }

  Object.assign(S, {
    ui: { el, add, icon, iconButton, rename, press, say, progressTrack, menu, closeMenu, dialog, confirm, prompt, field, select, checkbox, segments, colorButton, announce, paintCanvas, debounce, clamp, baseName, stem, dirName, formatDate, formatWhen, isDialogOpen: () => dialogs.length > 0 || Boolean(document.querySelector('.modal-backdrop.open')) },
  });
})();

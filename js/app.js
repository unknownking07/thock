/* Thock — The Board. Orchestration: layout, press mechanics, tooltip, panel. */

import {loadCachedMarket, refreshMarket, fetchByIds, searchCoins, catLabel, fmtPrice, fmtBig, fmtSupply, fmtPct, fmtKeyPct, storyShort, storyLong} from './data.js';
import {SWITCHES, synth} from './sounds.js';

const $ = (s, el = document) => el.querySelector(s);
const board = $('#board');
const listEl = $('#list');
const tipEl = $('#tooltip');
const panelEl = $('#panel');
const backdropEl = $('#panel-backdrop');
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem('thock.' + k)) ?? d; } catch { return d; } },
  set: (k, v) => {
    const j = JSON.stringify(v);
    try { localStorage.setItem('thock.' + k, j); } catch {
      try {                                      // storage full — evict the big market cache (rebuilt on next poll) and retry
        localStorage.removeItem('thock.data');
        localStorage.setItem('thock.' + k, j);
      } catch (e) { console.warn('thock: could not persist', k, e); }
    }
  },
};

const state = {
  coins: [], byId: new Map(), catStats: new Map(), totalMcap: 0,
  source: '—', at: 0, stale: false,
  sw: (() => { const s = store.get('switch', 'keychron'); return SWITCHES[s] ? s : 'keychron'; })(),
  finish: store.get('finish', 'matte') === 'glass' ? 'glass' : 'matte',
  muted: store.get('muted', false),
  view: 'board', filter: 'all',
  hot: null, latched: null, panelId: null,
  /* custom boards & watchlist */
  boards: (() => { const b = store.get('boards', []); return Array.isArray(b) ? b.filter(x => x && x.id && x.name && Array.isArray(x.keys)) : []; })(),
  watchlist: (() => { const w = store.get('watchlist', []); return Array.isArray(w) ? w.filter(x => typeof x === 'string') : []; })(),
  activeBoard: store.get('activeBoard', 'all'),
  editing: false,
  extra: new Map(),                            // coins outside the top 100, fetched on demand
  backlight: (() => { const b = store.get('backlight', 'off'); return ['off', 'white', 'rgb', 'market', 'reactive'].includes(b) ? b : 'off'; })(),
  kbLayout: store.get('kbLayout', 'mac') === 'win' ? 'win' : 'mac',
  oskSet: store.get('oskSet', 'board'),        // notes keyboard keycap set (validated at paint time)
  tf: (() => { const t = store.get('tf', '24h'); return ['1h', '24h', '7d', '30d'].includes(t) ? t : '24h'; })(),
  alerts: (() => {                             // [{cid, px, dir: 'above'|'below'}] — one-shot price bells
    const a = store.get('alerts', []);
    return Array.isArray(a) ? a.filter(x => x && x.cid && x.px > 0 && ['above', 'below'].includes(x.dir)) : [];
  })(),
  ambient: store.get('ambient', false) === true,   // soft clacks on live price moves
  private: false,                                  // blur dollar amounts (session-only, never persisted)
  notes: (() => {                              // coin id → free-text note
    const n = store.get('notes', {});
    const o = {};
    if (n && typeof n === 'object') {
      for (const [k, v] of Object.entries(n)) if (typeof v === 'string' && v.trim()) o[k] = v;
    }
    return o;
  })(),
  holdings: (() => {                           // coin id → {amt, cost} (cost = avg buy price, optional)
    const h = store.get('holdings', {});
    const o = {};
    if (h && typeof h === 'object') {
      for (const [k, v] of Object.entries(h)) {
        if (typeof v === 'number' && v > 0 && isFinite(v)) {
          o[k] = {amt: v, cost: null};         // migrate the old plain-number format
        } else if (v && typeof v === 'object') {
          const amt = Number(v.amt), cost = Number(v.cost);
          if (amt > 0 && isFinite(amt)) o[k] = {amt, cost: cost > 0 && isFinite(cost) ? cost : null};
        }
      }
    }
    return o;
  })(),
  colorway: (() => {                           // pastel keycap colorway over any board
    const c = store.get('colorway', null);
    return typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c : null;
  })(),
};

const curBoard = () => state.boards.find(b => b.id === state.activeBoard) || null;
const saveBoards = () => store.set('boards', state.boards);
const isHearted = (id) => state.watchlist.includes(id);

const MOVERS_N = 12;
function moversSplit() {
  const up = [], down = [];
  for (const c of state.coins) {
    const v = tfChg(c);
    if (v == null) continue;
    if (v > 0) up.push(c); else if (v < 0) down.push(c);
  }
  up.sort((a, b) => tfChg(b) - tfChg(a));        // loudest gainer leads
  down.sort((a, b) => tfChg(a) - tfChg(b));      // hardest rekt leads
  return {up: up.slice(0, MOVERS_N), down: down.slice(0, MOVERS_N)};
}

function boardCoins() {
  if (state.activeBoard === 'movers') {
    const m = moversSplit();
    return [...m.up, ...m.down];
  }
  if (state.activeBoard === 'watchlist') {
    return state.watchlist.map(id => state.byId.get(id)).filter(Boolean)
      .sort((a, b) => b.mcap - a.mcap);
  }
  if (state.activeBoard === 'portfolio') {
    return Object.keys(state.holdings).map(id => state.byId.get(id)).filter(Boolean)
      .sort((a, b) => state.holdings[b.id].amt * b.price - state.holdings[a.id].amt * a.price);
  }
  const b = curBoard();
  if (b) return b.keys.map(k => state.byId.get(k.id)).filter(Boolean);
  return state.coins;
}

/* ids referenced by boards/watchlist/holdings that the top-100 payload doesn't carry */
function referencedExtraIds() {
  const top = new Set(state.coins.map(c => c.id));
  const need = new Set();
  for (const b of state.boards) for (const k of b.keys) if (!top.has(k.id)) need.add(k.id);
  for (const id of state.watchlist) if (!top.has(id)) need.add(id);
  for (const id of Object.keys(state.holdings)) if (!top.has(id)) need.add(id);
  return [...need];
}

/* ————— portfolio bag ————— */

const saveHoldings = () => store.set('holdings', state.holdings);
const money = (x) => (x >= 0 ? '+' : '−') + fmtBig(Math.abs(x));

/* holding amounts: "3", "1,250", "0.5", "0.000123", "1.2M" */
const fmtAmt = (a) => {
  if (a == null || !isFinite(a)) return '—';
  if (a >= 1e6) return fmtSupply(a);
  if (Number.isInteger(a)) return a.toLocaleString('en-US');
  if (a >= 100) return (+a.toFixed(1)).toLocaleString('en-US');
  if (a >= .0001) return String(+a.toFixed(a >= 1 ? 2 : 6));
  return String(+a.toPrecision(2));
};

function bagOf(c) {
  const h = state.holdings[c.id];
  if (!h) return null;
  const now = h.amt * c.price;
  const prev = h.amt * c.price / (1 + (c.chg24 || 0) / 100);
  const out = {amt: h.amt, cost: h.cost, now, pnl: now - prev, all: null, allPct: null};
  if (h.cost) {
    out.all = (c.price - h.cost) * h.amt;
    out.allPct = (c.price - h.cost) / h.cost * 100;
  }
  return out;
}

function bagTotals() {
  let now = 0, prev = 0, costSum = 0, allPnl = 0, hasCost = false;
  for (const [id, h] of Object.entries(state.holdings)) {
    const c = state.byId.get(id);
    if (!c) continue;
    now += h.amt * c.price;
    prev += h.amt * c.price / (1 + (c.chg24 || 0) / 100);
    if (h.cost) {
      hasCost = true;
      costSum += h.amt * h.cost;
      allPnl += (c.price - h.cost) * h.amt;
    }
  }
  if (now <= 0) return null;
  return {
    now, pnl: now - prev, pct: prev ? (now - prev) / prev * 100 : 0,
    all: hasCost ? allPnl : null,
    allPct: hasCost && costSum ? allPnl / costSum * 100 : null,
  };
}

const bagLine = (b) => {
  let s = `≈ ${fmtBig(b.now)} <span class="${b.pnl >= 0 ? 'up' : 'down'}">${money(b.pnl)} today</span>`;
  if (b.all != null) s += `<br><span class="${b.all >= 0 ? 'up' : 'down'}">${money(b.all)} all-time (${fmtPct(b.allPct)})</span>`;
  return s;
};

async function refreshExtras() {
  const ids = referencedExtraIds();
  if (!ids.length) { state.extra.clear(); return; }
  try {
    const coins = await fetchByIds(ids);
    state.extra = new Map(coins.map(c => [c.id, c]));
    indexCoins();
    checkAlerts();                             // alerts can live on coins beyond the top 100
    for (const k of board.querySelectorAll('.key')) {
      const c = state.byId.get(k.dataset.id);
      if (c) paintKey(k, c);
    }
  } catch {}
}

/* ————— colors & themes ————— */

/* per-board keycap material: neutral cap + up/down tint targets */
const THEMES = {
  holypanda: {neutral: [248, 247, 243], up: [140, 172, 124], down: [205, 108, 94]},
  keychron:  {neutral: [243, 240, 231], up: [151, 175, 133], down: [199, 110, 96]},
  hhkb:     {neutral: [62, 61, 57],    up: [104, 138, 90],  down: [184, 84, 72], dark: true},
  nuphy:    {neutral: [250, 250, 252], up: [130, 190, 142], down: [230, 106, 94]},
  modelm:   {neutral: [226, 222, 209], up: [138, 156, 114], down: [190, 100, 82]},
  razer:    {neutral: [36, 39, 36],    up: [70, 168, 56],   down: [206, 70, 60],  dark: true},
};

/* keycap sets for the notes keyboard — [bg, legend] per role, GMK-inspired */
const KEYCAPS = {
  board:     {name: 'MATCH BOARD'},
  n9009:     {name: '9009',       alpha: ['#dcd6c8', '#514e45'], mod: ['#b5afa1', '#514e45'], accent: ['#7d9b77', '#f2f0e6'], case: '#a29c8e'},
  olivia:    {name: 'OLIVIA',     alpha: ['#2e2b2d', '#e6bcab'], mod: ['#262327', '#e6bcab'], accent: ['#e6bcab', '#4a3d38'], case: '#1d1b1d', spaceAccent: true},
  dolch:     {name: 'DOLCH',      alpha: ['#4d5157', '#e6e9e4'], mod: ['#34373c', '#c9cfc8'],                                case: '#2b2d30'},
  bento:     {name: 'BENTO',      alpha: ['#f1e9d6', '#4c4536'], mod: ['#3e4a63', '#f1e9d6'], accent: ['#e08a67', '#fff4e8'], case: '#37425c'},
  laser:     {name: 'LASER',      alpha: ['#453763', '#7de8e0'], mod: ['#2d2247', '#f28ad4'], accent: ['#c357a2', '#ffe6f6'], case: '#221a35'},
  milkshake: {name: 'MILKSHAKE',  alpha: ['#fdfbf2', '#57524c'], mod: ['#a5d8c6', '#3f5f52'], case: '#efeae0',
              modCycle: [['#a5d8c6', '#3f5f52'], ['#f6c1cd', '#7c4552'], ['#bcc3ea', '#48507e'], ['#f8d8a8', '#7a5c33']]},
  botanical: {name: 'BOTANICAL',  alpha: ['#e2e8e0', '#404c44'], mod: ['#9cb6a4', '#2e3a32'], accent: ['#6b8873', '#edf1ec'], case: '#87a08d'},
  wob:       {name: 'WOB',        alpha: ['#1d1d1f', '#f2f2ee'], mod: ['#151517', '#f2f2ee'],                                case: '#101012'},
};

/* timeframes the rotary knob steps through */
const TFS = [
  {id: '1h',  label: '1H',  key: 'chg1',  angle: -135, word: 'in the last hour'},
  {id: '24h', label: '24H', key: 'chg24', angle: -45,  word: 'today'},
  {id: '7d',  label: '7D',  key: 'chg7',  angle: 45,   word: 'this week'},
  {id: '30d', label: '30D', key: 'chg30', angle: 135,  word: 'this month'},
];
const tfNow = () => TFS.find(t => t.id === state.tf) || TFS[1];
const tfChg = (c) => c[tfNow().key];
const themeOf = (id) => {
  const base = THEMES[id] || THEMES.keychron;
  return state.colorway ? {...base, neutral: hexRGB(state.colorway)} : base;
};
const lerp = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

function hexRGB(h) {
  h = h.replace('#', '');
  if (h.length === 3) h = [...h].map(x => x + x).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function tintOf(chg, boardId = state.sw, customRGB = null) {
  const th = themeOf(boardId);
  const t = Math.pow(clamp(Math.abs(chg || 0) / 6, 0, 1), .72);   // moves saturate a touch sooner (redder reds, greener greens)
  const c = customRGB || lerp(th.neutral, chg >= 0 ? th.up : th.down, t);
  const lift = th.dark ? 7 : 9;
  const top = c.map(v => Math.min(255, v + lift));
  const glass = state.finish === 'glass';
  const cs = (arr) => glass ? `rgba(${arr},${th.dark ? .5 : .58})` : `rgb(${arr})`;
  let grad = `linear-gradient(180deg, ${cs(top)}, ${cs(c)})`;
  if (glass) {          /* baked specular sheen — cheap fake glass, no backdrop-filter per key */
    grad = `linear-gradient(115deg, rgba(255,255,255,.38), rgba(255,255,255,.04) 42%, transparent 62%, rgba(255,255,255,.08) 92%), ${grad}`;
  }
  return {
    grad,
    dir: chg >= 0 ? 'var(--up)' : 'var(--down)',
    lipO: Math.abs(chg || 0) >= .8 ? (th.dark ? .75 : .5) : 0,
  };
}

const dispSym = (sym) => sym.length > 6 ? sym.replace(/[_\-.].*$/, '').slice(0, 6) : sym;

/* CoinGecko serves /thumb/, /small/, /large/ variants of every coin image */
const logoUrl = (c, size = 'small') =>
  c.img ? c.img.replace(/"/g, '').replace('/large/', `/${size}/`) : '';
const logoTag = (c, cls, size = 'small', eager = false) =>
  c.img ? `<img class="${cls}" src="${logoUrl(c, size)}" alt=""${eager ? '' : ' loading="lazy"'} decoding="async" onerror="this.remove()">` : '';

/* ————— sparklines ————— */

let gradSeq = 0;
function sparkSVG(pts, w, h, {fill = false, dot = false} = {}) {
  if (!pts || pts.length < 2) pts = [1, 1];
  const step = Math.max(1, Math.floor(pts.length / 72));
  const sel = pts.filter((_, i) => i % step === 0);
  if (sel[sel.length - 1] !== pts[pts.length - 1]) sel.push(pts[pts.length - 1]);
  const min = Math.min(...sel), max = Math.max(...sel);
  const pad = (max - min) * .12 || Math.abs(max) * .002 || 1;
  const lo = min - pad, hi = max + pad;
  const X = i => (i / (sel.length - 1)) * w;
  const Y = v => h - ((v - lo) / (hi - lo)) * h;
  const d = sel.map((v, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join('');
  const color = sel[sel.length - 1] >= sel[0] ? 'var(--up)' : 'var(--down)';
  let inner = '';
  if (fill) {
    const id = 'sg' + (++gradSeq);
    inner += `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${sel[sel.length - 1] >= sel[0] ? '#5c7a4e' : '#b04436'}" stop-opacity=".16"/>
      <stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs>
      <path d="${d}L${w},${h}L0,${h}Z" fill="url(#${id})" stroke="none"/>`;
  }
  inner += `<path d="${d}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`;
  if (dot) {
    inner += `<circle cx="${w}" cy="${Y(sel[sel.length - 1]).toFixed(1)}" r="2.6" fill="${color}"/>`;
  }
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="max-width:100%">${inner}</svg>`;
}

/* ————— layout: market cap → keycap spans ————— */

const TIERS = [[8, 4], [6, 3], [5, 3], [4, 3], [4, 2], [3, 2], [2, 2], [2, 1], [1, 1]];

function currentCols() { return matchMedia('(max-width: 700px)').matches ? 10 : 20; }

function sizeClass(c, r) {
  if (c >= 6) return 'xl';
  if (c >= 4 && r >= 2) return 'lg';
  if (c >= 2 && r >= 2) return 'md';
  if (c >= 2) return 'sm';
  return 'xs';
}

function computeSpans(coins, cols, wOf = (c) => Math.pow(c.mcap, .58)) {
  const budget = cols * 13;
  const maxC = cols === 20 ? 8 : 4;
  const tiers = TIERS.filter(([c]) => c <= maxC);
  const wts = coins.map(wOf);
  const sum = wts.reduce((a, b) => a + b, 0) || 1;
  return coins.map((coin, i) => {
    const u = budget * wts[i] / sum;
    const [c, r] = tiers.find(([tc, tr]) => tc * tr <= Math.max(u, 1)) || [1, 1];
    return {coin, c, r, area: c * r};
  });
}

function buildBoard() {
  board.innerHTML = '<div class="glow" aria-hidden="true"><i></i></div>';
  const b = curBoard();
  const coins = boardCoins();
  const cfgOf = b ? new Map(b.keys.map(k => [k.id, k])) : null;
  if (!coins.length) {
    const msg = state.activeBoard === 'watchlist'
      ? 'Nothing hearted yet — open any coin and press its ♥ to build your watchlist.'
      : state.activeBoard === 'portfolio'
        ? 'No holdings yet — open any coin and set your amount in YOUR BAG.'
        : state.activeBoard === 'movers'
          ? 'No movement on this timeframe yet — turn the knob or wait for live data.'
          : b ? (state.editing ? '' : 'Empty board — press the ✎ pencil above, then add keys.')
              : 'The market didn\'t answer. Check your connection and reload.';
    if (msg) board.insertAdjacentHTML('beforeend', `<div class="board-error mono">${msg}</div>`);
  }
  if (state.activeBoard === 'movers' && coins.length) {
    const m = moversSplit();
    board.insertAdjacentHTML('beforeend', `<div class="pf-sum mv-sum">
      <span class="pf-chip mono up">▲ TOP ${m.up.length} GAINERS</span>
      <span class="pf-chip mono down">▼ TOP ${m.down.length} REKT</span>
      <span class="pf-chip mono pf-hint">keys sized by the move · ${tfNow().label} · turn the knob</span>
    </div>`);
  }
  if (state.activeBoard === 'portfolio') {
    const t = bagTotals();
    if (t) {
      const hist = store.get('baghist', []);
      const spark = Array.isArray(hist) && hist.length >= 2
        ? `<span class="pf-spark" title="Your bag — last ${hist.length} days">${sparkSVG(hist.map(h => h.v), 118, 26)}</span>` : '';
      board.insertAdjacentHTML('beforeend', `<div class="pf-sum">
        <span class="pf-total">${fmtBig(t.now)}</span>
        ${spark}
        <span class="pf-chip mono ${t.pnl >= 0 ? 'up' : 'down'}">${money(t.pnl)} today (${fmtPct(t.pct)})</span>
        ${t.all != null ? `<span class="pf-chip mono ${t.all >= 0 ? 'up' : 'down'}">${money(t.all)} all-time (${fmtPct(t.allPct)})</span>` : ''}
        <span class="pf-chip mono pf-hint">keys sized by your position</span>
        <button class="pf-share mono" title="Share your bag as an image">SHARE ↗</button>
      </div>`);
    }
  }
  if (knobEl) board.appendChild(knobEl);     // encoder in the top-right cell, keys flow around it
  const wOf = state.activeBoard === 'portfolio'
    ? (c) => Math.pow(Math.max((state.holdings[c.id]?.amt || 0) * c.price, 1e-6), .58)
    : state.activeBoard === 'movers'
      ? (c) => Math.pow(Math.abs(tfChg(c) ?? 0) + .25, .85)   // the louder the move, the bigger the key
      : undefined;
  for (const {coin, c, r} of computeSpans(coins, currentCols(), wOf)) {
    const cfg = cfgOf ? cfgOf.get(coin.id) : null;
    const [cc, rr] = (cfg && cfg.size) || [c, r];
    const area = cc * rr;
    const btn = document.createElement('button');
    btn.className = `key sz-${sizeClass(cc, rr)}`;
    btn.dataset.id = coin.id;
    btn.dataset.area = area;
    if (cfg && cfg.color) btn.dataset.color = cfg.color;
    btn.style.setProperty('--c', cc);
    btn.style.setProperty('--r', rr);
    const edit = state.editing && b
      ? `<span class="ek ek-x" data-act="remove" title="Remove key">✕</span>
         <span class="ek ek-min" data-act="smaller" title="Zoom out">−</span>
         <span class="ek ek-max" data-act="bigger" title="Zoom in">+</span>
         <span class="ek ek-col" data-act="color" title="Key color"${cfg && cfg.color ? ` style="background:${cfg.color}"` : ''}></span>`
      : '';
    const bag = state.activeBoard === 'portfolio' ? '<span class="bag" hidden></span>' : '';
    const kspark = area >= 6 ? '<span class="kspark" aria-hidden="true"></span>' : '';   // 7d line etched on big caps
    btn.innerHTML = `<span class="cap">${kspark}${area >= 4 ? logoTag(coin, 'klogo') : ''}<span class="tick"></span><span class="chg"></span>${bag}<span class="lip"></span><span class="hint" hidden></span><span class="hbadge"${isHearted(coin.id) ? '' : ' hidden'}>♥</span>${edit}</span>`;
    paintKey(btn, coin);
    board.appendChild(btn);
  }
  if (state.editing && b) {
    board.insertAdjacentHTML('beforeend',
      `<button class="add-key mono" style="--c:2;--r:2" title="Add a key">+<span>ADD KEY</span></button>`);
  }
  applyFilter();
  mapPhysical();
}

function paintKey(el, coin) {
  const chgRaw = tfChg(coin);                  // null on stale caches that predate 1h/30d fields
  const chg = chgRaw ?? 0;
  const custom = el.dataset.color ? hexRGB(el.dataset.color) : null;
  const {grad, dir, lipO} = tintOf(chg, state.sw, custom);
  el.style.setProperty('--capbg', grad);
  el.style.setProperty('--dir', dir);
  el.style.setProperty('--lip-o', lipO);
  if (custom) {
    const lum = (custom[0] * .299 + custom[1] * .587 + custom[2] * .114) / 255;
    el.style.setProperty('--cap-ink', lum < .45 ? '#f2f0ea' : '#1d1c17');
    el.style.setProperty('--cap-ink-soft', lum < .45 ? 'rgba(242,240,234,.6)' : 'rgba(29,28,23,.52)');
  } else if (state.colorway && themeOf(state.sw).dark) {
    el.style.setProperty('--cap-ink', '#2a2925');            // pastel caps read dark even on dark boards
    el.style.setProperty('--cap-ink-soft', 'rgba(42,41,37,.55)');
  } else {
    el.style.removeProperty('--cap-ink');
    el.style.removeProperty('--cap-ink-soft');
  }
  const th2 = themeOf(state.sw);
  const gl = chg >= 0 ? th2.up : th2.down;
  const ga = clamp(.18 + Math.abs(chg) / 10, .18, .6);
  el.style.setProperty('--glowc', `rgba(${gl},${ga})`);     // backlight: market & reactive modes
  $('.tick', el).textContent = dispSym(coin.sym);
  $('.chg', el).textContent = fmtKeyPct(chgRaw);
  const depeg = coin.cat === 'Stables' && isFinite(coin.price) && Math.abs(coin.price - 1) > 0.006;  // a loose keycap
  el.classList.toggle('depeg', depeg);
  const h = coin.id.charCodeAt(0) + coin.id.length;              // stable per-coin tilt direction/amount
  el.style.setProperty('--tilt', depeg ? ((h % 2 ? 1 : -1) * (1.1 + (h % 8) / 10)).toFixed(2) + 'deg' : '0deg');
  const sparkEl = $('.kspark', el);
  if (sparkEl) sparkEl.innerHTML = coin.spark && coin.spark.length > 2 ? sparkSVG(coin.spark, 200, 40) : '';
  const bagEl = $('.bag', el);
  const b = bagEl ? bagOf(coin) : null;
  if (bagEl) {
    if (b) {
      bagEl.innerHTML = `<span class="ba">${fmtAmt(b.amt)} ${dispSym(coin.sym)}</span><span class="bv"> ≈ ${fmtBig(b.now)}</span>`;
      bagEl.hidden = false;
    } else bagEl.hidden = true;
  }
  el.setAttribute('aria-label', `${coin.name}: ${fmtPrice(coin.price)}, ${fmtPct(chgRaw)} ${tfNow().word}`
    + (b ? `. You hold ${fmtAmt(b.amt)} ${coin.sym}, worth ${fmtBig(b.now)}` : ''));
  el.dataset.price = coin.price;
}

/* ————— rotary timeframe encoder, mounted in the board like a knob keyboard ————— */

let knobEl = null;

function drawKnob() {
  const t = tfNow();
  knobEl.style.setProperty('--ka', t.angle + 'deg');
  $('.tf-lab', knobEl).textContent = t.label;
  knobEl.setAttribute('aria-label', `Timeframe: ${t.label}. Drag to rotate, press to step.`);
}

function applyTf(id, {tick = true} = {}) {
  if (id === state.tf) return;
  state.tf = id;
  store.set('tf', id);
  drawKnob();
  if (tick) synth.play(state.sw, 'down', {area: 1, row: 1});   // detent tick, same as the lens
  if (state.activeBoard === 'movers') {
    buildBoard();                                              // movers membership follows the knob
  } else {
    for (const k of board.querySelectorAll('.key')) {
      const c = state.byId.get(k.dataset.id);
      if (c) paintKey(k, c);
    }
  }
  if (state.view === 'list') buildList();
  tipEl.dataset.for = '';                                      // cached tooltip shows the old timeframe
}

function initKnob() {
  knobEl = document.createElement('button');
  knobEl.className = 'tf-knob';
  knobEl.title = 'Timeframe — drag to rotate, press to step';
  knobEl.innerHTML = `<span class="tf-face"><i class="tf-mark"></i><span class="tf-lab mono"></span></span>`;
  drawKnob();
  let kDrag = null;
  knobEl.addEventListener('pointerdown', (e) => {
    const r = knobEl.getBoundingClientRect();
    kDrag = {cx: r.left + r.width / 2, cy: r.top + r.height / 2, moved: false};
    try { knobEl.setPointerCapture(e.pointerId); } catch {}
  });
  knobEl.addEventListener('pointermove', (e) => {
    if (!kDrag) return;
    const dx = e.clientX - kDrag.cx, dy = e.clientY - kDrag.cy;
    if (Math.hypot(dx, dy) < 9) return;                        // too close to the center to read an angle
    kDrag.moved = true;
    const ang = Math.atan2(dy, dx) * 180 / Math.PI + 90;       // 0° = straight up
    const norm = ((ang + 180) % 360 + 360) % 360 - 180;
    let best = TFS[0], bd = Infinity;
    for (const t of TFS) { const d = Math.abs(norm - t.angle); if (d < bd) { bd = d; best = t; } }
    applyTf(best.id);
  });
  knobEl.addEventListener('pointerup', () => {
    if (!kDrag) return;
    if (!kDrag.moved) {                                        // plain press: push the encoder, step once
      const i = TFS.findIndex(t => t.id === state.tf);
      knobEl.classList.add('pushed');
      synth.play(state.sw, 'down', {area: 2, row: 0});
      applyTf(TFS[(i + 1) % TFS.length].id, {tick: false});    // the push clack is the sound
      setTimeout(() => {
        knobEl.classList.remove('pushed');
        synth.play(state.sw, 'up', {area: 2, row: 0});
      }, 95);
    }
    kDrag = null;
  });
  knobEl.addEventListener('pointercancel', () => { kDrag = null; });
  knobEl.addEventListener('keydown', (e) => {
    const i = TFS.findIndex(t => t.id === state.tf);
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); applyTf(TFS[Math.min(TFS.length - 1, i + 1)].id); }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); applyTf(TFS[Math.max(0, i - 1)].id); }
  });
}

/* ————— share cards: coin & bag rendered to a copyable PNG ————— */

const CARD_MONO = '"SF Mono", ui-monospace, Menlo, Consolas, monospace';
const CARD_SERIF = '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif';
const CARD_PAGES = {                            /* per-board page palette for the canvas */
  holypanda: {bg: '#f3f1ea', ink: '#1d1c17'},
  keychron:  {bg: '#efece3', ink: '#1d1c17'},
  hhkb:      {bg: '#2e2d2a', ink: '#eceae3'},
  nuphy:     {bg: '#f4f4f7', ink: '#23232a'},
  modelm:    {bg: '#e8e4d8', ink: '#26241d'},
  razer:     {bg: '#1c1e1c', ink: '#e8ece6'},
};

function cardTheme(sw = state.sw) {
  const th = themeOf(sw);
  const page = CARD_PAGES[sw] || CARD_PAGES.keychron;
  const dark = !!th.dark;
  return {
    ...page, th, dark,
    soft: dark ? 'rgba(236,234,227,.6)' : 'rgba(29,28,23,.58)',
    faint: dark ? 'rgba(236,234,227,.36)' : 'rgba(29,28,23,.38)',
    hair: dark ? 'rgba(236,234,227,.16)' : 'rgba(29,28,23,.14)',
  };
}

function rrect(x2, x, y, w, h, r) {
  x2.beginPath();
  if (x2.roundRect) { x2.roundRect(x, y, w, h, r); return; }
  x2.moveTo(x + r, y);
  x2.arcTo(x + w, y, x + w, y + h, r); x2.arcTo(x + w, y + h, x, y + h, r);
  x2.arcTo(x, y + h, x, y, r); x2.arcTo(x, y, x + w, y, r);
  x2.closePath();
}

/* a keycap, the way the board draws them: dark side, gradient face, top sheen */
function capPaint(x2, x, y, w, h, rgb, T, r = 26) {
  x2.save();
  x2.shadowColor = 'rgba(40,35,20,.32)';
  x2.shadowBlur = 22; x2.shadowOffsetY = 10;
  x2.fillStyle = `rgb(${rgb.map(v => Math.round(v * .68))})`;
  rrect(x2, x, y, w, h, r); x2.fill();
  x2.restore();
  const lip = Math.max(8, Math.round(h * .028));
  const top = rgb.map(v => Math.min(255, v + (T.dark ? 9 : 13)));
  const g = x2.createLinearGradient(0, y, 0, y + h - lip);
  g.addColorStop(0, `rgb(${top})`); g.addColorStop(1, `rgb(${rgb})`);
  x2.fillStyle = g;
  rrect(x2, x, y, w, h - lip, Math.max(8, r - 5)); x2.fill();
  x2.strokeStyle = 'rgba(255,255,255,.32)'; x2.lineWidth = 2;
  rrect(x2, x + 1, y + 1, w - 2, h - lip - 2, Math.max(7, r - 6)); x2.stroke();
}

const capInkOf = (rgb) => (rgb[0] * .299 + rgb[1] * .587 + rgb[2] * .114) / 255 < .45
  ? ['#f2f0ea', 'rgba(242,240,234,.66)'] : ['#1d1c17', 'rgba(29,28,23,.56)'];

const fitFont = (x2, text, maxW, px, weight, fam) => {
  do { x2.font = `${weight} ${px}px ${fam}`; if (x2.measureText(text).width <= maxW) break; px -= 2; } while (px > 12);
  return px;
};

function drawSpark2(x2, pts, x, y, w, h, T) {
  if (!pts || pts.length < 2) pts = [1, 1];
  const step = Math.max(1, Math.floor(pts.length / 160));
  const sel = pts.filter((_, i) => i % step === 0);
  if (sel[sel.length - 1] !== pts[pts.length - 1]) sel.push(pts[pts.length - 1]);
  const min = Math.min(...sel), max = Math.max(...sel);
  const pad = (max - min) * .12 || Math.abs(max) * .002 || 1;
  const lo = min - pad, hi = max + pad;
  const X = (i) => x + i / (sel.length - 1) * w;
  const Y = (v) => y + h - (v - lo) / (hi - lo) * h;
  const up = sel[sel.length - 1] >= sel[0];
  const rgb = up ? T.th.up : T.th.down;
  const g = x2.createLinearGradient(0, y, 0, y + h + 20);
  g.addColorStop(0, `rgba(${rgb},.22)`); g.addColorStop(1, `rgba(${rgb},0)`);
  x2.beginPath();
  sel.forEach((v, i) => i ? x2.lineTo(X(i), Y(v)) : x2.moveTo(X(0), Y(v)));
  x2.lineTo(x + w, y + h + 6); x2.lineTo(x, y + h + 6); x2.closePath();
  x2.fillStyle = g; x2.fill();
  x2.beginPath();
  sel.forEach((v, i) => i ? x2.lineTo(X(i), Y(v)) : x2.moveTo(X(0), Y(v)));
  x2.strokeStyle = `rgb(${rgb})`; x2.lineWidth = 3.5;
  x2.lineJoin = x2.lineCap = 'round'; x2.stroke();
  const ex = X(sel.length - 1), ey = Y(sel[sel.length - 1]);
  x2.fillStyle = `rgba(${rgb},.28)`; x2.beginPath(); x2.arc(ex, ey, 11, 0, 7); x2.fill();
  x2.fillStyle = `rgb(${rgb})`; x2.beginPath(); x2.arc(ex, ey, 5, 0, 7); x2.fill();
  return up;
}

/* logos must arrive CORS-clean or not at all — a tainted canvas can't export PNG.
   CoinGecko's CDN has no CORS headers, so we go through our own /api/logo proxy
   (functions/api/logo.js); localhost falls back to the deployed proxy. */
const loadLogo = (c) => {
  if (!c.img) return Promise.resolve(null);
  const raw = logoUrl(c, 'large');
  const q = '/api/logo?u=' + encodeURIComponent(raw);
  const attempt = (src) => new Promise((res) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const t = setTimeout(() => { img.src = ''; res(null); }, 2500);
    img.onload = () => { clearTimeout(t); res(img); };
    img.onerror = () => { clearTimeout(t); res(null); };
    img.src = src;
  });
  return attempt(q)
    .then(img => img || (location.hostname.endsWith('pages.dev') ? null : attempt('https://thock.pages.dev' + q)))
    .then(img => img || attempt(raw));           // in case CoinGecko ever turns CORS on
};

const cardStamp = () => {
  const d = new Date();
  return d.toLocaleDateString('en-US', {month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC'}).toUpperCase()
    + ` · ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
};

function drawCardFooter(x2, T) {
  const y = 618;
  x2.fillStyle = T.dark ? '#111210' : '#1d1c17';
  rrect(x2, 70, y, 36, 36, 10); x2.fill();
  x2.fillStyle = T.dark ? '#262723' : '#33312a';
  rrect(x2, 70, y, 36, 31, 9); x2.fill();
  x2.fillStyle = '#f2efe6';
  x2.font = `700 18px ${CARD_MONO}`;
  x2.textAlign = 'center'; x2.textBaseline = 'middle';
  x2.fillText('T', 88, y + 17);
  x2.textAlign = 'left';
  x2.fillStyle = T.ink;
  x2.font = `700 19px ${CARD_MONO}`;
  x2.fillText('THOCK', 118, y + 18);
  x2.fillStyle = T.faint;
  x2.font = `13px ${CARD_MONO}`;
  x2.fillText('— THE CRYPTO MARKET AS A KEYBOARD', 118 + x2.measureText('THOCKk').width + 26, y + 19);
  x2.textAlign = 'right';
  x2.fillStyle = T.soft;
  x2.fillText(`thock.pages.dev · ${cardStamp()}`, 1130, y + 19);
  x2.textAlign = 'left';
}

async function drawCoinCard(x2, c) {
  const T = cardTheme(), th = T.th;
  const chg = tfChg(c) ?? 0;
  x2.fillStyle = T.bg; x2.fillRect(0, 0, 1200, 675);
  const dir = chg >= 0 ? th.up : th.down;
  const glow = x2.createRadialGradient(820, 370, 40, 820, 370, 500);
  glow.addColorStop(0, `rgba(${dir},${T.dark ? .17 : .11})`);
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  x2.fillStyle = glow; x2.fillRect(0, 0, 1200, 675);

  /* the coin as a keycap */
  const t = Math.pow(clamp(Math.abs(chg) / 7, 0, 1), .72);
  const rgb = lerp(th.neutral, chg >= 0 ? th.up : th.down, t);
  capPaint(x2, 70, 120, 380, 380, rgb, T, 36);
  const [capInk, capSoft] = capInkOf(rgb);
  x2.strokeStyle = capSoft; x2.lineWidth = 1.5;
  rrect(x2, 374, 148, 50, 30, 8); x2.stroke();
  x2.fillStyle = capSoft;
  x2.font = `700 15px ${CARD_MONO}`;
  x2.textAlign = 'center'; x2.textBaseline = 'middle';
  x2.fillText(`#${c.rank ?? '—'}`, 399, 164);
  const logo = await loadLogo(c);
  if (logo) {
    x2.save();
    x2.beginPath(); x2.arc(126, 176, 27, 0, 7); x2.clip();
    x2.drawImage(logo, 99, 149, 54, 54);
    x2.restore();
  }
  const sym = dispSym(c.sym);
  const spx = fitFont(x2, sym, 300, 118, 700, CARD_MONO);
  x2.fillStyle = capInk;
  x2.font = `700 ${spx}px ${CARD_MONO}`;
  x2.fillText(sym, 260, 318);
  x2.fillStyle = capSoft;
  x2.font = `700 34px ${CARD_MONO}`;
  x2.fillText(`${fmtKeyPct(tfChg(c)) || '—'} · ${tfNow().label}`, 260, 402);

  /* name, price, chart */
  x2.textAlign = 'left'; x2.textBaseline = 'alphabetic';
  x2.fillStyle = T.ink;
  const npx = fitFont(x2, c.name, 560, 46, 400, CARD_SERIF);
  x2.font = `${npx}px ${CARD_SERIF}`;
  x2.fillText(c.name, 520, 160);
  x2.fillStyle = T.faint;
  x2.font = `16px ${CARD_MONO}`;
  x2.fillText(`${c.sym} · ${catLabel(c.cat).toUpperCase()} · MCAP ${fmtBig(c.mcap)} · VOL ${fmtBig(c.vol)}`, 521, 190);
  x2.fillStyle = T.ink;
  const price = fmtPrice(c.price);
  const ppx = fitFont(x2, price, 440, 60, 700, CARD_MONO);
  x2.font = `700 ${ppx}px ${CARD_MONO}`;
  x2.fillText(price, 520, 262);
  const pw = x2.measureText(price).width;
  x2.fillStyle = `rgb(${dir})`;
  x2.font = `700 26px ${CARD_MONO}`;
  x2.fillText(fmtPct(tfChg(c)), 520 + pw + 22, 262);
  drawSpark2(x2, c.spark, 520, 300, 610, 190, T);
  x2.fillStyle = T.faint;
  x2.font = `13px ${CARD_MONO}`;
  x2.fillText('LAST 7 DAYS', 520, 528);
  x2.textAlign = 'right';
  x2.fillStyle = `rgb(${(c.chg7 ?? 0) >= 0 ? th.up : th.down})`;
  x2.fillText(`${fmtPct(c.chg7)} / WK`, 1130, 528);
  x2.textAlign = 'left';

  /* timeframe pills — the active knob stop filled */
  let px = 520;
  for (const tf of TFS) {
    const v = c[tf.key];
    const active = tf.id === state.tf;
    const w = 143;
    if (active) { x2.fillStyle = T.ink; rrect(x2, px, 548, w, 52, 13); x2.fill(); }
    else { x2.strokeStyle = T.hair; x2.lineWidth = 1.5; rrect(x2, px, 548, w, 52, 13); x2.stroke(); }
    x2.textAlign = 'center';
    x2.fillStyle = active ? T.bg : T.faint;
    x2.font = `11px ${CARD_MONO}`;
    x2.fillText(tf.label, px + w / 2, 567);
    x2.fillStyle = active ? T.bg : (v ?? 0) >= 0 ? `rgb(${th.up})` : `rgb(${th.down})`;
    x2.font = `700 17px ${CARD_MONO}`;
    x2.fillText(v == null ? '—' : fmtPct(v), px + w / 2, 589);
    px += w + 13;
  }
  x2.textAlign = 'left';
  drawCardFooter(x2, T);
}

async function drawBagCard(x2) {
  const T = cardTheme(), th = T.th;
  const bag = bagTotals();
  x2.fillStyle = T.bg; x2.fillRect(0, 0, 1200, 675);
  const dir = bag.pnl >= 0 ? th.up : th.down;
  const glow = x2.createRadialGradient(600, 200, 60, 600, 260, 640);
  glow.addColorStop(0, `rgba(${dir},${T.dark ? .15 : .1})`);
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  x2.fillStyle = glow; x2.fillRect(0, 0, 1200, 675);

  const items = Object.entries(state.holdings)
    .map(([id, h]) => ({c: state.byId.get(id), h}))
    .filter(x => x.c)
    .map(x => ({...x, val: x.h.amt * x.c.price}))
    .sort((a, b) => b.val - a.val);

  x2.fillStyle = T.faint;
  x2.font = `700 17px ${CARD_MONO}`;
  x2.fillText(`THE BAG — ${items.length} KEY${items.length === 1 ? '' : 'S'}`, 70, 96);
  x2.fillStyle = T.ink;
  x2.font = `700 96px ${CARD_MONO}`;
  x2.fillText(fmtBig(bag.now), 66, 196);
  const tw = x2.measureText(fmtBig(bag.now)).width;
  let cx = 66 + tw + 34;
  const chip = (txt, rgb) => {
    x2.font = `700 20px ${CARD_MONO}`;
    const w = x2.measureText(txt).width + 36;
    x2.strokeStyle = T.hair; x2.lineWidth = 1.5;
    rrect(x2, cx, 154, w, 44, 22); x2.stroke();
    x2.fillStyle = `rgb(${rgb})`;
    x2.fillText(txt, cx + 18, 184);
    cx += w + 14;
  };
  chip(`${money(bag.pnl)} TODAY (${fmtPct(bag.pct)})`, bag.pnl >= 0 ? th.up : th.down);
  if (bag.all != null) chip(`${money(bag.all)} ALL-TIME (${fmtPct(bag.allPct)})`, bag.all >= 0 ? th.up : th.down);

  /* holdings as keycaps, sized by position */
  const top = items.slice(0, 6);
  const logos = await Promise.all(top.map(x => loadLogo(x.c)));
  const gap = 16, availW = 1060;
  let ws = top.map(x => Math.sqrt(Math.max(x.val, 1)));
  const wsum = ws.reduce((a, b) => a + b, 0);
  ws = ws.map(w => Math.max(128, w / wsum * (availW - gap * (top.length - 1))));
  const wtot = ws.reduce((a, b) => a + b, 0) + gap * (top.length - 1);
  const scale = wtot > availW ? availW / wtot : 1;
  let kx = 70;
  const ky = 268, kh = 250;
  top.forEach((it, i) => {
    const kw = ws[i] * scale;
    const chg = tfChg(it.c) ?? 0;
    const t = Math.pow(clamp(Math.abs(chg) / 7, 0, 1), .72);
    const rgb = lerp(th.neutral, chg >= 0 ? th.up : th.down, t);
    capPaint(x2, kx, ky, kw, kh, rgb, T, 24);
    if (logos[i]) {
      x2.save();
      x2.beginPath(); x2.arc(kx + 34, ky + 32, 15, 0, 7); x2.clip();
      x2.drawImage(logos[i], kx + 19, ky + 17, 30, 30);
      x2.restore();
    }
    const [capInk, capSoft] = capInkOf(rgb);
    const sym = dispSym(it.c.sym);
    const spx = fitFont(x2, sym, kw - 44, Math.min(54, kw * .32), 700, CARD_MONO);
    x2.textAlign = 'center'; x2.textBaseline = 'middle';
    x2.fillStyle = capInk;
    x2.font = `700 ${spx}px ${CARD_MONO}`;
    x2.fillText(sym, kx + kw / 2, ky + 96);
    x2.fillStyle = capSoft;
    x2.font = `700 20px ${CARD_MONO}`;
    x2.fillText(fmtKeyPct(tfChg(it.c)) || '—', kx + kw / 2, ky + 140);
    x2.font = `700 ${kw < 150 ? 14 : 16}px ${CARD_MONO}`;
    x2.fillText(`${fmtBig(it.val)} · ${(it.val / bag.now * 100).toFixed(1)}%`, kx + kw / 2, ky + 190);
    kx += kw + gap;
  });
  x2.textAlign = 'left'; x2.textBaseline = 'alphabetic';
  x2.fillStyle = T.faint;
  x2.font = `13px ${CARD_MONO}`;
  const more = items.length > 6 ? ` · +${items.length - 6} MORE IN THE BAG` : '';
  x2.fillText(`KEYS SIZED BY POSITION · ${tfNow().label} CHANGE${more}`, 70, 560);
  drawCardFooter(x2, T);
}

/* the full 61-key board, drawn small — wears any keycap set, sits in its case */
function drawCardKb(x2, X, Y, W, setId, T) {
  const th = T.th;
  const set = KEYCAPS[setId];
  const hasSet = set && set.alpha;
  const pad = 14, gap = 7, kH = 48;
  const rows = kbRows(state.kbLayout);
  const H = pad * 2 + rows.length * kH + (rows.length - 1) * gap;
  x2.save();
  x2.shadowColor = 'rgba(40,35,20,.3)'; x2.shadowBlur = 24; x2.shadowOffsetY = 10;
  x2.fillStyle = hasSet ? set.case
    : `rgb(${T.dark ? th.neutral.map(v => Math.min(255, v + 24)) : th.neutral.map(v => Math.round(v * .8))})`;
  rrect(x2, X, Y, W, H, 16); x2.fill();
  x2.restore();
  const innerW = W - pad * 2;
  rows.forEach((row, ri) => {
    const unit = (innerW - (row.length - 1) * gap) / 15;   // every row sums to 15u, like the flex layout
    let kx = X + pad;
    const ky = Y + pad + ri * (kH + gap);
    let mi = 0;
    for (const [label, u, code] of row) {
      const kw = u * unit;
      let rgb, ink;
      if (hasSet) {
        const role = nkRole(code);
        const pair = role === 'mod' ? (set.modCycle ? set.modCycle[mi++ % set.modCycle.length] : set.mod)
          : role === 'enter' ? (set.accent || set.mod)
          : role === 'space' && set.spaceAccent && set.accent ? set.accent
          : set.alpha;
        rgb = hexRGB(pair[0]); ink = pair[1];
      } else {
        rgb = th.neutral; ink = capInkOf(rgb)[0];
      }
      capPaint(x2, kx, ky, kw, kH, rgb, T, 9);
      if (label) {
        x2.fillStyle = ink;
        x2.font = `700 ${label.length > 1 ? 9.5 : 13}px ${CARD_MONO}`;
        x2.textAlign = 'center'; x2.textBaseline = 'middle';
        x2.fillText(label, kx + kw / 2, ky + (kH - 8) / 2 + 1, kw - 8);
      }
      kx += kw + gap;
    }
  });
  return H;
}

async function drawDailyCard(x2, r) {
  const T = cardTheme(shareSw ?? state.sw), th = T.th;
  x2.fillStyle = T.bg; x2.fillRect(0, 0, 1200, 675);
  const glow = x2.createRadialGradient(600, 200, 60, 600, 230, 620);
  glow.addColorStop(0, `rgba(${th.up},${T.dark ? .15 : .1})`);
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  x2.fillStyle = glow; x2.fillRect(0, 0, 1200, 675);
  x2.textAlign = 'center';
  x2.fillStyle = T.faint;
  x2.font = `700 19px ${CARD_MONO}`;
  x2.fillText(`THE DAILY — ${r.mode} — ${dayKey().toUpperCase()}`, 600, 78);
  /* the score reads like the results screen: giant number, quiet unit beside it */
  x2.textAlign = 'left'; x2.textBaseline = 'alphabetic';
  x2.font = `700 148px ${CARD_MONO}`;
  const numW = x2.measureText(r.num).width;
  x2.font = `700 44px ${CARD_MONO}`;
  const unitW = x2.measureText(r.unit).width;
  const sx = 600 - (numW + 26 + unitW) / 2;
  x2.fillStyle = T.ink;
  x2.font = `700 148px ${CARD_MONO}`;
  x2.fillText(r.num, sx, 212);
  x2.fillStyle = T.soft;
  x2.font = `700 44px ${CARD_MONO}`;
  x2.fillText(r.unit, sx + numW + 26, 212);
  x2.textAlign = 'center';
  x2.font = `700 21px ${CARD_MONO}`;
  x2.fillText(r.sub + (r.streak > 1 ? ` · 🔥 ${r.streak}-DAY STREAK` : ''), 600, 258);
  /* the keyboard owns the lower half, like the results screen */
  drawCardKb(x2, 80, 296, 1040, shareKbSet ?? state.oskSet, T);
  x2.textAlign = 'left'; x2.textBaseline = 'alphabetic';
  drawCardFooter(x2, T);
}

let shareBlob = null, shareName = 'thock.png', shareNoteTimer = null;
let shareKbSet = null;                          // keycap set for the daily card's keyboard (null = current OSK set)
let shareSw = null;                             // board for the daily card's palette (null = current board)
let lastDaily = null;                           // last daily result, so the style pickers can re-render

/* the whole board, snapshotted from its live DOM layout onto the card */
async function drawBoardCard(x2) {
  const T = cardTheme(), th = T.th;
  x2.fillStyle = T.bg; x2.fillRect(0, 0, 1200, 675);
  const total = state.coins.reduce((a, c) => a + c.mcap, 0);
  const bag = bagTotals();
  const title = state.activeBoard === 'all' ? 'THE BOARD'
    : state.activeBoard === 'movers' ? 'MOVERS'
    : state.activeBoard === 'portfolio' ? 'THE BAG'
    : state.activeBoard === 'watchlist' ? 'WATCHLIST'
    : (curBoard()?.name || 'THE BOARD').toUpperCase();
  x2.textAlign = 'left'; x2.textBaseline = 'alphabetic';
  x2.fillStyle = T.ink; x2.font = `700 38px ${CARD_MONO}`;
  x2.fillText(title, 70, 88);
  x2.textAlign = 'right'; x2.fillStyle = T.soft; x2.font = `700 18px ${CARD_MONO}`;
  x2.fillText(state.activeBoard === 'portfolio' && bag ? `${fmtBig(bag.now)} · ${money(bag.pnl)} ${tfNow().label}`
    : `Σ ${fmtBig(total)} · ${tfNow().label} MOVE`, 1130, 88);
  x2.textAlign = 'left';

  const rects = [...board.querySelectorAll('.key')].map(k => {
    const r = k.getBoundingClientRect(), br = board.getBoundingClientRect();
    return {k, x: r.left - br.left, y: r.top - br.top, w: r.width, h: r.height};
  }).filter(r => r.w > 0);
  if (rects.length) {
    const minX = Math.min(...rects.map(r => r.x)), minY = Math.min(...rects.map(r => r.y));
    const bw = Math.max(...rects.map(r => r.x + r.w)) - minX, bh = Math.max(...rects.map(r => r.y + r.h)) - minY;
    const AX = 60, AY = 116, AW = 1080, AH = 474;
    const scale = Math.min(AW / bw, AH / bh);
    const ox = AX + (AW - bw * scale) / 2, oy = AY + (AH - bh * scale) / 2;
    for (const {k, x, y, w, h} of rects) {
      const c = state.byId.get(k.dataset.id);
      if (!c) continue;
      const kx = ox + (x - minX) * scale, ky = oy + (y - minY) * scale, kw = w * scale, kh = h * scale;
      const chg = tfChg(c) ?? 0;
      const custom = k.dataset.color ? hexRGB(k.dataset.color) : null;
      const t = Math.pow(clamp(Math.abs(chg) / 6, 0, 1), .72);
      const rgb = custom || lerp(th.neutral, chg >= 0 ? th.up : th.down, t);
      capPaint(x2, kx, ky, kw, kh, rgb, T, Math.max(5, kw * .06));
      const [capInk, capSoft] = capInkOf(rgb);
      x2.textAlign = 'center'; x2.textBaseline = 'middle';
      const fs = clamp(kw * .26, 7, 40);
      x2.fillStyle = capInk; x2.font = `700 ${fs}px ${CARD_MONO}`;
      x2.fillText(dispSym(c.sym), kx + kw / 2, ky + kh / 2 - (kw > 88 ? fs * .2 : 0), kw - 6);
      if (kw > 88) {
        x2.fillStyle = capSoft; x2.font = `700 ${clamp(kw * .11, 9, 17)}px ${CARD_MONO}`;
        x2.fillText(fmtKeyPct(tfChg(c)) || '', kx + kw / 2, ky + kh / 2 + fs * .55);
      }
    }
  }
  x2.textAlign = 'left'; x2.textBaseline = 'alphabetic';
  drawCardFooter(x2, T);
}

/* promo card for link previews (og:image, 1200x630) — a designed still, no live DOM */
function drawOgCard(x2) {
  const T = cardTheme('keychron'), th = T.th;
  x2.fillStyle = T.bg; x2.fillRect(0, 0, 1200, 630);
  const glow = x2.createRadialGradient(880, 300, 40, 880, 320, 560);
  glow.addColorStop(0, `rgba(${th.up},.12)`); glow.addColorStop(1, 'rgba(0,0,0,0)');
  x2.fillStyle = glow; x2.fillRect(0, 0, 1200, 630);
  x2.textAlign = 'left'; x2.textBaseline = 'alphabetic';
  x2.fillStyle = T.ink; x2.font = `600 82px ${CARD_SERIF}`;
  x2.fillText('Thock', 70, 132);
  x2.fillStyle = T.soft; x2.font = `700 21px ${CARD_MONO}`;
  x2.fillText('THE CRYPTO MARKET AS A MECHANICAL KEYBOARD', 74, 174);
  const demo = [                                    // a representative spread of keys
    {s: 'BTC', c: 2.6, x: 70, y: 230, w: 320, h: 220},
    {s: 'ETH', c: 3.4, x: 406, y: 230, w: 300, h: 220},
    {s: 'USDT', c: 0, x: 722, y: 230, w: 190, h: 104},
    {s: 'SOL', c: -2.1, x: 722, y: 346, w: 190, h: 104},
    {s: 'DOGE', c: 6.2, x: 928, y: 230, w: 202, h: 104},
    {s: 'XRP', c: -1.2, x: 928, y: 346, w: 202, h: 104},
  ];
  for (const k of demo) {
    const t = Math.pow(clamp(Math.abs(k.c) / 6, 0, 1), .72);
    const rgb = lerp(th.neutral, k.c >= 0 ? th.up : th.down, t);
    capPaint(x2, k.x, k.y, k.w, k.h, rgb, T, 20);
    const [ink, soft] = capInkOf(rgb);
    x2.textAlign = 'center'; x2.textBaseline = 'middle';
    const fs = clamp(k.w * .24, 26, 78);
    x2.fillStyle = ink; x2.font = `700 ${fs}px ${CARD_MONO}`;
    x2.fillText(k.s, k.x + k.w / 2, k.y + k.h / 2 - (k.h > 140 ? 18 : 12), k.w - 20);
    x2.fillStyle = soft; x2.font = `700 ${clamp(k.w * .085, 14, 26)}px ${CARD_MONO}`;
    x2.fillText(fmtKeyPct(k.c) || '+0.0', k.x + k.w / 2, k.y + k.h / 2 + (k.h > 140 ? 34 : 24));
  }
  x2.textAlign = 'left'; x2.textBaseline = 'alphabetic';
  x2.fillStyle = T.ink; x2.font = `700 28px ${CARD_MONO}`;
  x2.fillText('thock.pages.dev', 70, 556);
  x2.fillStyle = T.faint; x2.font = `700 17px ${CARD_MONO}`;
  x2.textAlign = 'right';
  x2.fillText('PICK YOUR SWITCH · IT CLACKS LIKE IT', 1130, 555);
  x2.textAlign = 'left';
}

/* the installable-app icon — a T keycap in its dark case, safe under maskable crop */
function drawIcon(size) {
  const cv = document.createElement('canvas'); cv.width = cv.height = size;
  const x2 = cv.getContext('2d'), S = size;
  x2.fillStyle = '#1c1b17'; x2.fillRect(0, 0, S, S);
  const p = S * 0.2, w = S - p * 2;
  x2.fillStyle = '#3a382f'; rrect(x2, p, p, w, w, S * 0.1); x2.fill();
  x2.fillStyle = '#f2efe8'; rrect(x2, p, p, w, w * 0.9, S * 0.085); x2.fill();
  x2.fillStyle = '#1c1b17'; x2.font = `700 ${S * 0.4}px ${CARD_MONO}`;
  x2.textAlign = 'center'; x2.textBaseline = 'middle';
  x2.fillText('T', S / 2, S * 0.49);
  return cv;
}

async function openShare(kind, c) {
  const cv = document.createElement('canvas');
  cv.width = 2400; cv.height = 1350;               // 2× for crisp text on retina & X
  const x2 = cv.getContext('2d');
  x2.scale(2, 2);
  try {
    if (kind === 'coin') await drawCoinCard(x2, c);
    else if (kind === 'daily') await drawDailyCard(x2, c);
    else if (kind === 'board') await drawBoardCard(x2);
    else await drawBagCard(x2);
  } catch (err) {
    console.warn('share card failed', err);
    return;
  }
  const d = new Date();
  const ds = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  shareName = kind === 'coin' ? `thock-${(c.sym || 'coin').toLowerCase()}-${ds}.png`
    : kind === 'daily' ? `thock-daily-${ds}.png` : kind === 'board' ? `thock-board-${ds}.png` : `thock-bag-${ds}.png`;
  shareBlob = await new Promise(res => cv.toBlob(res, 'image/png'));
  $('#share-img').src = cv.toDataURL('image/png');
  $('#share-title').textContent = kind === 'coin' ? `SHARE — ${dispSym(c.sym)} CARD`
    : kind === 'daily' ? 'SHARE — THE DAILY' : kind === 'board' ? 'SHARE — THE BOARD' : 'SHARE — YOUR BAG';
  if (kind === 'daily') lastDaily = c;
  const setRow = $('#share-set-row');
  if (setRow) {
    setRow.hidden = kind !== 'daily';           // only the daily card wears a choosable board
    if (kind === 'daily') {
      $('#share-set').value = shareKbSet ?? (KEYCAPS[state.oskSet] ? state.oskSet : 'board');
      $('#share-sw').value = shareSw ?? state.sw;
    }
  }
  $('#share-note').textContent = '';
  openDlg($('#share-dlg'));
  synth.play(state.sw, 'down', {area: 3, row: 1});
}

/* ————— THE DAILY: 30s typing test + market quiz, seeded by the UTC date ————— */

const mulberry = (seed) => () => {
  seed |= 0; seed = seed + 0x6D2B79F5 | 0;
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const seedNum = (s) => { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; };
const shuffled = (arr, rnd) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

let tt = null;                                  // live session for either mode
const ttOpen = () => !$('#tt-dlg').hidden;

function dailyWords() {
  const rnd = mulberry(seedNum('type' + dayKey()));
  const movers = [...state.coins].sort((a, b) => Math.abs(b.chg24 || 0) - Math.abs(a.chg24 || 0)).slice(0, 45);
  const pool = new Set();
  for (const c of movers) {
    const s = c.sym.toLowerCase();
    if (/^[a-z0-9]{2,8}$/.test(s)) pool.add(s);
    for (const w of c.name.toLowerCase().split(/[^a-z]+/)) if (w.length >= 3 && w.length <= 12) pool.add(w);
  }
  const words = shuffled([...pool], rnd);
  if (!words.length) return ['bitcoin', 'the', 'board'];
  const out = [];
  for (let i = 0; out.length < 70; i++) out.push(words[i % words.length]);
  return out;
}

function dailyQuiz() {
  const rnd = mulberry(seedNum('quiz' + dayKey()));
  const top = state.coins.slice(0, 30).filter(c => c.sym && c.name);
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();
  const pick = () => top[Math.floor(rnd() * top.length)];
  const qs = [], seen = new Set();
  const add = (q) => { if (q && !seen.has(q.q)) { seen.add(q.q); qs.push(q); } };
  let guard = 0;
  while (qs.length < 10 && guard++ < 400 && top.length > 4) {
    const t = Math.floor(rnd() * 6);
    if (t === 0) { const c = pick(); add({q: `symbol of ${c.name}?`, a: [norm(c.sym)], show: c.sym}); }
    else if (t === 1) { const c = pick(); add({q: `${c.sym} is which coin?`, a: [norm(c.name), norm(c.name).split(' ')[0]], show: c.name}); }
    else if (t === 2) { const r = 1 + Math.floor(rnd() * 10); const c = state.coins[r - 1]; if (c) add({q: `rank #${r} by market cap?`, a: [norm(c.sym), norm(c.name)], show: c.sym}); }
    else if (t === 3) { const a = pick(), b = pick(); if (a.id !== b.id) { const w = a.mcap >= b.mcap ? a : b; add({q: `bigger market cap — ${a.sym} or ${b.sym}?`, a: [norm(w.sym), norm(w.name)], show: w.sym}); } }
    else if (t === 4) { const a = pick(), b = pick(); if (a.id !== b.id && Math.abs(a.price - b.price) / Math.max(a.price, b.price) > .25) { const w = a.price >= b.price ? a : b; add({q: `pricier per coin — ${a.sym} or ${b.sym}?`, a: [norm(w.sym), norm(w.name)], show: w.sym}); } }
    else { const c = pick(); if (c.cat && c.cat !== 'Alts') add({q: `category of ${c.sym}? (l1s, defi, memes…)`, a: [norm(c.cat), norm(catLabel(c.cat))], show: catLabel(c.cat)}); }
  }
  return qs;
}

function recordDaily(mode, result) {
  const d = store.get('daily', {});
  const today = dayKey();
  if (d.last !== today) {
    d.streak = d.last === dayKey(new Date(Date.now() - 864e5)) ? (d.streak || 0) + 1 : 1;
    d.last = today;
  }
  d[mode] = d[mode] || {};
  const prev = d[mode][today];
  const better = mode === 'type' ? (!prev || result.wpm > prev.wpm) : (!prev || result.pts > prev.pts);
  if (better) d[mode][today] = result;
  const days = Object.keys(d[mode]).sort();
  while (days.length > 60) delete d[mode][days.shift()];
  store.set('daily', d);
  return d;
}

function drawTtFoot() {
  const d = store.get('daily', {});
  const bits = [];
  if (d.streak > 1 && d.last === dayKey()) bits.push(`🔥 ${d.streak}-DAY STREAK`);
  const t = d.type?.[dayKey()], q = d.quiz?.[dayKey()];
  if (t) bits.push(`TODAY'S BEST ${t.wpm} WPM`);
  if (q) bits.push(`QUIZ ${q.right}/10 · ${q.pts} PTS`);
  $('#tt-streak').textContent = bits.join(' · ') || 'FIRST RUN OF THE DAY';
  $('#tt-board').textContent = `${SWITCHES[state.sw].board.toUpperCase()} · SAME WORDS FOR EVERYONE TODAY`;
  const played = new Set([...Object.keys(d.type || {}), ...Object.keys(d.quiz || {})]);
  const today = dayKey();
  let cal = '';
  for (let i = 20; i >= 0; i--) {                // last 3 weeks, one square a day
    const day = dayKey(new Date(Date.now() - i * 864e5));
    cal += `<i class="${played.has(day) ? 'on' : ''}${day === today ? ' today' : ''}" title="${day}"></i>`;
  }
  $('#tt-cal').innerHTML = cal;
}

function ttStopTimers() { if (tt) { clearInterval(tt.timer); tt.timer = null; } }

/* — TYPE: 30 seconds, words are today's movers — */

function startType() {
  ttStopTimers();
  const words = dailyWords();
  tt = {mode: 'type', words, wi: 0, typed: '', hits: 0, misses: 0, chars: 0, started: 0, timer: null, done: false, wrong: new Set()};
  $('#tt-arena').innerHTML = `
    <div class="tt-top mono"><span class="tt-clock" id="tt-clock">30.0</span>
      <span class="tt-sub">today's movers as words · 30s · starts on your first key</span>
      <button class="dlg-btn mono tt-mini" id="tt-restart">RESTART</button></div>
    <div class="tt-words" id="tt-words" aria-hidden="true"></div>
    <input id="tt-input" class="tt-input mono" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
      placeholder="type here…" aria-label="Type the words">`;
  renderTtWords();
  drawTtFoot();
  const inp = $('#tt-input');
  setTimeout(() => inp.focus(), 40);
  inp.addEventListener('input', onTypeInput);
  $('#tt-restart').addEventListener('click', startType);
}

function renderTtWords() {
  const el = $('#tt-words');
  if (!el) return;
  el.innerHTML = tt.words.map((w, i) => {
    if (i !== tt.wi) return `<span class="w${i < tt.wi ? (tt.wrong.has(i) ? ' done miss' : ' done') : ''}">${w}</span>`;
    const t = tt.typed;
    const last = t.length - 1;                   // only the freshly typed letter animates
    const caret = '<b class="tcaret"></b>';
    return `<span class="w cur">${[...w].map((ch, j) =>
      (j === t.length ? caret : '') + (j < t.length
        ? `<i class="${t[j] === ch ? 'ok' : 'bad'}${j === last ? ' new' : ''}">${ch}</i>`
        : `<i>${ch}</i>`)).join('')}${
      [...t.slice(w.length)].map((ch, k, arr) =>
        `<i class="bad over${w.length + k === last && k === arr.length - 1 ? ' new' : ''}">${esc(ch)}</i>`).join('')}${
      t.length >= w.length ? caret : ''}</span>`;
  }).join(' ');
  const cur = el.querySelector('.cur');
  const first = el.querySelector('.w');
  if (cur && first) el.scrollTop = cur.offsetTop - first.offsetTop;   // current row rides the top line
}

function onTypeInput(e) {
  if (!tt || tt.mode !== 'type' || tt.done) return;
  if (!tt.started) {
    tt.started = performance.now();
    tt.timer = setInterval(() => {
      const left = 30 - (performance.now() - tt.started) / 1000;
      const clock = $('#tt-clock');
      if (clock) clock.textContent = Math.max(0, left).toFixed(1);
      if (left <= 0) endType();
    }, 100);
  }
  const v = e.target.value;
  if (v.endsWith(' ')) {
    const w = tt.words[tt.wi];
    const typed = v.trim();
    for (let j = 0; j < Math.max(typed.length, w.length); j++) {
      if (typed[j] === w[j]) tt.hits++; else tt.misses++;
    }
    if (typed === w) tt.chars += w.length + 1;   // perfect words count, space included
    else tt.wrong.add(tt.wi);                    // missed words stay marked in the stream
    tt.wi++;
    tt.typed = '';
    e.target.value = '';
    if (tt.wi >= tt.words.length) { endType(); return; }
  } else {
    tt.typed = v;
  }
  renderTtWords();
}

function endType() {
  if (!tt || tt.done) return;
  ttStopTimers();
  tt.done = true;
  const mins = Math.max(5, Math.min(30, (performance.now() - tt.started) / 1000)) / 60;
  const wpm = Math.round(tt.chars / 5 / mins);
  const acc = tt.hits + tt.misses ? Math.round(tt.hits / (tt.hits + tt.misses) * 100) : 100;
  const d = recordDaily('type', {wpm, acc});
  synth.play(state.sw, 'down', {area: 10, row: 4});      // the satisfying thock of done
  $('#tt-arena').innerHTML = `
    <div class="tt-result">
      <div class="tt-big mono">${wpm} <span>WPM</span></div>
      <div class="tt-line mono">${acc}% ACCURACY · ${tt.wi} WORDS · ${dayKey()}</div>
      <div class="tt-line mono soft">${d.streak > 1 ? `🔥 ${d.streak}-day streak — ` : ''}come back tomorrow, new market, new words</div>
      <div class="tt-actions">
        <button class="dlg-btn mono" id="tt-again">AGAIN</button>
        <button class="dlg-btn primary mono" id="tt-share">SHARE CARD ↗</button>
      </div>
    </div>`;
  drawTtFoot();
  $('#tt-again').addEventListener('click', startType);
  $('#tt-share').addEventListener('click', () => openShare('daily', {
    mode: 'TYPE THE MARKET', num: `${wpm}`, unit: 'WPM',
    sub: `${acc}% ACCURACY · ${tt.wi} WORDS · 30 SECONDS`, streak: d.streak,
  }));
}

/* — QUIZ: ten questions from today's board, the answer is typed — speed pays — */

function startQuiz() {
  ttStopTimers();
  const qs = dailyQuiz();
  if (qs.length < 10) { $('#tt-arena').innerHTML = '<div class="tt-line mono">market data still loading — try again in a moment</div>'; return; }
  tt = {mode: 'quiz', qs, qi: 0, right: 0, pts: 0, t0: performance.now(), qStart: 0, timer: null, done: false, missed: false};
  renderQuiz();
  drawTtFoot();
}

const QUIZ_SECS = 12;

function renderQuiz() {
  const q = tt.qs[tt.qi];
  tt.qStart = performance.now();
  tt.missed = false;
  $('#tt-arena').innerHTML = `
    <div class="tt-top mono"><span class="tt-clock" id="tt-qn">${tt.qi + 1}/10</span>
      <span class="tt-sub">type the answer — faster answer, bigger score · ENTER to give up</span></div>
    <div class="tt-q serif" id="tt-q">${esc(q.q)}</div>
    <div class="tt-qbar"><i id="tt-qbar-i"></i></div>
    <input id="tt-input" class="tt-input mono" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
      placeholder="answer…" aria-label="Type the answer">
    <div class="tt-line mono soft" id="tt-score">SCORE ${tt.pts}${tt.right ? ` · ${tt.right} RIGHT` : ''}</div>`;
  const inp = $('#tt-input');
  setTimeout(() => inp.focus(), 40);
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();
  inp.addEventListener('input', () => {
    if (tt.done) return;
    if (q.a.includes(norm(inp.value))) nextQuiz(true);
  });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); nextQuiz(false); }
  });
  ttStopTimers();
  tt.timer = setInterval(() => {
    const left = QUIZ_SECS - (performance.now() - tt.qStart) / 1000;
    const bar = $('#tt-qbar-i');
    if (bar) bar.style.width = Math.max(0, left / QUIZ_SECS * 100) + '%';
    if (left <= 0) nextQuiz(false);
  }, 100);
}

function nextQuiz(gotIt) {
  if (!tt || tt.mode !== 'quiz' || tt.done) return;
  const q = tt.qs[tt.qi];
  if (gotIt) {
    const left = Math.max(0, QUIZ_SECS - (performance.now() - tt.qStart) / 1000);
    tt.right++;
    tt.pts += 100 + Math.round(left * 10);
    synth.play(state.sw, 'down', {area: 5, row: 1});
  } else {
    synth.play(state.sw, 'down', {area: 1, row: 4});
    const qEl = $('#tt-q');
    if (qEl) qEl.innerHTML = `${esc(q.q)} <span class="tt-ans">→ ${esc(q.show)}</span>`;
  }
  tt.qi++;
  ttStopTimers();
  if (tt.qi >= tt.qs.length) { setTimeout(endQuiz, gotIt ? 120 : 900); tt.done = true; return; }
  setTimeout(renderQuiz, gotIt ? 120 : 900);   // linger a beat on a miss so the answer reads
}

function endQuiz() {
  const secs = ((performance.now() - tt.t0) / 1000).toFixed(1);
  const d = recordDaily('quiz', {right: tt.right, pts: tt.pts, secs});
  synth.play(state.sw, 'down', {area: 10, row: 4});
  $('#tt-arena').innerHTML = `
    <div class="tt-result">
      <div class="tt-big mono">${tt.right}/10 <span>· ${tt.pts} PTS</span></div>
      <div class="tt-line mono">${secs}S TOTAL · ${dayKey()}</div>
      <div class="tt-line mono soft">${d.streak > 1 ? `🔥 ${d.streak}-day streak — ` : ''}new questions tomorrow</div>
      <div class="tt-actions">
        <button class="dlg-btn mono" id="tt-again">AGAIN</button>
        <button class="dlg-btn primary mono" id="tt-share">SHARE CARD ↗</button>
      </div>
    </div>`;
  drawTtFoot();
  $('#tt-again').addEventListener('click', startQuiz);
  $('#tt-share').addEventListener('click', () => openShare('daily', {
    mode: 'MARKET QUIZ', num: `${tt.right}/10`, unit: `${tt.pts} PTS`,
    sub: `${secs}S TOTAL · TYPE THE ANSWER, FAST`, streak: d.streak,
  }));
}

function openDaily(mode = 'type') {
  $('#tt-title').textContent = `THE DAILY — ${dayKey()}`;
  $('#tt-mode-type').classList.toggle('active', mode === 'type');
  $('#tt-mode-quiz').classList.toggle('active', mode === 'quiz');
  $('#tt-kb').innerHTML = kbHTML();            // the board comes out for the daily, like the note editor
  paintNoteKeys();
  openDlg($('#tt-dlg'));
  if (mode === 'type') startType(); else startQuiz();
}

/* ————— physical keyboard mapping ————— */

const PHYS_ROWS = ['1234567890-=', 'qwertyuiop[]', "asdfghjkl;'", 'zxcvbnm,./'];
let physMap = {};

function mapPhysical() {
  if (board.clientWidth < 120) return;          // window collapsed/hidden: keep the old map
  physMap = {};
  const keys = [...board.querySelectorAll('.key')];
  if (!keys.length) return;
  /* split the board into 4 horizontal bands — one per physical keyboard row —
     and place each key in the band holding its vertical center */
  const boardH = board.scrollHeight || 1;
  const bands = [[], [], [], []];
  for (const k of keys) {
    const cy = k.offsetTop + k.offsetHeight / 2;
    bands[clamp(Math.floor(cy / boardH * 4), 0, 3)].push(k);
  }
  bands.forEach((band, i) => {
    /* reading order: sub-row first (28px buckets — under one grid row), then left */
    band.sort((a, b) => (Math.round(a.offsetTop / 28) - Math.round(b.offsetTop / 28))
      || (a.offsetLeft - b.offsetLeft));
    const chars = PHYS_ROWS[i];
    band.forEach((k, j) => { if (chars[j]) physMap[chars[j]] = k.dataset.id; });
  });
  if (state.byId.has('bitcoin')) physMap[' '] = 'bitcoin';
  for (const k of keys) $('.hint', k).hidden = true;
  for (const [ch, id] of Object.entries(physMap)) {
    if (ch === ' ') continue;
    const el = board.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!el) continue;
    const h = $('.hint', el);
    h.textContent = ch.toUpperCase();
    h.hidden = false;
  }
}

const keyElOf = (id) => board.querySelector(`[data-id="${CSS.escape(id)}"]`);

/* ————— press mechanics ————— */

const areaOf = (el) => Number(el.dataset.area) || 2;
/* board row 0-4 → row-matched samples (kbsim records each row separately) */
const rowOf = (el) => el.closest('#board')
  ? clamp(Math.floor((el.offsetTop + el.offsetHeight / 2) / (board.scrollHeight || 1) * 5), 0, 4)
  : 1;

function pressDown(el) {
  el.classList.remove('sprung');
  el.classList.add('down', 'lit');             // .lit feeds the reactive backlight
  synth.play(state.sw, 'down', {area: areaOf(el), row: rowOf(el)});
}

function pressUp(el, {open = false, silent = false} = {}) {
  el.classList.remove('down');
  el.classList.add('sprung');
  setTimeout(() => el.classList.remove('sprung'), 260);
  setTimeout(() => el.classList.remove('lit'), 420);
  if (!silent) synth.play(state.sw, 'up', {area: areaOf(el), row: rowOf(el)});
  if (open && el.dataset.id) openPanel(el.dataset.id, el);
}

let activePtr = null;
let editDrag = null;
board.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const k = e.target.closest('.key');
  if (!k) return;
  if (state.editing && curBoard()) {           // edit mode: keys drag, they don't press
    if (e.target.closest('.ek')) return;
    editDrag = {el: k, id: k.dataset.id, sx: e.clientX, sy: e.clientY, moved: false};
    e.preventDefault();
    return;
  }
  activePtr = k;
  pressDown(k);
});
window.addEventListener('pointermove', (e) => {
  if (!editDrag) return;
  const dx = e.clientX - editDrag.sx, dy = e.clientY - editDrag.sy;
  if (!editDrag.moved && Math.hypot(dx, dy) > 6) {
    editDrag.moved = true;
    editDrag.el.classList.add('dragging');
    synth.play(state.sw, 'down', {area: 2, row: 1});
  }
  if (editDrag.moved) editDrag.el.style.transform = `translate(${dx}px, ${dy}px) scale(1.04)`;
});
window.addEventListener('pointerup', (e) => {
  if (editDrag) {
    const d = editDrag;
    editDrag = null;
    d.el.classList.remove('dragging');
    d.el.style.transform = '';
    if (d.moved) {
      const b = curBoard();
      if (b) {
        const under = document.elementFromPoint(e.clientX, e.clientY);
        const target = under && under.closest ? under.closest('.key') : null;
        const from = b.keys.findIndex(k => k.id === d.id);
        let to = from;
        if (target && target !== d.el) {
          let ti = b.keys.findIndex(k => k.id === target.dataset.id);
          const r = target.getBoundingClientRect();
          if (e.clientX > r.left + r.width / 2) ti++;
          to = ti;
        } else if (under && under.closest && under.closest('.add-key')) {
          to = b.keys.length;
        }
        if (from >= 0 && to !== from) {
          const [m] = b.keys.splice(from, 1);
          b.keys.splice(to > from ? to - 1 : to, 0, m);
          saveBoards();
        }
      }
      buildBoard();
      synth.play(state.sw, 'up', {area: 2, row: 1});
    }
    return;
  }
  if (!activePtr) return;
  const k = activePtr;
  activePtr = null;
  const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.key') === k;
  pressUp(k, {open: over});
});
window.addEventListener('pointercancel', () => {
  if (editDrag) { editDrag.el.classList.remove('dragging'); editDrag.el.style.transform = ''; editDrag = null; }
  if (activePtr) { pressUp(activePtr, {silent: true}); activePtr = null; }
});
/* edit-chip actions + add-tile; keyboard activation (Enter → click detail 0) */
board.addEventListener('click', (e) => {
  if (state.editing && curBoard()) {
    const ek = e.target.closest('.ek');
    const k = e.target.closest('.key');
    if (ek && k) { editAction(ek.dataset.act, k); return; }
    if (e.target.closest('.add-key')) { openCoinDlg(); return; }
    return;
  }
  if (e.detail !== 0) return;
  const k = e.target.closest('.key');
  if (!k) return;
  pressDown(k);
  setTimeout(() => pressUp(k, {open: true}), 95);
});

/* physical keyboard → the board */
const physDown = new Map();
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();                        // ⌘K / Ctrl+K — find a coin from anywhere
    openFindDlg();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Escape') { if (!closeDialogs()) closePanel(); return; }
  if (neOpen || !$('#coin-dlg').hidden || !$('#board-dlg').hidden
    || !$('#tt-dlg').hidden || !$('#share-dlg').hidden) return;   // a dialog owns the keys
  if (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]')) return;
  if (e.repeat) return;
  if (state.view !== 'board' || state.editing) return;
  if (!Object.keys(physMap).length) mapPhysical();   // boot happened while hidden — map now
  const ch = e.key === ' ' ? ' ' : e.key.toLowerCase();
  const el = physMap[ch] && keyElOf(physMap[ch]);
  if (el && !el.classList.contains('faded')) {
    e.preventDefault();
    physDown.set(e.code, el);
    pressDown(el);
  }
});
window.addEventListener('keyup', (e) => {
  const el = physDown.get(e.code);
  if (!el) return;
  physDown.delete(e.code);
  pressUp(el, {open: true});
});
window.addEventListener('blur', () => {
  for (const el of physDown.values()) pressUp(el, {silent: true});
  physDown.clear();
});

/* ————— tooltip ————— */

let tipHideTimer = null;
let hotTimer = null;
function setHot(k) {
  if (k === state.hot) return;
  if (state.hot) state.hot.classList.remove('hot');
  state.hot = k;
  clearTimeout(hotTimer);
  if (k) {
    k.classList.add('hot');
    if (board.classList.contains('dimmed')) {
      showTip(k);                              // spotlight already engaged: retarget instantly
    } else {
      hotTimer = setTimeout(() => {            // engage on hover intent, not on fast transit
        if (state.hot === k) { board.classList.add('dimmed'); showTip(k); }
      }, 70);
    }
  } else {
    board.classList.remove('dimmed');
    hideTip();
  }
}

function showTip(k) {
  const c = state.byId.get(k.dataset.id);
  if (!c) return;
  clearTimeout(tipHideTimer);
  if (tipEl.dataset.for !== c.id) {            // rebuild only when the coin changes
    tipEl.innerHTML = `
    <div class="tt-head">
      <span class="tt-chip">${dispSym(c.sym)}</span>
      <span><div class="tt-name">${c.name}</div>
      <div class="tt-sub">${c.sym} · ${catLabel(c.cat)} · #${c.rank}</div></span>
      ${logoTag(c, 'tt-logo')}
    </div>
    <div class="tt-price-row">
      <span class="tt-price">${fmtPrice(c.price)}</span>
      <span class="tt-chg ${(tfChg(c) ?? 0) >= 0 ? 'up' : 'down'}">${(tfChg(c) ?? 0) >= 0 ? '▲' : '▼'} ${fmtPct(tfChg(c))} <span class="tt-tf">${tfNow().label}</span></span>
    </div>
    ${sparkSVG(c.spark, 274, 44)}
    <div class="tt-row"><span>VOL ${fmtBig(c.vol)}</span><span>MCAP ${fmtBig(c.mcap)}</span></div>
    ${(() => { const b2 = bagOf(c); return b2 ? `<div class="tt-row"><span>BAG ${fmtAmt(b2.amt)} ${c.sym}</span><span class="${b2.pnl >= 0 ? 'up' : 'down'}" style="color:var(--${b2.pnl >= 0 ? 'up' : 'down'})">${fmtBig(b2.now)} · ${b2.pnl >= 0 ? '+' : '−'}${fmtBig(Math.abs(b2.pnl))}</span></div>` : ''; })()}
    <p class="tt-story">${storyShort(c)}</p>`;
    tipEl.dataset.for = c.id;
  }
  tipEl.hidden = false;
  const r = k.getBoundingClientRect();
  const tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
  const vw = document.documentElement.clientWidth || innerWidth;
  const vh = document.documentElement.clientHeight || innerHeight;
  let x = clamp(r.left + r.width / 2 - tw / 2, 10, Math.max(10, vw - tw - 10));
  let y = r.top - th - 12;
  if (y < 64) y = r.bottom + 12;
  y = clamp(y, 10, Math.max(10, vh - th - 10));
  tipEl.style.left = x + 'px';
  tipEl.style.top = y + 'px';
  tipEl.classList.add('show');
}

function hideTip() {
  tipEl.classList.remove('show');
  clearTimeout(tipHideTimer);
  tipHideTimer = setTimeout(() => { tipEl.hidden = true; }, 150);
}

board.addEventListener('pointerover', (e) => {
  if (e.pointerType === 'touch' || state.editing) return;
  const k = e.target.closest('.key');
  setHot(k && !k.classList.contains('faded') ? k : null);
});
board.addEventListener('pointerleave', () => setHot(null));

/* ————— panel: the full story ————— */

function catStatsFor(c) {
  const peers = state.catStats.get(c.cat) || [c.id];
  return {domPct: state.totalMcap ? c.mcap / state.totalMcap * 100 : 0,
          catRank: peers.indexOf(c.id) + 1, catCount: peers.length};
}

let panelRenderTimer = null;
let lastPanelRender = 0;
function openPanel(id, keyEl = null) {
  const c = state.byId.get(id);
  if (!c) return;
  if (state.latched && state.latched !== keyEl) {
    state.latched.classList.remove('latched');
  }
  state.latched = keyEl || board.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (state.latched && state.view === 'board') state.latched.classList.add('latched');
  const alreadyShowing = state.panelId === id && !panelEl.hidden;
  state.panelId = id;
  clearTimeout(panelRenderTimer);
  if (!alreadyShowing) {
    const render = () => {
      if (!state.panelId) return;                        // closed before the deferred render fired
      lastPanelRender = performance.now();
      renderPanel(state.byId.get(state.panelId) || c);
    };
    if (!panelEl.hidden && performance.now() - lastPanelRender < 140) {
      panelRenderTimer = setTimeout(render, 100);        // mashing keys: render the last one
    } else {
      render();
    }
  }
  panelEl.hidden = false;
  backdropEl.hidden = false;
  requestAnimationFrame(() => {
    panelEl.classList.add('show');
    backdropEl.classList.add('show');
  });
}

function renderPanel(c) {
  const {grad} = tintOf(c.chg24);
  const ctx = catStatsFor(c);
  const range = c.low24 != null && c.high24 != null
    ? `24H RANGE&nbsp; ${fmtPrice(c.low24)} — ${fmtPrice(c.high24)}` : '';
  const athWhen = c.athDate ? new Date(c.athDate).toLocaleDateString('en-US', {month: 'short', year: 'numeric'}) : '';
  panelEl.innerHTML = `
    <button class="p-share" aria-label="Share this coin as an image" title="Share card">↗</button>
    <button class="p-heart${isHearted(c.id) ? ' on' : ''}" aria-label="Toggle watchlist" title="Watchlist">♥</button>
    <button class="p-close" aria-label="Close">✕</button>
    <div class="p-head">
      <span class="p-keycap" style="--capbg:${grad}"><span class="cap">${logoTag(c, 'p-logo', 'large', true)}<span class="p-cap-sym">${dispSym(c.sym)}</span></span></span>
      <span>
        <div class="p-title">${c.name}</div>
        <div class="p-sub"><span class="cat-chip">${catLabel(c.cat)}</span>${c.sym} · RANK #${c.rank}</div>
      </span>
    </div>
    <div class="p-price">${fmtPrice(c.price)}<span class="p-chg ${c.chg24 >= 0 ? 'up' : 'down'}">${fmtPct(c.chg24)}</span></div>
    <div class="p-range">${range}</div>
    ${sparkSVG(c.spark, 348, 110, {fill: true, dot: true})}
    <div class="p-spark-label"><span>7 DAYS</span><span class="${c.chg7 >= 0 ? 'up' : 'down'}">${fmtPct(c.chg7)} / WK</span></div>
    <div class="p-stats">
      <div class="p-stat"><div class="k">MARKET CAP</div><div class="v">${fmtBig(c.mcap)}</div></div>
      <div class="p-stat"><div class="k">VOLUME 24H</div><div class="v">${fmtBig(c.vol)}</div></div>
      <div class="p-stat"><div class="k">TURNOVER</div><div class="v">${c.mcap ? (c.vol / c.mcap * 100).toFixed(1) + '%' : '—'}</div></div>
      <div class="p-stat"><div class="k">BOARD WEIGHT</div><div class="v">${ctx.domPct.toFixed(2)}%</div></div>
      <div class="p-stat"><div class="k">CIRC. SUPPLY</div><div class="v">${fmtSupply(c.circ)}</div></div>
      <div class="p-stat"><div class="k">MAX SUPPLY</div><div class="v">${fmtSupply(c.max)}</div></div>
      <div class="p-stat"><div class="k">ATH${athWhen ? ' · ' + athWhen.toUpperCase() : ''}</div><div class="v">${fmtPrice(c.ath)}</div></div>
      <div class="p-stat"><div class="k">FROM ATH</div><div class="v">${fmtPct(c.athPct)}</div></div>
    </div>
    <div class="p-bag">
      <div class="k">YOUR BAG — AMOUNT & AVG BUY PRICE</div>
      <div class="p-bag-row">
        <input class="bag-input" type="number" min="0" step="any" inputmode="decimal" placeholder="0"
          value="${state.holdings[c.id]?.amt ?? ''}" aria-label="Amount of ${c.sym} you hold">
        <span class="bag-sym">${c.sym}</span>
        <input class="bag-input bag-cost" type="number" min="0" step="any" inputmode="decimal" placeholder="buy $"
          value="${state.holdings[c.id]?.cost ?? ''}" aria-label="Average buy price">
      </div>
      <div class="bag-val">${(() => { const b2 = bagOf(c); return b2 ? bagLine(b2) : '<span class="mono" style="color:var(--faint)">enter an amount</span>'; })()}</div>
    </div>
    <div class="p-alert">
      <div class="k">ALERT — RING THE BELL AT</div>
      <div class="p-bag-row">
        <input class="bag-input alert-px" type="number" min="0" step="any" inputmode="decimal"
          placeholder="${c.price >= 1 ? Math.round(c.price * 1.05) : (c.price * 1.05).toPrecision(3)}" aria-label="Alert price for ${c.sym}">
        <button class="alert-set mono" title="Bell + notification when crossed">SET 🔔</button>
      </div>
      <div class="alert-list mono">${state.alerts.filter(a => a.cid === c.id).map((a, i) =>
        `<span class="alert-chip" data-px="${a.px}">${a.dir === 'above' ? '▲' : '▼'} ${fmtPrice(a.px)}<button class="alert-x" data-px="${a.px}" aria-label="Remove alert">✕</button></span>`).join('')
        || '<span class="alert-none">no bells set — fires once, even in a background tab</span>'}</div>
    </div>
    <div class="p-note">
      <div class="k">YOUR NOTE<button class="p-note-edit mono">✎ ${state.notes[c.id] ? 'EDIT' : 'WRITE'}</button></div>
      <div class="p-note-text${state.notes[c.id] ? '' : ' empty'}"></div>
    </div>
    <p class="p-story">${storyLong(c, ctx)}</p>
    <div class="p-foot">
      <span>PRESS ESC TO RELEASE</span>
      <a href="https://www.coingecko.com/en/coins/${encodeURIComponent(c.id)}" target="_blank" rel="noopener">COINGECKO ↗</a>
    </div>`;
  $('.p-close', panelEl).addEventListener('click', () => closePanel());
  $('.p-heart', panelEl).addEventListener('click', () => toggleHeart(c.id));
  $('.p-share', panelEl).addEventListener('click', () => openShare('coin', c));
  $('.alert-set', panelEl).addEventListener('click', () => {
    const inp = $('.alert-px', panelEl);
    const px = parseFloat(inp.value);
    if (!(px > 0) || !isFinite(px) || px === c.price) return;
    state.alerts.push({cid: c.id, px, dir: px > c.price ? 'above' : 'below'});
    saveAlerts();
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();        // ask once, when they first care
    }
    synth.bell();                              // preview the sound they just bought
    renderPanel(c);
  });
  $('.alert-list', panelEl).addEventListener('click', (e) => {
    const x = e.target.closest('.alert-x');
    if (!x) return;
    state.alerts = state.alerts.filter(a => !(a.cid === c.id && a.px === +x.dataset.px));
    saveAlerts();
    renderPanel(c);
  });
  const amtInput = $('.p-bag-row .bag-input:not(.bag-cost)', panelEl);
  const costInput = $('.bag-cost', panelEl);
  const onBagEdit = () => {
    const amt = parseFloat(amtInput.value);
    const cost = parseFloat(costInput.value);
    if (amt > 0 && isFinite(amt)) {
      state.holdings[c.id] = {amt, cost: cost > 0 && isFinite(cost) ? cost : null};
    } else {
      delete state.holdings[c.id];
    }
    saveHoldings();
    const b2 = bagOf(c);
    $('.bag-val', panelEl).innerHTML = b2 ? bagLine(b2) : '<span class="mono" style="color:var(--faint)">enter an amount</span>';
    updateStat();
    buildNav();                                // portfolio tab count
    if (state.activeBoard === 'portfolio') buildBoard();
  };
  amtInput.addEventListener('input', onBagEdit);
  costInput.addEventListener('input', onBagEdit);
  $('.p-note-text', panelEl).textContent =
    state.notes[c.id] || 'No note yet — your thesis, entry, exit plan…';
  $('.p-note-edit', panelEl).addEventListener('click', () => openNoteEditor(c));
}

function closePanel() {
  if (panelEl.hidden) return;
  clearTimeout(panelRenderTimer);
  state.panelId = null;
  panelEl.classList.remove('show');
  backdropEl.classList.remove('show');
  setTimeout(() => { panelEl.hidden = true; backdropEl.hidden = true; }, 300);
  if (state.latched) {
    const el = state.latched;
    state.latched = null;
    el.classList.remove('latched');
    el.classList.add('sprung');
    setTimeout(() => el.classList.remove('sprung'), 260);
    synth.play(state.sw, 'up', {area: areaOf(el)});
  }
}
/* the backdrop is visual-only; close on presses in dead space so keys stay
   one-click reachable while a story is open */
document.addEventListener('pointerdown', (e) => {
  if (panelEl.hidden) return;
  if (e.target instanceof Element &&
      (panelEl.contains(e.target) ||
       e.target.closest('.key,.sw,.sw-lens,.icon-btn,.view-toggle,.cat,.vol,#list,.dlg,#palette,.add-key,.note-ed,.pf-share,.tf-knob'))) return;
  closePanel();
});

/* ————— nav: boards + category filters ————— */

function buildNav() {
  const nav = $('#cats');
  nav.innerHTML = '';
  const tab = (id, html, cls = '') => {
    const b = document.createElement('button');
    b.className = ('cat ' + cls + (state.activeBoard === id ? ' active' : '')).trim();
    b.innerHTML = html;
    b.addEventListener('click', () => switchBoard(id));
    nav.appendChild(b);
    return b;
  };
  tab('all', 'All Markets');
  tab('watchlist', `<span class="hw">♥</span>&nbsp;Watchlist${state.watchlist.length ? `<span class="n">${state.watchlist.length}</span>` : ''}`, 'board-tab');
  const nHeld = Object.keys(state.holdings).length;
  tab('portfolio', `Portfolio${nHeld ? `<span class="n">${nHeld}</span>` : ''}`, 'board-tab');
  tab('movers', '<span style="color:var(--up)">▲</span><span style="color:var(--down)">▼</span>&nbsp;Movers', 'board-tab');
  for (const b of state.boards) {
    const active = state.activeBoard === b.id;   // the active custom board wears a visible manage handle
    const t = tab(b.id, esc(b.name) + (active ? '<span class="tab-manage" title="Rename or delete this board">⋯</span>' : ''), 'board-tab');
    t.title = `${b.name} — double-click to rename or delete`;
    t.addEventListener('dblclick', () => openBoardDlg(b));
    const m = $('.tab-manage', t);
    if (m) m.addEventListener('click', (e) => { e.stopPropagation(); openBoardDlg(b); });
  }
  const plus = document.createElement('button');
  plus.className = 'cat new-board';
  plus.textContent = '+';
  plus.title = 'New board';
  plus.addEventListener('click', () => openBoardDlg(null));
  nav.appendChild(plus);
  const daily = document.createElement('button');
  daily.className = 'cat daily-btn mono';
  daily.innerHTML = '⌨ Daily';
  daily.title = "Today's typing test & market quiz";
  daily.addEventListener('click', () => openDaily('type'));
  nav.appendChild(daily);

  if (state.activeBoard === 'all') {           // category filters only apply to the full market
    nav.insertAdjacentHTML('beforeend', '<span class="nav-sep" aria-hidden="true"></span>');
    const counts = new Map();
    for (const c of state.coins) counts.set(c.cat, (counts.get(c.cat) || 0) + 1);
    const order = [...counts.entries()]
      .filter(([cat, n]) => n >= 2 && cat !== 'Alts')
      .sort((a, b) => b[1] - a[1]).slice(0, 7);
    for (const [cat, n] of order) {
      const b = document.createElement('button');
      b.className = 'cat catf' + (state.filter === cat ? ' active' : '');
      b.textContent = catLabel(cat);
      b.title = `${n} keys`;
      b.addEventListener('click', () => {
        state.filter = state.filter === cat ? 'all' : cat;
        buildNav();
        applyFilter();
        closePanel();
      });
      nav.appendChild(b);
    }
  }
}

function switchBoard(id) {
  const known = ['all', 'watchlist', 'portfolio', 'movers'].includes(id) || !!state.boards.find(b => b.id === id);
  if (!known) id = 'all';                        // render a sane fallback, but never let it overwrite
  state.activeBoard = id;                        // the stored choice (same rule as the boot sanitizer)
  if (known) store.set('activeBoard', id);
  state.filter = 'all';
  state.editing = false;
  updateEditBtn();
  buildNav();
  buildBoard();
  if (state.view === 'list') buildList();
  closePanel();
  setHot(null);
}

function updateEditBtn() {
  const btn = $('#edit-btn');
  if (!btn) return;
  btn.hidden = !curBoard();
  btn.classList.toggle('active', state.editing);
  btn.setAttribute('aria-pressed', state.editing);
  document.body.classList.toggle('editing', state.editing);
}

/* ————— watchlist hearts ————— */

function toggleHeart(id) {
  const i = state.watchlist.indexOf(id);
  if (i >= 0) state.watchlist.splice(i, 1);
  else state.watchlist.push(id);
  store.set('watchlist', state.watchlist);
  buildNav();
  if (state.activeBoard === 'watchlist') buildBoard();
  else {
    const el = keyElOf(id);
    if (el) $('.hbadge', el).hidden = !isHearted(id);
  }
  const hb = panelEl.querySelector('.p-heart');
  if (hb && state.panelId === id) hb.classList.toggle('on', isHearted(id));
  synth.play(state.sw, 'down', {area: 1, row: 1});
  refreshExtras();                              // hearted coin may live outside the top 100
}

/* ————— edit mode: resize, recolor, remove, reorder, add ————— */

const SIZES = [[1, 1], [2, 1], [2, 2], [3, 2], [4, 2], [4, 3], [5, 3], [6, 3], [8, 4]];
const PALETTE = [null, '#e05a4e', '#e88a3a', '#e7c94c', '#7fbf6e', '#3bc4a8', '#4aa3df', '#8e6fd8', '#e26fa0', '#2b2b28', '#e9e6de', '#44d62c'];

function editAction(act, keyEl) {
  const b = curBoard();
  if (!b) return;
  const cfg = b.keys.find(k => k.id === keyEl.dataset.id);
  if (!cfg) return;
  if (act === 'remove') {
    b.keys = b.keys.filter(k => k !== cfg);
  } else if (act === 'smaller' || act === 'bigger') {
    const cur = cfg.size || [+keyEl.style.getPropertyValue('--c') || 1, +keyEl.style.getPropertyValue('--r') || 1];
    let idx = SIZES.findIndex(([c, r]) => c === cur[0] && r === cur[1]);
    if (idx < 0) idx = 2;
    idx = clamp(idx + (act === 'bigger' ? 1 : -1), 0, SIZES.length - 1);
    cfg.size = SIZES[idx];
  } else if (act === 'color') {
    openPalette(keyEl, cfg);
    return;
  }
  saveBoards();
  buildBoard();
  synth.play(state.sw, 'down', {area: 2, row: 1});
}

let paletteFor = null;
function openPalette(keyEl, cfg) {
  const pal = $('#palette');
  paletteFor = cfg;
  pal.innerHTML = PALETTE.map(c =>
    `<button class="swatch${(cfg.color || null) === c ? ' sel' : ''}" data-c="${c || ''}"
      style="${c ? 'background:' + c : ''}" title="${c || 'Auto — market tint'}">${c ? '' : 'A'}</button>`).join('');
  pal.hidden = false;
  const r = keyEl.getBoundingClientRect();
  const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
  pal.style.left = clamp(r.left + r.width / 2 - pal.offsetWidth / 2, 8, vw - pal.offsetWidth - 8) + 'px';
  pal.style.top = (r.bottom + 8 + pal.offsetHeight > vh ? Math.max(8, r.top - pal.offsetHeight - 8) : r.bottom + 8) + 'px';
}

function applyFilter() {
  for (const k of board.querySelectorAll('.key')) {
    const c = state.byId.get(k.dataset.id);
    k.classList.toggle('faded', state.filter !== 'all' && c && c.cat !== state.filter);
  }
  if (state.view === 'list') buildList();
}

/* ————— list view ————— */

function buildList() {
  const rows = boardCoins()
    .filter(c => state.activeBoard !== 'all' || state.filter === 'all' || c.cat === state.filter)
    .map(c => {
      const {grad} = tintOf(tfChg(c) ?? 0);
      return `<tr data-id="${c.id}">
        <td>${c.rank}</td>
        <td><span class="l-sym" style="--capbg:${grad}">${dispSym(c.sym)}</span>${logoTag(c, 'llogo')}<span class="l-name">${c.name}</span></td>
        <td>${fmtPrice(c.price)}</td>
        <td class="l-chg ${c.chg24 >= 0 ? 'up' : 'down'}">${fmtPct(c.chg24)}</td>
        <td class="l-chg ${c.chg7 >= 0 ? 'up' : 'down'}">${fmtPct(c.chg7)}</td>
        <td>${sparkSVG(c.spark, 90, 22)}</td>
        <td>${fmtBig(c.mcap)}</td>
        <td>${fmtBig(c.vol)}</td>
        <td class="l-cat">${catLabel(c.cat)}</td>
      </tr>`;
    }).join('');
  listEl.innerHTML = `<table>
    <thead><tr><th>#</th><th>KEY</th><th>PRICE</th><th>24H</th><th>7D</th><th>WEEK</th><th>MCAP</th><th>VOL</th><th>CAT</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
  listEl.querySelector('tbody').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (tr) { synth.play(state.sw, 'down', {area: 2}); openPanel(tr.dataset.id); }
  });
}

/* ————— controls: switch picker, mute, view ————— */

function buildPicker() {
  const picker = $('#switch-picker');
  for (const [id, sw] of Object.entries(SWITCHES)) {
    const b = document.createElement('button');
    const th = themeOf(id);
    b.className = 'sw' + (id === state.sw ? ' selected' : '') + (th.dark ? ' sw-dark' : '');
    b.dataset.sw = id;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', id === state.sw);
    b.title = `${sw.board} — ${sw.feel}`;
    b.innerHTML = `<span class="cap"><span class="stem" style="background:${sw.stem}"></span><span class="sw-name">${sw.label}</span></span>`;
    b.addEventListener('pointerenter', () => synth.preload(id));   // warm samples on hover
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      b.classList.add('down');
      selectSwitch(id);                       // select first so physics match
      synth.play(id, 'down', {area: 3, row: 1});
    });
    const release = () => {
      if (!b.classList.contains('down')) return;
      b.classList.remove('down');
      synth.play(id, 'up', {area: 3, row: 1});
    };
    b.addEventListener('pointerup', release);
    b.addEventListener('pointerleave', release);
    picker.appendChild(b);
  }
  paintPickerCaps();
}

/* each picker key wears its own board's identity (never the user colorway) */
function paintPickerCaps() {
  const glass = state.finish === 'glass';
  for (const b of document.querySelectorAll('#switch-picker .sw')) {
    const th = THEMES[b.dataset.sw] || THEMES.keychron;
    const top = th.neutral.map(v => Math.min(255, v + (th.dark ? 7 : 9)));
    const cs = (arr) => glass ? `rgba(${arr},${th.dark ? .55 : .62})` : `rgb(${arr})`;
    let g = `linear-gradient(180deg, ${cs(top)}, ${cs(th.neutral)})`;
    if (glass) g = `linear-gradient(115deg, rgba(255,255,255,.35), transparent 58%), ${g}`;
    b.style.setProperty('--sw-capbg', g);
  }
}

function repaintTheme() {
  for (const k of board.querySelectorAll('.key')) {
    const c = state.byId.get(k.dataset.id);
    if (c) paintKey(k, c);
  }
  if (neOpen || ttOpen()) paintNoteKeys();
  tipEl.dataset.for = '';                     // tooltip chip colors are theme-bound
  if (state.view === 'list') buildList();
  if (state.panelId && !panelEl.hidden) {
    const c = state.byId.get(state.panelId);
    if (c) renderPanel(c);
  }
}

function selectSwitch(id) {
  if (state.sw === id) return;
  state.sw = id;
  store.set('switch', id);
  document.body.dataset.switch = id;
  $('#switch-picker').querySelectorAll('.sw').forEach(b => {
    b.classList.toggle('selected', b.dataset.sw === id);
    b.setAttribute('aria-checked', b.dataset.sw === id);
  });
  synth.preload(id);
  if (lens.el && !lens.drag) placeLens(true);   // glide the glass lens onto the new board
  repaintTheme();
}

/* ————— liquid glass lens: draggable selector over the picker ————— */

const lens = {el: null, x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0, raf: 0, drag: null};
const LENS_PAD = 2;                              // lens overhangs the key by 2px each side

function lensKeyEl(id) {
  return document.querySelector(`#switch-picker .sw[data-sw="${id}"]`);
}

function lensRender() {
  const speed = Math.hypot(lens.vx, lens.vy);
  const s = clamp(1 + speed * .0011, 1, 1.32);   // droplet: stretch with velocity…
  const ang = Math.atan2(lens.vy, lens.vx);      // …along the direction of motion
  lens.el.style.transform =
    `translate(${lens.x.toFixed(2)}px, ${lens.y.toFixed(2)}px) rotate(${ang}rad) scale(${s.toFixed(3)}, ${(1 / s).toFixed(3)}) rotate(${-ang}rad)`;
}

function lensLoop() {
  if (lens.raf) return;
  let last = performance.now();
  const step = (now) => {
    const dt = Math.min(.032, (now - last) / 1000);
    last = now;
    const K = 340, D = 24;                       // slightly underdamped — liquid wobble on settle
    lens.vx += (K * (lens.tx - lens.x) - D * lens.vx) * dt;
    lens.vy += (K * (lens.ty - lens.y) - D * lens.vy) * dt;
    lens.x += lens.vx * dt;
    lens.y += lens.vy * dt;
    lensRender();
    const settled = !lens.drag && Math.hypot(lens.vx, lens.vy) < 2
      && Math.hypot(lens.tx - lens.x, lens.ty - lens.y) < .5;
    if (settled) {
      lens.x = lens.tx; lens.y = lens.ty; lens.vx = lens.vy = 0;
      lensRender();
      lens.raf = 0;
    } else {
      lens.raf = requestAnimationFrame(step);
    }
  };
  lens.raf = requestAnimationFrame(step);
}

function placeLens(animated = true) {
  const el = lensKeyEl(state.sw);
  if (!el || !lens.el) return;
  lens.tx = el.offsetLeft - LENS_PAD;
  lens.ty = el.offsetTop - LENS_PAD;
  if (!animated || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    lens.x = lens.tx; lens.y = lens.ty; lens.vx = lens.vy = 0;
    lensRender();
  } else {
    lensLoop();
  }
}

function initLens() {
  const picker = $('#switch-picker');
  lens.el = document.createElement('div');
  lens.el.className = 'sw-lens';
  lens.el.setAttribute('aria-hidden', 'true');
  picker.appendChild(lens.el);
  placeLens(false);
  /* any reflow of the picker (wrap, zoom, font load) re-seats the lens */
  new ResizeObserver(() => { if (!lens.drag) placeLens(false); }).observe(picker);

  lens.el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try { lens.el.setPointerCapture(e.pointerId); } catch {}
    lens.drag = {px: e.clientX, py: e.clientY, x0: lens.x, y0: lens.y, moved: false};

    const move = (ev) => {
      if (!lens.drag) return;
      const dx = ev.clientX - lens.drag.px, dy = ev.clientY - lens.drag.py;
      if (!lens.drag.moved && Math.hypot(dx, dy) > 5) lens.drag.moved = true;
      if (!lens.drag.moved) return;
      lens.tx = clamp(lens.drag.x0 + dx, -LENS_PAD, picker.clientWidth - 62 + LENS_PAD);
      lens.ty = clamp(lens.drag.y0 + dy, -LENS_PAD, picker.clientHeight - 50 + LENS_PAD);
      lensLoop();
      /* live-morph: select whichever board sits under the lens */
      const cx = lens.tx + 31, cy = lens.ty + 25;
      let best = null, bd = Infinity;
      for (const k of picker.querySelectorAll('.sw')) {
        const d = Math.hypot(k.offsetLeft + 29 - cx, k.offsetTop + 23 - cy);
        if (d < bd) { bd = d; best = k; }
      }
      if (best && best.dataset.sw !== state.sw) {
        selectSwitch(best.dataset.sw);
        synth.play(best.dataset.sw, 'down', {area: 1, row: 1});   // tick per crossing
      }
    };
    const up = () => {
      lens.el.removeEventListener('pointermove', move);
      lens.el.removeEventListener('pointerup', up);
      lens.el.removeEventListener('pointercancel', up);
      const wasDrag = lens.drag && lens.drag.moved;
      lens.drag = null;
      if (wasDrag) {
        placeLens(true);                          // spring-snap onto the chosen board
        synth.play(state.sw, 'up', {area: 3, row: 1});
      } else {
        const el = lensKeyEl(state.sw);           // plain click: demo the current board
        if (el) {
          el.classList.add('down');
          synth.play(state.sw, 'down', {area: 3, row: 1});
          setTimeout(() => {
            el.classList.remove('down');
            synth.play(state.sw, 'up', {area: 3, row: 1});
          }, 110);
        }
      }
    };
    lens.el.addEventListener('pointermove', move);
    lens.el.addEventListener('pointerup', up);
    lens.el.addEventListener('pointercancel', up);
  });
}

const SPEAKER_ON = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M2 6v4h2.6L8 13V3L4.6 6H2z" fill="currentColor"/><path d="M10.5 5.2a3.4 3.4 0 010 5.6M12.3 3.4a5.8 5.8 0 010 9.2" stroke="currentColor" stroke-width="1.3" fill="none" stroke-linecap="round"/></svg>`;
const SPEAKER_OFF = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M2 6v4h2.6L8 13V3L4.6 6H2z" fill="currentColor"/><path d="M10.5 6l4 4M14.5 6l-4 4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`;

function wireControls() {
  const mute = $('#mute-btn');
  const drawMute = () => { mute.innerHTML = state.muted ? SPEAKER_OFF : SPEAKER_ON; };
  synth.setMuted(state.muted);
  drawMute();
  mute.addEventListener('click', () => {
    state.muted = !state.muted;
    store.set('muted', state.muted);
    synth.setMuted(state.muted);
    drawMute();
    if (!state.muted) synth.play(state.sw, 'down', {area: 2});
  });

  const vol = $('#vol');
  const v0 = Math.min(1, Math.max(0, Number(store.get('volume', .55)) || 0));
  synth.setVolume(v0);
  vol.value = Math.round(v0 * 100);
  vol.addEventListener('input', () => {
    const v = vol.value / 100;
    synth.setVolume(v);
    store.set('volume', v);
    if (v > 0 && state.muted) {                 // raising the slider unmutes
      state.muted = false;
      store.set('muted', false);
      synth.setMuted(false);
      drawMute();
    }
  });
  vol.addEventListener('change', () => synth.play(state.sw, 'down', {area: 2}));

  const glassBtn = $('#glass-btn');
  const drawGlass = () => {
    glassBtn.classList.toggle('active', state.finish === 'glass');
    glassBtn.setAttribute('aria-pressed', state.finish === 'glass');
  };
  drawGlass();
  glassBtn.addEventListener('click', () => {
    state.finish = state.finish === 'glass' ? 'matte' : 'glass';
    store.set('finish', state.finish);
    document.body.dataset.finish = state.finish;
    drawGlass();
    paintPickerCaps();
    repaintTheme();
  });

  document.querySelectorAll('.view-btn').forEach(b => {
    b.addEventListener('click', () => {
      state.view = b.dataset.view;
      document.body.dataset.view = state.view;
      document.querySelectorAll('.view-btn').forEach(x => {
        x.classList.toggle('active', x === b);
        x.setAttribute('aria-selected', x === b);
      });
      board.hidden = state.view !== 'board';
      listEl.hidden = state.view !== 'list';
      if (state.view === 'list') buildList();
      else mapPhysical();
      setHot(null);
    });
  });

  initKnob();

  const LIGHTS = [['off', 'Off'], ['white', 'White'], ['rgb', 'RGB wave'], ['market', 'Market glow'], ['reactive', 'Reactive']];
  const lightBtn = $('#light-btn');
  const drawLight = () => {
    lightBtn.classList.toggle('active', state.backlight !== 'off');
    lightBtn.title = 'Backlight: ' + LIGHTS.find(([id]) => id === state.backlight)[1];
  };
  document.body.dataset.backlight = state.backlight;
  drawLight();
  lightBtn.addEventListener('click', () => {
    const i = LIGHTS.findIndex(([id]) => id === state.backlight);
    state.backlight = LIGHTS[(i + 1) % LIGHTS.length][0];
    store.set('backlight', state.backlight);
    document.body.dataset.backlight = state.backlight;
    drawLight();
    synth.play(state.sw, 'down', {area: 1, row: 1});
  });

  $('#edit-btn').addEventListener('click', () => {
    if (!curBoard()) return;
    state.editing = !state.editing;
    updateEditBtn();
    buildBoard();
    setHot(null);
  });

  const ambientBtn = $('#ambient-btn');
  const drawAmbient = () => {
    ambientBtn.classList.toggle('active', state.ambient);
    ambientBtn.setAttribute('aria-pressed', state.ambient);
    ambientBtn.title = state.ambient ? 'Ambient market sound: on' : 'Ambient market sound: off';
  };
  drawAmbient();
  ambientBtn.addEventListener('click', () => {
    state.ambient = !state.ambient;
    store.set('ambient', state.ambient);
    drawAmbient();
    if (state.ambient) synth.play(state.sw, 'down', {area: 2, row: 2});   // a taste
  });

  const privBtn = $('#priv-btn');
  const drawPriv = () => {
    privBtn.classList.toggle('active', state.private);
    privBtn.setAttribute('aria-pressed', state.private);
    document.body.classList.toggle('private', state.private);
    privBtn.title = state.private ? 'Dollar amounts hidden' : 'Hide dollar amounts';
  };
  drawPriv();
  privBtn.addEventListener('click', () => { state.private = !state.private; drawPriv(); });

  $('#share-board-btn').addEventListener('click', () => openShare('board'));

  wireDialogs();

  $('#board-stat').addEventListener('click', () => {
    if (Object.keys(state.holdings).length) switchBoard('portfolio');
  });

  /* unlock audio on first gesture */
  const unlock = () => synth.ensure();
  window.addEventListener('pointerdown', unlock, {once: true});
  window.addEventListener('keydown', unlock, {once: true});
}

/* ————— coin notes: type on a full board, Mac or Windows ————— */

function kbRows(os) {
  const mac = os === 'mac';
  const L = (s) => [...s].map(ch => [ch, 1, 'Key' + ch]);
  return [
    [['`', 1, 'Backquote'], ...[...'1234567890'].map(d => [d, 1, 'Digit' + d]),
     ['-', 1, 'Minus'], ['=', 1, 'Equal'], [mac ? 'delete' : 'backspace', 2, 'Backspace']],
    [['tab', 1.5, 'Tab'], ...L('QWERTYUIOP'),
     ['[', 1, 'BracketLeft'], [']', 1, 'BracketRight'], ['\\', 1.5, 'Backslash']],
    [[mac ? 'caps lock' : 'caps', 1.75, 'CapsLock'], ...L('ASDFGHJKL'),
     [';', 1, 'Semicolon'], ["'", 1, 'Quote'], [mac ? 'return' : 'enter', 2.25, 'Enter']],
    [['shift', 2.25, 'ShiftLeft'], ...L('ZXCVBNM'),
     [',', 1, 'Comma'], ['.', 1, 'Period'], ['/', 1, 'Slash'], ['shift', 2.75, 'ShiftRight']],
    mac
      ? [['fn', 1, 'Fn'], ['⌃', 1.25, 'ControlLeft'], ['⌥', 1.25, 'AltLeft'], ['⌘', 1.5, 'MetaLeft'],
         ['', 6.25, 'Space'], ['⌘', 1.5, 'MetaRight'], ['⌥', 1.25, 'AltRight'], ['fn', 1, 'Fn2']]
      : [['ctrl', 1.25, 'ControlLeft'], ['⊞', 1.25, 'MetaLeft'], ['alt', 1.25, 'AltLeft'],
         ['', 6.25, 'Space'], ['alt', 1.25, 'AltRight'], ['fn', 1.25, 'Fn'], ['☰', 1.25, 'ContextMenu'], ['ctrl', 1.25, 'ControlRight']],
  ];
}

/* one keyboard, two homes: the note editor and the daily share the same OSK markup */
const kbHTML = () => kbRows(state.kbLayout).map((row, ri) =>
  '<div class="krow">' + row.map(([label, u, code]) =>
    `<div class="key nk" data-code="${code}" data-u="${u}" data-row="${ri}" style="flex-grow:${u}">
      <span class="cap"><span class="nk-l">${label}</span></span>
    </div>`).join('') + '</div>').join('');

function buildNoteKb() {
  $('#ne-kb').innerHTML = kbHTML();
  const sel = $('#ne-set');
  if (sel) {
    if (!sel.options.length) {
      sel.innerHTML = Object.entries(KEYCAPS)
        .map(([id, s]) => `<option value="${id}">${s.name}</option>`).join('');
    }
    sel.value = KEYCAPS[state.oskSet] ? state.oskSet : 'board';
  }
  paintNoteKeys();
  $('#ne-mac').classList.toggle('active', state.kbLayout === 'mac');
  $('#ne-win').classList.toggle('active', state.kbLayout === 'win');
}

/* which color a key wears: alphas, modifiers, or the set's accent kit */
const ALPHA_CODES = new Set(['Backquote', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash',
  'Semicolon', 'Quote', 'Comma', 'Period', 'Slash']);
const nkRole = (code) => /^(Key|Digit)/.test(code) || ALPHA_CODES.has(code) ? 'alpha'
  : code === 'Space' ? 'space' : code === 'Enter' ? 'enter' : 'mod';

function paintNoteKeys() {
  const th = themeOf(state.sw);
  const set = KEYCAPS[state.oskSet];
  const caseEls = document.querySelectorAll('.ne-case');
  const keys = document.querySelectorAll('#ne-kb .key, #tt-kb .key');
  if (!set || !set.alpha) {                    // MATCH BOARD: neutral caps in the current theme & finish
    const {grad} = tintOf(0);
    const glow = `rgba(${th.up},.4)`;
    const darkInk = state.colorway && th.dark;
    for (const k of keys) {
      k.style.setProperty('--capbg', grad);
      k.style.setProperty('--glowc', glow);
      if (darkInk) k.style.setProperty('--cap-ink', '#2a2925');
      else k.style.removeProperty('--cap-ink');
    }
    const c = th.dark ? th.neutral.map(v => Math.min(255, v + 24)) : th.neutral.map(v => Math.round(v * .8));
    for (const el of caseEls) el.style.background = `rgb(${c})`;
    return;
  }
  const glow = `rgba(${hexRGB((set.accent || set.alpha)[0]).join(',')},.45)`;
  for (const kb of [$('#ne-kb'), $('#tt-kb')]) {
    if (!kb) continue;
    let mi = 0;                                // milkshake cycles its modifier pastels per board
    for (const k of kb.querySelectorAll('.key')) {
      const role = nkRole(k.dataset.code);
      let pair = role === 'mod' ? (set.modCycle ? set.modCycle[mi++ % set.modCycle.length] : set.mod)
        : role === 'enter' ? (set.accent || set.mod)
        : role === 'space' && set.spaceAccent && set.accent ? set.accent
        : set.alpha;
      k.style.setProperty('--capbg', tintOf(0, state.sw, hexRGB(pair[0])).grad);
      k.style.setProperty('--cap-ink', pair[1]);
      k.style.setProperty('--glowc', glow);
    }
  }
  for (const el of caseEls) el.style.background = set.case;
}

let neOpen = false;
let noteCoinId = null;
const neHeld = new Set();
const neAreaOf = (u) => u >= 6 ? 14 : u >= 2 ? 5 : u > 1 ? 3.5 : 2.5;

const kbRoot = () => neOpen ? $('#ne-kb') : ttOpen() ? $('#tt-kb') : null;

function nePress(code, repeat) {
  const root = kbRoot();
  const el = root && root.querySelector(`.key[data-code="${code}"]`);
  if (!el) return;
  if (!repeat) {
    el.classList.remove('sprung');
    el.classList.add('down', 'lit');
  }
  synth.play(state.sw, 'down', {area: neAreaOf(parseFloat(el.dataset.u) || 1), row: +el.dataset.row || 0});
}

function neRelease(code) {
  const root = kbRoot();
  const el = root && root.querySelector(`.key[data-code="${code}"]`);
  if (!el) return;
  el.classList.remove('down');
  el.classList.add('sprung');
  setTimeout(() => el.classList.remove('sprung'), 260);
  setTimeout(() => el.classList.remove('lit'), 420);
  synth.play(state.sw, 'up', {area: neAreaOf(parseFloat(el.dataset.u) || 1), row: +el.dataset.row || 0});
}

window.addEventListener('keydown', (e) => {
  if (!(neOpen || ttOpen()) || e.key === 'Escape') return;   // notes and the daily share the keyboard
  if (e.repeat) { nePress(e.code, true); return; }        // held keys keep clacking, like real typing
  if (neHeld.has(e.code)) return;
  neHeld.add(e.code);
  nePress(e.code, false);
});
window.addEventListener('keyup', (e) => {
  if (neHeld.delete(e.code)) neRelease(e.code);
});
window.addEventListener('blur', () => {
  for (const c of neHeld) neRelease(c);
  neHeld.clear();
});

/* the on-screen keys actually type — click a cap, it clacks and writes */
const NK_CHARS = {Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Space: ' ', Enter: '\n'};
const NK_SHIFT = {Backquote: '~', Minus: '_', Equal: '+', BracketLeft: '{', BracketRight: '}', Backslash: '|',
  Semicolon: ':', Quote: '"', Comma: '<', Period: '>', Slash: '?',
  Digit1: '!', Digit2: '@', Digit3: '#', Digit4: '$', Digit5: '%',
  Digit6: '^', Digit7: '&', Digit8: '*', Digit9: '(', Digit0: ')'};
function nkChar(code, shifted) {
  if (/^Key[A-Z]$/.test(code)) return shifted ? code.slice(3) : code.slice(3).toLowerCase();
  if (shifted && NK_SHIFT[code]) return NK_SHIFT[code];
  if (/^Digit\d$/.test(code)) return code.slice(5);
  return NK_CHARS[code] ?? null;
}
let nkPtr = null;                              // code of the cap currently held by the pointer
const nkTarget = () => neOpen ? $('#ne-text') : ttOpen() ? $('#tt-input') : null;
const nkDone = () => { if (nkPtr) { neRelease(nkPtr); nkPtr = null; } };
for (const kbId of ['#ne-kb', '#tt-kb']) {
  const kb = $(kbId);
  if (!kb) continue;
  kb.addEventListener('pointerdown', (e) => {
    const k = e.target.closest('.key');
    if (!k) return;
    e.preventDefault();                        // keep the caret where it is
    nkPtr = k.dataset.code;
    nePress(nkPtr, false);
    const t = nkTarget();
    if (!t) return;                            // no input on this screen — caps still clack
    if (nkPtr === 'Enter' && !e.shiftKey) {    // return = done in notes, give-up in the quiz
      if (neOpen) { synth.play(state.sw, 'down', {area: 3, row: 1}); closeDialogs(); return; }
      t.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
      return;
    }
    const s = t.selectionStart ?? t.value.length, en = t.selectionEnd ?? s;
    if (nkPtr === 'Backspace') {
      if (s !== en) t.setRangeText('', s, en, 'end');
      else if (s > 0) t.setRangeText('', s - 1, s, 'end');
    } else {
      const ch = nkChar(nkPtr, e.shiftKey);
      if (ch == null) return;                  // modifiers just clack
      t.setRangeText(ch, s, en, 'end');
    }
    t.focus({preventScroll: true});
    t.dispatchEvent(new Event('input', {bubbles: true}));   // autosave / test / quiz all listen here
  });
  kb.addEventListener('pointerup', nkDone);
  kb.addEventListener('pointercancel', nkDone);
  kb.addEventListener('pointerleave', nkDone);
}

function openNoteEditor(c) {
  noteCoinId = c.id;
  $('#ne-title').textContent = `NOTE · ${dispSym(c.sym)} — ${c.name}`;
  $('#ne-text').value = state.notes[c.id] || '';
  $('#ne-board').textContent = `${SWITCHES[state.sw].board.toUpperCase()} · ${SWITCHES[state.sw].feel.toUpperCase()}`;
  buildNoteKb();
  openDlg($('#note-ed'));
  neOpen = true;
  setTimeout(() => $('#ne-text').focus(), 60);
}

function setKbLayout(os) {
  state.kbLayout = os;
  store.set('kbLayout', os);
  buildNoteKb();
  $('#ne-text').focus();
}

/* ————— dialogs: add-coin search, board settings, palette ————— */

const dlgBackdrop = $('#dlg-backdrop');
function openDlg(el) { dlgBackdrop.hidden = false; el.hidden = false; }
function closeDialogs() {
  let closed = false;
  for (const el of [$('#coin-dlg'), $('#board-dlg'), $('#find-dlg'), $('#share-dlg'), $('#tt-dlg')]) {
    if (el && !el.hidden) { el.hidden = true; closed = true; }
  }
  ttStopTimers();                                // a closed daily must not keep ticking
  const cw = $('#colorway');
  if (cw && !cw.hidden) { cw.hidden = true; closed = true; }
  const ne = $('#note-ed');
  if (ne && !ne.hidden) {
    ne.hidden = true;
    neOpen = false;
    closed = true;
    for (const code of neHeld) neRelease(code);
    neHeld.clear();
    if (state.panelId && !panelEl.hidden) {    // panel shows the saved note
      const c = state.byId.get(state.panelId);
      if (c) renderPanel(c);
    }
  }
  const pal = $('#palette');
  if (pal && !pal.hidden) { pal.hidden = true; paletteFor = null; closed = true; }
  dlgBackdrop.hidden = true;
  return closed;
}

async function addCoinToBoard(id) {
  const b = curBoard();
  if (!b) return false;
  if (b.keys.some(k => k.id === id)) return true;
  if (!state.byId.has(id)) {
    try {
      const coins = await fetchByIds([id]);
      if (!coins.length) return false;
      state.extra.set(id, coins[0]);
      indexCoins();
    } catch { return false; }
  }
  b.keys.push({id});
  saveBoards();
  buildBoard();
  synth.play(state.sw, 'down', {area: 2, row: 1});
  return true;
}

const coinRow = (c, added) => `
  <button class="coin-row${added ? ' added' : ''}" data-id="${c.id}">
    ${c.thumb ? `<img src="${c.thumb}" alt="" loading="lazy" onerror="this.remove()">` : ''}
    <b>${c.sym}</b><span class="cr-name">${c.name}</span>
    <span class="cr-meta">${added ? 'ADDED ✓' : (c.rank ? '#' + c.rank : '')}</span>
  </button>`;

function renderCoinResults(q) {
  const b = curBoard();
  if (!b) return;
  const have = new Set(b.keys.map(k => k.id));
  const ql = q.trim().toLowerCase();
  const local = [...state.byId.values()]
    .filter(c => !ql || c.sym.toLowerCase().includes(ql) || c.name.toLowerCase().includes(ql))
    .sort((a, b2) => b2.mcap - a.mcap).slice(0, 10)
    .map(c => ({id: c.id, sym: c.sym, name: c.name, thumb: logoUrl(c, 'thumb'), rank: c.rank}));
  $('#coin-results').innerHTML =
    local.map(c => coinRow(c, have.has(c.id))).join('')
    || `<div class="cr-empty">Nothing loaded matches — searching CoinGecko…</div>`;
}

function openCoinDlg() {
  if (!curBoard()) return;
  $('#coin-q').value = '';
  renderCoinResults('');
  openDlg($('#coin-dlg'));
  setTimeout(() => $('#coin-q').focus(), 60);
}

/* find a coin anywhere — opens its story, fetching it first if needed */
function renderFindResults(q) {
  const ql = q.trim().toLowerCase();
  const local = [...state.byId.values()]
    .filter(c => !ql || c.sym.toLowerCase().includes(ql) || c.name.toLowerCase().includes(ql))
    .sort((a, b) => b.mcap - a.mcap).slice(0, 12)
    .map(c => ({id: c.id, sym: c.sym, name: c.name, thumb: logoUrl(c, 'thumb'), rank: c.rank}));
  $('#find-results').innerHTML = local.map(c => coinRow(c, false)).join('')
    || '<div class="cr-empty">Nothing loaded matches — searching CoinGecko…</div>';
}

function openFindDlg() {
  closeDialogs();
  $('#find-q').value = '';
  renderFindResults('');
  openDlg($('#find-dlg'));
  setTimeout(() => $('#find-q').focus(), 60);
}

/* pastel keycap colorways — worn over any board (yes, there is pink) */
const COLORWAYS = [null, '#f2c4d6', '#dcc8f0', '#c5e8d2', '#c9ddf2', '#f6d9bb', '#f0e6b8', '#d8d8de'];
const CW_S = 46, CW_L = 82;                     // slider colors stay pastel: legends always legible

function hslHex(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return '#' + [f(0), f(8), f(4)].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
}

function hexHue(hex) {
  const [r, g, b] = hexRGB(hex).map(v => v / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (mx === mn) return 0;
  const d = mx - mn;
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return Math.round(h * 60) % 360;
}

let cwRaf = 0;
function openColorway() {
  const cw = $('#colorway');
  if (!cw.hidden) { cw.hidden = true; return; }
  cw.innerHTML = COLORWAYS.map(c =>
    `<button class="swatch${(state.colorway || null) === c ? ' sel' : ''}" data-c="${c || ''}"
      style="${c ? 'background:' + c : ''}" title="${c || 'Board default'}">${c ? '' : 'A'}</button>`).join('')
    + `<div class="cw-custom">
        <span class="cw-lab">OR SLIDE ANY COLOR</span>
        <input type="range" id="cw-hue" min="0" max="359"
          value="${state.colorway ? hexHue(state.colorway) : 180}" aria-label="Custom colorway hue">
      </div>`;
  const hue = $('#cw-hue', cw);
  hue.addEventListener('input', () => {          // live: the whole board repaints under the drag
    state.colorway = hslHex(+hue.value, CW_S, CW_L);
    store.set('colorway', state.colorway);
    $('#cw-btn').classList.add('active');
    cw.querySelectorAll('.swatch.sel').forEach(x => x.classList.remove('sel'));
    cancelAnimationFrame(cwRaf);
    cwRaf = requestAnimationFrame(repaintTheme);
  });
  hue.addEventListener('change', () => synth.play(state.sw, 'down', {area: 1, row: 1}));
  cw.hidden = false;
  const r = $('#cw-btn').getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  cw.style.left = clamp(r.left + r.width / 2 - cw.offsetWidth / 2, 8, vw - cw.offsetWidth - 8) + 'px';
  const above = r.top - cw.offsetHeight - 8;    // open UP into the header space, off the keyboard below
  cw.style.top = (above >= 8 ? above : r.bottom + 8) + 'px';
}

let boardDlgTarget = null;
let delArmTimer = null;
function disarmDelete() {
  clearTimeout(delArmTimer);
  const btn = $('#board-delete');
  btn.classList.remove('armed');
  btn.textContent = 'DELETE BOARD';
}
function openBoardDlg(b) {
  boardDlgTarget = b;
  $('#board-dlg-title').textContent = b ? 'BOARD SETTINGS' : 'NEW BOARD';
  $('#board-name').value = b ? b.name : '';
  $('#board-delete').hidden = !b;
  $('#board-share').hidden = !b;
  $('#board-share-note').textContent = '';
  disarmDelete();
  openDlg($('#board-dlg'));
  setTimeout(() => $('#board-name').focus(), 60);
}

/* pack a custom board into a URL others can open — {n: name, k: [[id,c,r,color?]...]} */
function boardLink(b) {
  const payload = {n: b.name, k: b.keys.map(k => [k.id, ...(k.size || []), k.color || ''])};
  const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(payload))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${location.origin}${location.pathname}#b=${b64}`;
}
function decodeBoardLink(hash) {
  try {
    const b64 = hash.replace(/^#b=/, '').replace(/-/g, '+').replace(/_/g, '/');
    const j = JSON.parse(decodeURIComponent(escape(atob(b64))));
    if (!j || typeof j.n !== 'string' || !Array.isArray(j.k)) return null;
    const keys = j.k.filter(a => Array.isArray(a) && typeof a[0] === 'string').map(a => {
      const key = {id: a[0]};
      if (a.length >= 3 && a[1] > 0 && a[2] > 0) key.size = [a[1], a[2]];
      if (typeof a[a.length - 1] === 'string' && /^#[0-9a-f]{6}$/i.test(a[a.length - 1])) key.color = a[a.length - 1];
      return key;
    });
    if (!keys.length) return null;
    return {name: j.n.slice(0, 28) || 'Shared board', keys};
  } catch { return null; }
}
function maybeImportSharedBoard() {
  if (!location.hash.startsWith('#b=')) return;
  const dec = decodeBoardLink(location.hash);
  history.replaceState(null, '', location.pathname + location.search);   // clear the hash either way
  if (!dec) return;
  const nb = {id: 'b' + Date.now().toString(36), name: dec.name, keys: dec.keys};
  state.boards.push(nb);
  saveBoards();
  state.activeBoard = nb.id;                     // land the visitor right on the shared board
  store.set('activeBoard', nb.id);
}

const esc = (s) => s.replace(/[&<>"']/g, (ch) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));

function saveBoardDlg() {
  const name = $('#board-name').value.trim() || 'Untitled';   // their name, exactly as typed
  if (boardDlgTarget) {
    boardDlgTarget.name = name;
    saveBoards();
    closeDialogs();
    buildNav();
  } else {
    const nb = {id: 'b' + Date.now().toString(36), name, keys: []};
    state.boards.push(nb);
    saveBoards();
    closeDialogs();
    switchBoard(nb.id);
    state.editing = true;
    updateEditBtn();
    buildBoard();
    openCoinDlg();                              // straight into adding keys
  }
}

let coinSearchTimer = 0, coinSearchSeq = 0;
function wireDialogs() {
  dlgBackdrop.addEventListener('click', closeDialogs);
  const q = $('#coin-q');
  q.addEventListener('input', () => {
    renderCoinResults(q.value);
    clearTimeout(coinSearchTimer);
    const term = q.value.trim();
    if (term.length < 2) return;
    coinSearchTimer = setTimeout(async () => {
      const seq = ++coinSearchSeq;
      try {
        const res = await searchCoins(term);
        if (seq !== coinSearchSeq || $('#coin-dlg').hidden) return;
        const shown = new Set([...$('#coin-results').querySelectorAll('.coin-row')].map(r => r.dataset.id));
        const b = curBoard();
        const have = new Set(b ? b.keys.map(k => k.id) : []);
        const fresh = res.filter(c => !shown.has(c.id));
        if (fresh.length) {
          $('#coin-results').insertAdjacentHTML('beforeend',
            `<div class="cr-div">FROM COINGECKO</div>` + fresh.map(c => coinRow(c, have.has(c.id))).join(''));
        }
      } catch {}
    }, 450);
  });
  $('#coin-results').addEventListener('click', async (e) => {
    const row = e.target.closest('.coin-row');
    if (!row || row.classList.contains('added') || row.classList.contains('busy')) return;
    row.classList.add('busy');
    const ok = await addCoinToBoard(row.dataset.id);
    row.classList.remove('busy');
    row.querySelector('.cr-meta').textContent = ok ? 'ADDED ✓' : 'FAILED';
    if (ok) { row.classList.add('added'); buildNav(); }
  });
  $('#find-btn').addEventListener('click', openFindDlg);
  let findTimer = 0, findSeq = 0;
  const fq = $('#find-q');
  fq.addEventListener('input', () => {
    renderFindResults(fq.value);
    clearTimeout(findTimer);
    const term = fq.value.trim();
    if (term.length < 2) return;
    findTimer = setTimeout(async () => {
      const seq = ++findSeq;
      try {
        const res = await searchCoins(term);
        if (seq !== findSeq || $('#find-dlg').hidden) return;
        const shown = new Set([...$('#find-results').querySelectorAll('.coin-row')].map(r => r.dataset.id));
        const fresh = res.filter(c => !shown.has(c.id));
        if (fresh.length) {
          $('#find-results').insertAdjacentHTML('beforeend',
            '<div class="cr-div">FROM COINGECKO</div>' + fresh.map(c => coinRow(c, false)).join(''));
        }
      } catch {}
    }, 450);
  });
  $('#find-results').addEventListener('click', async (e) => {
    const row = e.target.closest('.coin-row');
    if (!row || row.classList.contains('busy')) return;
    const id = row.dataset.id;
    row.classList.add('busy');
    if (!state.byId.has(id)) {
      try {
        const cs = await fetchByIds([id]);
        if (cs.length) { state.extra.set(id, cs[0]); indexCoins(); }
      } catch {}
    }
    row.classList.remove('busy');
    if (!state.byId.has(id)) { row.querySelector('.cr-meta').textContent = 'NO DATA'; return; }
    closeDialogs();
    const el = keyElOf(id);
    if (el) el.scrollIntoView({block: 'center', behavior: 'smooth'});
    openPanel(id);
    synth.play(state.sw, 'down', {area: 2, row: 1});
  });

  $('#cw-btn').addEventListener('click', openColorway);
  $('#colorway').addEventListener('click', (e) => {
    const s = e.target.closest('.swatch');
    if (!s) return;
    state.colorway = s.dataset.c || null;
    store.set('colorway', state.colorway);
    $('#colorway').hidden = true;
    $('#cw-btn').classList.toggle('active', !!state.colorway);
    repaintTheme();
    synth.play(state.sw, 'down', {area: 1, row: 1});
  });
  document.addEventListener('pointerdown', (e) => {
    const cw = $('#colorway');
    if (!cw.hidden && e.target instanceof Element && !cw.contains(e.target) && !e.target.closest('#cw-btn')) {
      cw.hidden = true;
    }
  }, true);
  $('#cw-btn').classList.toggle('active', !!state.colorway);

  board.addEventListener('click', (e) => {       // pf-sum SHARE chip is rebuilt with the board — delegate
    if (e.target.closest('.pf-share')) openShare('bag');
  });
  $('#tt-close').addEventListener('click', closeDialogs);
  $('#tt-mode-type').addEventListener('click', () => openDaily('type'));
  $('#tt-mode-quiz').addEventListener('click', () => openDaily('quiz'));
  $('#share-set').innerHTML = Object.entries(KEYCAPS)
    .map(([id, s]) => `<option value="${id}">${s.name}</option>`).join('');
  $('#share-set').addEventListener('change', (e) => {
    shareKbSet = KEYCAPS[e.target.value] ? e.target.value : 'board';
    if (lastDaily) openShare('daily', lastDaily);   // re-render the card in the new caps
  });
  $('#share-sw').innerHTML = Object.entries(SWITCHES)
    .map(([id, sw]) => `<option value="${id}">${sw.board.toUpperCase()}</option>`).join('');
  $('#share-sw').addEventListener('change', (e) => {
    shareSw = SWITCHES[e.target.value] ? e.target.value : null;
    if (lastDaily) openShare('daily', lastDaily);   // re-render the card on the new board
  });
  $('#share-close').addEventListener('click', closeDialogs);
  $('#share-copy').addEventListener('click', async () => {
    if (!shareBlob) return;
    const note = $('#share-note');
    try {
      await navigator.clipboard.write([new ClipboardItem({'image/png': Promise.resolve(shareBlob)})]);
      note.textContent = 'COPIED ✓ — PASTE IT ANYWHERE';
    } catch {
      note.textContent = 'COPY BLOCKED BY BROWSER — USE DOWNLOAD';
    }
    clearTimeout(shareNoteTimer);
    shareNoteTimer = setTimeout(() => { note.textContent = ''; }, 2600);
  });
  $('#share-dl').addEventListener('click', () => {
    if (!shareBlob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(shareBlob);
    a.download = shareName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  });
  $('#ne-close').addEventListener('click', closeDialogs);
  $('#ne-mac').addEventListener('click', () => setKbLayout('mac'));
  $('#ne-win').addEventListener('click', () => setKbLayout('win'));
  $('#ne-set')?.addEventListener('change', (e) => {
    state.oskSet = KEYCAPS[e.target.value] ? e.target.value : 'board';
    store.set('oskSet', state.oskSet);
    paintNoteKeys();
    synth.play(state.sw, 'down', {area: 2});   // hear the new caps land
    $('#ne-text').focus();
  });
  $('#ne-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {      // note is already autosaved — Enter means done
      e.preventDefault();
      synth.play(state.sw, 'down', {area: 3, row: 1});
      closeDialogs();
    }
  });
  $('#ne-text').addEventListener('input', () => {
    if (!noteCoinId) return;
    const v = $('#ne-text').value;
    if (v.trim()) state.notes[noteCoinId] = v;
    else delete state.notes[noteCoinId];
    store.set('notes', state.notes);
  });
  /* clicking an on-screen key with the mouse presses it too */
  $('#ne-kb').addEventListener('pointerdown', (e) => {
    const k = e.target.closest('.key');
    if (!k) return;
    e.preventDefault();                        // keep focus in the textarea
    nePress(k.dataset.code, false);
    setTimeout(() => neRelease(k.dataset.code), 110);
  });

  $('#board-save').addEventListener('click', saveBoardDlg);
  $('#board-name').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') saveBoardDlg(); });
  $('#board-share').addEventListener('click', async () => {
    if (!boardDlgTarget) return;
    const link = boardLink(boardDlgTarget);
    const note = $('#board-share-note');
    try { await navigator.clipboard.writeText(link); note.textContent = 'LINK COPIED ✓ — SHARE IT ANYWHERE'; }
    catch { note.textContent = link; }          // clipboard blocked: show it to copy by hand
    synth.play(state.sw, 'down', {area: 2});
  });
  $('#board-delete').addEventListener('click', () => {
    if (!boardDlgTarget) return;
    const btn = $('#board-delete');
    if (!btn.classList.contains('armed')) {      // first press arms it — no one-click board loss
      btn.classList.add('armed');
      btn.textContent = 'SURE? CLICK AGAIN';
      clearTimeout(delArmTimer);
      delArmTimer = setTimeout(disarmDelete, 2800);
      return;
    }
    disarmDelete();
    state.boards = state.boards.filter(b => b !== boardDlgTarget);
    saveBoards();
    closeDialogs();
    switchBoard('all');
  });
  $('#palette').addEventListener('click', (e) => {
    const s = e.target.closest('.swatch');
    if (!s || !paletteFor) return;
    if (s.dataset.c) paletteFor.color = s.dataset.c;
    else delete paletteFor.color;
    saveBoards();
    $('#palette').hidden = true;
    paletteFor = null;
    buildBoard();
    synth.play(state.sw, 'down', {area: 1, row: 1});
  });
  document.addEventListener('pointerdown', (e) => {
    const pal = $('#palette');
    if (!pal.hidden && e.target instanceof Element && !pal.contains(e.target) && !e.target.closest('.ek-col')) {
      pal.hidden = true;
      paletteFor = null;
    }
  }, true);
}

/* ————— header: clock, board stat, data note ————— */

function tickClock() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  $('#clock').textContent = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function updateStat() {
  if (!state.coins.length) return;
  const total = state.coins.reduce((a, c) => a + c.mcap, 0);
  const wchg = state.coins.reduce((a, c) => a + c.mcap * (c.chg24 || 0), 0) / (total || 1);
  const bag = bagTotals();
  const statEl = $('#board-stat');
  statEl.innerHTML = `Σ ${fmtBig(total)} · ${fmtPct(wchg)}`
    + (bag ? `  |  BAG <span class="priv-blur">${fmtBig(bag.now)} · ${money(bag.pnl)}</span> (${fmtPct(bag.pct)})` : '');
  statEl.classList.toggle('haspf', !!bag);
  statEl.title = bag ? 'Open your portfolio board' : '';
  updateFavicon();
  recordBagPoint();
}

function updateNote() {
  const n = $('#data-note');
  if (!state.coins.length) { n.textContent = 'loading market…'; return; }
  const src = state.source.toUpperCase();
  const age = state.at ? Math.round((Date.now() - state.at) / 1000) : null;
  const ageTxt = age == null ? '' : age < 90 ? ` · UPDATED ${age}S AGO` : ` · UPDATED ${Math.round(age / 60)}M AGO`;
  n.textContent = `${state.coins.length} KEYS · ${src}${ageTxt}${state.stale ? ' · STALE' : ''}`;
}

/* ————— always-on presence: tab-title ticker, live favicon, bag history ————— */

let tickerIdx = 0;
function updateTicker() {
  const btc = state.byId.get('bitcoin');
  const bag = bagTotals();
  const frames = ['Thock — The Board'];
  if (btc) frames.push(`₿ ${fmtPrice(btc.price)} · ${fmtKeyPct(btc.chg24)}%`);
  if (bag) frames.push(`BAG ${fmtBig(bag.now)} · ${money(bag.pnl)} today`);
  document.title = frames[tickerIdx++ % frames.length];
}

function updateFavicon() {
  const link = $('#favicon');
  if (!link) return;
  const bag = bagTotals();
  const btc = state.byId.get('bitcoin');
  const chg = bag ? bag.pnl : (btc ? btc.chg24 : 0);
  const th = themeOf(state.sw);
  const cv = document.createElement('canvas');
  cv.width = cv.height = 64;
  const x2 = cv.getContext('2d');
  x2.fillStyle = '#1c1b17'; rrect(x2, 4, 6, 56, 52, 14); x2.fill();
  x2.fillStyle = '#f2efe8'; rrect(x2, 10, 10, 44, 40, 10); x2.fill();
  x2.fillStyle = `rgb(${chg >= 0 ? th.up : th.down})`;    // the lip carries the day's direction
  rrect(x2, 16, 44, 32, 5, 2.5); x2.fill();
  x2.fillStyle = '#1c1b17';
  x2.font = '700 26px Menlo, monospace';
  x2.textAlign = 'center'; x2.textBaseline = 'middle';
  x2.fillText('T', 32, 28);
  link.href = cv.toDataURL('image/png');
}

const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);

function recordBagPoint() {
  const bag = bagTotals();
  if (!bag) return;
  const hist = store.get('baghist', []);
  const arr = Array.isArray(hist) ? hist : [];
  const today = dayKey();
  const last = arr[arr.length - 1];
  if (last && last.d === today) last.v = bag.now;
  else arr.push({d: today, v: bag.now});
  while (arr.length > 90) arr.shift();
  store.set('baghist', arr);
}

/* ————— price alerts: one-shot bells ————— */

const saveAlerts = () => store.set('alerts', state.alerts);

function checkAlerts() {
  if (!state.alerts.length) return;
  const fired = [];
  state.alerts = state.alerts.filter(a => {
    const c = state.byId.get(a.cid);
    if (!c) return true;                       // coin not loaded (yet) — keep waiting
    const hit = a.dir === 'above' ? c.price >= a.px : c.price <= a.px;
    if (hit) fired.push({a, c});
    return !hit;
  });
  if (!fired.length) return;
  saveAlerts();
  fired.forEach(({a, c}, i) => {
    setTimeout(() => synth.bell(), i * 220);   // stagger multiple bells
    const k = keyElOf(c.id);
    if (k) {
      k.classList.add(a.dir === 'above' ? 'flash-up' : 'flash-down');
      setTimeout(() => k.classList.remove('flash-up', 'flash-down'), 2600);
    }
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(`${dispSym(c.sym)} ${a.dir === 'above' ? '▲ crossed' : '▼ fell through'} ${fmtPrice(a.px)}`, {
          body: `now ${fmtPrice(c.price)} · ${fmtPct(c.chg24)} today — thock.pages.dev`,
          icon: $('#favicon')?.href,
          tag: `thock-${c.id}-${a.px}`,
        });
      } catch {}
    }
  });
  if (state.panelId && !panelEl.hidden && fired.some(f => f.a.cid === state.panelId)) {
    const c = state.byId.get(state.panelId);
    if (c && !panelEl.contains(document.activeElement)) renderPanel(c);
  }
}

/* ————— data lifecycle ————— */

function indexCoins() {
  state.byId = new Map(state.coins.map(c => [c.id, c]));
  for (const [id, c] of state.extra) if (!state.byId.has(id)) state.byId.set(id, c);
  state.totalMcap = state.coins.reduce((a, c) => a + c.mcap, 0);
  state.catStats = new Map();
  const ranked = [...state.byId.values()].sort((a, b) => b.mcap - a.mcap);
  for (const c of ranked) {
    if (!state.catStats.has(c.cat)) state.catStats.set(c.cat, []);
    state.catStats.get(c.cat).push(c.id);
  }
}

function applyQuotes(coins) {
  const prevIds = state.coins.map(c => c.id).join();
  const prevPrices = new Map(state.coins.map(c => [c.id, c.price]));
  state.coins = coins;
  indexCoins();
  checkAlerts();
  if (coins.map(c => c.id).join() !== prevIds || state.activeBoard === 'movers') {
    buildBoard();                              // movers membership shifts with every fresh quote
    buildNav();
  } else {
    for (const k of board.querySelectorAll('.key')) {
      const c = state.byId.get(k.dataset.id);
      if (!c) continue;
      paintKey(k, c);
      const old = prevPrices.get(c.id);
      if (old && Math.abs(c.price - old) / old > 5e-4) {
        const cls = c.price > old ? 'flash-up' : 'flash-down';
        k.classList.add(cls);
        setTimeout(() => k.classList.remove(cls), 900);
      }
    }
  }
  if (state.ambient && !state.muted && prevPrices.size) {   // hear the market update: biggest movers clack softly
    const moved = coins
      .map(c => { const p = prevPrices.get(c.id); return {d: p ? Math.abs(c.price - p) / p : 0}; })
      .filter(x => x.d > 1e-3).sort((a, b) => b.d - a.d).slice(0, 6);
    moved.forEach((x, i) => setTimeout(() =>
      synth.play(state.sw, 'down', {area: clamp(1 + x.d * 45, 1, 6), row: i % 4}), i * 170 + (i % 2) * 60));
  }
  if (state.view === 'list') buildList();
  if (state.panelId && !panelEl.hidden && !panelEl.contains(document.activeElement)) {
    const c = state.byId.get(state.panelId);   // don't clobber the bag input mid-typing
    if (c) renderPanel(c);
  }
  tipEl.dataset.for = '';                      // quotes changed: invalidate cached tooltip
  updateStat();
  updateNote();
}

async function poll() {
  try {
    const m = await refreshMarket();
    state.source = 'live'; state.at = m.at; state.stale = false;
    applyQuotes(m.coins);
    refreshExtras();                            // keep custom/watchlist coins fresh too
  } catch {
    state.stale = true;
    updateNote();
  }
}

/* ————— boot ————— */

async function boot() {
  document.body.dataset.switch = state.sw;
  document.body.dataset.finish = state.finish;
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
  buildPicker();
  initLens();
  wireControls();
  synth.preload(state.sw);                    // decode this board's samples before first press
  tickClock();
  setInterval(tickClock, 1000);
  setInterval(updateNote, 5000);
  setInterval(updateTicker, 6000);             // the tab keeps quoting even in the background
  try {
    /* paint instantly from local data; go live in the background. The board
       should never wait on CoinGecko when yesterday's keys can show right now. */
    let m = await loadCachedMarket();           // localStorage (sync) or bundled snapshot
    const painted = !!m;
    if (!m) {                                   // first visit and no snapshot — live is all we have
      const live = await refreshMarket();
      m = {coins: live.coins, source: 'live', at: live.at};
    }
    state.coins = m.coins;
    state.source = m.source;
    state.at = m.at;
    indexCoins();
    if (!['all', 'watchlist', 'portfolio', 'movers'].includes(state.activeBoard) && !curBoard()) {
      state.activeBoard = 'all';               // stored board was deleted
    }
    maybeImportSharedBoard();                   // someone opened a #b= board link
    buildBoard();
    buildNav();
    updateEditBtn();
    updateStat();
    updateNote();
    refreshExtras().then(() => {                // coins beyond the top 100 arrive a beat later
      if (state.activeBoard !== 'all') buildBoard();
    });
    if (painted) {                              // revalidate: same path the 90s poll takes
      refreshMarket().then((live) => {
        state.source = 'live'; state.at = live.at; state.stale = false;
        applyQuotes(live.coins);
      }).catch(() => {
        state.stale = true;
        updateNote();
      });
    }
    setInterval(poll, 90_000);
  } catch (err) {
    $('#data-note').textContent = 'COULD NOT LOAD MARKET DATA — ' + (err?.message || err);
    board.innerHTML = `<div class="board-error mono">The market didn't answer. Check your connection and reload.</div>`;
  }

  let lastCols = currentCols();
  let rt = null;
  const onViewportChange = () => {
    if ((document.documentElement.clientWidth || 0) < 120) return;    // collapsed/hidden window
    const cols = currentCols();
    if (cols !== lastCols) { lastCols = cols; buildBoard(); }
    else mapPhysical();
    placeLens(false);                             // picker may have rewrapped
  };
  window.addEventListener('resize', () => {
    clearTimeout(rt);
    rt = setTimeout(onViewportChange, 250);
  });
  matchMedia('(max-width: 700px)').addEventListener('change', onViewportChange);
}

boot();

/* debug handle (harmless in prod, handy in dev tools) */
window.__thock = {state, synth, mapPhysical, physMap: () => physMap, applyQuotes, checkAlerts, daily: () => tt,
  og: () => { const cv = document.createElement('canvas'); cv.width = 1200; cv.height = 630; drawOgCard(cv.getContext('2d')); return cv.toDataURL('image/png'); },
  icon: (n) => drawIcon(n).toDataURL('image/png')};

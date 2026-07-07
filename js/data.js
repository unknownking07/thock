/* Thock — market data: CoinGecko live → localStorage cache → bundled snapshot. */

const API = 'https://api.coingecko.com/api/v3/coins/markets'
  + '?vs_currency=usd&order=market_cap_desc&per_page=100&page=1'
  + '&sparkline=true&price_change_percentage=1h%2C24h%2C7d%2C30d';

const CACHE_KEY = 'thock.data';

/* CoinGecko id → category. Unknown ids fall through to "Alts". */
const CATS = {
  bitcoin:'L1', ethereum:'L1', solana:'L1', tron:'L1', cardano:'L1',
  'the-open-network':'L1', 'avalanche-2':'L1', 'hedera-hashgraph':'L1', sui:'L1',
  near:'L1', polkadot:'L1', 'internet-computer':'L1', 'ethereum-classic':'L1',
  kaspa:'L1', cosmos:'L1', algorand:'L1', 'canton-network':'L1', 'pi-network':'L1',
  'flare-networks':'L1', 'xdce-crowd-sale':'L1',
  mantle:'L2', 'polygon-ecosystem-token':'L2', arbitrum:'L2', optimism:'L2', starknet:'L2',
  hyperliquid:'DeFi', uniswap:'DeFi', aave:'DeFi', sky:'DeFi', morpho:'DeFi',
  'jupiter-exchange-solana':'DeFi', ethena:'DeFi', 'aster-2':'DeFi', dexe:'DeFi',
  just:'DeFi', 'world-liberty-financial':'DeFi', 'falcon-finance':'DeFi',
  'curve-dao-token':'DeFi', 'pendle':'DeFi', 'lido-dao':'DeFi',
  tether:'Stables', 'usd-coin':'Stables', dai:'Stables', usds:'Stables',
  'ethena-usde':'Stables', 'usd1-wlfi':'Stables', 'paypal-usd':'Stables',
  'global-dollar':'Stables', 'ripple-usd':'Stables', usdd:'Stables', bfusd:'Stables',
  'united-stables':'Stables', usdgo:'Stables', usdtb:'Stables', gho:'Stables',
  'usual-usd':'Stables', 'first-digital-usd':'Stables', 'stable-2':'Stables',
  'figure-heloc':'RWA', 'hashnote-usyc':'RWA', 'tether-gold':'RWA', 'pax-gold':'RWA',
  'blackrock-usd-institutional-digital-liquidity-fund':'RWA', 'ondo-us-dollar-yield':'RWA',
  'ondo-finance':'RWA', eutbl:'RWA', 'blockchain-capital':'RWA',
  'janus-henderson-anemoy-treasury-fund':'RWA', 'janus-henderson-anemoy-aaa-clo-fund':'RWA',
  'superstate-short-duration-us-government-securities-fund-ustb':'RWA',
  'spiko-amundi-overnight-swap-fund-eur':'RWA', ylds:'RWA',
  ripple:'Payments', stellar:'Payments', litecoin:'Payments', 'bitcoin-cash':'Payments',
  binancecoin:'Exchange', 'leo-token':'Exchange', okb:'Exchange', whitebit:'Exchange',
  'crypto-com-chain':'Exchange', 'htx-dao':'Exchange', 'bitget-token':'Exchange',
  'kucoin-shares':'Exchange', 'gatechain-token':'Exchange', nexo:'Exchange',
  dogecoin:'Memes', 'shiba-inu':'Memes', pepe:'Memes', memecore:'Memes',
  'pump-fun':'Memes', dogwifcoin:'Memes', bonk:'Memes', floki:'Memes',
  bittensor:'AI', 'render-token':'AI', 'worldcoin-wld':'AI', 'venice-token':'AI',
  'fetch-ai':'AI', 'artificial-superintelligence-alliance':'AI', 'akash-network':'AI',
  monero:'Privacy', zcash:'Privacy', beldex:'Privacy', 'midnight-3':'Privacy', dash:'Privacy',
  chainlink:'Infra', 'quant-network':'Infra', 'the-graph':'Infra', celestia:'Infra',
  filecoin:'DePIN', arweave:'DePIN', helium:'DePIN', 'theta-token':'DePIN',
};

export const catOf = (id) => CATS[id] || 'Alts';
export const catLabel = (c) => ({L1:'L1s', L2:'L2s'}[c] || c);

function normalize(raw) {
  return raw
    .filter(c => c && c.market_cap > 0)
    .map(c => ({
      id: c.id,
      sym: (c.symbol || '').toUpperCase(),
      name: c.name,
      cat: catOf(c.id),
      rank: c.market_cap_rank,
      price: c.current_price,
      mcap: c.market_cap,
      vol: c.total_volume || 0,
      chg1: c.price_change_percentage_1h_in_currency ?? null,
      chg24: c.price_change_percentage_24h_in_currency ?? c.price_change_percentage_24h ?? 0,
      chg7: c.price_change_percentage_7d_in_currency ?? 0,
      chg30: c.price_change_percentage_30d_in_currency ?? null,
      high24: c.high_24h,
      low24: c.low_24h,
      ath: c.ath,
      athPct: c.ath_change_percentage,
      athDate: c.ath_date,
      circ: c.circulating_supply,
      max: c.max_supply,
      img: c.image,
      spark: (c.sparkline_in_7d && c.sparkline_in_7d.price) || [],
    }));
}

async function fetchJSON(url, ms = 12000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, {signal: ctl.signal});
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

function readCache() {
  try {
    const j = JSON.parse(localStorage.getItem(CACHE_KEY));
    if (j && Array.isArray(j.coins) && j.coins.length) return j;
  } catch {}
  return null;
}

function writeCache(coins) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify({coins, at: Date.now()})); } catch {}
}

/* Instant boot data — localStorage cache or the bundled snapshot. Never touches
   the live API: the board should paint immediately and revalidate after. */
export async function loadCachedMarket() {
  const cache = readCache();
  if (cache) return {coins: cache.coins, source: 'cache', at: cache.at};
  try {
    const snap = normalize(await fetchJSON('data/snapshot.json'));
    if (snap.length) return {coins: snap, source: 'snapshot', at: 0};
  } catch {}
  return null;
}

/* Live refresh; throws on failure so the caller can mark data stale. */
export async function refreshMarket() {
  const coins = normalize(await fetchJSON(API));
  if (!coins.length) throw new Error('empty');
  writeCache(coins);
  return {coins, source: 'live', at: Date.now()};
}

/* Fetch specific coins (custom boards / watchlist entries outside the top 100). */
export async function fetchByIds(ids) {
  if (!ids.length) return [];
  const url = 'https://api.coingecko.com/api/v3/coins/markets'
    + '?vs_currency=usd&sparkline=true&price_change_percentage=1h%2C24h%2C7d%2C30d&per_page=250'
    + '&ids=' + encodeURIComponent(ids.join(','));
  return normalize(await fetchJSON(url));
}

/* CoinGecko text search — any listed coin, not just the top 100. */
export async function searchCoins(q) {
  const j = await fetchJSON('https://api.coingecko.com/api/v3/search?query=' + encodeURIComponent(q), 8000);
  return (j.coins || []).slice(0, 12).map(c => ({
    id: c.id, name: c.name, sym: (c.symbol || '').toUpperCase(),
    thumb: c.thumb, rank: c.market_cap_rank,
  }));
}

/* ————— formatting ————— */

export function fmtPrice(p) {
  if (p == null || !isFinite(p)) return '—';
  if (p <= 0) return '$0';
  if (p >= 10000) return '$' + p.toLocaleString('en-US', {maximumFractionDigits: 0});
  if (p >= 1000)  return '$' + p.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
  if (p >= 1)     return '$' + p.toFixed(2);
  if (p >= .001)  return '$' + p.toFixed(4);
  const digits = Math.min(10, Math.ceil(-Math.log10(p)) + 3);
  return '$' + p.toFixed(digits).replace(/0+$/, '');
}

export function fmtBig(n) {
  if (n == null || !isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e12) return '$' + (n / 1e12).toFixed(2) + 'T';
  if (a >= 1e9)  return '$' + (n / 1e9).toFixed(1) + 'B';
  if (a >= 1e6)  return '$' + (n / 1e6).toFixed(1) + 'M';
  if (a >= 1e3)  return '$' + (n / 1e3).toFixed(0) + 'K';
  return '$' + Math.round(n);
}

export function fmtSupply(n) {
  if (n == null || !isFinite(n)) return '∞';
  if (n >= 1e12) return (n / 1e12).toFixed(1) + 'T';
  if (n >= 1e9)  return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6)  return (n / 1e6).toFixed(0) + 'M';
  return Math.round(n).toLocaleString('en-US');
}

const noNegZero = (x, dp) => Number(Math.abs(x).toFixed(dp)) === 0 ? Math.abs(x) : x;

export const fmtPct = (x, dp = 1) => {
  if (x == null || !isFinite(x)) return '—';
  x = noNegZero(x, dp);
  return (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(dp) + '%';
};

export const fmtKeyPct = (x) => {
  if (x == null || !isFinite(x)) return '';
  x = noNegZero(x, 1);
  return (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(1);
};

/* ————— stories ————— */

const seedOf = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
const pick = (arr, seed) => arr[seed % arr.length];

const isStable = (c) => c.cat === 'Stables' || (c.price > .95 && c.price < 1.05 && Math.abs(c.chg24) < .35 && /usd|dai|gho|usd[a-z]*$/i.test(c.sym));

export function storyShort(c) {
  const s = seedOf(c.sym);
  const d = c.chg24 ?? 0, w = c.chg7 ?? 0;
  if (isStable(c)) {
    const bp = Math.abs(c.price - 1) * 10000;
    return bp < 25 ? `Pinned to the dollar — ${fmtBig(c.vol)} turned over on the peg.`
                   : `Wobbles ${bp.toFixed(0)}bp off the peg on ${fmtBig(c.vol)} volume.`;
  }
  const hot = c.mcap > 0 && c.vol / c.mcap > .3;
  const nearAth = c.athPct != null && c.athPct > -8;
  let line;
  if (d >= 5)        line = pick([`Rips ${fmtPct(d)}`, `Surges ${fmtPct(d)}`, `Runs ${fmtPct(d)}`], s);
  else if (d >= 1.5) line = pick([`Climbs ${fmtPct(d)}`, `Advances ${fmtPct(d)}`, `Firms ${fmtPct(d)}`], s);
  else if (d >= .3)  line = pick([`Drifts up ${fmtPct(d)}`, `Edges up ${fmtPct(d)}`], s);
  else if (d > -.3)  line = pick([`Flat on the day`, `Barely moves`], s);
  else if (d > -1.5) line = pick([`Slips ${fmtPct(d)}`, `Eases ${fmtPct(d)}`], s);
  else if (d > -5)   line = pick([`Slides ${fmtPct(d)}`, `Falls ${fmtPct(d)}`], s);
  else               line = pick([`Dumps ${fmtPct(d)}`, `Sinks ${fmtPct(d)}`], s);
  let ctx;
  if (nearAth && d >= 0)          ctx = 'pressing all-time highs';
  else if (hot)                   ctx = 'volume running hot';
  else if (d >= 1.5 && w >= 8)    ctx = `extends a ${fmtPct(w)} week`;
  else if (d >= 1.5 && w <= -3)   ctx = `bounces against a ${fmtPct(w)} week`;
  else if (d <= -1.5 && w <= -8)  ctx = `a ${fmtPct(w)} week deepens`;
  else if (d <= -1.5 && w >= 3)   ctx = `cooling off a ${fmtPct(w)} week`;
  else if (Math.abs(d) < .3)      ctx = `coiled after a ${fmtPct(w)} week`;
  else                            ctx = `${fmtPct(w)} on the week`;
  return `${line} — ${ctx}.`;
}

/* ctx: {domPct, catRank, catCount} */
export function storyLong(c, ctx) {
  const s = seedOf(c.sym + '·' + new Date().getUTCDate());
  const parts = [storyShort(c)];
  if (!isStable(c)) {
    const turn = c.mcap > 0 ? c.vol / c.mcap : 0;
    if (turn > .05) {
      const verb = turn > .35 ? pick(['churned', 'ripped through'], s) : pick(['turned over', 'traded'], s);
      parts.push(`It ${verb} ${fmtBig(c.vol)} in 24h — ${(turn * 100).toFixed(0)}% of its ${fmtBig(c.mcap)} cap.`);
    }
    if (c.athPct != null && c.ath) {
      const when = c.athDate ? new Date(c.athDate).toLocaleDateString('en-US', {month: 'short', year: 'numeric'}) : '';
      parts.push(c.athPct > -8
        ? `It is within ${Math.abs(c.athPct).toFixed(1)}% of its all-time high of ${fmtPrice(c.ath)}.`
        : `The all-time high of ${fmtPrice(c.ath)}${when ? ` (${when})` : ''} sits ${Math.abs(c.athPct).toFixed(0)}% overhead.`);
    }
  } else {
    parts.push(`${fmtSupply(c.circ)} ${c.sym} in circulation — ${fmtBig(c.mcap)} parked on the key.`);
  }
  if (ctx) {
    const standing = ctx.catRank === 1
      ? `the biggest ${catLabel(c.cat)} key on the board`
      : `#${ctx.catRank} of ${ctx.catCount} ${catLabel(c.cat)} keys`;
    parts.push(`At ${ctx.domPct.toFixed(1)}% of the board's weight, it is ${standing}.`);
  }
  return parts.join(' ');
}

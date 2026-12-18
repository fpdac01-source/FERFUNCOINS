/**
 * Bot de monedas de pump.fun · cartera SIMULADA con datos en vivo de GeckoTerminal.
 * No firma ni envía ninguna transacción: solo registra qué compraría y vendería.
 *
 * Cada ejecución (GitHub Actions, cada 5 min) dura unos minutos:
 *   - cada minuto mira el precio de las posiciones abiertas (stop y trailing);
 *   - cada escanearCadaMin minutos busca pools de PumpSwap con volumen de 1 h ≥ 40.000 $,
 *     descarta las que no suben ≥ 12 % en 6 h y, para las que quedan, descarga las velas de
 *     1 minuto y aplica la regla completa (engine.evaluateEntry).
 */

const fs = require('fs');
const path = require('path');
const E = require('./engine');

const DATA_DIR = process.env.MONEDAS_DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');
const CONFIG_FILE = path.join(__dirname, '..', 'config.json');

const API = 'https://api.geckoterminal.com/api/v2';
const MIN_INTERVAL_MS = Number(process.env.GT_MIN_INTERVAL_MS || 13000); // API gratuita: pocas llamadas por minuto
const NETWORK = 'solana';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJSON(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 1));
}

const logs = loadJSON(LOGS_FILE, []);
function log(nivel, msg) {
  const line = { t: nowIso(), nivel, msg };
  logs.unshift(line);
  console.log(`[${line.t}] ${nivel} ${msg}`);
}

// ---------------- GeckoTerminal con límite de ritmo ----------------
let lastCall = 0;
let calls = 0;
async function gt(pathname) {
  for (let intento = 0; intento < 4; intento++) {
    const wait = lastCall + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    calls++;
    let res;
    try {
      res = await fetch(API + pathname, { headers: { accept: 'application/json;version=20230302', 'user-agent': 'monedas-bot/1.0' } });
    } catch (e) {
      log('WARN', `Red: ${e.message} en ${pathname}`);
      await sleep(5000 * (intento + 1));
      continue;
    }
    if (res.status === 429) {
      const ms = 20000 * (intento + 1);
      log('WARN', `GeckoTerminal limita (429); espero ${ms / 1000} s`);
      await sleep(ms);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} en ${pathname}`);
    return res.json();
  }
  throw new Error(`Sin respuesta tras varios intentos: ${pathname}`);
}

function parsePools(json) {
  const tokens = {};
  for (const inc of json.included || []) if (inc.type === 'token') tokens[inc.id] = inc.attributes || {};
  return (json.data || []).map((p) => {
    const a = p.attributes || {};
    const baseId = p.relationships?.base_token?.data?.id || '';
    const baseToken = baseId.replace(/^solana_/, '');
    return {
      address: a.address,
      name: a.name,
      symbol: tokens[baseId]?.symbol || (a.name || '').split(' / ')[0],
      baseToken,
      dex: p.relationships?.dex?.data?.id,
      price: Number(a.base_token_price_usd),
      vol1h: Number(a.volume_usd?.h1 || 0),
      change6h: Number(a.price_change_percentage?.h6 ?? NaN),
      createdAt: a.pool_created_at
    };
  });
}

async function fetchCandidatePools(scanNo) {
  // Alterna entre las pools de PumpSwap con más volumen y las que están en tendencia.
  const urls = scanNo % 2 === 0
    ? [`/networks/${NETWORK}/dexes/pumpswap/pools?page=1&sort=h24_volume_usd_desc&include=base_token`]
    : [`/networks/${NETWORK}/trending_pools?page=1&duration=1h&include=base_token,dex`];
  const out = [];
  for (const u of urls) {
    try { out.push(...parsePools(await gt(u))); } catch (e) { log('WARN', `Lista de pools: ${e.message}`); }
  }
  return out;
}

async function fetchCandles(pool) {
  const j = await gt(`/networks/${NETWORK}/pools/${pool}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&token=base`);
  return j?.data?.attributes?.ohlcv_list || [];
}

async function fetchPrices(addresses) {
  if (addresses.length === 0) return {};
  const j = await gt(`/networks/${NETWORK}/pools/multi/${addresses.join(',')}`);
  const out = {};
  for (const p of j.data || []) out[p.attributes.address] = Number(p.attributes.base_token_price_usd);
  return out;
}

// ---------------- Ejecución ----------------

async function updatePositions(state, cfg) {
  const pos = state.cartera.posiciones;
  if (pos.length === 0) return;
  let prices;
  try { prices = await fetchPrices(pos.map((p) => p.pool)); } catch (e) { log('WARN', `Precios: ${e.message}`); return; }
  for (const p of [...pos]) {
    const price = prices[p.pool];
    if (!(price > 0)) continue;
    const motivo = E.checkExit(p, price, cfg);
    if (motivo) {
      const op = E.sell(state, cfg, p, price, nowIso(), motivo);
      log('VENTA', `${op.simbolo} por ${motivo}: ${op.resultado >= 0 ? '+' : ''}${op.resultado.toFixed(2)} $ (${op.resultadoPct} %)`);
      if (state.tormentaHasta && Date.parse(state.tormentaHasta) > Date.now() && motivo === 'stop' && state.stopsSeguidos === 0) {
        log('TORMENTA', `${cfg.tormentaStopsSeguidos} stops seguidos: no compro hasta ${state.tormentaHasta}`);
      }
    }
  }
}

async function scan(state, cfg, scanNo) {
  const pools = await fetchCandidatePools(scanNo);
  const seen = new Set();
  const pasanFiltros = pools.filter((p) => {
    if (!p.address || seen.has(p.address)) return false;
    seen.add(p.address);
    return E.isGraduatedPumpFun(p) && p.vol1h >= cfg.volumenMin1h;
  });
  // Pre-filtro gratis con el cambio de 6 h de la propia lista; las velas lo confirman después.
  const prefiltro = pasanFiltros.filter((p) => !(p.change6h < cfg.subidaMin6hPct - 1));
  prefiltro.sort((a, b) => b.vol1h - a.vol1h);
  const aMirar = prefiltro.filter((p) => !state.cartera.posiciones.some((x) => x.pool === p.address)).slice(0, cfg.maxCandidatosPorEscaneo);
  log('ESCANEO', `${pools.length} pools, ${pasanFiltros.length} pasan volumen y pump.fun, ${prefiltro.length} suben en 6 h; miro ${aMirar.length}`);

  for (const pool of aMirar) {
    let candles;
    try { candles = await fetchCandles(pool.address); } catch (e) { log('WARN', `Velas ${pool.symbol}: ${e.message}`); continue; }
    const ev = E.evaluateEntry(candles, Date.now() / 1000, cfg);
    let accion = 'descartada';
    if (ev.ok) {
      const bloqueo = E.canBuy(state, cfg, pool, Date.now());
      if (bloqueo) accion = `la regla compraría, pero no: ${bloqueo}`;
      else {
        const pos = E.buy(state, cfg, pool, ev.precio, nowIso(), ev.motivo);
        if (pos) { accion = 'compra'; log('COMPRA', `${pool.symbol} ${pos.invertido.toFixed(2)} $ a ${ev.precio} · ${ev.motivo}`); }
        else accion = 'la regla compraría, pero no hay efectivo';
      }
    }
    state.senales.unshift({
      fecha: nowIso(), simbolo: pool.symbol, pool: pool.address, vol1h: Math.round(pool.vol1h),
      cambio6hPct: ev.cambio6hPct ?? null, minutos1h: ev.minutosConOperaciones1h ?? null,
      cumple: ev.ok, motivo: ev.motivo, accion
    });
  }
}

async function main() {
  const rawCfg = loadJSON(CONFIG_FILE, null);
  const cfg = E.normalizeConfig(rawCfg, (m) => log('WARN', m));
  let state = loadJSON(STATE_FILE, null);
  if (!state || !state.cartera) {
    state = E.newState(cfg, nowIso());
    log('INFO', `Cartera simulada nueva de ${cfg.capitalInicial} $`);
  }
  state.config = cfg;

  const start = Date.now();
  const endAt = start + cfg.minutosPorEjecucion * 60000;
  let minuto = 0;
  let scanNo = Math.floor(start / 60000 / Math.max(cfg.escanearCadaMin, 1));
  let lastScan = 0;
  try {
    while (Date.now() < endAt) {
      const tickStart = Date.now();
      await updatePositions(state, cfg);
      if (cfg.botActivo && Date.now() - lastScan >= cfg.escanearCadaMin * 60000 - 5000) {
        lastScan = Date.now();
        await scan(state, cfg, scanNo++);
      }
      state.actualizado = nowIso();
      E.trimState(state);
      saveJSON(STATE_FILE, state);
      minuto++;
      const next = tickStart + 60000;
      if (next >= endAt) break;
      await sleep(Math.max(0, next - Date.now()));
    }
  } catch (e) {
    log('ERROR', e.stack || e.message);
  }

  state.curva.push({ t: nowIso(), total: E.round(E.totalEquity(state), 4), enJuego: E.round(E.tradingEquity(state), 4), baul: E.round(state.cartera.baul, 4) });
  state.actualizado = nowIso();
  E.trimState(state);
  saveJSON(STATE_FILE, state);
  saveJSON(LOGS_FILE, logs.slice(0, 400));
  console.log(`Fin: ${minuto} minutos, ${calls} llamadas, total ${E.totalEquity(state).toFixed(2)} $`);
}

main();

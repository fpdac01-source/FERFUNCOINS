/**
 * Motor del bot de monedas (lógica pura, sin red). Lo usan run.js y test.js.
 *
 * Regla de entrada (análisis nocturno 1, 17/12/2026), además de los filtros de siempre
 * (volumen de 1 h ≥ 40.000 $ y token graduado de pump.fun):
 *   1. El precio ha subido al menos un 12 % en las últimas 6 horas.
 *   2. En la última hora ha habido operaciones como mucho en 6 de cada 10 minutos
 *      (≤ 36 de los últimos 60 minutos con al menos una operación).
 * Salidas: stop −8 % y trailing que se activa en +15 % y vende al bajar un 10 % desde el máximo.
 */

const DEFAULTS = {
  botActivo: true,
  modo: 'simulado',
  capitalInicial: 200,
  baulUmbral: 200,
  huecos: 3,
  pctPorCompra: 10,
  volumenMin1h: 40000,
  subidaMin6hPct: 12,
  maxMinutosConOperacionesPor10: 6,
  stopPct: 8,
  trailingActivaPct: 15,
  trailingCaidaPct: 10,
  costePorOperacionPct: 1.5,
  sueloPct: 50,
  tormentaStopsSeguidos: 3,
  tormentaPausaMin: 60,
  esperaRecompraMin: 60,
  maxCandidatosPorEscaneo: 3,
  minutosPorEjecucion: 4.5,
  escanearCadaMin: 2
};

function normalizeConfig(raw, warn = () => {}) {
  const cfg = { ...DEFAULTS };
  for (const [k, def] of Object.entries(DEFAULTS)) {
    if (raw == null || raw[k] === undefined) continue;
    const v = raw[k];
    if (typeof def === 'number') {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) cfg[k] = v;
      else warn(`Valor no válido en ${k}: ${JSON.stringify(v)}; uso ${def}`);
    } else if (typeof def === 'boolean') {
      if (typeof v === 'boolean') cfg[k] = v;
      else warn(`Valor no válido en ${k}: ${JSON.stringify(v)}; uso ${def}`);
    } else if (typeof v === 'string') cfg[k] = v;
  }
  if (cfg.modo !== 'simulado') {
    warn(`modo "${cfg.modo}" no está disponible: esta versión solo simula. Uso "simulado".`);
    cfg.modo = 'simulado';
  }
  return cfg;
}

/** Token graduado de pump.fun: pool de PumpSwap y dirección del token acabada en "pump". */
function isGraduatedPumpFun(pool) {
  return /^pump-?swap$/.test(pool.dex || '') && typeof pool.baseToken === 'string' && pool.baseToken.endsWith('pump');
}

/**
 * Evalúa la regla con velas de 1 minuto. candles: [[ts, o, h, l, c, v], ...] en segundos,
 * de cualquier orden. GeckoTerminal no devuelve los minutos sin operaciones, así que cada
 * vela presente es un minuto con operaciones.
 */
function evaluateEntry(candles, nowSec, cfg) {
  const sorted = [...candles].filter((c) => Array.isArray(c) && c.length >= 5).sort((a, b) => a[0] - b[0]);
  const nowMin = Math.floor(nowSec / 60) * 60;
  const valid = sorted.filter((c) => c[0] <= nowMin);
  if (valid.length === 0) return { ok: false, motivo: 'sin velas' };

  const last = valid[valid.length - 1];
  const price = Number(last[4]);

  // Precio de hace 6 h: cierre de la última vela anterior o igual a ese momento.
  const t6h = nowMin - 6 * 3600;
  let ref = null;
  for (const c of valid) {
    if (c[0] <= t6h) ref = c; else break;
  }
  if (!ref) return { ok: false, motivo: 'menos de 6 h de historia', precio: price };
  const price6h = Number(ref[4]);
  const cambio6hPct = (price / price6h - 1) * 100;

  // Minutos con operaciones en la última hora (ventana de 60 min que acaba en el minuto actual).
  const minutos = new Set(valid.filter((c) => c[0] > nowMin - 3600).map((c) => c[0])).size;
  const maxMinutos = Math.round((cfg.maxMinutosConOperacionesPor10 / 10) * 60);

  const detalle = { precio: price, precio6h: price6h, cambio6hPct: round(cambio6hPct, 2), minutosConOperaciones1h: minutos, maxMinutos };
  if (!(cambio6hPct >= cfg.subidaMin6hPct)) {
    return { ok: false, motivo: `subida 6 h ${fmt(cambio6hPct)} % < ${cfg.subidaMin6hPct} %`, ...detalle };
  }
  if (minutos > maxMinutos) {
    return { ok: false, motivo: `operaciones en ${minutos} de 60 min (máx. ${maxMinutos})`, ...detalle };
  }
  return { ok: true, motivo: `sube ${fmt(cambio6hPct)} % en 6 h y opera en ${minutos} de 60 min`, ...detalle };
}

// ---------------- Cartera simulada ----------------

function newState(cfg, nowIso) {
  return {
    version: 1,
    creado: nowIso,
    actualizado: nowIso,
    cartera: { efectivo: cfg.capitalInicial, baul: 0, posiciones: [] },
    operaciones: [],
    senales: [],
    curva: [],
    stopsSeguidos: 0,
    tormentaHasta: null,
    ultimasVentas: {},
    stats: { compras: 0, ventas: 0, ganadas: 0, perdidas: 0, resultadoNeto: 0 }
  };
}

function positionsValue(state) {
  return state.cartera.posiciones.reduce((s, p) => s + p.cantidad * (p.ultimoPrecio ?? p.precioEntrada), 0);
}

/** Dinero en juego (sin el baúl). */
function tradingEquity(state) {
  return state.cartera.efectivo + positionsValue(state);
}

function totalEquity(state) {
  return tradingEquity(state) + state.cartera.baul;
}

/** ¿Se puede comprar ahora? Devuelve null si sí, o el motivo si no. */
function canBuy(state, cfg, pool, nowMs) {
  if (!cfg.botActivo) return 'bot apagado';
  if (state.cartera.posiciones.length >= cfg.huecos) return 'sin huecos libres';
  if (state.cartera.posiciones.some((p) => p.pool === pool.address)) return 'ya en cartera';
  const lastSell = state.ultimasVentas[pool.address];
  if (lastSell && nowMs - Date.parse(lastSell) < cfg.esperaRecompraMin * 60000) return 'vendida hace poco';
  if (state.tormentaHasta && nowMs < Date.parse(state.tormentaHasta)) return 'tormenta: pausa tras stops seguidos';
  const suelo = cfg.capitalInicial * (cfg.sueloPct / 100);
  if (tradingEquity(state) < suelo) return `suelo: cartera por debajo de ${fmt(suelo)} $`;
  return null;
}

function buy(state, cfg, pool, price, nowIso, motivo) {
  const importe = Math.min(tradingEquity(state) * (cfg.pctPorCompra / 100), state.cartera.efectivo);
  if (!(importe >= 1) || !(price > 0)) return null;
  const coste = importe * (cfg.costePorOperacionPct / 200); // mitad del coste al entrar
  const cantidad = (importe - coste) / price;
  const pos = {
    pool: pool.address, token: pool.baseToken, simbolo: pool.symbol, nombre: pool.name,
    entrada: nowIso, precioEntrada: price, cantidad, invertido: round(importe, 4),
    maximo: price, ultimoPrecio: price, trailingActivo: false, motivo
  };
  state.cartera.efectivo -= importe;
  state.cartera.posiciones.push(pos);
  state.stats.compras += 1;
  state.operaciones.unshift({ tipo: 'compra', fecha: nowIso, simbolo: pool.symbol, pool: pool.address, precio: price, importe: round(importe, 4), motivo });
  return pos;
}

/** Actualiza una posición con un precio nuevo y dice si hay que vender. */
function checkExit(pos, price, cfg) {
  pos.ultimoPrecio = price;
  if (price > pos.maximo) pos.maximo = price;
  if (pos.maximo >= pos.precioEntrada * (1 + cfg.trailingActivaPct / 100)) pos.trailingActivo = true;
  if (price <= pos.precioEntrada * (1 - cfg.stopPct / 100)) return 'stop';
  if (pos.trailingActivo && price <= pos.maximo * (1 - cfg.trailingCaidaPct / 100)) return 'trailing';
  return null;
}

function sell(state, cfg, pos, price, nowIso, motivo) {
  const bruto = pos.cantidad * price;
  const coste = bruto * (cfg.costePorOperacionPct / 200);
  const neto = bruto - coste;
  const resultado = neto - pos.invertido;
  state.cartera.efectivo += neto;
  state.cartera.posiciones = state.cartera.posiciones.filter((p) => p !== pos);
  state.ultimasVentas[pos.pool] = nowIso;
  state.stats.ventas += 1;
  state.stats.resultadoNeto = round(state.stats.resultadoNeto + resultado, 4);
  if (resultado >= 0) state.stats.ganadas += 1; else state.stats.perdidas += 1;

  // Tormenta: tras N stops seguidos, pausa de compras.
  if (motivo === 'stop') {
    state.stopsSeguidos += 1;
    if (cfg.tormentaStopsSeguidos > 0 && state.stopsSeguidos >= cfg.tormentaStopsSeguidos) {
      state.tormentaHasta = new Date(Date.parse(nowIso) + cfg.tormentaPausaMin * 60000).toISOString();
      state.stopsSeguidos = 0;
    }
  } else {
    state.stopsSeguidos = 0;
  }

  const op = {
    tipo: 'venta', fecha: nowIso, simbolo: pos.simbolo, pool: pos.pool, precio: price,
    precioEntrada: pos.precioEntrada, importe: round(neto, 4), resultado: round(resultado, 4),
    resultadoPct: round((resultado / pos.invertido) * 100, 2), motivo, entrada: pos.entrada
  };
  state.operaciones.unshift(op);
  moveToVault(state, cfg);
  return op;
}

/** Baúl: lo que pase del umbral se aparta y deja de arriesgarse. */
function moveToVault(state, cfg) {
  if (!(cfg.baulUmbral > 0)) return 0;
  const exceso = tradingEquity(state) - cfg.baulUmbral;
  const mover = Math.min(Math.max(exceso, 0), state.cartera.efectivo);
  if (mover > 0.0001) {
    state.cartera.efectivo -= mover;
    state.cartera.baul += mover;
    return mover;
  }
  return 0;
}

function trimState(state) {
  state.operaciones = state.operaciones.slice(0, 500);
  state.senales = state.senales.slice(0, 300);
  state.curva = state.curva.slice(-3000);
  const cutoff = Date.now() - 7 * 86400000;
  for (const [k, v] of Object.entries(state.ultimasVentas)) if (Date.parse(v) < cutoff) delete state.ultimasVentas[k];
}

function round(n, d) { const f = 10 ** d; return Math.round(n * f) / f; }
function fmt(n) { return Number(n).toFixed(1).replace('.', ','); }

module.exports = {
  DEFAULTS, normalizeConfig, isGraduatedPumpFun, evaluateEntry, newState, tradingEquity, totalEquity,
  positionsValue, canBuy, buy, checkExit, sell, moveToVault, trimState, round
};

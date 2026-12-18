// Pruebas del motor: node bot/test.js
const assert = require('assert');
const E = require('./engine');

const cfg = E.normalizeConfig({});
const now = 1766000000; // segundos, múltiplo cualquiera
const nowMin = Math.floor(now / 60) * 60;

// Velas: precio de hace 6 h y minutos con operaciones en la última hora.
function makeCandles({ p6h, pNow, minutosUltimaHora }) {
  const c = [];
  c.push([nowMin - 7 * 3600, p6h, p6h, p6h, p6h, 100]);
  c.push([nowMin - 6 * 3600 - 60, p6h, p6h, p6h, p6h, 100]);
  for (let i = 0; i < minutosUltimaHora; i++) c.push([nowMin - i * 60, pNow, pNow, pNow, pNow, 10]);
  return c;
}

// 1. Sube 20 % y opera en 30 de 60 minutos → compra
let r = E.evaluateEntry(makeCandles({ p6h: 1, pNow: 1.2, minutosUltimaHora: 30 }), now, cfg);
assert.strictEqual(r.ok, true, r.motivo);
assert.strictEqual(r.minutosConOperaciones1h, 30);

// 2. Sube solo 10 % → no
r = E.evaluateEntry(makeCandles({ p6h: 1, pNow: 1.1, minutosUltimaHora: 30 }), now, cfg);
assert.strictEqual(r.ok, false);

// 3. Precio igual o más bajo que hace 6 h → no
r = E.evaluateEntry(makeCandles({ p6h: 1, pNow: 0.9, minutosUltimaHora: 20 }), now, cfg);
assert.strictEqual(r.ok, false);

// 4. Frenesí: operaciones en 55 de 60 minutos → no
r = E.evaluateEntry(makeCandles({ p6h: 1, pNow: 1.5, minutosUltimaHora: 55 }), now, cfg);
assert.strictEqual(r.ok, false);
assert.match(r.motivo, /operaciones/);

// 5. Límite exacto: 36 de 60 (6 de cada 10) → sí; 37 → no
assert.strictEqual(E.evaluateEntry(makeCandles({ p6h: 1, pNow: 1.2, minutosUltimaHora: 36 }), now, cfg).ok, true);
assert.strictEqual(E.evaluateEntry(makeCandles({ p6h: 1, pNow: 1.2, minutosUltimaHora: 37 }), now, cfg).ok, false);

// 6. Menos de 6 h de historia → no
r = E.evaluateEntry([[nowMin - 3600, 1, 1, 1, 1, 1], [nowMin, 2, 2, 2, 2, 1]], now, cfg);
assert.strictEqual(r.ok, false);

// 7. Filtro pump.fun
assert.strictEqual(E.isGraduatedPumpFun({ dex: 'pumpswap', baseToken: 'Abcpump' }), true);
assert.strictEqual(E.isGraduatedPumpFun({ dex: 'raydium', baseToken: 'Abcpump' }), false);
assert.strictEqual(E.isGraduatedPumpFun({ dex: 'pump-swap', baseToken: 'Abcpump' }), true);
assert.strictEqual(E.isGraduatedPumpFun({ dex: 'pump-fun', baseToken: 'Abcpump' }), false);
assert.strictEqual(E.isGraduatedPumpFun({ dex: 'pumpswap', baseToken: 'Abc' }), false);

// 8. Cartera: 10 % por compra, 3 huecos, stop −8 %
const t0 = '2026-12-18T10:00:00.000Z';
const ms0 = Date.parse(t0);
let s = E.newState(cfg, t0);
const pool = (n) => ({ address: 'P' + n, baseToken: 'T' + n + 'pump', symbol: 'S' + n, dex: 'pumpswap' });
assert.strictEqual(E.canBuy(s, cfg, pool(1), ms0), null);
let pos = E.buy(s, cfg, pool(1), 1, t0, 'x');
assert.strictEqual(pos.invertido, 20);
E.buy(s, cfg, pool(2), 1, t0, 'x');
E.buy(s, cfg, pool(3), 1, t0, 'x');
assert.strictEqual(E.canBuy(s, cfg, pool(4), ms0), 'sin huecos libres');
assert.strictEqual(E.canBuy(s, cfg, pool(1), ms0), 'sin huecos libres');

assert.strictEqual(E.checkExit(pos, 0.95, cfg), null);
assert.strictEqual(E.checkExit(pos, 0.92, cfg), 'stop');
let op = E.sell(s, cfg, pos, 0.92, t0, 'stop');
assert.ok(op.resultado < -1.7 && op.resultado > -1.95, String(op.resultado));
assert.strictEqual(E.canBuy(s, cfg, pool(1), ms0 + 60000), 'vendida hace poco');

// 9. Trailing: se activa en +15 % y vende al bajar 10 % desde el máximo
const p2 = s.cartera.posiciones.find((p) => p.pool === 'P2');
assert.strictEqual(E.checkExit(p2, 1.1, cfg), null);
assert.strictEqual(p2.trailingActivo, false);
assert.strictEqual(E.checkExit(p2, 1.5, cfg), null);
assert.strictEqual(p2.trailingActivo, true);
assert.strictEqual(E.checkExit(p2, 1.36, cfg), null);
assert.strictEqual(E.checkExit(p2, 1.35, cfg), 'trailing');
op = E.sell(s, cfg, p2, 1.35, t0, 'trailing');
assert.ok(op.resultado > 6.5, String(op.resultado));
assert.strictEqual(s.stopsSeguidos, 0);

// 10. Baúl: lo que pase de 200 $ va al baúl
assert.ok(s.cartera.baul > 0, 'baúl vacío');
assert.ok(Math.abs(E.tradingEquity(s) - 200) < 1e-6, String(E.tradingEquity(s)));

// 11. Tormenta: 3 stops seguidos → pausa
s = E.newState(cfg, t0);
for (let i = 1; i <= 3; i++) {
  const p = E.buy(s, cfg, pool(i), 1, t0, 'x');
  E.sell(s, cfg, p, 0.9, t0, 'stop');
}
assert.ok(s.tormentaHasta);
assert.match(E.canBuy(s, cfg, pool(9), ms0 + 30 * 60000), /tormenta/);
assert.strictEqual(E.canBuy(s, cfg, pool(9), ms0 + 61 * 60000), null);

// 12. Suelo: por debajo del 50 % del capital no compra
s = E.newState(cfg, t0);
s.cartera.efectivo = 90;
assert.match(E.canBuy(s, cfg, pool(1), ms0), /suelo/);

// 13. Config: modo real no se acepta
let warned = '';
assert.strictEqual(E.normalizeConfig({ modo: 'real', stopPct: 'x' }, (m) => { warned += m; }).modo, 'simulado');
assert.match(warned, /stopPct/);

console.log('OK: todas las pruebas del motor pasan');

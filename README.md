# FerFunCoins · regla de tendencia (cartera simulada)

Bot que vigila monedas graduadas de pump.fun en Solana y opera una **cartera simulada de 200 $**
con la regla candidata del análisis nocturno del 17/12/2026. **No usa dinero real**: no tiene
cartera de Solana ni firma transacciones. Sirve para ver en vivo qué habría hecho la regla.

## La regla
Además de los filtros de siempre (pool de PumpSwap, token acabado en `pump`, volumen de 1 h ≥ 40.000 $),
compra solo si:
1. El precio ha subido **al menos un 12 % en las últimas 6 horas**.
2. En la última hora ha habido operaciones **como mucho en 6 de cada 10 minutos** (≤ 36 de 60).
   GeckoTerminal no devuelve los minutos sin operaciones, así que se cuentan las velas de 1 minuto presentes.

Salidas: stop −8 % y trailing que se activa en +15 % y vende al bajar un 10 % desde el máximo.

## Cartera
| Pieza | Qué hace | `config.json` |
|---|---|---|
| Huecos | Como mucho 3 monedas a la vez | `huecos` |
| Tamaño | 10 % de lo que está en juego por compra | `pctPorCompra` |
| Suelo | No compra si lo que está en juego baja del 50 % del capital inicial | `sueloPct` |
| Tormenta | 3 stops seguidos paran las compras 60 min | `tormentaStopsSeguidos`, `tormentaPausaMin` |
| Baúl | Lo que pase de 200 $ se aparta y no se vuelve a arriesgar | `baulUmbral` |
| Recompra | No vuelve a comprar la misma moneda hasta 60 min después de venderla | `esperaRecompraMin` |
| Costes | 1,5 % por operación completa (mitad al comprar, mitad al vender) | `costePorOperacionPct` |

## Cómo funciona
- `.github/workflows/bot.yml` lo ejecuta cada 5 minutos en GitHub Actions. Cada ejecución dura ~4,5 min:
  cada minuto mira el precio de las posiciones abiertas y cada 2 minutos busca monedas nuevas.
- Datos: API pública de GeckoTerminal (sin clave, con pocas llamadas por minuto; el bot espera 13 s entre llamadas).
- `bot/engine.js`: la regla y la cartera (sin red). `bot/run.js`: descarga datos y ejecuta. `bot/test.js`: pruebas.
- `bot/data/state.json` y `logs.json`: estado que guarda el bot y que lee la página.
- `index.html`: página con la cartera, las posiciones, cada moneda revisada (cumple o no y por qué) y las operaciones.
  Se ve activando GitHub Pages en la rama `main`.

## Pruebas
```
node bot/test.js
```

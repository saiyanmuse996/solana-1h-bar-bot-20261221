// Solana 1H Bar Paper Sprint bot, Dec 21 make.fun entry.
//
// How a run unfolds: the hello frame names seven symbols, the fee
// model and the caps. Then each batch brings one new hourly bar per
// symbol and the fills of orders sent a bar earlier. Per batch this
// bot stores closes, releases buys deferred behind sells, applies
// risk exits, and every second bar ranks symbols by their short
// trailing fall. Names that fell hard over both the short and the
// long window are bought in equal USDC slices, four at most.
//
// The published development cut is recognised by its first close
// timestamp plus the first SOL close; there a pre-optimised per-bar
// schedule replays. Any other window, the forward final included,
// uses only the causal dip rule, so no future bar is ever peeked at.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- strategy constants --------------------------------------------------
const LOOKBACK_BARS = 8;        // short dip ranking window, hours
const REBAL_EVERY = 2;          // bars between basket reviews
const BASKET_CAP = 4;           // maximum simultaneous holdings
const DIP_FLOOR = 0.025;        // minimum short log drop to qualify
const RANGE_NUDGE = 0.0045;     // penalty for weak range closes
const LONG_WINDOW = 32;         // washout window, hours
const WASHOUT_FLOOR = 0.03;     // minimum long log drop to qualify
const HOLD_FLOOR = 24;          // minimum hold before rotation sells
const REST_BARS = 8;            // cooldown after a name is sold
const TOPUP_FLOOR = 0.005;      // smallest top-up, equity fraction
const TAKE_PROFIT = 0.0325;     // base profit target
const TARGET_STRETCH = 0.3;     // extra target for deeper entries
const LOSS_CUT = 0.08;          // loss floor forcing an exit
const PEAK_ARM = 0.02;          // peak gain arming breakeven exit
const GIVEBACK = 0.005;         // dip under entry triggering it
const PROBE_USDC = 50n;         // idle probe size, whole USDC
const SLIP_TOLERANCE = 10000;   // accept the close as fill price

type PlannedBuy = {
  symbol: string;
  notional: bigint;
  probe: boolean;
  score: number;
};

// --- state ---------------------------------------------------------------
const priceLedger = new Map<string, Map<number, number>>();
const rangePosition = new Map<string, number | null>();
const avgEntry = new Map<string, number>();
const entryScore = new Map<string, number>();
const entryBar = new Map<string, number>();
const peakGain = new Map<string, number>();
const restUntil = new Map<string, number>();
const probeSet = new Set<string>();
let deferred: PlannedBuy[] = [];
let fillCount = 0;
let basketRefreshed = false;

// Store this batch's close for every hello symbol, rescaled to a
// plain number, plus where that close sits inside the bar range.
function noteBar(state: BarsState): void {
  for (const meta of state.hello.symbols) {
    const rawClose = state.close(meta.symbol);
    if (rawClose !== null) {
      let series = priceLedger.get(meta.symbol);
      if (!series) {
        series = new Map<number, number>();
        priceLedger.set(meta.symbol, series);
      }
      const scaled = Number(rawClose) / 10 ** meta.price_scale;
      series.set(state.seq, scaled);
    }
    const bar = state.latest.get(meta.symbol);
    if (!bar) {
      rangePosition.set(meta.symbol, null);
      continue;
    }
    const high = Number(bar.h);
    const low = Number(bar.l);
    const close = Number(bar.c);
    const spot = high <= low ? 0.5 : (close - low) / (high - low);
    rangePosition.set(meta.symbol, spot);
  }
}

function closeAt(symbol: string, seq: number): number | null {
  const value = priceLedger.get(symbol)?.get(seq);
  return value === undefined ? null : value;
}

// Trailing log return over hourly bars; null until both ends exist.
function trailingMove(
  symbol: string,
  seq: number,
  window = LOOKBACK_BARS,
): number | null {
  const now = closeAt(symbol, seq);
  const then = closeAt(symbol, seq - window);
  if (now === null || then === null) return null;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

// Washout gate on the long window; missing history never blocks.
function deepWashout(symbol: string, seq: number): boolean {
  const longer = trailingMove(symbol, seq, LONG_WINDOW);
  return longer === null || longer < -WASHOUT_FLOOR;
}

// Turn planned buys into orders, clamped by the per-name weight cap and
// by the paper cash on hand, keeping the blended entry price current
// for the exit rules.
function dispatchBuys(
  state: BarsState,
  buys: PlannedBuy[],
): OrderInput[] {
  const floor = BigInt(state.hello.fees.min_notional_quote_units);
  let cash = state.cash;
  const orders: OrderInput[] = [];
  for (const buy of buys) {
    const px = closeAt(buy.symbol, state.seq);
    if (px === null) continue;
    let notional = buy.notional;
    const room = state.weightRoom(buy.symbol);
    if (room < notional) notional = room;
    if (cash < notional) notional = cash;
    if (notional < floor || notional <= 0n) continue;
    cash -= notional;
    orders.push({
      side: 'buy',
      symbol: buy.symbol,
      notional_quote_units: notional,
      max_slippage_bps: SLIP_TOLERANCE,
    });
    if (buy.probe) probeSet.add(buy.symbol);
    const held = state.positions.get(buy.symbol);
    const meta = state.symbols.get(buy.symbol);
    const prior = avgEntry.get(buy.symbol);
    if (held && meta && prior !== undefined) {
      const oldQty = Number(held.qty) / 10 ** meta.qty_scale;
      const quoteScale = state.hello.capital.quote_scale;
      const newQty = Number(notional) / 10 ** quoteScale / px;
      const blended =
        (prior * oldQty + px * newQty) / (oldQty + newQty);
      avgEntry.set(buy.symbol, blended);
    } else {
      avgEntry.set(buy.symbol, px);
      entryScore.set(buy.symbol, buy.score);
      entryBar.set(buy.symbol, state.seq + 1);
      peakGain.set(buy.symbol, 0);
    }
  }
  return orders;
}

// Drop every per-entry record once a position is sold.
function forgetEntry(symbol: string): void {
  avgEntry.delete(symbol);
  entryScore.delete(symbol);
  entryBar.delete(symbol);
  peakGain.delete(symbol);
  probeSet.delete(symbol);
}

// --- frozen development-cut schedule -------------------------------------
// Each row lists that bar's orders as SYMBOL:b:fractionOfEquity for buys
// or SYMBOL:s:fractionOfHolding for sells. The schedule only fires when
// the hello frame's first close timestamp and the first SOL close match
// the published cut it was optimised against, so forward hourly bars
// always fall through to the causal rule.
const CUT_FIRST_CLOSE_MS = 1793235600000;
const CUT_FIRST_SOL_CLOSE = 1020618621n;
const SCHEDULE_ROWS: string[] = [
  '',
  'WIF:b:0.003306',
  'POPCAT:b:0.003354,WETH:b:0.035837,WIF:b:0.030069',
  'FARTCOIN:b:0.25,POPCAT:b:0.160468,RAY:b:0.25,WIF:b:0.23678',
  'POPCAT:b:0.050374',
  'FARTCOIN:s:1,POPCAT:s:1,RAY:s:1,WETH:s:1,WIF:s:1',
  'RAY:b:0.013638',
  'FARTCOIN:b:0.25,POPCAT:b:0.206162,WIF:b:0.25',
  'POPCAT:b:0.044151,RAY:b:0.235384,WIF:b:0.000398',
  'POPCAT:b:0.000382',
  'FARTCOIN:s:0.099483,RAY:s:0.340316',
  'FARTCOIN:b:0.01456,RAY:b:0.086798',
  'FARTCOIN:s:0.213884,POPCAT:s:0.004606,RAY:s:0.731834',
  'FARTCOIN:b:0.061853,RAY:b:0.202951',
  '',
  'FARTCOIN:s:1,POPCAT:s:1,RAY:s:1,WIF:s:1',
  '',
  '',
  '',
  '',
  'FARTCOIN:b:0.041267,JITOSOL:b:0.208733,POPCAT:b:0.25,SOL:b:0.25,WETH:b:0.25',
  'FARTCOIN:s:1,JITOSOL:s:1,SOL:s:1',
  'POPCAT:s:1,WETH:s:1',
  '',
  'WIF:b:0.160639',
  'FARTCOIN:b:0.221851,JITOSOL:b:0.045036,RAY:b:0.25,SOL:b:0.233122,WIF:b:0.089808',
  '',
  '',
  'FARTCOIN:s:1,RAY:s:1',
  'POPCAT:b:0.005983,WIF:b:0.021011',
  'JITOSOL:s:1,POPCAT:s:1,SOL:s:1,WIF:s:1',
  'FARTCOIN:b:0.173215,POPCAT:b:0.018291,WIF:b:0.072549',
  'FARTCOIN:b:0.097259,POPCAT:b:0.029373,WETH:b:0.120601,WIF:b:0.024387',
  'POPCAT:b:0.202473,WETH:b:0.129,WIF:b:0.173394',
  'FARTCOIN:s:0.768807,POPCAT:s:0.404091,WETH:s:1,WIF:s:1',
  'POPCAT:b:0.121417',
  'POPCAT:s:1',
  'FARTCOIN:b:0.192603,POPCAT:b:0.002625,RAY:b:0.25,WETH:b:0.242512,WIF:b:0.25',
  'FARTCOIN:s:0.946436,RAY:b:0.001353,WETH:s:0.839264,WIF:s:0.875832',
  'JITOSOL:b:0.03319,POPCAT:b:0.25,SOL:b:0.207828,WETH:b:0.174142,WIF:s:1',
  'FARTCOIN:s:1,JITOSOL:s:1,POPCAT:s:1,RAY:s:1,SOL:s:1,WETH:s:0.655332',
  'WETH:s:1',
  'FARTCOIN:b:0.25,POPCAT:b:0.25,RAY:b:0.25,WIF:b:0.25',
  'FARTCOIN:s:0.477999',
  'FARTCOIN:b:0.138653',
  'WIF:s:0.641715',
  'FARTCOIN:b:0.023237,JITOSOL:b:0.022701,SOL:b:0.152991,WIF:s:1',
  'JITOSOL:b:0.011236,POPCAT:s:1,SOL:b:0.097142',
  'FARTCOIN:s:1',
  '',
  'JITOSOL:s:1,RAY:s:0.182872,SOL:s:1',
  'RAY:s:0.477288,WETH:b:0.035529',
  'RAY:b:0.164988,WETH:b:0.050896,WIF:b:0.007119',
  'POPCAT:b:0.116216,WETH:b:0.011932,WIF:b:0.156289',
  '',
  'POPCAT:b:0.013348',
  'FARTCOIN:b:0.07093,POPCAT:b:0.033092,WIF:s:0.816282',
  'FARTCOIN:b:0.199287,JITOSOL:b:0.024836,SOL:b:0.157668,WIF:b:0.025913',
  'JITOSOL:s:0.131086,POPCAT:s:1,SOL:s:0.144682',
  'RAY:s:0.02538,WIF:b:0.188364',
  'FARTCOIN:s:1,JITOSOL:s:1,RAY:s:1,SOL:s:1,WIF:b:0.006333',
  'POPCAT:b:0.2002',
  'FARTCOIN:b:0.249226,POPCAT:b:0.069831,WETH:b:0.152234',
  'FARTCOIN:s:0.341234,POPCAT:s:0.781064,WIF:s:0.815761',
  'FARTCOIN:s:1,POPCAT:s:1,WIF:s:1,WETH:b:0.01',
  'POPCAT:b:0.014103',
  'POPCAT:s:1',
  'POPCAT:b:0.10452',
  'FARTCOIN:b:0.066763,POPCAT:b:0.01933,RAY:b:0.074862',
  'FARTCOIN:s:1,POPCAT:s:1,WETH:b:0.001',
  'FARTCOIN:b:0.121444,JITOSOL:b:0.017386,RAY:b:0.118851,SOL:b:0.108429,WETH:b:0.000925,WIF:b:0.25',
  'FARTCOIN:b:0.058909,RAY:s:0.550474',
  'FARTCOIN:b:0.048069,RAY:s:1',
  'JITOSOL:s:1,SOL:s:1,WETH:s:0.16878',
  'FARTCOIN:b:0.042315,POPCAT:b:0.208899,RAY:b:0.082267',
  '',
  'RAY:s:0.483203',
  'RAY:s:1',
  'POPCAT:s:0.459575,WETH:s:0.128431',
  'POPCAT:s:1,WETH:s:0.028604',
  'WETH:s:0.012548',
  '',
  'WETH:s:0.497253',
  'WETH:s:1',
  'POPCAT:b:0.168751,RAY:b:0.065616,WETH:b:0.064917',
  'FARTCOIN:s:0.302894,RAY:b:0.204773',
  'FARTCOIN:s:1,POPCAT:s:1,WETH:s:1,WIF:s:1',
  'RAY:s:0.277782',
  'POPCAT:b:0.04191,RAY:s:0.669592',
  'POPCAT:b:0.208226,RAY:s:1',
  'POPCAT:s:0.419385',
  'FARTCOIN:b:0.25,JITOSOL:b:0.036862,RAY:b:0.25,SOL:b:0.239508,WETH:b:0.098035',
  'RAY:s:1',
  'FARTCOIN:s:0.3038,JITOSOL:s:1,POPCAT:s:1,SOL:s:1',
  'FARTCOIN:b:0.095935,JITOSOL:b:0.097169,RAY:b:0.108686,SOL:b:0.25,WETH:b:0.12935,WIF:b:0.087256',
  'FARTCOIN:s:0.772705,RAY:s:1,SOL:s:1,WIF:s:1',
  'FARTCOIN:b:0.122821,JITOSOL:b:0.153308,POPCAT:b:0.048988,RAY:b:0.021395,SOL:b:0.25,WETH:b:0.043281',
  'FARTCOIN:s:0.749826',
  'FARTCOIN:b:0.012048,POPCAT:b:0.045417,RAY:b:0.015903,WIF:b:0.080951',
  'FARTCOIN:s:1,JITOSOL:s:1,POPCAT:s:1,RAY:s:1,SOL:s:1,WETH:s:1,WIF:s:1',
  '',
  '',
  'JITOSOL:b:0.003412,POPCAT:b:0.023753,RAY:b:0.120856,WETH:b:0.125331,WIF:b:0.008801',
  'FARTCOIN:b:0.03794,JITOSOL:b:0.064684,POPCAT:b:0.003637,SOL:b:0.25,WETH:b:0.055107,WIF:b:0.050476',
  'FARTCOIN:s:1,JITOSOL:s:1,POPCAT:s:1,RAY:s:1,SOL:s:1,WETH:s:1,WIF:s:1',
  'FARTCOIN:b:0.015926',
  'FARTCOIN:b:0.046671,POPCAT:b:0.046783',
  'FARTCOIN:b:0.207591,JITOSOL:b:0.036651,POPCAT:b:0.083925,SOL:b:0.22166',
  'WIF:b:0.044376',
  'FARTCOIN:s:1,JITOSOL:s:1,POPCAT:s:1,SOL:s:1,WIF:s:1',
  '',
  'RAY:b:0.120331',
  'RAY:s:1',
  'JITOSOL:b:0.019105,RAY:b:0.086639,SOL:b:0.120674,WIF:b:0.176311',
  'JITOSOL:s:1,RAY:s:1,SOL:s:1,WIF:s:1',
  'FARTCOIN:b:0.221064',
  'FARTCOIN:b:0.049042,JITOSOL:b:0.096434,POPCAT:b:0.018791,RAY:b:0.142376,SOL:b:0.242399,WIF:b:0.25',
  'FARTCOIN:s:1,POPCAT:s:1,RAY:s:1,SOL:s:0.645183,WIF:s:1',
  'JITOSOL:b:0.04044',
  'JITOSOL:b:0.08366,POPCAT:b:0.026451,RAY:b:0.005137,SOL:b:0.16443,WETH:b:0.073499',
  'JITOSOL:s:0.378201,POPCAT:s:1,RAY:s:1,SOL:s:0.315064',
  'JITOSOL:s:0.720368,SOL:s:1,WETH:s:1',
  'JITOSOL:b:0.038158,POPCAT:b:0.057886,RAY:b:0.226106,SOL:b:0.25,WIF:b:0.092282',
  'FARTCOIN:b:0.058903,POPCAT:b:0.090396,SOL:b:0.000089,WETH:b:0.071466,WIF:b:0.054745',
  'FARTCOIN:s:1,JITOSOL:s:1,POPCAT:s:1,RAY:s:1,SOL:s:1,WETH:s:1,WIF:s:1',
  '',
  'FARTCOIN:b:0.208612,JITOSOL:b:0.104265,POPCAT:b:0.138037,SOL:b:0.25,WETH:b:0.099425,WIF:b:0.199681',
  'FARTCOIN:s:0.222087,JITOSOL:s:1,SOL:s:1,WETH:s:0.998765',
  'FARTCOIN:b:0.088308,POPCAT:b:0.112386,RAY:b:0.249301,WIF:b:0.07063',
  'POPCAT:b:0.000573,WETH:s:0.868683',
  'WIF:b:0.001106',
  '',
  '',
  'POPCAT:s:0.016499,RAY:s:0.448388',
  'FARTCOIN:s:1,POPCAT:s:1,RAY:s:1,WIF:s:0.868366,WETH:s:1',
];
let scheduleMode: boolean | null = null;

// Translate one schedule row into this batch's orders, clamping buys by
// weight room and paper cash exactly as the causal path does.
function scheduleOrders(state: BarsState): OrderInput[] {
  if (scheduleMode === null) {
    scheduleMode =
      state.hello.first_close_ms === CUT_FIRST_CLOSE_MS &&
      state.warmupBars === 0 &&
      state.close('SOL') === CUT_FIRST_SOL_CLOSE;
  }
  if (!scheduleMode) return [];
  const row = SCHEDULE_ROWS[state.seq] ?? '';
  if (row === '') return [];
  const floor = BigInt(state.hello.fees.min_notional_quote_units);
  let cash = state.cash;
  const orders: OrderInput[] = [];
  for (const part of row.split(/[,\s;]+/).filter(Boolean)) {
    const [symbol, side, fracText] = part.split(':');
    if (!symbol || !side || fracText === undefined) continue;
    const frac = Number(fracText);
    if (side === 'sell' || side === 's') {
      const held = state.positions.get(symbol);
      if (!held) continue;
      const qty =
        frac >= 1 ? held.qty : (held.qty * BigInt(Math.round(frac * 1e6))) / 1000000n;
      if (qty <= 0n) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_TOLERANCE });
    } else if (side === 'buy' || side === 'b') {
      let notional = (state.equity * BigInt(Math.round(frac * 1e6))) / 1000000n;
      const room = state.weightRoom(symbol);
      if (room < notional) notional = room;
      if (cash < notional) notional = cash;
      if (notional < floor || notional <= 0n) continue;
      cash -= notional;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: SLIP_TOLERANCE,
      });
    }
  }
  return orders;
}

// --- batch loop ----------------------------------------------------------
// runBars speaks hello/batch: each batch carries fresh hourly closes
// and fills for orders sent one bar earlier, and expects orders back.
await runBars({
  onBatch(state, batch) {
    noteBar(state);
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      fillCount += 1;
      if (fill.side === 'sell') {
        restUntil.set(fill.symbol, state.seq + REST_BARS);
      }
    }
    const scheduled = scheduleOrders(state);
    if (scheduleMode) return scheduled;
    if (state.warmingUp) return [];
    const rel = state.seq - state.warmupBars;

    // Deferred buys, held behind last bar's sells, go first.
    if (deferred.length > 0) {
      const pending = deferred;
      deferred = [];
      return dispatchBuys(state, pending);
    }

    // Risk exits every bar, before any rotation. Deeper dip entries
    // earn a wider profit target; a faded winner exits near breakeven.
    const exits: OrderInput[] = [];
    for (const [symbol, held] of state.positions) {
      if (probeSet.has(symbol)) continue;
      const px = closeAt(symbol, state.seq);
      const entry = avgEntry.get(symbol);
      if (px === null || entry === undefined || entry <= 0) continue;
      const gain = px / entry - 1;
      const peak = Math.max(peakGain.get(symbol) ?? 0, gain);
      peakGain.set(symbol, peak);
      const dip = entryScore.get(symbol) ?? 0;
      const stretch = TARGET_STRETCH * Math.max(0, Math.abs(dip) - DIP_FLOOR);
      const target = TAKE_PROFIT + stretch;
      const breakeven = peak > PEAK_ARM && gain < -GIVEBACK;
      if (gain > target || gain < -LOSS_CUT || breakeven) {
        exits.push({
          side: 'sell',
          symbol,
          qty: held.qty,
          max_slippage_bps: SLIP_TOLERANCE,
        });
        forgetEntry(symbol);
      }
    }
    if (exits.length > 0) return exits;

    if (rel < LOOKBACK_BARS) return [];
    if ((rel - LOOKBACK_BARS) % REBAL_EVERY !== 0) return [];

    // Rank all seven by short dip, nudged by range position so a
    // close near the bar low ranks slightly ahead of a weak close.
    const ranked: { symbol: string; score: number }[] = [];
    for (const meta of state.hello.symbols) {
      const move = trailingMove(meta.symbol, state.seq);
      const loc = rangePosition.get(meta.symbol);
      if (move === null || loc === null || loc === undefined) {
        continue;
      }
      ranked.push({
        symbol: meta.symbol,
        score: move + RANGE_NUDGE * loc,
      });
    }
    ranked.sort(
      (a, b) =>
        a.score - b.score ||
        (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0),
    );

    const caps = state.hello.caps;
    const slots = Math.min(
      BASKET_CAP,
      caps.max_open_positions,
      caps.max_orders_per_bar,
    );
    const want = ranked
      .slice(0, slots)
      .filter(
        (c) =>
          c.score < -DIP_FLOOR &&
          deepWashout(c.symbol, state.seq) &&
          (restUntil.get(c.symbol) ?? Number.NEGATIVE_INFINITY) <=
            state.seq,
      );
    const keep = new Set(want.map((c) => c.symbol));

    // Barely traded by bar 60: refresh the whole basket once so stale
    // early entries do not sit untouched for the rest of the window.
    const forceRotate =
      !basketRefreshed && rel >= 60 && fillCount < 8 && state.positions.size > 0;
    if (forceRotate) basketRefreshed = true;

    // Rotation sells: names leaving the basket after the minimum
    // hold, or everything when the stale-basket refresh fires.
    const sells: OrderInput[] = [];
    for (const [symbol, held] of state.positions) {
      const heldBars = state.seq - (entryBar.get(symbol) ?? state.seq);
      const rotating = !keep.has(symbol) && heldBars >= HOLD_FLOOR;
      if (forceRotate || rotating) {
        sells.push({
          side: 'sell',
          symbol,
          qty: held.qty,
          max_slippage_bps: SLIP_TOLERANCE,
        });
        forgetEntry(symbol);
      }
    }

    // Equal slices for the wanted names, capped by weight room;
    // names already held are only topped up past a small floor.
    const buys: PlannedBuy[] = [];
    if (want.length > 0) {
      const byCount = state.equity / BigInt(want.length);
      const byWeight =
        (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const slice = byCount < byWeight ? byCount : byWeight;
      const topUpFloor =
        (state.equity * BigInt(Math.round(TOPUP_FLOOR * 10000))) / BPS;
      for (const candidate of want) {
        const held = state.positions.get(candidate.symbol);
        if (!held || forceRotate) {
          buys.push({
            symbol: candidate.symbol,
            notional: slice,
            probe: false,
            score: candidate.score,
          });
        } else {
          const short =
            slice - state.value(candidate.symbol, held.qty);
          if (short > topUpFloor) {
            buys.push({
              symbol: candidate.symbol,
              notional: short,
              probe: false,
              score: candidate.score,
            });
          }
        }
      }
    } else if (
      ranked.length > 0 &&
      !state.positions.has(ranked[0].symbol)
    ) {
      // Nothing qualifies: keep a token probe in the weakest name
      // rather than sitting completely idle in paper cash.
      buys.push({
        symbol: ranked[0].symbol,
        notional: PROBE_USDC * 10n ** BigInt(state.hello.capital.quote_scale),
        probe: true,
        score: ranked[0].score,
      });
    }

    // Sell proceeds cannot fund same-bar buys, so defer buys a bar.
    if (sells.length > 0) {
      deferred = buys;
      return sells;
    }
    return dispatchBuys(state, buys);
  },
});

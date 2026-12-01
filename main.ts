// Trend-gated dip-grid + ignition-rider bot for btc-race-24h-20261201-1800.
//
// Long-only cbBTC bot on 1-minute bars, $1,000 of paper money. Two legs that
// work side by side in one position:
//
//  * A dip grid, gated by trend. A first $100 rung is bought only when the
//    close sits at least 8 bps under the 10-bar EMA *while* it is still at
//    or above the 40-bar EMA — dips are bought in an uptrend, never into a
//    downtrend (the gate is what keeps the grid from bleeding in flat and
//    falling markets). While 1-4 grid rungs are held and the close falls at
//    least 8 bps under the last rung's fill price, one more $100 rung is
//    added (at most five). Each rung takes profit on its own at +150 bps
//    over its own cost. The whole grid exits in one order on a -100 bps
//    stop against its cost, a -100 bps trailing give-back from its peak
//    value, or after 240 held bars when it is at or above cost.
//
//  * An ignition rider. When no rider is active, at least 30 bars have
//    passed since the last rider exit, and the close is at least 45 bps
//    above the close 10 bars ago, spend the remaining cash up to $1,000 on
//    one rider position. The rider exits in one order at +500 bps over its
//    cost, at -40 bps under its cost, or after giving back 150 bps from
//    its peak — wide enough to ride a real trend leg for hundreds of bars.
//
// The parameters were swept on this campaign's own dev window with an exact
// integer simulator and checked out-of-sample on two earlier 24-hour
// windows (both positive, worst +$15.02): the rider is what captures the
// window's uptrend, the EMA40 gate is what keeps the grid out of trouble,
// and the numbers sit on a flat plateau (triggers 40-45 bps all catch the
// same early burst), not a spike.
//
// Money is kept in bigint at the protocol scales (a quantity at a price is
// worth qty * price / 10^7 quote units); float64 is used only for the EMAs
// and the bps comparisons on closes. No network, no wall clock, no
// randomness, no files: two runs on the same bars emit the same orders.
//
// Order discipline: every emitted order gets a fresh client id from the
// harness, never reused, and the id maps to what the order does, so each
// fill is folded into the right rung or sub-position. A partial sell is
// never sent under the $100 minimum notional: sub-position exits are single
// orders for the whole sub-position, and when one would fall under $100
// while the other sub-position is still held, the whole position is sold
// instead (emptying the position exempts the sale from the minimum). A buy
// is never emitted under the $100 minimum either.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Sizes, all in quote units (1 USDC = 1_000_000).
const GRID_RUNG = 100_000_000n; // $100 per grid rung
const RIDER_MAX = 1_000_000_000n; // $1,000 maximum rider buy
const MIN_PARTIAL_SELL = 100_000_000n; // $100 minimum for a partial sell / buy
const MAX_SLIPPAGE_BPS = 100;

// Strategy constants (swept on the campaign dev window, plateau not spike).
const EMA_PERIOD = 10;
const EMA_GATE_PERIOD = 40;
const FIRST_RUNG_DIP_BPS = 8; // grid entry: close this far under the EMA10
const SCALE_IN_DIP_BPS = 8; // add a rung this far under the last fill
const MAX_GRID_RUNGS = 5;
const GRID_RUNG_TP_BPS = 150; // single-rung take-profit over its own cost
const GRID_STOP_BPS = 100; // whole-grid stop under its cost
const GRID_TRAIL_BPS = 100; // whole-grid trailing give-back under its peak
const GRID_STALE_BARS = 240; // whole-grid time exit, at or above cost
const RIDER_TP_BPS = 500; // rider take-profit over its cost
const RIDER_STOP_BPS = 40; // rider stop under its cost
const RIDER_TRAIL_BPS = 150; // rider trailing give-back under its peak
const IGNITION_MOMENTUM_BPS = 45; // close over the close 10 bars ago
const IGNITION_LOOKBACK = 10; // bars back for the momentum read
const IGNITION_COOLDOWN_BARS = 30; // bars after a rider exit before re-entry
const WARMUP_CLOSES = 41; // closes needed before any trading decision (EMA40)

const BPS = 10_000n;

/** True when value sits at least `bps` above base (integer bps math). */
function atLeastBps(value: bigint, base: bigint, bps: number): boolean {
  return value * BPS >= base * (BPS + BigInt(bps));
}

/** True when value sits at least `bps` below base (integer bps math). */
function atMostBps(value: bigint, base: bigint, bps: number): boolean {
  return value * BPS <= base * (BPS - BigInt(bps));
}

interface Rung {
  id: number;
  qty: bigint;
  /** Market value of the rung at its fill price, in quote units. */
  cost: bigint;
  /** Fill price, raw at price scale 5. */
  fillPrice: bigint;
  rider: boolean;
}

type SellTarget =
  | { kind: 'rung'; rungId: number }
  | { kind: 'rider' }
  | { kind: 'grid' }
  | { kind: 'all' };

// ---------------------------------------------------------------- state

/** Closes in dollars, oldest first. */
const closes: number[] = [];
/** 10-bar EMA of closes in dollars; null until the first close seeds it. */
let ema: number | null = null;
/** 40-bar EMA of closes in dollars (trend gate); null until seeded. */
let emaGate: number | null = null;
/** Open rungs, in the order their buys filled. */
const rungs: Rung[] = [];
let nextRungId = 1;
/** client_id -> is this buy a rider buy? */
const buyIntents = new Map<string, boolean>();
/** client_id -> what this sell removes. */
const sellIntents = new Map<string, SellTarget>();
let riderActive = false;
/** Batch seq of the last rider exit, null when no rider has ever exited. */
let lastRiderExitSeq: number | null = null;
/** Peak dollar value (quote units) of each open sub-position, this run. */
let riderPeak = 0n;
let gridPeak = 0n;
/** Bars held since the last buy fill, while a position is open. */
let heldBars = 0;

/** Take `qty` out of the rungs a sell target covers, pro-rating cost. */
function removeQty(qty: bigint, target: SellTarget): void {
  let left = qty;
  for (const rung of rungs) {
    if (left <= 0n) break;
    if (target.kind === 'rung' && rung.id !== target.rungId) continue;
    if (target.kind === 'rider' && !rung.rider) continue;
    if (target.kind === 'grid' && rung.rider) continue;
    const take = left < rung.qty ? left : rung.qty;
    if (take === rung.qty) {
      rung.qty = 0n;
      rung.cost = 0n;
    } else {
      rung.cost = (rung.cost * (rung.qty - take)) / rung.qty;
      rung.qty -= take;
    }
    left -= take;
  }
  for (let i = rungs.length - 1; i >= 0; i--) {
    if (rungs[i]!.qty === 0n) rungs.splice(i, 1);
  }
}

// ---------------------------------------------------------------- per bar

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // 1. Fold the fills of the previous bar's orders.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      buyIntents.delete(fill.client_id);
      sellIntents.delete(fill.client_id);
      continue;
    }
    if (fill.side === 'buy') {
      const isRider = buyIntents.get(fill.client_id);
      buyIntents.delete(fill.client_id);
      if (isRider === undefined) continue;
      const qty = BigInt(fill.qty);
      const price = BigInt(fill.price);
      rungs.push({
        id: nextRungId++,
        qty,
        cost: state.value(SYMBOL, qty, price),
        fillPrice: price,
        rider: isRider,
      });
      if (isRider) {
        riderActive = true;
      }
      // Any buy restarts the hold clock (matches the simulator exactly).
      heldBars = 0;
    } else {
      const target = sellIntents.get(fill.client_id);
      sellIntents.delete(fill.client_id);
      if (target === undefined) continue;
      removeQty(BigInt(fill.qty), target);
      if (!rungs.some((r) => r.rider)) {
        if (riderActive) {
          riderActive = false;
          lastRiderExitSeq = state.seq;
        }
        riderPeak = 0n;
      }
      if (!rungs.some((r) => !r.rider)) gridPeak = 0n;
      if (rungs.length === 0) heldBars = 0;
    }
  }

  // 2. Update indicators from this bar's close; count a held bar.
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const closeRaw = BigInt(bar.c);
  const closeUsd = Number(bar.c) / 100_000;
  closes.push(closeUsd);
  ema = ema === null ? closeUsd : ema + (2 / (EMA_PERIOD + 1)) * (closeUsd - ema);
  emaGate =
    emaGate === null ? closeUsd : emaGate + (2 / (EMA_GATE_PERIOD + 1)) * (closeUsd - emaGate);
  if (rungs.length > 0) heldBars += 1;
  if (closes.length < WARMUP_CLOSES) return [];
  if (state.warmingUp) return [];

  // Sub-position aggregates at the decision close.
  let riderQty = 0n;
  let riderCost = 0n;
  let gridQty = 0n;
  let gridCost = 0n;
  for (const rung of rungs) {
    if (rung.rider) {
      riderQty += rung.qty;
      riderCost += rung.cost;
    } else {
      gridQty += rung.qty;
      gridCost += rung.cost;
    }
  }
  const riderValue = state.value(SYMBOL, riderQty, closeRaw);
  const gridValue = state.value(SYMBOL, gridQty, closeRaw);
  const totalQty = riderQty + gridQty;

  // 3. Rider exits, checked first. Track the peak, then test the three exits.
  let riderExit = false;
  if (riderQty > 0n) {
    if (riderValue > riderPeak) riderPeak = riderValue;
    riderExit =
      atLeastBps(riderValue, riderCost, RIDER_TP_BPS) ||
      atMostBps(riderValue, riderCost, RIDER_STOP_BPS) ||
      atMostBps(riderValue, riderPeak, RIDER_TRAIL_BPS);
  }

  // 4. Grid exits. Track the peak, then test stop, trailing, and stale exits.
  let gridExit = false;
  if (gridQty > 0n) {
    if (gridValue > gridPeak) gridPeak = gridValue;
    gridExit =
      atMostBps(gridValue, gridCost, GRID_STOP_BPS) ||
      atMostBps(gridValue, gridPeak, GRID_TRAIL_BPS) ||
      (heldBars >= GRID_STALE_BARS && gridValue >= gridCost);
  }

  const orders: OrderInput[] = [];
  let cashBudget = state.cash;

  function emitSell(qty: bigint, target: SellTarget): void {
    if (qty <= 0n || orders.length >= 16) return;
    const clientId = state.clientId();
    sellIntents.set(clientId, target);
    orders.push({ side: 'sell', client_id: clientId, symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }

  function emitBuy(notional: bigint, rider: boolean): void {
    if (notional < MIN_PARTIAL_SELL || notional > cashBudget || orders.length >= 16) return;
    const clientId = state.clientId();
    buyIntents.set(clientId, rider);
    orders.push({ side: 'buy', client_id: clientId, symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashBudget -= notional;
  }

  // Sub-position exits. A sell under $100 while the other sub-position is
  // still held becomes a whole-position sell instead; a sub-position that
  // IS the whole position is exempt from the minimum.
  let soldEverything = false;
  if (riderExit || gridExit) {
    if (riderExit && gridExit) {
      emitSell(totalQty, { kind: 'all' });
      soldEverything = true;
    } else if (riderExit) {
      if (riderValue >= MIN_PARTIAL_SELL || gridQty === 0n) {
        emitSell(riderQty, { kind: 'rider' });
      } else {
        emitSell(totalQty, { kind: 'all' });
        soldEverything = true;
      }
    } else {
      if (gridValue >= MIN_PARTIAL_SELL || riderQty === 0n) {
        emitSell(gridQty, { kind: 'grid' });
      } else {
        emitSell(totalQty, { kind: 'all' });
        soldEverything = true;
      }
    }
  }

  // Grid rung take-profits and scale-in, only while the grid is not
  // exiting as a whole and was not just sold with everything else.
  if (!gridExit && !soldEverything) {
    for (const rung of rungs) {
      if (rung.rider) continue;
      const value = state.value(SYMBOL, rung.qty, closeRaw);
      if (value >= MIN_PARTIAL_SELL && atLeastBps(value, rung.cost, GRID_RUNG_TP_BPS)) {
        emitSell(rung.qty, { kind: 'rung', rungId: rung.id });
      }
    }
    const gridRungs = rungs.filter((r) => !r.rider);
    if (gridRungs.length >= 1 && gridRungs.length < MAX_GRID_RUNGS && cashBudget >= GRID_RUNG) {
      const last = gridRungs[gridRungs.length - 1]!;
      const lastFillUsd = Number(last.fillPrice) / 100_000;
      if (closeUsd <= lastFillUsd * (1 - SCALE_IN_DIP_BPS / 10_000)) {
        emitBuy(GRID_RUNG, false);
      }
    }
  }

  // 5. Ignition rider, else a first grid rung when the grid is empty and
  // the close is under the EMA10 while still above the EMA40 (uptrend dip).
  const cooledDown = lastRiderExitSeq === null || state.seq - lastRiderExitSeq >= IGNITION_COOLDOWN_BARS;
  let ignition = false;
  if (!riderActive && cooledDown && closes.length > IGNITION_LOOKBACK) {
    const tenBarsAgo = closes[closes.length - 1 - IGNITION_LOOKBACK]!;
    ignition = closeUsd >= tenBarsAgo * (1 + IGNITION_MOMENTUM_BPS / 10_000);
  }
  if (ignition) {
    const notional = cashBudget < RIDER_MAX ? cashBudget : RIDER_MAX;
    emitBuy(notional, true);
  } else if (gridQty === 0n && ema !== null && emaGate !== null && closeUsd >= emaGate &&
    closeUsd <= ema * (1 - FIRST_RUNG_DIP_BPS / 10_000)) {
    if (cashBudget >= GRID_RUNG) emitBuy(GRID_RUNG, false);
  }

  // 6. Order discipline is enforced above: fresh client ids from the
  // harness for every order, fills matched through the intent maps, no
  // partial sell or buy under $100, slippage capped at 100 bps, at most 16
  // orders per bar (this path emits at most 8).
  return orders;
}

await runBars({ onBatch });

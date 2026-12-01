// Trend-gated dip-grid + ignition-rider BTC bot for btc-race-24h-20261201-1800.
// Long-only CBBTC/USDC on 1-minute bars, $1,000 paper money. Written fresh
// from the prose specification: no network, no wall clock, no randomness, no
// files. Money math in bigint at the protocol scales (qty 8, price 5,
// quote 6); float64 only for indicator and threshold comparisons.
// Deterministic: the same bars always produce the same orders.
//
// Strategy, in brief: a mean-reversion dip grid (buy $100 rungs 8 bps under
// EMA10, never into a downtrend, scale in every further 8 bps, up to 5 rungs,
// each rung taking profit at +150 bps, whole-grid stop/trailing/stale exits)
// plus a momentum ignition rider (buy up to $1,000 on +45 bps over the close
// 10 bars ago, exits at +500 bps / -40 bps / -150 bps trailing).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const WARMUP_CLOSES = 41; // no orders before 41 closes have been received
const RUNG_NOTIONAL = 100_000_000n; // $100 in quote units (scale 6)
const RIDER_MAX_NOTIONAL = 1_000_000_000n; // $1,000 in quote units
const MAX_SLIPPAGE_BPS = 100;
const MAX_GRID_RUNGS = 5;
const STALE_BARS = 240;
const RIDER_COOLDOWN_BARS = 30;
const PRICE_SCALE = 100000; // 10^5: price units per USDC

/** value * (10000 + bps) / 10000, truncated. */
function upBy(value: bigint, bps: number): bigint {
  return (value * BigInt(10000 + bps)) / 10000n;
}

/** value * (10000 - bps) / 10000, truncated. */
function downBy(value: bigint, bps: number): bigint {
  return (value * BigInt(10000 - bps)) / 10000n;
}

interface Rung {
  id: number;
  qty: bigint;
  cost: bigint; // market value of the rung at its fill price, in quote units
  fillPrice: number; // dollars per CBBTC
}

interface RiderPos {
  qty: bigint;
  cost: bigint;
  fillPrice: number;
}

type PendingSell =
  | { type: 'grid' }
  | { type: 'rider' }
  | { type: 'rung'; rungId: number }
  | { type: 'all' };

// --- persistent strategy state (one run = one window) ---
const closes: number[] = []; // closes in dollars, oldest first
let ema10: number | null = null;
let ema40: number | null = null;
let rungs: Rung[] = [];
let rider: RiderPos | null = null;
let gridPeak = 0n; // highest grid value seen so far, in quote units
let riderPeak = 0n; // highest rider value seen so far, in quote units
let holdClock = 0; // bars since the last grid buy fill
let lastRiderExitSeq = -1000000;
let nextOrderId = 1;
let nextRungId = 1;
const pendingBuys = new Map<string, 'grid' | 'rider'>();
const pendingSells = new Map<string, PendingSell>();

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  let gridBuyFilled = false;

  // (1) Apply the batch's fills to state, matched by fresh client id.
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      const kind = pendingBuys.get(fill.client_id);
      if (kind === undefined) continue;
      pendingBuys.delete(fill.client_id);
      if (fill.status !== 'filled') continue;
      const qty = BigInt(fill.qty);
      const price = BigInt(fill.price);
      const cost = state.value(SYMBOL, qty, price);
      const fillPrice = Number(fill.price) / PRICE_SCALE;
      if (kind === 'grid') {
        rungs.push({ id: nextRungId++, qty, cost, fillPrice });
        gridBuyFilled = true;
      } else if (rider === null) {
        rider = { qty, cost, fillPrice };
      } else {
        rider = { qty: rider.qty + qty, cost: rider.cost + cost, fillPrice };
      }
    } else {
      const sell = pendingSells.get(fill.client_id);
      if (sell === undefined) continue;
      pendingSells.delete(fill.client_id);
      if (fill.status !== 'filled') continue;
      if (sell.type === 'grid') {
        rungs = [];
        gridPeak = 0n;
        holdClock = 0;
      } else if (sell.type === 'rider') {
        rider = null;
        riderPeak = 0n;
        lastRiderExitSeq = state.seq;
      } else if (sell.type === 'rung') {
        rungs = rungs.filter((r) => r.id !== sell.rungId);
        if (rungs.length === 0) {
          gridPeak = 0n;
          holdClock = 0;
        }
      } else {
        rungs = [];
        rider = null;
        gridPeak = 0n;
        riderPeak = 0n;
        holdClock = 0;
        lastRiderExitSeq = state.seq;
      }
    }
  }
  if (gridBuyFilled) holdClock = 0;

  // No new bar for CBBTC this minute: nothing new to decide on.
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return orders;

  const closeD = Number(bar.c) / PRICE_SCALE;
  closes.push(closeD);
  if (ema10 === null || ema40 === null) {
    // EMAs are seeded with the first close.
    ema10 = closeD;
    ema40 = closeD;
  } else {
    ema10 += (2 / 11) * (closeD - ema10);
    ema40 += (2 / 41) * (closeD - ema40);
  }
  if (!gridBuyFilled && rungs.length > 0) holdClock += 1;

  // Sub-position values at the latest close; peaks update every batch.
  const gridQty = rungs.reduce((sum, r) => sum + r.qty, 0n);
  const gridCost = rungs.reduce((sum, r) => sum + r.cost, 0n);
  const gridValue = state.value(SYMBOL, gridQty);
  if (rungs.length > 0 && gridValue > gridPeak) gridPeak = gridValue;
  const riderValue = rider === null ? 0n : state.value(SYMBOL, rider.qty);
  if (rider !== null && riderValue > riderPeak) riderPeak = riderValue;

  if (closes.length < WARMUP_CLOSES || state.warmingUp) return orders;

  // --- order emitters; every order gets a fresh client id, never reused ---
  let soldQty = 0n; // qty already sold by this reply, so a whole-position sell never double-sells
  let soldAll = false; // a whole-position sell is already in this reply
  let cashReserved = 0n; // notional already spent by this reply's buys

  const emitSell = (qty: bigint, kind: PendingSell, otherHeld: boolean): void => {
    if (qty <= 0n || soldAll) return;
    if (state.value(SYMBOL, qty) < RUNG_NOTIONAL && otherHeld) {
      // A sell under the $100 minimum while another sub-position is held:
      // sell the whole position instead (minus what this reply already sells).
      const total = gridQty + (rider === null ? 0n : rider.qty) - soldQty;
      if (total <= 0n) return;
      const id = `o${nextOrderId++}`;
      pendingSells.set(id, { type: 'all' });
      orders.push({ side: 'sell', symbol: SYMBOL, qty: total.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      soldQty += total;
      soldAll = true;
      return;
    }
    const id = `o${nextOrderId++}`;
    pendingSells.set(id, kind);
    orders.push({ side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    soldQty += qty;
  };

  const emitBuy = (kind: 'grid' | 'rider', notional: bigint): void => {
    if (notional < RUNG_NOTIONAL) return;
    const id = `o${nextOrderId++}`;
    pendingBuys.set(id, kind);
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    cashReserved += notional;
  };

  // (2) Exits, evaluated before entries, on post-fill state.
  // Whole-position exit triggers, factored into helpers so the exit
  // section reads as one decision per sub-position.
  const gridExitDue = (): boolean => {
    const stopLoss = gridValue <= downBy(gridCost, 100);
    const trailing = gridValue <= downBy(gridPeak, 100);
    const stale = holdClock >= STALE_BARS && gridValue >= gridCost;
    return stopLoss || trailing || stale;
  };
  const riderExitDue = (): boolean => {
    if (rider === null) return false;
    const takeProfit = riderValue >= upBy(rider.cost, 500);
    const stopLoss = riderValue <= downBy(rider.cost, 40);
    const trailing = riderValue <= downBy(riderPeak, 150);
    return takeProfit || stopLoss || trailing;
  };

  let gridExiting = false;
  if (rungs.length > 0) {
    if (gridExitDue()) {
      emitSell(gridQty, { type: 'grid' }, rider !== null);
      gridExiting = true;
    } else {
      for (const rung of rungs) {
        if (closeD >= rung.fillPrice * 1.015) {
          emitSell(rung.qty, { type: 'rung', rungId: rung.id }, rider !== null);
          if (soldAll) break;
        }
      }
    }
  }
  if (rider !== null && !soldAll) {
    if (riderExitDue()) {
      emitSell(rider.qty, { type: 'rider' }, rungs.length > 0);
    }
  }

  // (3) Entries.
  if (!gridExiting && !soldAll) {
    if (rungs.length === 0) {
      // First rung: dip at least 8 bps under EMA10, never into a downtrend.
      if (ema10 !== null && ema40 !== null && closeD <= ema10 * 0.9992 && closeD >= ema40) {
        const room = state.cash - cashReserved;
        emitBuy('grid', room < RUNG_NOTIONAL ? room : RUNG_NOTIONAL);
      }
    } else if (rungs.length < MAX_GRID_RUNGS) {
      // Scale in: a further 8 bps under the last rung's fill price.
      const last = rungs[rungs.length - 1];
      if (closeD <= last.fillPrice * 0.9992) {
        const room = state.cash - cashReserved;
        emitBuy('grid', room < RUNG_NOTIONAL ? room : RUNG_NOTIONAL);
      }
    }
  }
  if (rider === null && !soldAll && closes.length >= 11 && state.seq - lastRiderExitSeq >= RIDER_COOLDOWN_BARS) {
    // Ignition: +45 bps over the close 10 bars ago, after the cooldown.
    const tenBarsAgo = closes[closes.length - 11];
    if (closeD >= tenBarsAgo * 1.0045) {
      const room = state.cash - cashReserved;
      emitBuy('rider', room < RIDER_MAX_NOTIONAL ? room : RIDER_MAX_NOTIONAL);
    }
  }

  return orders;
}

await runBars({ onBatch });

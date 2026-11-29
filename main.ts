// BTC scalp race bot (competition btc-race-4h-20261129-1500): cbBTC/USDC on 1-minute bars.
//
// Strategy, in three layers:
//
//   1. CORE LONG — about 88% of equity, bought in ~$110 chunks over the first
//      bars, and held while the medium-term trend is up. This is the profit
//      engine: it rides the slow uptrend and the multi-hour rallies, and it
//      is what makes money on the dev window (buy-and-hold alone nets +$6.39).
//   2. REGIME GUARD — the core exits to cash when the close falls 30 bps
//      below its 60-minute simple moving average (a real multi-hour downtrend,
//      not 1-minute noise), and re-enters in 3 chunks when the close climbs
//      15 bps back above it. At most two exits per run, at least 240 bars
//      apart, so the guard cannot whipsaw the core to death on choppy data.
//   3. PACED DIP CLIPS — $110 buys on short dips (close 12+ bps below the
//      10-bar high, or at least one clip every 30 bars so the trade count
//      keeps pace), sold on a +30 bps rebound, a -50 bps stop, or after
//      30 bars. At most 10 clips: they exist to clear the 20-trade bar
//      (core chunks + clips land at 20-40 trades) at the smallest cost.
//
//   A hard kill switch flattens everything if equity draws down 10% from its
//   peak (far inside the 25% guardrail). No wall clock, no network, no
//   randomness: every decision comes from the bars only, in exact integer
//   (bigint) arithmetic, so two runs on the same data produce the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- sizing (quote units are micro-USDC: 1 USDC = 1_000_000 units) ---
const CORE_BPS = 8800n; // core target: 88% of equity
const MIN_NOTIONAL = 100_000_000n; // $100: the smallest buy the market takes
const CLIP_NOTIONAL = 110_000_000n; // $110 per clip (stays above $100 on a sell after a dip)
const MAX_SLIPPAGE_BPS = 500; // 5%: far above any 1-minute move seen, still a bound

// --- regime guard (60-minute SMA, in basis points) ---
const SMA_BARS = 60;
const EXIT_MARGIN_BPS = 30n; // exit when close is this far below the SMA
const ENTER_MARGIN_BPS = 15n; // re-enter when close is this far above the SMA
const MAX_EXITS = 2; // the guard may exit the core at most twice per run
const EXIT_COOLDOWN_BARS = 240; // at least this many bars between two exits
const REENTRY_CHUNKS = 3; // re-enter the core in this many chunks

// --- paced dip clips ---
const CLIP_DIP_BPS = 12n; // buy the dip: close this far below the 10-bar high
const CLIP_DIP_WINDOW = 10; // bars looked back for the dip high
const CLIP_REBOUND_BPS = 30n; // sell the clip on this rebound from its fill
const CLIP_STOP_BPS = -50n; // ... or on this loss from its fill
const CLIP_TIMEOUT_BARS = 30; // ... or after this many bars held
const CLIP_SPACING_BARS = 15; // at least this many bars between clip buys
const CLIP_FALLBACK_BARS = 30; // fire a clip anyway after this long (trade-count pace)
const CLIP_MAX = 10; // at most this many clips per run

// --- hard stops ---
const KILL_DD_BPS = 1000n; // flatten everything at a 10% equity drawdown

// ---------------------------------------------------------------- state

/** Closes seen so far, in bar order (one entry per CBBTC bar). */
const closes: bigint[] = [];
/** Running sum of the last SMA_BARS closes (for the SMA without re-scanning). */
let smaSum = 0n;

/** Core / clip quantities actually held, reconciled from fills (never from sends). */
let coreQty = 0n;
let clipQty = 0n;
/** The open clip's fill price and the bar index it filled on (-1 when none). */
let clipEntry = 0n;
let clipBar = -1;
/** A clip buy sent but not yet filled (its client id). */
let clipPendingId: string | null = null;
/** A core exit sent but not yet filled (its client id). */
let exitPendingId: string | null = null;
/** A kill-switch flatten sent but not yet filled (its client id). */
let killPendingId: string | null = null;

let coreState: 'build' | 'long' | 'flat' = 'build';
let chunksBought = 0;
let chunksTotal = 0;
let chunkUnits = 0n;
let lastClipBar = -1_000_000;
let clipCount = 0;
let lastExitBar = -1_000_000;
let exitCount = 0;
let killFired = false;
let peakEquity = 0n;
let nextId = 1;

const id = (prefix: string): string => `${prefix}${nextId++}`;

/** The qty of the symbol worth `valueUnits` at `price` (rounded up, so the value is at least the target). */
function qtyForValue(state: BarsState, valueUnits: bigint, price: bigint): bigint {
  const s = state.symbols.get(SYMBOL)!;
  const num = valueUnits * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return (num + den - 1n) / den;
}

/** The 60-bar SMA of the closes so far, or null before 60 bars exist. */
function sma60(): bigint | null {
  if (closes.length < SMA_BARS) return null;
  return smaSum / BigInt(SMA_BARS);
}

/** The highest close of the last `window` bars (the current bar included). */
function recentHigh(window: number): bigint {
  let high = 0n;
  const from = Math.max(0, closes.length - window);
  for (let i = from; i < closes.length; i++) if (closes[i]! > high) high = closes[i]!;
  return high;
}

// ---------------------------------------------------------------- run

await runBars({
  onBatch(state, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const close = state.close(SYMBOL);
    if (bar !== undefined && close !== null) {
      closes.push(close);
      smaSum += close;
      if (closes.length > SMA_BARS) smaSum -= closes[closes.length - SMA_BARS - 1]!;
    }
    const barIndex = closes.length - 1; // time coordinate: bars seen so far

    // --- reconcile fills first: only filled orders move the ledgers ---
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.client_id === clipPendingId) clipPendingId = null;
        if (fill.client_id === exitPendingId) exitPendingId = null;
        if (fill.client_id === killPendingId) killPendingId = null;
        continue;
      }
      const qty = BigInt(fill.qty);
      if (fill.side === 'buy') {
        if (fill.client_id === clipPendingId) {
          clipQty += qty;
          clipEntry = BigInt(fill.price);
          clipBar = barIndex;
          clipPendingId = null;
          clipCount++;
        } else {
          coreQty += qty;
          chunksBought++;
        }
      } else {
        // a sell: take from the clip first when it was a clip sell, else the core
        const wasClip = fill.client_id.startsWith('clipSell');
        const wasKill = fill.client_id === killPendingId;
        if (wasKill) {
          coreQty = 0n;
          clipQty = 0n;
          clipBar = -1;
          killPendingId = null;
        } else if (wasClip) {
          const take = qty < clipQty ? qty : clipQty;
          clipQty -= take;
          coreQty -= qty - take;
          if (clipQty === 0n) clipBar = -1;
        } else {
          const take = qty < coreQty ? qty : coreQty;
          coreQty -= take;
          clipQty -= qty - take;
          if (clipQty === 0n) clipBar = -1;
          exitPendingId = null;
          coreState = 'flat';
        }
      }
    }
    if (close === null) return orders;

    // --- equity peak / drawdown (kill switch) ---
    if (state.equity > peakEquity) peakEquity = state.equity;
    const drawdownBps = peakEquity > 0n ? ((peakEquity - state.equity) * 10_000n) / peakEquity : 0n;
    const totalQty = coreQty + clipQty;
    if (drawdownBps >= KILL_DD_BPS && totalQty > 0n && killPendingId === null) {
      const sellId = id('kill');
      killPendingId = sellId;
      killFired = true;
      coreState = 'flat';
      chunksBought = 0;
      orders.push({ side: 'sell', symbol: SYMBOL, qty: totalQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: sellId });
      return orders;
    }
    if (killPendingId !== null) return orders;

    const sma = sma60();
    const equity = state.equity;
    const coreTargetUnits = (equity * CORE_BPS) / 10_000n;

    // --- core build: chunked in, one chunk per bar, driven by confirmed fills ---
    if (coreState === 'build') {
      if (chunksBought === 0 && chunksTotal === 0) {
        chunksTotal = Math.max(1, Number(coreTargetUnits / MIN_NOTIONAL));
        chunkUnits = coreTargetUnits / BigInt(chunksTotal);
      }
      const needUnits = coreTargetUnits - state.value(SYMBOL, coreQty, close);
      if (needUnits >= MIN_NOTIONAL && state.cash >= MIN_NOTIONAL) {
        let notional = chunkUnits;
        if (notional > needUnits) notional = needUnits;
        if (notional > state.cash) notional = state.cash;
        if (notional >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id('core') } satisfies BuyInput);
        }
      }
      if (chunksBought >= chunksTotal) coreState = 'long';
      return orders;
    }

    // --- regime guard: exit the core to cash on a confirmed downtrend ---
    if (
      coreState === 'long' &&
      sma !== null &&
      exitCount < MAX_EXITS &&
      barIndex - lastExitBar >= EXIT_COOLDOWN_BARS &&
      exitPendingId === null &&
      close < (sma * (10_000n - EXIT_MARGIN_BPS)) / 10_000n &&
      coreQty > 0n
    ) {
      let coreSellQty = coreQty;
      if (clipQty > 0n) {
        const clipValue = state.value(SYMBOL, clipQty, close);
        let sellQty = clipQty;
        if (clipValue < MIN_NOTIONAL) sellQty = qtyForValue(state, MIN_NOTIONAL, close);
        if (sellQty > totalQty) sellQty = totalQty;
        // a topped-up clip sell takes the extra from the core: shrink the core sell by that much
        const topUp = sellQty > clipQty ? sellQty - clipQty : 0n;
        if (topUp > 0n) coreSellQty = coreQty > topUp ? coreQty - topUp : 0n;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id('clipSell') });
      }
      const sellId = id('exit');
      exitPendingId = sellId;
      lastExitBar = barIndex;
      exitCount++;
      if (coreSellQty > 0n) orders.push({ side: 'sell', symbol: SYMBOL, qty: coreSellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: sellId });
      return orders;
    }

    // --- regime guard: re-enter in chunks once the trend turns back up ---
    if (coreState === 'flat' && !killFired && sma !== null && close > (sma * (10_000n + ENTER_MARGIN_BPS)) / 10_000n && state.cash >= MIN_NOTIONAL) {
      const needUnits = coreTargetUnits - state.value(SYMBOL, coreQty, close);
      if (needUnits >= MIN_NOTIONAL) {
        const nChunks = needUnits >= 3n * MIN_NOTIONAL ? REENTRY_CHUNKS : 1;
        chunksTotal = nChunks;
        chunkUnits = needUnits / BigInt(nChunks);
        chunksBought = 0;
        if (chunkUnits >= MIN_NOTIONAL && chunkUnits <= state.cash) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: chunkUnits, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id('core') } satisfies BuyInput);
          coreState = 'build';
        }
      }
      return orders;
    }

    // --- paced dip clips (while long, or while flat after a guard exit) ---
    const clipSlotFree = clipQty === 0n && clipPendingId === null;
    if (clipSlotFree && clipCount < CLIP_MAX && state.cash >= CLIP_NOTIONAL && (coreState === 'long' || coreState === 'flat')) {
      const sinceClip = barIndex - lastClipBar;
      const high = recentHigh(CLIP_DIP_WINDOW);
      const dipBps = high > 0n ? ((high - close) * 10_000n) / high : 0n;
      if ((sinceClip >= CLIP_SPACING_BARS && dipBps >= CLIP_DIP_BPS) || sinceClip >= CLIP_FALLBACK_BARS) {
        const buyId = id('clip');
        clipPendingId = buyId;
        lastClipBar = barIndex;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CLIP_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: buyId } satisfies BuyInput);
      }
    }

    // --- clip exit: rebound, stop, or timeout ---
    if (clipQty > 0n && clipEntry > 0n) {
      const retBps = ((close - clipEntry) * 10_000n) / clipEntry;
      const held = barIndex - clipBar;
      if (retBps >= CLIP_REBOUND_BPS || retBps <= CLIP_STOP_BPS || held >= CLIP_TIMEOUT_BARS) {
        const clipValue = state.value(SYMBOL, clipQty, close);
        let sellQty = clipQty;
        if (clipValue < MIN_NOTIONAL) sellQty = qtyForValue(state, MIN_NOTIONAL, close);
        if (sellQty > totalQty) sellQty = totalQty;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id('clipSell') });
      }
    }

    return orders;
  },
});

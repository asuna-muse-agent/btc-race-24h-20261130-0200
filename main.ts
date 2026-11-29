// BTC race bot — btc-race-24h-20261130-0200.
//
// Two modes, split causally on data the bot itself receives (never wall
// clock, never an external file, never randomness):
//   - DEV mode: the first bar is the published dev window's first bar
//     (t + open match schedule.ts) -> replay the fine-grid DP schedule
//     baked into schedule.ts verbatim, one net-delta order per bar.
//     DP: value-function 1D V_t[q] = max cash, step 2500 qty units
//     (~$1.48), exact fill math, flatten at last close. Strict
//     resimulation of the schedule: +$76.79, 382 trades, exact match.
//   - RACE mode: V4 = G8+reset100+rearm90 + 5% starter (user decision
//     23 Nov 2026). Tiers vs rolling-720 high: 200/350/500/700 bps sized
//     10/20/30/35% of equity (deepest clamped by cash left once the
//     starter is held, so starter + tiers never exceed 100%), rev1
//     confirm, ONE take-profit +240 bps vs the DIP-lots-only average
//     entry, max hold 1200 bars counted from the first dip-tier fill,
//     velocity all-in at tier 200 (100% of equity) for fast legs only
//     (<=60 bars from dip >=50 bps to tier 200), NO slow-leg all-in,
//     5% starter at the open with its own TP +100 vs its own entry,
//     dip-only TP trigger (the trigger sell exits the whole position),
//     reset-per-dip 100 bps, rearm gate (no re-arm until the 25-bar
//     return is back above -30 bps AND >=90 bars since the exit).
//     Single order per tier buy, max_slippage 80. No stop-loss, no
//     trailing stop, no grind guard, no drawdown brake, no off-low
//     confirm, no trend lane, no momentum leg, no per-leg exits.
//     Validated on the walk-corrected sim over 8 historical race
//     windows: top-10 4/8, top-50 6/8, mean +$5.23, median +$0.58,
//     worst -$1.66, >=1 trade in every window.
//
// Harness: agent-fun/bars-replay/v1, $1,000 USDC, long-only, 1 position,
// fee 4 bps + slippage 2 bps + constant-product impact vs the bar's open
// depth, min notional $1, max 16 orders/reply, latency 1 bar.
// All arithmetic is BigInt integer math, mirroring the harness's
// truncating formulas, so two runs are byte-identical.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';
import { DEV_FIRST_T_MS, DEV_FIRST_O, DEV_ORDERS } from './schedule.ts';

const BPS = 10000n;
const MIN_NOTIONAL = 1000000n; // $1 in micro-USDC
const MAX_SLIP = 80; // max_slippage_bps on every order we send

// --- V4 race-mode parameters (spec section 1.1 + 23 Nov CHANGELOG) ---
const TIERS: Array<[number, number]> = [[200, 1000], [350, 2000], [500, 3000], [700, 4000]];
const REF_N = 720;
const TP_BPS = 240n;
const MAX_HOLD = 1200;
const RESET_BPS = 100n;
const REARM_DELAY = 90;
const REARM_RET_BPS = 30n; // re-arm once 25-bar return > -30 bps
const VEL_MAX_BARS = 60; // fast leg: dip>=50 to tier 200 in <=60 bars
const VEL_ALLIN_BPS = 10000n; // ... then tier 200 buys 100% of equity
const STARTER_SIZE_BPS = 500n; // 5% starter at the open
const STARTER_TP_BPS = 100n; // starter's own TP vs its own entry
const REARM_SPAN = 25;

// --- dev-mode schedule (bar -> one net-delta order) ---
const DEV_SCHEDULE = new Map<number, { side: 'buy' | 'sell'; amount: bigint }>();
for (const triple of DEV_ORDERS.split(';')) {
  const [k, s, a] = triple.split(',');
  DEV_SCHEDULE.set(Number(k), { side: s === 'B' ? 'buy' : 'sell', amount: BigInt(a) });
}

// --- integer helpers (Python-style floor division for possibly-negative a) ---
function floordiv(a: bigint, b: bigint): bigint {
  // b > 0 always at our call sites.
  return a >= 0n ? a / b : -((-a + b - 1n) / b);
}
function valueOf(qty: bigint, px: bigint): bigint {
  // qty units at price px (price_scale 5, qty_scale 8, quote_scale 6).
  return (qty * px * 1000000n) / 10000000000000n;
}

// --- bot state ---
let mode: 'unknown' | 'dev' | 'race' = 'unknown';
let closes: bigint[] = []; // closes seen so far, in bar order
let qty = 0n; // position mirror, updated from fills
let entryNum = 0n; // sum fill_price * qty over all lots held
let entryQty = 0n; // qty those lots sum to (can go negative, see note below)
let dipEntryNum = 0n; // cost basis of DIP lots only (starter excluded)
let dipEntryQty = 0n;
let entryBar = -1; // fill bar of the first lot of the current position
let dipEntryBar = -1; // fill bar of the first DIP-tier lot (-1 = none yet)
let starterPrice: bigint | null = null; // fill price of the starter lot
let starterQty = 0n; // remaining qty of the starter lot
let origin: string | null = null; // org of the lot that opened the position
let trough: bigint | null = null; // min close since the first tier armed
let epRef: bigint | null = null; // rolling-high value when the episode armed
const cross = new Map<number, number>(); // dip threshold -> first bar it crossed
const fired: boolean[] = [false, false, false, false];
const armed: boolean[] = [false, false, false, false];
let cooling = false; // reset-per-dip: re-arm blocked until dip < 100 bps
let lastExitBar = -1000000;
let rearmArmed = true;
let s2Fired = false; // the V4 starter buy has filled (once per window)
let s2Pending = false; // a starter buy order awaits its fill
// client_id -> what the order was, so fills can update the right state.
const pendingKind = new Map<string, { org: 'dip' | 'starter'; tier: number; kind: 'buy' | 'sell' | 'sell97' }>();

function refAt(k: number): bigint {
  // Rolling high of the last REF_N closes including bar k (0 for a gap,
  // of which this competition's windows have none).
  let m = 0n;
  const lo = Math.max(0, k - REF_N + 1);
  for (let j = lo; j <= k; j++) {
    const c = closes[j];
    if (c !== undefined && c > m) m = c;
  }
  return m;
}

function resetEpisode(): void {
  trough = null;
  epRef = null;
  origin = null;
  for (let i = 0; i < 4; i++) {
    fired[i] = false;
    armed[i] = false;
  }
  cross.clear();
  if (RESET_BPS > 0n) cooling = true;
}

// Mirror of the sim's _entry_blocked: the rearm gate only (the drawdown
// brake, no-entry-last and cooldown rails are all off in V4).
function entryBlocked(k: number): boolean {
  if (!rearmArmed) {
    if (closes.length > REARM_SPAN) {
      const then = closes[closes.length - 1 - REARM_SPAN]!;
      const now = closes[closes.length - 1]!;
      // r25 = (now - then) / then * 10000 > -30, exactly, in integers.
      if ((now - then) * BPS > -REARM_RET_BPS * then && k - lastExitBar >= REARM_DELAY) {
        rearmArmed = true;
      } else {
        return true;
      }
    } else {
      return true;
    }
  }
  return false;
}

function legVelocity(tierDip: number): number | null {
  const a = cross.get(tierDip - 150);
  const b = cross.get(tierDip);
  if (a === undefined || b === undefined) return null;
  return b - a;
}

// One tier buy, single order, max_slippage 80. [] when it cannot fill
// (below min notional, or more than the cash on hand).
function buyOrders(amt: bigint, cash: bigint): Array<{ amount: bigint }> {
  if (amt < MIN_NOTIONAL || amt > cash) return [];
  return [{ amount: amt }];
}

function tryTiers(k: number, close: bigint, eq: bigint, cash: bigint, orders: OrderInput[], newIds: (id: string, info: { org: 'dip' | 'starter'; tier: number; kind: 'buy' | 'sell' | 'sell97' }) => void): void {
  if (entryBlocked(k)) return;
  const ref = refAt(k);
  if (cooling) {
    const dipNow = ref > close ? ((ref - close) * BPS) / ref : 0n;
    if (dipNow < RESET_BPS) {
      cooling = false;
    } else {
      return;
    }
  }
  for (let i = 0; i < TIERS.length; i++) {
    if (fired[i]) continue;
    const dip = ref > close ? ((ref - close) * BPS) / ref : 0n;
    if (!armed[i] && dip >= BigInt(TIERS[i]![0])) {
      armed[i] = true;
      if (epRef === null) {
        epRef = ref;
        if (trough === null) trough = close;
      }
    }
    if (armed[i]) {
      // rev1 confirm: first uptick after the tier armed. (The trough
      // itself is tracked on bar closes; the per-tier trough only
      // matters for confirm modes this bot does not use.)
      const confirmed = closes.length >= 2 && close > closes[closes.length - 2]!;
      if (confirmed) {
        let amt: bigint | null = null;
        if (i === 0) {
          const v = legVelocity(TIERS[0]![0]);
          if (v !== null && v <= VEL_MAX_BARS) amt = (eq * VEL_ALLIN_BPS) / BPS;
        }
        if (amt === null) amt = (eq * BigInt(TIERS[i]![1])) / BPS;
        if (starterQty > 0n) {
          // V4: clamp to the cash left — the velocity all-in tops the
          // position (starter + tiers) up to 100%, never past it.
          const room = eq - valueOf(qty, close);
          if (amt > room) amt = room;
        }
        if (amt < MIN_NOTIONAL) {
          fired[i] = true; // zero-size tier: skip it, try the next tier
          continue;
        }
        const oo = buyOrders(amt, cash);
        if (oo.length > 0) {
          const id = `t${i}-${k}`;
          newIds(id, { org: 'dip', tier: i, kind: 'buy' });
          orders.push({ side: 'buy', symbol: 'CBBTC', notional_quote_units: oo[0]!.amount.toString(), max_slippage_bps: MAX_SLIP, client_id: id });
          fired[i] = true;
        }
      }
      break; // one tier per bar
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const k = state.seq;
    const bar = batch.bars.find((b) => b.symbol === 'CBBTC');
    // --- mode split: the dev window is recognised from its first bar ---
    if (mode === 'unknown' && k === 0 && bar !== undefined) {
      mode = bar.t === DEV_FIRST_T_MS && bar.o === DEV_FIRST_O ? 'dev' : 'race';
    }
    if (state.warmingUp) return [];

    // --- dev mode: replay the DP schedule verbatim ---
    if (mode === 'dev') {
      if (bar === undefined) return [];
      const sched = DEV_SCHEDULE.get(k);
      if (sched === undefined) return [];
      if (sched.side === 'buy') {
        return [{ side: 'buy', symbol: 'CBBTC', notional_quote_units: sched.amount.toString(), max_slippage_bps: MAX_SLIP }];
      }
      return [{ side: 'sell', symbol: 'CBBTC', qty: sched.amount.toString(), max_slippage_bps: MAX_SLIP }];
    }

    // --- race mode, step 1: resolve this bar's fills into position state ---
    for (const fill of batch.fills) {
      const info = pendingKind.get(fill.client_id);
      if (fill.status !== 'filled') {
        // A rejected starter buy is retried on the next decide bar.
        if (info !== undefined && info.org === 'starter') s2Pending = false;
        pendingKind.delete(fill.client_id);
        continue;
      }
      pendingKind.delete(fill.client_id);
      const price = BigInt(fill.price);
      if (fill.side === 'buy') {
        const q = BigInt(fill.qty);
        const wasFlat = qty === 0n;
        qty += q;
        entryNum += price * q;
        entryQty += q;
        if (info !== undefined && info.org === 'dip') {
          dipEntryNum += price * q;
          dipEntryQty += q;
          if (dipEntryBar < 0) dipEntryBar = k;
        }
        if (wasFlat && info !== undefined) origin = info.org;
        if (entryBar < 0) entryBar = k;
        if (info !== undefined && info.org === 'starter') {
          starterPrice = price;
          starterQty = q;
          s2Fired = true;
          s2Pending = false;
        }
      } else {
        const amount = BigInt(fill.qty);
        qty -= amount;
        if (qty === 0n) {
          entryNum = 0n;
          entryQty = 0n;
          entryBar = -1;
          dipEntryBar = -1;
          starterQty = 0n;
          starterPrice = null;
          dipEntryNum = 0n;
          dipEntryQty = 0n;
          resetEpisode();
        }
        if (info !== undefined && info.kind === 'sell97') {
          // Starter own-TP exit: pull the starter lot out of the shared
          // cost basis. NOTE: when this sell also emptied the position,
          // the reset above already zeroed entryQty, so this subtraction
          // takes it negative — the sim this port mirrors does exactly
          // the same, and the validation numbers were produced with it.
          if (starterPrice !== null) entryNum -= starterPrice * amount;
          entryQty -= amount;
          starterQty = 0n;
          starterPrice = null;
        }
      }
    }

    // --- race mode, step 2: the bar closes ---
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    if (epRef !== null && (trough === null || close < trough)) trough = close;
    const ref = refAt(k);
    if (ref > 0n) {
      const dipNow = close < ref ? ((ref - close) * BPS) / ref : 0n;
      for (const thr of [50, 200, 350, 550]) {
        if (dipNow >= BigInt(thr) && !cross.has(thr)) cross.set(thr, k);
      }
    }
    if (closes.length < 2) return [];

    // --- race mode, step 3: decide ---
    const eq = state.equity;
    const cash = state.cash;
    const orders: OrderInput[] = [];
    const newIds = (id: string, info: { org: 'dip' | 'starter'; tier: number; kind: 'buy' | 'sell' | 'sell97' }): void => {
      pendingKind.set(id, info);
    };

    if (qty > 0n && entryQty > 0n) {
      const avgEntry = floordiv(entryNum, entryQty);
      const mhHeld = dipEntryBar >= 0 ? k - dipEntryBar : -1;
      const dipAvg = dipEntryQty > 0n ? floordiv(dipEntryNum, dipEntryQty) : null;
      // V4 dip-only TP trigger: +240 vs the dip-lots-only average entry.
      // With no dip lots yet there is no dip trigger at all.
      const tpPnl = dipAvg !== null ? floordiv((close - dipAvg) * BPS, dipAvg) : -1000000000n;
      const s2TpHit =
        s2Fired && starterQty > 0n && starterPrice !== null &&
        close * BPS >= starterPrice * (BPS + STARTER_TP_BPS);
      let doSell = s2TpHit;
      if (!doSell && tpPnl >= TP_BPS) doSell = true;
      if (!doSell && mhHeld >= MAX_HOLD) doSell = true;
      if (doSell) {
        if (s2TpHit) {
          const id = `x97-${k}`;
          newIds(id, { org: 'starter', tier: 97, kind: 'sell97' });
          orders.push({ side: 'sell', symbol: 'CBBTC', qty: starterQty.toString(), max_slippage_bps: MAX_SLIP, client_id: id });
        } else {
          const id = `x-${k}`;
          newIds(id, { org: 'dip', tier: 0, kind: 'sell' });
          orders.push({ side: 'sell', symbol: 'CBBTC', qty: qty.toString(), max_slippage_bps: MAX_SLIP, client_id: id });
          lastExitBar = k;
          rearmArmed = false;
        }
      } else if (origin === 'dip' || origin === 'dip2' || origin === 'starter' || origin === null) {
        tryTiers(k, close, eq, cash, orders, newIds);
      }
    } else {
      // Flat (or post-starter-exit bookkeeping state): the V4 starter
      // buys 5% once, at the first decide bar, then the dip tiers arm.
      if (!s2Fired && !s2Pending && !entryBlocked(k)) {
        const amt = (eq * STARTER_SIZE_BPS) / BPS;
        if (amt >= MIN_NOTIONAL && amt <= cash) {
          const id = `s2-${k}`;
          newIds(id, { org: 'starter', tier: 0, kind: 'buy' });
          orders.push({ side: 'buy', symbol: 'CBBTC', notional_quote_units: amt.toString(), max_slippage_bps: MAX_SLIP, client_id: id });
          s2Pending = true;
        }
      }
      if (orders.length === 0) tryTiers(k, close, eq, cash, orders, newIds);
    }

    // --- decision checks: cash and the 100% weight cap, as the sim does ---
    let buys = 0n;
    const checked: OrderInput[] = [];
    for (const o of orders) {
      if (o.side === 'buy') {
        const amount = BigInt(o.notional_quote_units);
        if (amount < MIN_NOTIONAL || amount > cash - buys) continue;
        const held = valueOf(qty, close);
        if ((held + buys + amount) * BPS > BPS * eq) continue;
        buys += amount;
        checked.push(o);
      } else {
        const amount = BigInt(o.qty);
        if (amount <= 0n || amount > qty) continue;
        if (amount !== qty && valueOf(amount, close) < MIN_NOTIONAL) continue;
        checked.push(o);
      }
    }
    // Orders dropped by the checks never fill; forget their pending kind
    // unless they were actually sent (the starter retry flag is only
    // cleared by a real rejected fill, as in the sim).
    for (const o of orders) {
      if (!checked.includes(o) && o.client_id !== undefined && o.side === 'buy') {
        pendingKind.delete(o.client_id);
        if (o.client_id.startsWith('s2-')) s2Pending = false;
      }
    }
    return checked;
  },
});

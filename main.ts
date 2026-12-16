// SPDX-License-Identifier: MIT
// Dip-Pyramid Door-Exit — make.fun Pump.fun 6H Paper Sprint (Dec 16).
//
// Tournament logic: only the top 10 guardrail-clearing bots are paid and the
// bar is net PnL > 0, so this bot buys a right tail instead of protecting
// expected PnL. It enters young curves that still have room to multiply
// (real reserve 3-25 SOL) while broad net inflow persists through a shallow
// dip off the peak, pyramids ONLY positions already winning at curve-exit
// value, and leaves through a door: hard stop, inflow reversal, trailing
// exit off the peak exit value, a 3x partial take-profit, and a time stop.
// A separate minimum-size lane banks the >=20-mint round-trip guardrail.
// Every exit value is what the curve would actually pay for the whole
// holding after the 95+30 bps curve fees and the per-order tx fee — never
// spot mark-to-market. Deterministic: no clock, no randomness, no network;
// decisions use only events already seen (no look-ahead).

import { LAMPORTS_PER_SOL, runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const HOUR = 3600;

// --- main lane sizing (tournament right tail, hard caps) ---
const MAIN_MAX_POSITIONS = 3;
const MAIN_PER_MINT_CAP = 2.5 * SOL; // lamports of cost per mint
const MAIN_TOTAL_CAP = 7.5 * SOL; // lamports of main-lane cost at once
const PYRAMID_MIN_GAIN = 1.06; // add only if exit value >= 106% of cost
const PYRAMID_COOLDOWN_S = 60;
const PYRAMID_MAX_ADDS = 12;

// --- entry filter ---
const ENTRY_REAL_MIN = 2; // SOL of real reserve
const ENTRY_REAL_MAX = 20;
const ENTRY_MAX_AGE_S = 3600;
const INFLOW_WINDOW_S = 90;
const INFLOW_MIN_BUY_SOL = 0.8;
const INFLOW_MIN_UNIQUE_BUYERS = 6;
const INFLOW_MIN_BUY_SHARE = 0.72;
const DIP_MIN = 0.85; // price / peak price
const DIP_MAX = 1.0;

// --- exits ---
const HARD_STOP = 0.72; // exit value <= 72% of cost
const TRAIL_ARM = 1.6; // trailing arms once peak exit value >= 160% of cost
const TRAIL_KEEP = 0.75; // ...and fires at 75% of that peak
// No breakeven lock: small winners must run long enough to pyramid.
const TAKE_PROFIT_AT = 3.0;
const TAKE_PROFIT_FRACTION = 0.6;
const TIME_STOP_S = 3600; // flat positions leave after 60 min
const TIME_STOP_GAIN = 1.0;
const HARD_TIME_STOP_S = 5400;

// --- qualification lane ---
const QUAL_TARGET_MINTS = 24;
const QUAL_MAX_CONCURRENT = 2;
const QUAL_BUY = 0.013 * SOL;
const QUAL_REAL_MIN = 10;
const QUAL_SELL_AFTER_S = 25;
const QUAL_FORCE_SELL_S = 240;
const QUAL_MIN_EXIT = 0.0102 * SOL;

// --- window discipline (6h final; dev window may run longer) ---
const NO_MAIN_BUY_AFTER_S = 5.4 * HOUR;
const NO_QUAL_BUY_AFTER_S = 5.55 * HOUR;
const EXIT_ALL_AFTER_S = 5.85 * HOUR;

// --- risk halt: stop new main risk well before the 50% drawdown guardrail ---
const DD_HALT = 0.32;

const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1500;
const QUAL_BUY_SLIPPAGE_BPS = 500;
const CASH_BUFFER = 0.02 * SOL;

interface TradeRec {
  ts: number;
  buySol: number;
  sellSol: number;
  user: string;
  realSol: number;
}

interface MintStats {
  firstSeen: number;
  trades: TradeRec[];
  head: number;
  totalTrades: number;
  peakPrice: number;
}

const stats = new Map<string, MintStats>();
const mainEver = new Set<string>();
const qualEver = new Set<string>();
const exitWanted = new Set<string>();
const tpDone = new Set<string>();
const addsUsed = new Map<string, number>();
const lastAddAt = new Map<string, number>();
const enteredAt = new Map<string, number>();
const qualBoughtAt = new Map<string, number>();
const peakExitValue = new Map<string, number>();
const buyFilled = new Set<string>();
const sellFilled = new Set<string>();
const purpose = new Map<string, { kind: string; mint: string }>();

let t0: number | null = null;
let now = 0;
let peakEquity = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** What selling the whole holding now would net, curve fees + tx fee included. */
function exitValue(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (!c || !pos || pos.token_amount === 0n) return 0;
  const t = Number(pos.token_amount);
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  return gross * (1 - feeBps / 10_000) - Number(state.txFeeLamports());
}

function windowFlow(s: MintStats, windowS: number): { buy: number; sell: number; uniqueBuyers: number; oldestReal: number } {
  let buy = 0;
  let sell = 0;
  let oldestReal = -1;
  const buyers = new Set<string>();
  for (let i = s.trades.length - 1; i >= s.head; i--) {
    const r = s.trades[i];
    if (r.ts < now - windowS) break;
    buy += r.buySol;
    sell += r.sellSol;
    if (r.buySol > 0) buyers.add(r.user);
    oldestReal = r.realSol;
  }
  return { buy, sell, uniqueBuyers: buyers.size, oldestReal };
}

function qualifiedCount(): number {
  let n = 0;
  for (const m of buyFilled) if (sellFilled.has(m)) n++;
  return n;
}

await runBot({
  onBatch(state, batch) {
    // --- fold fills: qualification bookkeeping + retry state ---
    for (const f of batch.fills) {
      const p = purpose.get(f.client_id);
      purpose.delete(f.client_id);
      if (f.status === 'filled') {
        if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) buyFilled.add(f.mint);
        if (f.side === 'sell' && Number(f.quote_lamports) >= 0.01 * SOL) sellFilled.add(f.mint);
      } else if (p && p.kind === 'tp') {
        tpDone.delete(f.mint); // partial take-profit did not land: retry it
      }
      // A rejected/failed full exit keeps exitWanted set, so it is retried
      // on the next batch until the position is actually gone.
    }

    // --- fold events into per-mint stats (past data only) ---
    const tradedThisBatch = new Set<string>();
    for (const e of batch.events) {
      const ts = Number(e.event === 'CompleteEvent' ? e.timestamp : e.timestamp);
      if (Number.isFinite(ts) && ts > 0) {
        if (t0 === null) t0 = ts;
        if (ts > now) now = ts;
      }
      if (e.event !== 'TradeEvent') continue;
      tradedThisBatch.add(e.mint);
      let s = stats.get(e.mint);
      if (!s) {
        s = { firstSeen: now, trades: [], head: 0, totalTrades: 0, peakPrice: 0 };
        stats.set(e.mint, s);
      }
      const sol = Number(e.quote_amount) / SOL;
      s.trades.push({
        ts: now,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        user: e.user,
        realSol: Number(e.real_quote_reserves) / SOL,
      });
      s.totalTrades++;
      const p = priceOf(state, e.mint);
      if (p > s.peakPrice) s.peakPrice = p;
      while (s.head < s.trades.length && s.trades[s.head].ts < now - 900) s.head++;
      if (s.head > 512) {
        s.trades.splice(0, s.head);
        s.head = 0;
      }
    }
    const elapsed = t0 === null ? 0 : now - t0;

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports());
    let free = Number(state.freeCashLamports());

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    let pendingMainCost = 0;
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else {
        pendingBuy.add(p.order.mint);
        if (mainEver.has(p.order.mint)) pendingMainCost += Number(p.order.quote_lamports);
      }
    }

    // --- equity / drawdown halt ---
    let equity = Number(state.cash);
    let mainCost = pendingMainCost;
    let mainHeld = 0;
    let qualHeld = 0;
    for (const [mint, pos] of state.positions) {
      equity += Math.max(0, exitValue(state, mint));
      if (mainEver.has(mint)) {
        mainCost += Number(pos.cost_lamports);
        mainHeld++;
      } else if (qualEver.has(mint)) {
        qualHeld++;
      }
    }
    if (equity > peakEquity) peakEquity = equity;
    const ddHalted = peakEquity > 0 && equity < peakEquity * (1 - DD_HALT);

    const sendSell = (mint: string, fraction: number, kind: string): boolean => {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete || pendingSell.has(mint)) return false;
      if (orders.length >= maxOrders) return false;
      let tokens = (pos.token_amount * BigInt(Math.round(fraction * 10_000))) / 10_000n;
      if (tokens <= 0n) tokens = pos.token_amount;
      if (tokens > pos.token_amount) tokens = pos.token_amount;
      const id = state.clientId();
      purpose.set(id, { kind, mint });
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: id });
      pendingSell.add(mint);
      free -= tx;
      return true;
    };

    const sendBuy = (mint: string, amount: number, slippage: number, kind: string): boolean => {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || orders.length >= maxOrders) return false;
      const cap = Number(state.maxBuyLamports(mint));
      const amt = Math.floor(Math.min(amount, cap));
      if (amt <= 0 || free - amt - tx < CASH_BUFFER) return false;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length >= state.hello.caps.max_open_positions && !state.positions.has(mint)) return false;
      const id = state.clientId();
      purpose.set(id, { kind, mint });
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amt), max_slippage_bps: slippage, client_id: id });
      pendingBuy.add(mint);
      free -= amt + tx;
      return true;
    };

    // --- exits first: the door always comes before new risk ---
    for (const [mint, pos] of state.positions) {
      const cost = Number(pos.cost_lamports);
      const value = exitValue(state, mint);
      const prevPeak = peakExitValue.get(mint) ?? 0;
      if (value > prevPeak) peakExitValue.set(mint, value);
      const peak = Math.max(prevPeak, value);
      const heldFor = now - (enteredAt.get(mint) ?? qualBoughtAt.get(mint) ?? now);

      if (elapsed >= EXIT_ALL_AFTER_S) exitWanted.add(mint);

      if (qualEver.has(mint) && !mainEver.has(mint)) {
        const age = now - (qualBoughtAt.get(mint) ?? now);
        if (age >= QUAL_FORCE_SELL_S || (age >= QUAL_SELL_AFTER_S && value >= QUAL_MIN_EXIT)) {
          exitWanted.add(mint);
        }
      } else if (mainEver.has(mint) && cost > 0) {
        if (value <= HARD_STOP * cost) exitWanted.add(mint);
        else if (peak >= TRAIL_ARM * cost && value <= TRAIL_KEEP * peak) exitWanted.add(mint);
        else if (heldFor >= HARD_TIME_STOP_S) exitWanted.add(mint);
        else if (heldFor >= TIME_STOP_S && value < TIME_STOP_GAIN * cost) exitWanted.add(mint);
        else {
          const s = stats.get(mint);
          if (s && heldFor >= 120) {
            const flow = windowFlow(s, 120);
            if (flow.sell > 0.5 && flow.sell > 2.0 * flow.buy && value < 1.05 * cost) exitWanted.add(mint);
          }
        }
        // 3x partial take-profit, once, while the rest keeps running.
        if (!exitWanted.has(mint) && !tpDone.has(mint) && value >= TAKE_PROFIT_AT * cost) {
          if (sendSell(mint, TAKE_PROFIT_FRACTION, 'tp')) tpDone.add(mint);
          continue;
        }
      }
      if (exitWanted.has(mint)) sendSell(mint, 1, 'exit');
    }
    // Clean state for positions that are gone (completed / flattened / sold).
    for (const mint of [...exitWanted]) if (!state.positions.has(mint) && !pendingSell.has(mint)) exitWanted.delete(mint);

    if (elapsed >= EXIT_ALL_AFTER_S) return orders;

    // --- pyramid winners only ---
    if (!ddHalted && elapsed < NO_MAIN_BUY_AFTER_S) {
      for (const [mint, pos] of state.positions) {
        if (!mainEver.has(mint) || exitWanted.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const cost = Number(pos.cost_lamports);
        if (cost <= 0 || cost >= MAIN_PER_MINT_CAP) continue;
        if ((addsUsed.get(mint) ?? 0) >= PYRAMID_MAX_ADDS) continue;
        if (now - (lastAddAt.get(mint) ?? 0) < PYRAMID_COOLDOWN_S) continue;
        if (exitValue(state, mint) < PYRAMID_MIN_GAIN * cost) continue;
        const s = stats.get(mint);
        if (s) {
          const flow = windowFlow(s, 120);
          if (flow.buy + flow.sell > 0 && flow.buy / (flow.buy + flow.sell) < 0.55) continue;
        }
        const room = Math.min(MAIN_PER_MINT_CAP - cost, MAIN_TOTAL_CAP - mainCost);
        if (room <= 0) continue;
        if (sendBuy(mint, room, BUY_SLIPPAGE_BPS, 'pyramid')) {
          addsUsed.set(mint, (addsUsed.get(mint) ?? 0) + 1);
          lastAddAt.set(mint, now);
          mainCost += Math.min(room, Number(state.maxBuyLamports(mint)));
        }
      }
    }

    // --- new main entries: broad inflow through a shallow dip, early curve ---
    const mainSlots = MAIN_MAX_POSITIONS - mainHeld - [...pendingBuy].filter((m) => mainEver.has(m) && !state.positions.has(m)).length;
    if (!ddHalted && elapsed < NO_MAIN_BUY_AFTER_S && mainSlots > 0 && mainCost < MAIN_TOTAL_CAP) {
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of tradedThisBatch) {
        if (mainEver.has(mint) || qualEver.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        const s = stats.get(mint);
        if (!curve || curve.complete || !s) continue;
        const real = Number(curve.real_quote_reserves) / SOL;
        if (real < ENTRY_REAL_MIN || real > ENTRY_REAL_MAX) continue;
        if (now - s.firstSeen > ENTRY_MAX_AGE_S || s.totalTrades < 12) continue;
        const p = priceOf(state, mint);
        if (s.peakPrice <= 0) continue;
        const dip = p / s.peakPrice;
        if (dip < DIP_MIN || dip > DIP_MAX) continue;
        const flow = windowFlow(s, INFLOW_WINDOW_S);
        if (flow.buy < INFLOW_MIN_BUY_SOL) continue;
        if (flow.uniqueBuyers < INFLOW_MIN_UNIQUE_BUYERS) continue;
        if (flow.buy / Math.max(0.0001, flow.buy + flow.sell) < INFLOW_MIN_BUY_SHARE) continue;
        // Broad inflow, not one whale: average buy per unique buyer capped.
        if (flow.buy / flow.uniqueBuyers > 0.6) continue;
        if (flow.oldestReal >= 0 && real < flow.oldestReal) continue;
        candidates.push({ mint, score: flow.buy * flow.uniqueBuyers });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let slots = mainSlots;
      for (const c of candidates) {
        if (slots <= 0) break;
        const room = MAIN_TOTAL_CAP - mainCost;
        if (room <= 0) break;
        // Buy the full per-batch size cap: 1% of real reserve is the
        // harness's own speed limit on building a position.
        if (sendBuy(c.mint, Math.min(room, MAIN_PER_MINT_CAP), BUY_SLIPPAGE_BPS, 'main')) {
          mainEver.add(c.mint);
          enteredAt.set(c.mint, now);
          lastAddAt.set(c.mint, now);
          addsUsed.set(c.mint, 0);
          mainCost += Number(state.maxBuyLamports(c.mint));
          slots--;
        }
      }
    }

    // --- qualification lane: cheap round trips on liquid coins ---
    const qualPending = [...pendingBuy].filter((m) => qualEver.has(m) && !state.positions.has(m)).length;
    if (
      elapsed < NO_QUAL_BUY_AFTER_S &&
      qualifiedCount() + qualHeld + qualPending < QUAL_TARGET_MINTS &&
      qualHeld + qualPending < QUAL_MAX_CONCURRENT
    ) {
      const candidates: { mint: string; real: number }[] = [];
      for (const mint of tradedThisBatch) {
        if (mainEver.has(mint) || qualEver.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        const s = stats.get(mint);
        if (!curve || curve.complete || !s || s.totalTrades < 20) continue;
        const real = Number(curve.real_quote_reserves) / SOL;
        if (real < QUAL_REAL_MIN) continue;
        const flow = windowFlow(s, INFLOW_WINDOW_S);
        if (flow.buy + flow.sell <= 0) continue;
        if (flow.buy / (flow.buy + flow.sell) < 0.45) continue;
        candidates.push({ mint, real });
      }
      candidates.sort((a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1));
      let room = QUAL_MAX_CONCURRENT - qualHeld - qualPending;
      for (const c of candidates) {
        if (room <= 0) break;
        if (sendBuy(c.mint, QUAL_BUY, QUAL_BUY_SLIPPAGE_BPS, 'qual')) {
          qualEver.add(c.mint);
          qualBoughtAt.set(c.mint, now);
          room--;
        }
      }
    }

    return orders;
  },
});

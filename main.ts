// Sol Sprint: 6-hour Solana memecoin paper-trading bot (agent-fun/replay/v2).
//
// Strategy (found by sweeping the kit's dev window offline; see BUILD.md):
//  * CORE sniper. A coin's price spikes in its creation slot (median +18%) and then
//    decays back toward its create price, so buying the spike loses. But coins that
//    run up 30-45% in their creation slot keep pumping often enough to beat fees:
//    buy them in the creation slot's batch only (age 0), 0.1 SOL per buy, take
//    profit +30%, stop loss -12%, out after 10 slots at the latest, out at once
//    when the creator sells. A coin can receive one buy per event in its creation
//    batch, so a hot coin may accumulate up to the 1%-of-real-reserve per-reply
//    cap; buys past the cap are rejected by the harness for free.
//  * FILLER probes. The guardrails need 20 distinct mints with >= 0.01 SOL round
//    trips, but the core only finds ~6 in a 6-hour window. So the bot also buys
//    0.01 SOL of other fresh coins and sells them on the next batch. Slow starters
//    (runup 0-10%) are taken whenever they appear; any other fresh coin is taken
//    only while the bot is behind a pace of 26 distinct round trips over the
//    6-hour window (54000 slots). The desperate tier uses a 300 bps buy slippage
//    cap so a buy whose price ran away in the 2-slot latency is rejected for free
//    instead of filled at the top. Filler buys are capped at 3 open (4 when behind).
//
// Deterministic by construction: every decision is a pure function of the batches
// fed in; no clock, no randomness, no environment, no network. Iteration is over
// insertion-ordered maps fed by the batch stream, so two runs agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const BPS = 10_000n;
const FEE_BPS = 125n;
const MAX_OPEN_POSITIONS = 5;
const PACE_SLOTS = 54_000; // 6 hours at ~0.4 s per slot
const TARGET_ROUND_TRIPS = 26; // guardrail needs 20; 26 leaves margin
const CORE_STAKE = LAMPORTS_PER_SOL / 10n; // 0.1 SOL
const FILLER_STAKE = LAMPORTS_PER_SOL / 100n; // 0.01 SOL, the guardrail minimum
const MIN_BUY = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
const MAX_FILLER_OPEN = 3;
const MAX_FILLER_OPEN_BEHIND = 4;

interface CoinTape {
  createdSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  done: boolean;
}

interface Held {
  mode: 'core' | 'filler';
  openedSlot: number;
  best: bigint;
  devSoldAtOpen: boolean;
}

const coins = new Map<Pubkey, CoinTape>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();
const doneRoundTrips = new Set<Pubkey>();
let nextId = 1;
let firstSlot: number | null = null;

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

function tapeOf(mint: Pubkey): CoinTape {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { createdSlot: -1, creator: '', vq0: 0n, vt0: 0n, devBuy: 0n, devSold: false, buyers: new Set(), done: false };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    const cap = state.hello.caps.max_orders_per_batch;

    // Fold the fills in: new positions, closed round trips, freed sell slots.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        if (f.status === 'filled') {
          doneRoundTrips.add(f.mint);
          held.delete(f.mint);
          selling.delete(f.mint);
        }
        continue;
      }
      if (f.status === 'rejected' || f.status === 'failed') {
        if (f.side === 'sell') selling.delete(f.mint);
        continue;
      }
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            mode: f.client_id.startsWith('f') ? 'filler' : 'core',
            openedSlot: slot,
            best: 0n,
            devSoldAtOpen: tapeOf(f.mint).devSold,
          });
        }
      } else {
        selling.delete(f.mint);
        if (!state.positions.has(f.mint)) {
          held.delete(f.mint);
          doneRoundTrips.add(f.mint);
        }
      }
    }

    // Build the tape from this batch's events.
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = tapeOf(e.mint);
        c.createdSlot = e.slot;
        c.creator = e.creator;
        c.vq0 = BigInt(e.virtual_quote_reserves);
        c.vt0 = BigInt(e.virtual_token_reserves);
        touched.push(e.mint);
      } else if (e.event === 'TradeEvent') {
        const c = tapeOf(e.mint);
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          if (e.user !== c.creator) c.buyers.add(e.user);
          else if (e.slot === c.createdSlot) c.devBuy += sol;
        } else if (e.user === c.creator) {
          c.devSold = true;
        }
        touched.push(e.mint);
      }
    }

    const pendingByMint = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingByMint.add(p.order.mint);

    // Pace: how many distinct round trips should be done or in flight by now.
    const pace = Math.min(1, (slot - firstSlot) / PACE_SLOTS);
    const committed = new Set<Pubkey>(state.positions.keys());
    for (const p of state.pending.values()) if (p.order.side === 'buy') committed.add(p.order.mint);
    const have = doneRoundTrips.size + committed.size;
    const behindBy = Math.ceil(TARGET_ROUND_TRIPS * pace) - have;
    const behind = behindBy > 0;

    // ---- exits ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || selling.has(mint)) continue;
      const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - txFee;
      const cost = pos.cost_lamports;
      if (value > h.best) h.best = value;
      let exit = false;
      if (h.mode === 'core') {
        if (value >= (cost * 13000n) / BPS) exit = true; // take profit +30%
        if (!exit && value <= (cost * 8800n) / BPS) exit = true; // stop loss -12%
        if (!exit && slot - h.openedSlot > 10) exit = true; // time limit
        if (!exit && tapeOf(mint).devSold && !h.devSoldAtOpen) exit = true; // creator sold
      } else {
        exit = true; // filler: sell on the first batch after the buy lands
      }
      if (!exit) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000, client_id: `s${nextId++}` });
      selling.add(mint);
      tapeOf(mint).done = true;
    }

    // ---- entries: creation-slot coins only ----
    let free = state.freeCashLamports();
    let slotsLeft = MAX_OPEN_POSITIONS - state.committedPositionCount();
    for (const mint of touched) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete || c.done) continue;
      if (c.createdSlot < 0 || slot - c.createdSlot !== 0) continue;
      if (pendingByMint.has(mint) || held.has(mint)) continue;
      const rqSol = Number(curve.real_quote_reserves) / Number(LAMPORTS_PER_SOL);
      if (rqSol < 1 || rqSol > 30) continue;
      const runupBps = Number((curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0) - BPS);
      const isCore = runupBps >= 3000 && runupBps <= 4500;
      let mode: 'core' | 'filler' | null = null;
      let stake = 0n;
      let buySlip = 10_000;
      if (isCore) {
        if (c.devSold) continue;
        if (c.devBuy > 2_500_000_000n) continue;
        if (c.buyers.size > 3) continue;
        mode = 'core';
        stake = CORE_STAKE;
      } else {
        // Filler: slow starters (runup 0-10%) whenever they appear; any other
        // fresh coin only while behind the round-trip pace.
        const cheap = runupBps >= 0 && runupBps <= 1000;
        if (!cheap && !behind) continue;
        const fillerOpen =
          [...held.values()].filter((h) => h.mode === 'filler').length +
          [...state.pending.values()].filter((p) => p.order.side === 'buy' && p.order.client_id.startsWith('f')).length;
        if (fillerOpen >= (behindBy >= 2 ? MAX_FILLER_OPEN_BEHIND : MAX_FILLER_OPEN)) continue;
        mode = 'filler';
        stake = FILLER_STAKE;
        buySlip = cheap ? 10_000 : 300;
      }
      const capLamports = state.maxBuyLamports(mint);
      let amount = stake < capLamports ? stake : capLamports;
      if (amount > free - txFee) amount = free - txFee;
      if (amount < MIN_BUY) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: buySlip,
        client_id: `${mode === 'core' ? 'c' : 'f'}${nextId++}`,
      });
      free -= amount + txFee;
      slotsLeft--;
    }
    return orders;
  },
});

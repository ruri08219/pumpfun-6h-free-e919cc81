// Dip Sniper / Launch Sniper: a deterministic paper-trading bot for the make.fun
// Pump.fun 6h Paper Sprint (pumpfun-replay, pumpfun-forward-6h, ranked by net_pnl).
//
// Two entry modes share one tape tracker and one exit machine:
//   dip    - buy the first pullback after a strong launch (run-up then dip, healthy tape)
//   launch - buy within a few slots of launch when the opening tape is clean
// DEFAULT_PARAMS picks the mode that backtests best on the kit dev window.
//
// Deterministic: slot numbers only, no clock, no randomness, no environment reads,
// insertion-ordered Maps only. Every order carries an explicit client_id.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  mode: 'dip' | 'launch';
  firstBuySol: number;
  addBuySol: number;
  maxAdds: number;
  addTriggerBps: number;
  takeProfitBps: number;
  stopLossBps: number;
  trailArmBps: number;
  trailBps: number;
  maxHoldSlots: number;
  staleSlots: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minRunupBps: number;
  maxRunupBps: number;
  minDipBps: number;
  minBuyers: number;
  maxCreatorBuySol: number;
  maxSellRatioBps: number;
  maxSingleSellShareBps: number;
  minRealSol: number;
  maxRealSol: number;
  maxBigSellSol: number;
  fadeSol: number;
  maxPositions: number;
  slippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  mode: 'dip',
  firstBuySol: 0.01,
  addBuySol: 0.01,
  // Backtest sweep (kit dev window, 24h Nov 2-3): adds never paid for themselves
  // (maxAdds 1: -0.010681 SOL vs maxAdds 0: -0.009982 SOL), so adds are off.
  maxAdds: 0,
  addTriggerBps: 800,
  takeProfitBps: 1200,
  stopLossBps: 700,
  trailArmBps: 900,
  trailBps: 1000,
  maxHoldSlots: 90,
  staleSlots: 60,
  minAgeSlots: 2,
  maxAgeSlots: 40,
  // Backtest sweep: pickier dip entries win. minRunup 1500/minDip 600: -0.032 SOL,
  // 1000/800: -0.017 SOL, 1200/1000: -0.010 SOL (flat region -0.010 to -0.011
  // across TP/SL/adds variants), 1500/1200: -0.016 SOL at only 30 trips.
  minRunupBps: 1200,
  maxRunupBps: 20000,
  minDipBps: 1000,
  minBuyers: 3,
  maxCreatorBuySol: 2,
  maxSellRatioBps: 4000,
  maxSingleSellShareBps: 3000,
  minRealSol: 0.5,
  maxRealSol: 40,
  maxBigSellSol: 1,
  fadeSol: 0.5,
  maxPositions: 5,
  slippageBps: 500,
};

export const LAUNCH_PARAMS: Params = {
  ...DEFAULT_PARAMS,
  mode: 'launch',
  takeProfitBps: 1000,
  stopLossBps: 600,
  trailArmBps: 700,
  trailBps: 1200,
  maxHoldSlots: 50,
  staleSlots: 40,
  minAgeSlots: 0,
  maxAgeSlots: 6,
  minRunupBps: -1000,
  maxRunupBps: 8000,
  minDipBps: 0,
  minBuyers: 2,
  maxCreatorBuySol: 1.5,
  maxSellRatioBps: 3000,
  maxSingleSellShareBps: 2500,
  minRealSol: 0.3,
  maxRealSol: 30,
  maxBigSellSol: 0.8,
  maxAdds: 0,
};

const LAMPORTS_PER_SOL = 1_000_000_000n;

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * 1_000_000_000));
}

/** Change from price (fromQ/fromT) to price (toQ/toT), in basis points, exact bigint math. */
function priceChangeBps(fromQ: bigint, fromT: bigint, toQ: bigint, toT: bigint): bigint {
  if (fromQ <= 0n || fromT <= 0n || toQ <= 0n || toT <= 0n) return 0n;
  return ((toQ * fromT - fromQ * toT) * 10000n) / (fromQ * toT);
}

interface Tape {
  creator: string;
  firstSlot: number;
  firstQ: bigint;
  firstT: bigint;
  highQ: bigint;
  highT: bigint;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  buyLamports: bigint;
  sellLamports: bigint;
  maxSingleSellLamports: bigint;
  bigSellThisBatch: boolean;
  complete: boolean;
  bought: boolean;
}

interface Pos {
  entryQ: bigint;
  entryT: bigint;
  entrySlot: number;
  peakBps: bigint;
  adds: number;
  exiting: boolean;
  buySinceEntry: bigint;
  sellSinceEntry: bigint;
}

interface Intent {
  mint: string;
  kind: 'buy' | 'add' | 'sell';
  priceQ: bigint;
  priceT: bigint;
  slot: number;
}

export function createStrategy(p: Params) {
  const tapes = new Map<string, Tape>();
  const positions = new Map<string, Pos>();
  const intents = new Map<string, Intent>();
  let counter = 1;

  function tapeFor(mint: string): Tape | undefined {
    return tapes.get(mint);
  }

  function pendingKind(state: BotState, mint: string, kind: 'buy' | 'sell'): boolean {
    for (const pend of state.pending.values()) {
      if (pend.order.mint === mint && pend.order.side === kind) return true;
    }
    return false;
  }

  function foldFills(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      const intent = intents.get(fill.client_id);
      if (intent === undefined) continue;
      intents.delete(fill.client_id);
      const tape = tapeFor(intent.mint);
      if (fill.status === 'filled' && intent.kind !== 'sell') {
        if (tape !== undefined) tape.bought = true;
        const pos = positions.get(intent.mint);
        if (pos !== undefined && intent.kind === 'add') pos.adds += 1;
        if (pos !== undefined) pos.exiting = false;
      } else if (fill.status === 'filled' && intent.kind === 'sell') {
        const held = state.positions.get(intent.mint);
        if (held === undefined || held.token_amount === 0n) {
          positions.delete(intent.mint);
        } else {
          const pos = positions.get(intent.mint);
          if (pos !== undefined) pos.exiting = false;
        }
      } else {
        // rejected or failed: a buy never landed, an exit sell never landed.
        if (intent.kind === 'sell') {
          const pos = positions.get(intent.mint);
          if (pos !== undefined) pos.exiting = false;
        } else if (intent.kind === 'buy') {
          positions.delete(intent.mint);
        }
      }
    }
    // Harness closes (complete / flatten / writeoff) arrive with _-prefixed ids.
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_') && fill.side === 'sell') {
        const held = state.positions.get(fill.mint);
        if (held === undefined || held.token_amount === 0n) positions.delete(fill.mint);
      }
    }
  }

  function foldEvents(state: BotState, batch: Batch): void {
    for (const tape of tapes.values()) tape.bigSellThisBatch = false;
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) {
          tapes.set(e.mint, {
            creator: e.creator,
            firstSlot: e.slot,
            firstQ: BigInt(e.virtual_quote_reserves),
            firstT: BigInt(e.virtual_token_reserves),
            highQ: BigInt(e.virtual_quote_reserves),
            highT: BigInt(e.virtual_token_reserves),
            lastTradeSlot: e.slot,
            trades: 0,
            buyers: new Set<string>(),
            creatorBuyLamports: 0n,
            creatorSold: false,
            buyLamports: 0n,
            sellLamports: 0n,
            maxSingleSellLamports: 0n,
            bigSellThisBatch: false,
            complete: false,
            bought: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let tape = tapes.get(e.mint);
        if (tape === undefined) {
          tape = {
            creator: e.creator,
            firstSlot: e.slot,
            firstQ: BigInt(e.virtual_quote_reserves),
            firstT: BigInt(e.virtual_token_reserves),
            highQ: BigInt(e.virtual_quote_reserves),
            highT: BigInt(e.virtual_token_reserves),
            lastTradeSlot: e.slot,
            trades: 0,
            buyers: new Set<string>(),
            creatorBuyLamports: 0n,
            creatorSold: false,
            buyLamports: 0n,
            sellLamports: 0n,
            maxSingleSellLamports: 0n,
            bigSellThisBatch: false,
            complete: false,
            bought: false,
          };
          tapes.set(e.mint, tape);
        }
        tape.trades += 1;
        tape.lastTradeSlot = e.slot;
        const sol = BigInt(e.sol_amount);
        if (e.user === tape.creator) {
          if (e.is_buy) tape.creatorBuyLamports += sol;
          else tape.creatorSold = true;
        } else if (e.is_buy) {
          tape.buyers.add(e.user);
          tape.buyLamports += sol;
        } else {
          tape.sellLamports += sol;
          if (sol > tape.maxSingleSellLamports) tape.maxSingleSellLamports = sol;
          if (sol >= solToLamports(p.maxBigSellSol)) tape.bigSellThisBatch = true;
        }
        const pos = positions.get(e.mint);
        if (pos !== undefined) {
          if (e.is_buy) pos.buySinceEntry += sol;
          else pos.sellSinceEntry += sol;
        }
      } else {
        const tape = tapes.get(e.mint);
        if (tape !== undefined) tape.complete = true;
      }
    }
    // Refresh high-water prices from the folded curves (marks included).
    for (const [mint, tape] of tapes) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const q = curve.virtual_quote_reserves;
      const t = curve.virtual_token_reserves;
      if (q <= 0n || t <= 0n) continue;
      if (priceChangeBps(tape.highQ, tape.highT, q, t) > 0n) {
        tape.highQ = q;
        tape.highT = t;
      }
    }
  }

  function tapeHealthy(tape: Tape, realQuote: bigint): boolean {
    if (tape.creatorSold) return false;
    if (tape.creatorBuyLamports > solToLamports(p.maxCreatorBuySol)) return false;
    if (tape.buyLamports === 0n) return false;
    if ((tape.sellLamports * 10000n) / tape.buyLamports > BigInt(p.maxSellRatioBps)) return false;
    if (realQuote <= 0n) return false;
    if ((tape.maxSingleSellLamports * 10000n) / realQuote > BigInt(p.maxSingleSellShareBps)) return false;
    return true;
  }

  function dipEntryOk(state: BotState, mint: string, tape: Tape): boolean {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    const age = state.slot - tape.firstSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    if (tape.trades < 1) return false;
    if (tape.buyers.size < p.minBuyers) return false;
    if (!tapeHealthy(tape, curve.real_quote_reserves)) return false;
    const rq = curve.real_quote_reserves;
    if (rq < solToLamports(p.minRealSol) || rq > solToLamports(p.maxRealSol)) return false;
    const q = curve.virtual_quote_reserves;
    const t = curve.virtual_token_reserves;
    const runup = priceChangeBps(tape.firstQ, tape.firstT, q, t);
    if (runup < BigInt(p.minRunupBps) || runup > BigInt(p.maxRunupBps)) return false;
    const dip = priceChangeBps(tape.highQ, tape.highT, q, t);
    if (dip > -BigInt(p.minDipBps)) return false;
    return true;
  }

  function launchEntryOk(state: BotState, mint: string, tape: Tape): boolean {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    const age = state.slot - tape.firstSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    if (tape.trades < 1) return false;
    if (tape.buyers.size < p.minBuyers) return false;
    if (!tapeHealthy(tape, curve.real_quote_reserves)) return false;
    const rq = curve.real_quote_reserves;
    if (rq < solToLamports(p.minRealSol) || rq > solToLamports(p.maxRealSol)) return false;
    const q = curve.virtual_quote_reserves;
    const t = curve.virtual_token_reserves;
    const runup = priceChangeBps(tape.firstQ, tape.firstT, q, t);
    if (runup < BigInt(p.minRunupBps) || runup > BigInt(p.maxRunupBps)) return false;
    return true;
  }

  function entryOk(state: BotState, mint: string, tape: Tape): boolean {
    return p.mode === 'dip' ? dipEntryOk(state, mint, tape) : launchEntryOk(state, mint, tape);
  }

  function exitReason(state: BotState, mint: string, pos: Pos, tape: Tape | undefined): string | null {
    const curve = state.curves.get(mint);
    const held = state.positions.get(mint);
    if (held === undefined || held.token_amount === 0n) return null;
    if (curve === undefined || curve.complete) return null;
    const q = curve.virtual_quote_reserves;
    const t = curve.virtual_token_reserves;
    const change = priceChangeBps(pos.entryQ, pos.entryT, q, t);
    if (change > pos.peakBps) pos.peakBps = change;
    if (change >= BigInt(p.takeProfitBps)) return 'tp';
    if (change <= -BigInt(p.stopLossBps)) return 'sl';
    if (pos.peakBps >= BigInt(p.trailArmBps) && change <= pos.peakBps - BigInt(p.trailBps)) return 'trail';
    if (state.slot - pos.entrySlot >= p.maxHoldSlots) return 'hold';
    if (tape !== undefined) {
      if (tape.creatorSold) return 'creator-sold';
      if (tape.bigSellThisBatch) return 'big-sell';
      if (state.slot - tape.lastTradeSlot >= p.staleSlots) return 'stale';
    }
    if (pos.sellSinceEntry - pos.buySinceEntry > solToLamports(p.fadeSol)) return 'fade';
    return null;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    foldFills(state, batch);
    foldEvents(state, batch);
    // Drop records for positions that vanished without a fill we saw (and no buy pending).
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint) && !pendingKind(state, mint, 'buy')) positions.delete(mint);
    }
    const orders: OrderInput[] = [];
    const buyLamports = solToLamports(p.firstBuySol);
    const addLamports = solToLamports(p.addBuySol);
    const txFee = state.txFeeLamports();
    // Orders built in this batch are not in state yet: count them here so one
    // batch can never open more than maxPositions or spend more cash than free.
    let newBuys = 0;
    let spentThisBatch = 0n;

    // Exits first: never hold a triggered exit while opening new risk.
    for (const [mint, pos] of positions) {
      if (orders.length >= 16) break;
      if (pos.exiting) continue;
      if (pendingKind(state, mint, 'sell')) continue;
      if (pendingKind(state, mint, 'buy')) continue;
      const tape = tapes.get(mint);
      const reason = exitReason(state, mint, pos, tape);
      if (reason === null) continue;
      const held = state.positions.get(mint);
      if (held === undefined || held.token_amount === 0n) {
        positions.delete(mint);
        continue;
      }
      const id = `S${counter++}`;
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: p.slippageBps, client_id: id });
      intents.set(id, { mint, kind: 'sell', priceQ: 0n, priceT: 0n, slot: state.slot });
      pos.exiting = true;
      spentThisBatch += txFee;
    }

    // Adds: one extra buy on a fresh high, only while the tape stays healthy.
    if (p.maxAdds > 0) {
      for (const [mint, pos] of positions) {
        if (orders.length >= 16) break;
        if (pos.exiting || pos.adds >= p.maxAdds) continue;
        if (pendingKind(state, mint, 'buy') || pendingKind(state, mint, 'sell')) continue;
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (curve === undefined || curve.complete || tape === undefined) continue;
        if (!tapeHealthy(tape, curve.real_quote_reserves)) continue;
        const change = priceChangeBps(pos.entryQ, pos.entryT, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (change < BigInt(p.addTriggerBps) || change < pos.peakBps) continue;
        if (state.maxBuyLamports(mint) < addLamports) continue;
        if (state.freeCashLamports() - spentThisBatch < addLamports + txFee) continue;
        const id = `A${counter++}`;
        orders.push({ side: 'buy', mint, quote_lamports: addLamports, max_slippage_bps: p.slippageBps, client_id: id });
        intents.set(id, { mint, kind: 'add', priceQ: curve.virtual_quote_reserves, priceT: curve.virtual_token_reserves, slot: state.slot });
        newBuys += 1;
        spentThisBatch += addLamports + txFee;
      }
    }

    // Entries: fresh coins passing the mode filter, in first-seen order.
    for (const [mint, tape] of tapes) {
      if (orders.length >= 16) break;
      if (tape.bought || tape.complete) continue;
      if (positions.has(mint)) continue;
      if (pendingKind(state, mint, 'buy')) continue;
      if (state.committedPositionCount() + newBuys >= p.maxPositions) break;
      if (!entryOk(state, mint, tape)) continue;
      if (state.maxBuyLamports(mint) < buyLamports) continue;
      if (state.freeCashLamports() - spentThisBatch < buyLamports + txFee) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const id = `B${counter++}`;
      orders.push({ side: 'buy', mint, quote_lamports: buyLamports, max_slippage_bps: p.slippageBps, client_id: id });
      intents.set(id, { mint, kind: 'buy', priceQ: curve.virtual_quote_reserves, priceT: curve.virtual_token_reserves, slot: state.slot });
      newBuys += 1;
      spentThisBatch += buyLamports + txFee;
      positions.set(mint, {
        entryQ: curve.virtual_quote_reserves,
        entryT: curve.virtual_token_reserves,
        entrySlot: state.slot,
        peakBps: 0n,
        adds: 0,
        exiting: false,
        buySinceEntry: 0n,
        sellSinceEntry: 0n,
      });
    }

    return orders;
  }

  return { onBatch };
}

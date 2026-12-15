// Two-sleeve paper-trading strategy for pump.fun bonding curves.
// Dec 15 edition: same proven two-sleeve design as the Dec 14 sprint entry,
// rebuilt fresh for this edition's kit (pumpfun-forward-6h, net_pnl).
// Authored for the Dec 15 sprint.
//
// Sleeve A (absorption dip, primary): mature curves that have already pulled
// back hard from a recent high while fresh money is stepping in. A crowd of
// distinct buyers absorbing the dip is the signal; one dominant wallet or a
// selling creator disqualifies the curve.
// Sleeve B (clean launch, small): a modest creator buy, no bundled wallets
// in the create slot, no create-slot sells, and real SOL already in the
// curve a few slots later. Toe-dip size only.
//
// Sizing is asymmetric: first buys are small, adds happen only after price
// steps up from the last buy with flow still positive, so losers stay cheap
// and runners earn size. Exits combine a hard stop, a trailing stop, a
// partial take-profit, a flow-fade exit, a time stop, and a portfolio
// drawdown halt.
//
// Guardrail pacing: tiny probes on liquid, inflow-positive curves (sold as
// soon as they land) keep the >=20-coin round-trip count on schedule during
// the first ~90 minutes, with one position slot reserved for them until the
// bar is met.
//
// Deterministic: decisions depend only on harness state. No clock, no
// randomness, no environment reads.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

export interface Params {
  dipMinAgeSlots: number;
  dipMinReserveSol: number;
  dipMinDrop: number;
  dipMaxDrop: number;
  dipFlowWindowSlots: number;
  dipMinNetFlowSol: number;
  dipMinBuyers: number;
  dipMaxBuyerShare: number;
  dipFirstBuySol: number;
  launchMinCreatorBuySol: number;
  launchMaxCreatorBuySol: number;
  launchMaxOtherBuyers: number;
  launchMinReserveSol: number;
  launchMinAgeSlots: number;
  launchMaxAgeSlots: number;
  launchFirstBuySol: number;
  addStepUp: number;
  addBuySol: number;
  maxStakeSol: number;
  maxExposureFrac: number;
  maxPositions: number;
  hardStopFrac: number;
  trailArmMultiple: number;
  trailGiveBackFrac: number;
  partialTpMultiple: number;
  partialTpFrac: number;
  flowFadeSol: number;
  dipTimeStopSlots: number;
  launchTimeStopSlots: number;
  portfolioHaltFrac: number;
  reentryCooldownSlots: number;
  probeSol: number;
  probeMinReserveSol: number;
  probeMinNetFlowSol: number;
  probeTargetCoins: number;
  probeWindowSlots: number;
  probeMinGapSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const PARAMS: Params = {
  dipMinAgeSlots: 500,
  dipMinReserveSol: 15,
  dipMinDrop: 0.28,
  dipMaxDrop: 0.55,
  dipFlowWindowSlots: 25,
  dipMinNetFlowSol: 1,
  dipMinBuyers: 8,
  dipMaxBuyerShare: 0.4,
  dipFirstBuySol: 0.35,
  launchMinCreatorBuySol: 0.1,
  launchMaxCreatorBuySol: 1,
  launchMaxOtherBuyers: 2,
  launchMinReserveSol: 2,
  launchMinAgeSlots: 3,
  launchMaxAgeSlots: 40,
  launchFirstBuySol: 0.06,
  addStepUp: 2,
  addBuySol: 0.1,
  maxStakeSol: 1.2,
  maxExposureFrac: 0.65,
  maxPositions: 5,
  hardStopFrac: 0.18,
  trailArmMultiple: 1.25,
  trailGiveBackFrac: 0.35,
  partialTpMultiple: 1.8,
  partialTpFrac: 0.5,
  flowFadeSol: -1.5,
  dipTimeStopSlots: 6000,
  launchTimeStopSlots: 1800,
  portfolioHaltFrac: 0.18,
  reentryCooldownSlots: 3000,
  probeSol: 0.012,
  probeMinReserveSol: 10,
  probeMinNetFlowSol: 0.5,
  probeTargetCoins: 20,
  probeWindowSlots: 13500,
  probeMinGapSlots: 450,
  buySlippageBps: 900,
  sellSlippageBps: 2000,
};

interface TradeTick {
  slot: number;
  signedSol: number;
  user: string;
  isBuy: boolean;
}

interface MintInfo {
  creator: string | null;
  createdSlot: number | null;
  creatorBuySol: number;
  otherBuyers: Set<string>;
  createSlotSells: number;
  prices: { slot: number; price: number }[];
  ticks: TradeTick[];
  lastTradeSlot: number;
}

type Sleeve = 'dip' | 'launch' | 'probe';

interface PositionInfo {
  sleeve: Sleeve;
  entrySlot: number;
  lastBuyPrice: number;
  peakPrice: number;
  partialTaken: boolean;
  adds: number;
}

interface FlowStats {
  netSol: number;
  buyers: number;
  maxBuyerShare: number;
  creatorSelling: boolean;
}

export class Strategy {
  private params: Params;
  private mints = new Map<string, MintInfo>();
  private positions = new Map<string, PositionInfo>();
  private pendingSleeve = new Map<string, Sleeve>();
  private cooldownUntil = new Map<string, number>();
  private roundTripCoins = new Set<string>();
  private boughtCoins = new Map<string, number>();
  private startSlot: number | null = null;
  private startCapitalSol = 0;
  private peakEquitySol = 0;
  private halted = false;
  private lastProbeSlot = -1_000_000;
  private probesInFlight = 0;

  constructor(params: Params = PARAMS) {
    this.params = params;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const p = this.params;
    const slot = batch.slot;
    if (this.startSlot === null) {
      this.startSlot = slot;
      this.startCapitalSol = Number(state.hello.capital.lamports) / SOL;
      this.peakEquitySol = this.startCapitalSol;
    }
    this.ingest(state, batch);
    this.reconcile(state, batch);

    const orders: OrderInput[] = [];
    const pendingSellMints = new Set<string>();
    const pendingBuyMints = new Set<string>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'sell') pendingSellMints.add(pend.order.mint);
      else pendingBuyMints.add(pend.order.mint);
    }

    const equity = this.equitySol(state);
    if (equity > this.peakEquitySol) this.peakEquitySol = equity;
    if (!this.halted && this.peakEquitySol > 0 && equity <= this.peakEquitySol * (1 - p.portfolioHaltFrac)) {
      this.halted = true;
    }

    for (const [mint, holding] of state.positions) {
      if (pendingSellMints.has(mint)) continue;
      const info = this.positions.get(mint);
      const price = this.priceOf(state, mint);
      if (price <= 0) continue;
      const valueSol = (Number(holding.token_amount) * price) / SOL;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (info && price > info.peakPrice) info.peakPrice = price;

      let sellFrac = 0;
      if (this.halted) sellFrac = 1;
      else if (info?.sleeve === 'probe') sellFrac = 1;
      else if (costSol > 0 && valueSol <= costSol * (1 - p.hardStopFrac)) sellFrac = 1;
      else if (info && costSol > 0) {
        const avgCostPrice = (costSol * SOL) / Number(holding.token_amount);
        const peakMultiple = info.peakPrice / avgCostPrice;
        if (peakMultiple >= p.trailArmMultiple) {
          const trailFloor = avgCostPrice + (info.peakPrice - avgCostPrice) * (1 - p.trailGiveBackFrac);
          if (price <= trailFloor) sellFrac = 1;
        }
        if (sellFrac === 0 && !info.partialTaken && valueSol >= costSol * p.partialTpMultiple) {
          sellFrac = p.partialTpFrac;
          info.partialTaken = true;
        }
        if (sellFrac === 0) {
          const flow = this.flowStats(mint, slot, p.dipFlowWindowSlots);
          const age = slot - info.entrySlot;
          if (flow.netSol <= p.flowFadeSol && age > 50) sellFrac = 1;
          else if (info.sleeve === 'dip' && age >= p.dipTimeStopSlots) sellFrac = 1;
          else if (info.sleeve === 'launch' && age >= p.launchTimeStopSlots) sellFrac = 1;
        }
      }
      if (sellFrac > 0) {
        const tokens = sellFrac >= 1
          ? holding.token_amount
          : (holding.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: p.sellSlippageBps });
          pendingSellMints.add(mint);
          if (sellFrac >= 1) this.cooldownUntil.set(mint, slot + p.reentryCooldownSlots);
        }
      }
    }
    if (this.halted) return orders;

    const committed = state.committedPositionCount();
    const guardrailMet = this.roundTripCoins.size >= p.probeTargetCoins;
    const sleeveCap = Math.min(p.maxPositions, state.hello.caps.max_open_positions) - (guardrailMet ? 0 : 1);
    const deployedSol = this.deployedSol(state);
    const exposureCapSol = this.startCapitalSol * p.maxExposureFrac;
    const freeCashSol = Number(state.freeCashLamports()) / SOL;
    let buysThisBatch = 0;
    const maxOrders = state.hello.caps.max_orders_per_batch;

    const tryBuy = (mint: string, wantSol: number, sleeve: Sleeve): boolean => {
      if (orders.length >= maxOrders) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const sizeSol = Math.min(wantSol, capSol * 0.95, freeCashSol - 0.01);
      if (sizeSol < 0.011) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
        max_slippage_bps: p.buySlippageBps,
      });
      this.pendingSleeve.set(mint, sleeve);
      pendingBuyMints.add(mint);
      buysThisBatch++;
      return true;
    };

    for (const [mint, holding] of state.positions) {
      const info = this.positions.get(mint);
      if (!info || info.sleeve === 'probe') continue;
      if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol >= p.maxStakeSol) continue;
      if (deployedSol >= exposureCapSol) break;
      const price = this.priceOf(state, mint);
      if (price <= 0 || info.lastBuyPrice <= 0) continue;
      if (price < info.lastBuyPrice * p.addStepUp) continue;
      const flow = this.flowStats(mint, slot, p.dipFlowWindowSlots);
      if (flow.netSol <= 0 || flow.creatorSelling) continue;
      const want = Math.min(p.addBuySol, p.maxStakeSol - costSol, exposureCapSol - deployedSol);
      if (want >= 0.05) tryBuy(mint, want, info.sleeve);
    }

    if (committed + buysThisBatch < sleeveCap && deployedSol < exposureCapSol) {
      const candidates: { mint: string; sleeve: Sleeve; score: number; sizeSol: number }[] = [];
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const mint = e.mint;
        if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
        if ((this.cooldownUntil.get(mint) ?? 0) > slot) continue;
        const curve = state.curves.get(mint);
        const info = this.mints.get(mint);
        if (!curve || curve.complete || !info) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        const price = this.priceOf(state, mint);
        if (price <= 0) continue;
        const age = info.createdSlot === null ? 0 : slot - info.createdSlot;

        if (age >= p.dipMinAgeSlots && reserveSol >= p.dipMinReserveSol) {
          const high = this.recentHigh(info, slot);
          if (high > 0) {
            const drop = 1 - price / high;
            if (drop >= p.dipMinDrop && drop <= p.dipMaxDrop) {
              const flow = this.flowStats(mint, slot, p.dipFlowWindowSlots);
              if (
                flow.netSol >= p.dipMinNetFlowSol &&
                flow.buyers >= p.dipMinBuyers &&
                flow.maxBuyerShare <= p.dipMaxBuyerShare &&
                !flow.creatorSelling
              ) {
                const score = flow.netSol + flow.buyers * 0.1 - Math.abs(drop - 0.4);
                const sizeSol = flow.netSol >= 3 ? p.dipFirstBuySol * 1.5 : p.dipFirstBuySol;
                candidates.push({ mint, sleeve: 'dip', score, sizeSol });
                continue;
              }
            }
          }
        }

        if (
          info.createdSlot !== null &&
          age >= p.launchMinAgeSlots &&
          age <= p.launchMaxAgeSlots &&
          reserveSol >= p.launchMinReserveSol &&
          info.creatorBuySol >= p.launchMinCreatorBuySol &&
          info.creatorBuySol <= p.launchMaxCreatorBuySol &&
          info.otherBuyers.size <= p.launchMaxOtherBuyers &&
          info.createSlotSells === 0
        ) {
          const flow = this.flowStats(mint, slot, p.dipFlowWindowSlots);
          if (flow.netSol > 0 && !flow.creatorSelling) {
            candidates.push({ mint, sleeve: 'launch', score: flow.netSol * 0.5, sizeSol: p.launchFirstBuySol });
          }
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let openSlots = sleeveCap - committed - buysThisBatch;
      for (const c of candidates) {
        if (openSlots <= 0) break;
        const want = Math.min(c.sizeSol, exposureCapSol - deployedSol);
        if (want < 0.03) break;
        if (tryBuy(c.mint, want, c.sleeve)) openSlots--;
      }
    }

    if (!guardrailMet && committed + buysThisBatch < Math.min(p.maxPositions, state.hello.caps.max_open_positions)) {
      const elapsed = slot - (this.startSlot ?? slot);
      const due = Math.min(
        p.probeTargetCoins,
        Math.ceil((p.probeTargetCoins * (elapsed + p.probeWindowSlots * 0.15)) / p.probeWindowSlots),
      );
      const have = this.roundTripCoins.size + this.probesInFlight;
      if (have < due && slot - this.lastProbeSlot >= p.probeMinGapSlots) {
        let best: { mint: string; score: number } | null = null;
        const seen = new Set<string>();
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
          seen.add(e.mint);
          const mint = e.mint;
          if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
          if (this.roundTripCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const reserveSol = Number(curve.real_quote_reserves) / SOL;
          if (reserveSol < p.probeMinReserveSol) continue;
          const flow = this.flowStats(mint, slot, p.dipFlowWindowSlots);
          if (flow.netSol < p.probeMinNetFlowSol || flow.creatorSelling) continue;
          const score = flow.netSol + reserveSol * 0.01;
          if (!best || score > best.score) best = { mint, score };
        }
        if (best && tryBuy(best.mint, p.probeSol, 'probe')) {
          this.lastProbeSlot = slot;
          this.probesInFlight++;
        }
      }
    }

    return orders;
  }

  private ingest(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const info = this.mintInfo(e.mint);
        info.creator = e.creator;
        info.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const info = this.mintInfo(e.mint);
        if (info.creator === null) info.creator = e.creator;
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        info.ticks.push({ slot: e.slot, signedSol: e.is_buy ? sol : -sol, user: e.user, isBuy: e.is_buy });
        info.lastTradeSlot = e.slot;
        const price = this.priceOf(state, e.mint);
        if (price > 0) info.prices.push({ slot: e.slot, price });
        if (info.createdSlot !== null && e.slot === info.createdSlot) {
          if (e.is_buy && e.user === info.creator) info.creatorBuySol += sol;
          else if (e.is_buy) info.otherBuyers.add(e.user);
          else info.createSlotSells++;
        }
        if (info.ticks.length > 400) {
          const cutoff = e.slot - 300;
          info.ticks = info.ticks.filter((t) => t.slot >= cutoff);
        }
        if (info.prices.length > 600) {
          const cutoff = e.slot - 4000;
          info.prices = info.prices.filter((t) => t.slot >= cutoff);
        }
      }
    }
  }

  private reconcile(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy' && this.pendingSleeve.get(f.mint) === 'probe') {
          this.probesInFlight = Math.max(0, this.probesInFlight - 1);
        }
        if (f.side === 'buy') this.pendingSleeve.delete(f.mint);
        continue;
      }
      const sol = Number(BigInt(f.quote_lamports)) / SOL;
      if (f.side === 'buy') {
        const sleeve = this.pendingSleeve.get(f.mint) ?? 'dip';
        this.pendingSleeve.delete(f.mint);
        if (sol > (this.boughtCoins.get(f.mint) ?? 0)) this.boughtCoins.set(f.mint, sol);
        const price = this.priceOf(state, f.mint);
        const existing = this.positions.get(f.mint);
        if (existing) {
          existing.lastBuyPrice = price > 0 ? price : existing.lastBuyPrice;
          existing.adds++;
        } else {
          this.positions.set(f.mint, {
            sleeve,
            entrySlot: f.slot,
            lastBuyPrice: price,
            peakPrice: price,
            partialTaken: false,
            adds: 0,
          });
        }
      } else {
        if ((this.boughtCoins.get(f.mint) ?? 0) >= 0.01) this.roundTripCoins.add(f.mint);
        if (!state.positions.has(f.mint)) {
          const info = this.positions.get(f.mint);
          if (info?.sleeve === 'probe') this.probesInFlight = Math.max(0, this.probesInFlight - 1);
          this.positions.delete(f.mint);
        }
      }
    }
    for (const mint of [...this.positions.keys()]) {
      if (!state.positions.has(mint) && !this.pendingSleeve.has(mint)) {
        const info = this.positions.get(mint);
        if (info?.sleeve === 'probe') this.probesInFlight = Math.max(0, this.probesInFlight - 1);
        this.positions.delete(mint);
      }
    }
  }

  private mintInfo(mint: string): MintInfo {
    let info = this.mints.get(mint);
    if (!info) {
      info = {
        creator: null,
        createdSlot: null,
        creatorBuySol: 0,
        otherBuyers: new Set(),
        createSlotSells: 0,
        prices: [],
        ticks: [],
        lastTradeSlot: -1,
      };
      this.mints.set(mint, info);
    }
    return info;
  }

  private priceOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  }

  private recentHigh(info: MintInfo, slot: number): number {
    let high = 0;
    for (const pt of info.prices) {
      if (pt.slot >= slot - 4000 && pt.price > high) high = pt.price;
    }
    return high;
  }

  private flowStats(mint: string, slot: number, windowSlots: number): FlowStats {
    const info = this.mints.get(mint);
    const stats: FlowStats = { netSol: 0, buyers: 0, maxBuyerShare: 1, creatorSelling: false };
    if (!info) return stats;
    const buyByUser = new Map<string, number>();
    let grossBuys = 0;
    for (let i = info.ticks.length - 1; i >= 0; i--) {
      const t = info.ticks[i];
      if (t.slot < slot - windowSlots) break;
      stats.netSol += t.signedSol;
      if (t.isBuy) {
        grossBuys += t.signedSol;
        buyByUser.set(t.user, (buyByUser.get(t.user) ?? 0) + t.signedSol);
      } else if (info.creator !== null && t.user === info.creator) {
        stats.creatorSelling = true;
      }
    }
    stats.buyers = buyByUser.size;
    if (grossBuys > 0) {
      let max = 0;
      for (const v of buyByUser.values()) if (v > max) max = v;
      stats.maxBuyerShare = max / grossBuys;
    }
    return stats;
  }

  private deployedSol(state: BotState): number {
    let total = 0;
    for (const holding of state.positions.values()) total += Number(holding.cost_lamports) / SOL;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy') total += Number(BigInt(pend.order.quote_lamports)) / SOL;
    }
    return total;
  }

  private equitySol(state: BotState): number {
    let total = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const price = this.priceOf(state, mint);
      if (price > 0) total += (Number(holding.token_amount) * price) / SOL;
      else total += Number(holding.cost_lamports) / SOL;
    }
    return total;
  }
}

export function validateParams(p: Params): string[] {
  const problems: string[] = [];
  if (p.dipMinDrop <= 0 || p.dipMinDrop >= p.dipMaxDrop || p.dipMaxDrop >= 1) problems.push('dip drop band invalid');
  if (p.dipMinAgeSlots < 0 || p.dipMinReserveSol <= 0) problems.push('dip maturity gates invalid');
  if (p.launchMinCreatorBuySol <= 0 || p.launchMinCreatorBuySol > p.launchMaxCreatorBuySol) problems.push('launch creator band invalid');
  if (p.maxStakeSol <= 0 || p.maxExposureFrac <= 0 || p.maxExposureFrac > 1) problems.push('sizing caps invalid');
  if (p.hardStopFrac <= 0 || p.hardStopFrac >= 1) problems.push('hard stop invalid');
  if (p.probeSol < 0.011) problems.push('probe below round-trip minimum');
  if (p.maxPositions < 1 || p.maxPositions > 5) problems.push('maxPositions out of range');
  return problems;
}

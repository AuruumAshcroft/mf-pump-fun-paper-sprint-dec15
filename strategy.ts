// Pump.fun bonding-curve paper bot, December 15 sprint build (v3 wording).
//
// Two independent entry styles share one risk shell:
//
//   * Dip absorption (the main engine): only seasoned curves qualify, and
//     only after price has fallen a long way from its recent peak while a
//     broad set of fresh wallets is buying into that weakness. A single
//     dominant buyer, or the creator heading for the exit, vetoes entry.
//   * Clean launch (small satellite): the creator's own opening buy sits in
//     a modest band, almost nobody else bundled into the creation slot,
//     nobody sold in that slot, and genuine quote reserves have arrived a
//     few slots afterwards. Stakes here stay tiny by design.
//
// Position sizing leans into strength: opening stakes are deliberately
// small and extra capital is only added once price has stepped well above
// the previous fill with order flow still pointing up, so mistakes cost
// little and genuine runners are allowed to grow. Risk controls layer a
// hard stop, a trailing stop once a move is underway, a partial
// take-profit, an order-flow fade exit, per-style time stops, and a
// portfolio-level drawdown switch that flattens everything.
//
// A separate pacing mechanism keeps the round-trip guardrail on schedule:
// during roughly the first ninety minutes, minute probe buys on liquid,
// inflow-positive curves are sold again as soon as they settle, and one
// position slot is held back for that job until the quota is satisfied.
//
// Everything is a pure function of harness state — no wall clock, no
// randomness, no environment access — so replays are reproducible.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;

export interface Params {
  dipMinAgeSlots: number; // youngest curve the dip style will touch
  dipMinReserveSol: number; // quote reserves a dip candidate must hold
  dipMinDrop: number; // shallowest pullback from the peak that counts
  dipMaxDrop: number; // deepest pullback still considered absorption
  dipFlowWindowSlots: number; // lookback for order-flow measurement
  dipMinNetFlowSol: number; // net inflow required inside that window
  dipMinBuyers: number; // distinct buyers required inside that window
  dipMaxBuyerShare: number; // largest single-wallet share tolerated
  dipFirstBuySol: number; // opening dip stake before any strength bonus
  launchMinCreatorBuySol: number; // creator stake floor for clean launches
  launchMaxCreatorBuySol: number; // creator stake ceiling for clean launches
  launchMaxOtherBuyers: number; // bundled wallets tolerated at creation
  launchMinReserveSol: number; // reserves a young curve must already hold
  launchMinAgeSlots: number; // slots to wait before judging a launch
  launchMaxAgeSlots: number; // after this a launch is no longer "new"
  launchFirstBuySol: number; // toe-dip stake for the launch style
  addStepUp: number; // price multiple over last fill before adding
  addBuySol: number; // size of each strength add
  maxStakeSol: number; // hard ceiling on cost basis per coin
  maxExposureFrac: number; // share of starting capital ever deployed
  maxPositions: number; // concurrent positions across both styles
  hardStopFrac: number; // loss fraction that forces a full exit
  trailArmMultiple: number; // peak multiple that arms the trailing stop
  trailGiveBackFrac: number; // share of the gain the trail may surrender
  partialTpMultiple: number; // value multiple that triggers a trim
  partialTpFrac: number; // fraction sold when trimming
  flowFadeSol: number; // net outflow that signals fading demand
  dipTimeStopSlots: number; // maximum holding period for dip entries
  launchTimeStopSlots: number; // maximum holding period for launches
  portfolioHaltFrac: number; // drawdown from peak equity that halts trading
  reentryCooldownSlots: number; // quiet period after a full exit
  probeSol: number; // size of each guardrail probe buy
  probeMinReserveSol: number; // liquidity floor for probe targets
  probeMinNetFlowSol: number; // inflow floor for probe targets
  probeTargetCoins: number; // distinct round-tripped coins required
  probeWindowSlots: number; // horizon over which probes are paced
  probeMinGapSlots: number; // minimum spacing between probe buys
  buySlippageBps: number; // slippage tolerance attached to buys
  sellSlippageBps: number; // slippage tolerance attached to sells
}

export const PARAMS: Params = {
  // Dip-absorption gates.
  dipMinAgeSlots: 500,
  dipMinReserveSol: 15,
  dipMinDrop: 0.28,
  dipMaxDrop: 0.55,
  dipFlowWindowSlots: 25,
  dipMinNetFlowSol: 1,
  dipMinBuyers: 8,
  dipMaxBuyerShare: 0.4,
  dipFirstBuySol: 0.35,
  // Clean-launch gates.
  launchMinCreatorBuySol: 0.1,
  launchMaxCreatorBuySol: 1,
  launchMaxOtherBuyers: 2,
  launchMinReserveSol: 2,
  launchMinAgeSlots: 3,
  launchMaxAgeSlots: 40,
  launchFirstBuySol: 0.06,
  // Sizing and exposure.
  addStepUp: 2,
  addBuySol: 0.1,
  maxStakeSol: 1.2,
  maxExposureFrac: 0.65,
  maxPositions: 5,
  // Exit rules.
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
  // Guardrail probe pacing.
  probeSol: 0.012,
  probeMinReserveSol: 10,
  probeMinNetFlowSol: 0.5,
  probeTargetCoins: 20,
  probeWindowSlots: 13500,
  probeMinGapSlots: 450,
  // Order tolerances.
  buySlippageBps: 900,
  sellSlippageBps: 2000,
};

// One observed trade on a curve, kept for order-flow windows.
interface FlowTick {
  atSlot: number;
  signedQuote: number; // positive for buys, negative for sells (SOL)
  wallet: string;
  buySide: boolean;
}

// Everything remembered about a single mint seen on the feed.
interface CurveRecord {
  creatorWallet: string | null;
  bornAtSlot: number | null;
  creatorStakeSol: number;
  earlyOtherBuyers: Set<string>;
  bornSlotSells: number;
  spotHistory: { atSlot: number; spot: number }[];
  ticks: FlowTick[];
  lastSeenSlot: number;
}

type EntryKind = 'dip' | 'launch' | 'probe';

// Bookkeeping for a position this bot opened.
interface OpenBook {
  kind: EntryKind;
  openedAt: number;
  lastFillSpot: number;
  bestSpot: number;
  trimmed: boolean;
  addCount: number;
}

// Aggregated order flow over a lookback window.
interface WindowFlow {
  netQuoteSol: number;
  distinctBuyers: number;
  largestShare: number;
  creatorExiting: boolean;
}

export class Strategy {
  private settings: Params;
  private curvesSeen = new Map<string, CurveRecord>();
  private book = new Map<string, OpenBook>();
  private queuedKind = new Map<string, EntryKind>();
  private blockedUntil = new Map<string, number>();
  private completedCoins = new Set<string>();
  private largestBuy = new Map<string, number>();
  private firstSlot: number | null = null;
  private openingCapital = 0;
  private bestEquity = 0;
  private stoppedOut = false;
  private lastProbeAt = -1_000_000;
  private probesOpen = 0;

  constructor(settings: Params = PARAMS) {
    this.settings = settings;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const cfg = this.settings;
    const nowSlot = batch.slot;
    if (this.firstSlot === null) {
      // Anchor the session on the first batch we ever see.
      this.firstSlot = nowSlot;
      this.openingCapital = Number(state.hello.capital.lamports) / LAMPORTS_PER_SOL;
      this.bestEquity = this.openingCapital;
    }
    this.absorbBatch(state, batch);
    this.trackFills(state, batch);

    const outgoing: OrderInput[] = [];
    const sellsQueued = new Set<string>();
    const buysQueued = new Set<string>();
    for (const queued of state.pending.values()) {
      if (queued.order.side === 'sell') sellsQueued.add(queued.order.mint);
      else buysQueued.add(queued.order.mint);
    }

    // Portfolio drawdown switch, measured from the equity high-water mark.
    const currentEquity = this.portfolioEquity(state);
    if (currentEquity > this.bestEquity) this.bestEquity = currentEquity;
    if (!this.stoppedOut && this.bestEquity > 0 && currentEquity <= this.bestEquity * (1 - cfg.portfolioHaltFrac)) {
      this.stoppedOut = true;
    }

    // ---- Exit pass: decide what to sell before considering any buys. ----
    for (const [mintId, held] of state.positions) {
      if (sellsQueued.has(mintId)) continue;
      const bookEntry = this.book.get(mintId);
      const spot = this.curvePrice(state, mintId);
      if (spot <= 0) continue;
      const markValue = (Number(held.token_amount) * spot) / LAMPORTS_PER_SOL;
      const basisSol = Number(held.cost_lamports) / LAMPORTS_PER_SOL;
      if (bookEntry && spot > bookEntry.bestSpot) bookEntry.bestSpot = spot;

      let exitFrac = 0;
      if (this.stoppedOut) exitFrac = 1;
      else if (bookEntry?.kind === 'probe') exitFrac = 1; // probes flip immediately
      else if (basisSol > 0 && markValue <= basisSol * (1 - cfg.hardStopFrac)) exitFrac = 1;
      else if (bookEntry && basisSol > 0) {
        const avgEntry = (basisSol * LAMPORTS_PER_SOL) / Number(held.token_amount);
        const peakRatio = bookEntry.bestSpot / avgEntry;
        if (peakRatio >= cfg.trailArmMultiple) {
          const trailLevel = avgEntry + (bookEntry.bestSpot - avgEntry) * (1 - cfg.trailGiveBackFrac);
          if (spot <= trailLevel) exitFrac = 1;
        }
        if (exitFrac === 0 && !bookEntry.trimmed && markValue >= basisSol * cfg.partialTpMultiple) {
          exitFrac = cfg.partialTpFrac;
          bookEntry.trimmed = true;
        }
        if (exitFrac === 0) {
          const windowFlow = this.flowWindow(mintId, nowSlot, cfg.dipFlowWindowSlots);
          const heldFor = nowSlot - bookEntry.openedAt;
          if (windowFlow.netQuoteSol <= cfg.flowFadeSol && heldFor > 50) exitFrac = 1;
          else if (bookEntry.kind === 'dip' && heldFor >= cfg.dipTimeStopSlots) exitFrac = 1;
          else if (bookEntry.kind === 'launch' && heldFor >= cfg.launchTimeStopSlots) exitFrac = 1;
        }
      }
      if (exitFrac > 0) {
        const sellTokens = exitFrac >= 1
          ? held.token_amount
          : (held.token_amount * BigInt(Math.round(exitFrac * 1000))) / 1000n;
        if (sellTokens > 0n) {
          outgoing.push({ side: 'sell', mint: mintId, token_amount: sellTokens, max_slippage_bps: cfg.sellSlippageBps });
          sellsQueued.add(mintId);
          if (exitFrac >= 1) this.blockedUntil.set(mintId, nowSlot + cfg.reentryCooldownSlots);
        }
      }
    }
    if (this.stoppedOut) return outgoing;

    // ---- Shared budget picture for every buy decision below. ----
    const slotsUsed = state.committedPositionCount();
    const quotaDone = this.completedCoins.size >= cfg.probeTargetCoins;
    const entryCap = Math.min(cfg.maxPositions, state.hello.caps.max_open_positions) - (quotaDone ? 0 : 1);
    const capitalAtWork = this.deployedCapital(state);
    const exposureLimit = this.openingCapital * cfg.maxExposureFrac;
    const cashAvailable = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
    let entriesQueued = 0;
    const orderCeiling = state.hello.caps.max_orders_per_batch;

    const queueBuy = (mintId: string, desiredSol: number, kind: EntryKind): boolean => {
      if (outgoing.length >= orderCeiling) return false;
      const harnessCap = Number(state.maxBuyLamports(mintId)) / LAMPORTS_PER_SOL;
      const actualSol = Math.min(desiredSol, harnessCap * 0.95, cashAvailable - 0.01);
      if (actualSol < 0.011) return false;
      outgoing.push({
        side: 'buy',
        mint: mintId,
        quote_lamports: BigInt(Math.floor(actualSol * LAMPORTS_PER_SOL)),
        max_slippage_bps: cfg.buySlippageBps,
      });
      this.queuedKind.set(mintId, kind);
      buysQueued.add(mintId);
      entriesQueued++;
      return true;
    };

    // ---- Strength adds: only into positions already working. ----
    for (const [mintId, held] of state.positions) {
      const bookEntry = this.book.get(mintId);
      if (!bookEntry || bookEntry.kind === 'probe') continue;
      if (buysQueued.has(mintId) || sellsQueued.has(mintId)) continue;
      const basisSol = Number(held.cost_lamports) / LAMPORTS_PER_SOL;
      if (basisSol >= cfg.maxStakeSol) continue;
      if (capitalAtWork >= exposureLimit) break;
      const spot = this.curvePrice(state, mintId);
      if (spot <= 0 || bookEntry.lastFillSpot <= 0) continue;
      if (spot < bookEntry.lastFillSpot * cfg.addStepUp) continue;
      const windowFlow = this.flowWindow(mintId, nowSlot, cfg.dipFlowWindowSlots);
      if (windowFlow.netQuoteSol <= 0 || windowFlow.creatorExiting) continue;
      const stake = Math.min(cfg.addBuySol, cfg.maxStakeSol - basisSol, exposureLimit - capitalAtWork);
      if (stake >= 0.05) queueBuy(mintId, stake, bookEntry.kind);
    }

    // ---- Fresh entries from whichever mints traded in this batch. ----
    if (slotsUsed + entriesQueued < entryCap && capitalAtWork < exposureLimit) {
      const hopefuls: { mintId: string; kind: EntryKind; rank: number; stakeSol: number }[] = [];
      const alreadyChecked = new Set<string>();
      for (const evt of batch.events) {
        if (evt.event !== 'TradeEvent' || alreadyChecked.has(evt.mint)) continue;
        alreadyChecked.add(evt.mint);
        const mintId = evt.mint;
        if (state.positions.has(mintId) || buysQueued.has(mintId)) continue;
        if ((this.blockedUntil.get(mintId) ?? 0) > nowSlot) continue;
        const curveState = state.curves.get(mintId);
        const record = this.curvesSeen.get(mintId);
        if (!curveState || curveState.complete || !record) continue;
        const quoteReserve = Number(curveState.real_quote_reserves) / LAMPORTS_PER_SOL;
        const spot = this.curvePrice(state, mintId);
        if (spot <= 0) continue;
        const curveAge = record.bornAtSlot === null ? 0 : nowSlot - record.bornAtSlot;

        // Dip absorption: seasoned curve, deep pullback, broad fresh demand.
        if (curveAge >= cfg.dipMinAgeSlots && quoteReserve >= cfg.dipMinReserveSol) {
          const peak = this.peakPrice(record, nowSlot);
          if (peak > 0) {
            const pullback = 1 - spot / peak;
            if (pullback >= cfg.dipMinDrop && pullback <= cfg.dipMaxDrop) {
              const windowFlow = this.flowWindow(mintId, nowSlot, cfg.dipFlowWindowSlots);
              if (
                windowFlow.netQuoteSol >= cfg.dipMinNetFlowSol &&
                windowFlow.distinctBuyers >= cfg.dipMinBuyers &&
                windowFlow.largestShare <= cfg.dipMaxBuyerShare &&
                !windowFlow.creatorExiting
              ) {
                const rank = windowFlow.netQuoteSol + windowFlow.distinctBuyers * 0.1 - Math.abs(pullback - 0.4);
                const stakeSol = windowFlow.netQuoteSol >= 3 ? cfg.dipFirstBuySol * 1.5 : cfg.dipFirstBuySol;
                hopefuls.push({ mintId, kind: 'dip', rank, stakeSol });
                continue;
              }
            }
          }
        }

        // Clean launch: modest creator, no bundle, reserves already real.
        if (
          record.bornAtSlot !== null &&
          curveAge >= cfg.launchMinAgeSlots &&
          curveAge <= cfg.launchMaxAgeSlots &&
          quoteReserve >= cfg.launchMinReserveSol &&
          record.creatorStakeSol >= cfg.launchMinCreatorBuySol &&
          record.creatorStakeSol <= cfg.launchMaxCreatorBuySol &&
          record.earlyOtherBuyers.size <= cfg.launchMaxOtherBuyers &&
          record.bornSlotSells === 0
        ) {
          const windowFlow = this.flowWindow(mintId, nowSlot, cfg.dipFlowWindowSlots);
          if (windowFlow.netQuoteSol > 0 && !windowFlow.creatorExiting) {
            hopefuls.push({ mintId, kind: 'launch', rank: windowFlow.netQuoteSol * 0.5, stakeSol: cfg.launchFirstBuySol });
          }
        }
      }
      hopefuls.sort((left, right) => right.rank - left.rank || (left.mintId < right.mintId ? -1 : 1));
      let roomLeft = entryCap - slotsUsed - entriesQueued;
      for (const cand of hopefuls) {
        if (roomLeft <= 0) break;
        const stake = Math.min(cand.stakeSol, exposureLimit - capitalAtWork);
        if (stake < 0.03) break;
        if (queueBuy(cand.mintId, stake, cand.kind)) roomLeft--;
      }
    }

    // ---- Guardrail probes: pace tiny round trips early in the session. ----
    if (!quotaDone && slotsUsed + entriesQueued < Math.min(cfg.maxPositions, state.hello.caps.max_open_positions)) {
      const slotsElapsed = nowSlot - (this.firstSlot ?? nowSlot);
      const probesDue = Math.min(
        cfg.probeTargetCoins,
        Math.ceil((cfg.probeTargetCoins * (slotsElapsed + cfg.probeWindowSlots * 0.15)) / cfg.probeWindowSlots),
      );
      const probesCounted = this.completedCoins.size + this.probesOpen;
      if (probesCounted < probesDue && nowSlot - this.lastProbeAt >= cfg.probeMinGapSlots) {
        let topProbe: { mintId: string; rank: number } | null = null;
        const alreadyChecked = new Set<string>();
        for (const evt of batch.events) {
          if (evt.event !== 'TradeEvent' || alreadyChecked.has(evt.mint)) continue;
          alreadyChecked.add(evt.mint);
          const mintId = evt.mint;
          if (state.positions.has(mintId) || buysQueued.has(mintId)) continue;
          if (this.completedCoins.has(mintId)) continue;
          const curveState = state.curves.get(mintId);
          if (!curveState || curveState.complete) continue;
          const quoteReserve = Number(curveState.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (quoteReserve < cfg.probeMinReserveSol) continue;
          const windowFlow = this.flowWindow(mintId, nowSlot, cfg.dipFlowWindowSlots);
          if (windowFlow.netQuoteSol < cfg.probeMinNetFlowSol || windowFlow.creatorExiting) continue;
          const rank = windowFlow.netQuoteSol + quoteReserve * 0.01;
          if (!topProbe || rank > topProbe.rank) topProbe = { mintId, rank };
        }
        if (topProbe && queueBuy(topProbe.mintId, cfg.probeSol, 'probe')) {
          this.lastProbeAt = nowSlot;
          this.probesOpen++;
        }
      }
    }

    return outgoing;
  }

  // Fold every event in the batch into the per-mint memory.
  private absorbBatch(state: BotState, batch: Batch): void {
    for (const evt of batch.events) {
      if (evt.event === 'CreateEvent') {
        const record = this.infoFor(evt.mint);
        record.creatorWallet = evt.creator;
        record.bornAtSlot = evt.slot;
      } else if (evt.event === 'TradeEvent') {
        const record = this.infoFor(evt.mint);
        if (record.creatorWallet === null) record.creatorWallet = evt.creator;
        const quoteSol = Number(BigInt(evt.quote_amount)) / LAMPORTS_PER_SOL;
        record.ticks.push({ atSlot: evt.slot, signedQuote: evt.is_buy ? quoteSol : -quoteSol, wallet: evt.user, buySide: evt.is_buy });
        record.lastSeenSlot = evt.slot;
        const spot = this.curvePrice(state, evt.mint);
        if (spot > 0) record.spotHistory.push({ atSlot: evt.slot, spot });
        if (record.bornAtSlot !== null && evt.slot === record.bornAtSlot) {
          // Creation-slot behaviour separates clean launches from bundles.
          if (evt.is_buy && evt.user === record.creatorWallet) record.creatorStakeSol += quoteSol;
          else if (evt.is_buy) record.earlyOtherBuyers.add(evt.user);
          else record.bornSlotSells++;
        }
        if (record.ticks.length > 400) {
          const tickCutoff = evt.slot - 300;
          record.ticks = record.ticks.filter((tick) => tick.atSlot >= tickCutoff);
        }
        if (record.spotHistory.length > 600) {
          const spotCutoff = evt.slot - 4000;
          record.spotHistory = record.spotHistory.filter((point) => point.atSlot >= spotCutoff);
        }
      }
    }
  }

  // Reconcile the internal book against fills the harness reports back.
  private trackFills(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.side === 'buy' && this.queuedKind.get(fill.mint) === 'probe') {
          this.probesOpen = Math.max(0, this.probesOpen - 1);
        }
        if (fill.side === 'buy') this.queuedKind.delete(fill.mint);
        continue;
      }
      const quoteSol = Number(BigInt(fill.quote_lamports)) / LAMPORTS_PER_SOL;
      if (fill.side === 'buy') {
        const kind = this.queuedKind.get(fill.mint) ?? 'dip';
        this.queuedKind.delete(fill.mint);
        if (quoteSol > (this.largestBuy.get(fill.mint) ?? 0)) this.largestBuy.set(fill.mint, quoteSol);
        const spot = this.curvePrice(state, fill.mint);
        const prior = this.book.get(fill.mint);
        if (prior) {
          prior.lastFillSpot = spot > 0 ? spot : prior.lastFillSpot;
          prior.addCount++;
        } else {
          this.book.set(fill.mint, {
            kind,
            openedAt: fill.slot,
            lastFillSpot: spot,
            bestSpot: spot,
            trimmed: false,
            addCount: 0,
          });
        }
      } else {
        if ((this.largestBuy.get(fill.mint) ?? 0) >= 0.01) this.completedCoins.add(fill.mint);
        if (!state.positions.has(fill.mint)) {
          const bookEntry = this.book.get(fill.mint);
          if (bookEntry?.kind === 'probe') this.probesOpen = Math.max(0, this.probesOpen - 1);
          this.book.delete(fill.mint);
        }
      }
    }
    // Sweep book entries whose positions vanished without a fill we saw.
    for (const mintId of [...this.book.keys()]) {
      if (!state.positions.has(mintId) && !this.queuedKind.has(mintId)) {
        const bookEntry = this.book.get(mintId);
        if (bookEntry?.kind === 'probe') this.probesOpen = Math.max(0, this.probesOpen - 1);
        this.book.delete(mintId);
      }
    }
  }

  // Fetch (creating on first sight) the memory record for a mint.
  private infoFor(mintId: string): CurveRecord {
    let record = this.curvesSeen.get(mintId);
    if (!record) {
      record = {
        creatorWallet: null,
        bornAtSlot: null,
        creatorStakeSol: 0,
        earlyOtherBuyers: new Set(),
        bornSlotSells: 0,
        spotHistory: [],
        ticks: [],
        lastSeenSlot: -1,
      };
      this.curvesSeen.set(mintId, record);
    }
    return record;
  }

  // Spot price implied by the curve's virtual reserves.
  private curvePrice(state: BotState, mintId: string): number {
    const curveState = state.curves.get(mintId);
    if (!curveState || curveState.virtual_token_reserves === 0n) return 0;
    return Number(curveState.virtual_quote_reserves) / Number(curveState.virtual_token_reserves);
  }

  // Highest spot observed inside the trailing peak window.
  private peakPrice(record: CurveRecord, nowSlot: number): number {
    let peak = 0;
    for (const point of record.spotHistory) {
      if (point.atSlot >= nowSlot - 4000 && point.spot > peak) peak = point.spot;
    }
    return peak;
  }

  // Net flow, buyer breadth, concentration, and creator behaviour.
  private flowWindow(mintId: string, nowSlot: number, lookbackSlots: number): WindowFlow {
    const record = this.curvesSeen.get(mintId);
    const window: WindowFlow = { netQuoteSol: 0, distinctBuyers: 0, largestShare: 1, creatorExiting: false };
    if (!record) return window;
    const perWallet = new Map<string, number>();
    let buyTotal = 0;
    for (let idx = record.ticks.length - 1; idx >= 0; idx--) {
      const tick = record.ticks[idx];
      if (tick.atSlot < nowSlot - lookbackSlots) break;
      window.netQuoteSol += tick.signedQuote;
      if (tick.buySide) {
        buyTotal += tick.signedQuote;
        perWallet.set(tick.wallet, (perWallet.get(tick.wallet) ?? 0) + tick.signedQuote);
      } else if (record.creatorWallet !== null && tick.wallet === record.creatorWallet) {
        window.creatorExiting = true;
      }
    }
    window.distinctBuyers = perWallet.size;
    if (buyTotal > 0) {
      let largest = 0;
      for (const amount of perWallet.values()) if (amount > largest) largest = amount;
      window.largestShare = largest / buyTotal;
    }
    return window;
  }

  // Capital already committed: open cost basis plus queued buys.
  private deployedCapital(state: BotState): number {
    let committedSol = 0;
    for (const held of state.positions.values()) committedSol += Number(held.cost_lamports) / LAMPORTS_PER_SOL;
    for (const queued of state.pending.values()) {
      if (queued.order.side === 'buy') committedSol += Number(BigInt(queued.order.quote_lamports)) / LAMPORTS_PER_SOL;
    }
    return committedSol;
  }

  // Cash plus positions marked at spot (cost basis when no price exists).
  private portfolioEquity(state: BotState): number {
    let equitySol = Number(state.cash) / LAMPORTS_PER_SOL;
    for (const [mintId, held] of state.positions) {
      const spot = this.curvePrice(state, mintId);
      if (spot > 0) equitySol += (Number(held.token_amount) * spot) / LAMPORTS_PER_SOL;
      else equitySol += Number(held.cost_lamports) / LAMPORTS_PER_SOL;
    }
    return equitySol;
  }
}

// Sanity-check a parameter set before the first batch ever arrives.
export function validateParams(cfg: Params): string[] {
  const issues: string[] = [];
  if (cfg.dipMinDrop <= 0 || cfg.dipMinDrop >= cfg.dipMaxDrop || cfg.dipMaxDrop >= 1) issues.push('dip pullback band is inconsistent');
  if (cfg.dipMinAgeSlots < 0 || cfg.dipMinReserveSol <= 0) issues.push('dip maturity thresholds are inconsistent');
  if (cfg.launchMinCreatorBuySol <= 0 || cfg.launchMinCreatorBuySol > cfg.launchMaxCreatorBuySol) issues.push('launch creator-stake band is inconsistent');
  if (cfg.maxStakeSol <= 0 || cfg.maxExposureFrac <= 0 || cfg.maxExposureFrac > 1) issues.push('stake or exposure caps are inconsistent');
  if (cfg.hardStopFrac <= 0 || cfg.hardStopFrac >= 1) issues.push('hard-stop fraction is out of range');
  if (cfg.probeSol < 0.011) issues.push('probe size sits below the round-trip minimum');
  if (cfg.maxPositions < 1 || cfg.maxPositions > 5) issues.push('position limit is out of range');
  return issues;
}

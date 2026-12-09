// Six-hour pump.fun paper bot.
//
// Speaks the house replay wire (agent-fun/replay/v2) straight on stdin/stdout:
// one JSON line in per harness message (hello, batch, done), one JSON reply
// line out per batch. No dependencies, no network, no clock, no randomness --
// every decision is a pure function of the messages seen so far, so two runs
// over the same data produce the same replies.
//
// Idea, in one paragraph: pump.fun coins live fast and die fast, so this bot
// never chases a coin at birth and never marries one either. It waits until a
// fresh curve has shown a real lift (price up at least a fifth from its
// low over the last 25 trades, and sitting near that window's high, so a
// dead-cat bounce off a dumped bottom does not count), takes a small
// fixed-size bite, and then lets the
// exit rules do the work: bank the move at +30%, cut it at -18%, or bail when
// the price gives back a fifth of its peak. Small bites across many coins
// keep any single rug from hurting and clear the "many coins, real round
// trips" bar with room to spare.
//
// Run it: node main.ts   (Node 22 or newer; types are stripped, no build step)

const LAMPORTS_PER_SOL = 1_000_000_000n;

// --- knobs (all in whole numbers; bps = hundredths of a percent) ------------
// How much SOL one fresh bite spends.
const BITE_LAMPORTS = 120_000_000n; // 0.12 SOL
// How many recent trade prices the entry lift is measured over.
const WINDOW_TRADES = 25;
// Entry needs the price this far above the window low...
const LIFT_BPS = 2000; // +20%
// ...and this close to the window high, so a bounce off the bottom after a
// dump does not look like momentum.
const NEAR_HIGH_BPS = 500; // within 5% of the window high
// Smallest real SOL sitting in a curve before it counts as having traction.
const MIN_REAL_QUOTE = 500_000_000n; // 0.5 SOL
// How many trades a curve must have printed before it can be bought.
const MIN_TRADES_TO_ENTER = 4;
// Exits, measured against the average cost of the tokens still held.
const TAKE_PROFIT_BPS = 3000; // +30%
const STOP_LOSS_BPS = 1800; // -18%
// Give back this much from the best price since entry and the trade is over.
const TRAIL_GIVEBACK_BPS = 2000; // -20% from peak
// A position that has drifted sideways for this many of the coin's trades
// gets closed so the cash can work somewhere livelier.
const STALE_AFTER_TRADES = 400;
// Never let one batch carry more orders than this, whatever the caps say.
const ORDERS_PER_BATCH_CAP = 8;
// Keep this much cash untouched so a sell never strands the bot broke.
const CASH_FLOOR_LAMPORTS = 500_000_000n; // 0.5 SOL
// How much worse than the decision-time price a fill may be before it is refused.
const SLIPPAGE_BPS = 1000; // 10%

// --- tiny helpers -----------------------------------------------------------

type U64 = string;

function big(x: U64): bigint {
  return BigInt(x);
}

/** Is fraction a/b at least (10000 + bps)/10000 of fraction c/d? Exact, no floats. */
function atLeastRatio(a: bigint, b: bigint, c: bigint, d: bigint, bps: number): boolean {
  if (b <= 0n || d <= 0n || c <= 0n) return false;
  return a * d * 10000n >= c * b * BigInt(10000 + bps);
}

/** Is fraction a/b at most (10000 - bps)/10000 of fraction c/d? */
function atMostRatio(a: bigint, b: bigint, c: bigint, d: bigint, bps: number): boolean {
  if (b <= 0n || d <= 0n || c <= 0n) return false;
  return a * d * 10000n <= c * b * BigInt(10000 - bps);
}

// --- per-coin memory --------------------------------------------------------

interface Coin {
  mint: string;
  vToken: bigint;
  vQuote: bigint;
  realQuote: bigint;
  trades: number;
  complete: boolean;
  // Recent trade prices, oldest first, each as (quote, token); at most
  // WINDOW_TRADES long. The entry lift is measured against the low of this
  // window -- a bounce off an ancient bottom does not count as momentum.
  window: Array<[bigint, bigint]>;
  // Best price seen since the current position opened (0/0 = none yet).
  peakQuote: bigint;
  peakToken: bigint;
  tradesAtEntry: number;
  lastTradeWasBuy: boolean;
  seen: boolean;
}

interface Holding {
  tokens: bigint;
  cost: bigint;
}

// --- bot --------------------------------------------------------------------

interface HelloMsg {
  type: "hello";
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  latency_slots: number;
  fees: { base_fee_lamports: U64; priority_fee_lamports: U64 };
}

interface BatchMsg {
  type: "batch";
  seq: number;
  slot: number;
  events: any[];
  marks: any[];
  fills: any[];
  account: { cash_lamports: U64; positions: { mint: string; token_amount: U64; cost_lamports: U64 }[] };
}

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: U64; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: U64; max_slippage_bps: number };

class Bot {
  private hello: HelloMsg | null = null;
  private cash = 0n;
  private coins = new Map<string, Coin>();
  private holdings = new Map<string, Holding>();
  private pendingBuy = new Set<string>();
  private pendingSell = new Set<string>();
  private nextId = 1;

  private txFee(): bigint {
    const h = this.hello!;
    return big(h.fees.base_fee_lamports) + big(h.fees.priority_fee_lamports);
  }

  private coin(mint: string): Coin {
    let c = this.coins.get(mint);
    if (!c) {
      c = {
        mint,
        vToken: 0n,
        vQuote: 0n,
        realQuote: 0n,
        trades: 0,
        complete: false,
        window: [],
        peakQuote: 0n,
        peakToken: 0n,
        tradesAtEntry: 0,
        lastTradeWasBuy: false,
        seen: false,
      };
      this.coins.set(mint, c);
    }
    return c;
  }

  private noteReserves(c: Coin, vToken: bigint, vQuote: bigint, realQuote: bigint): void {
    c.vToken = vToken;
    c.vQuote = vQuote;
    c.realQuote = realQuote;
    if (vToken > 0n && vQuote > 0n) {
      c.seen = true;
      const held = this.holdings.get(c.mint);
      if (held) {
        // New peak since entry: the price beat every price since we bought.
        if (c.peakQuote === 0n || vQuote * c.peakToken > c.peakQuote * vToken) {
          c.peakQuote = vQuote;
          c.peakToken = vToken;
        }
      }
    }
  }

  /** Record one trade's post-trade price into the rolling window. */
  private noteTrade(c: Coin): void {
    if (c.vToken <= 0n || c.vQuote <= 0n) return;
    c.window.push([c.vQuote, c.vToken]);
    while (c.window.length > WINDOW_TRADES) c.window.shift();
  }

  /** Lowest and highest price in the rolling window, each as (quote, token). */
  private windowLowHigh(c: Coin): [[bigint, bigint], [bigint, bigint]] | null {
    if (c.window.length === 0) return null;
    let low = c.window[0];
    let high = c.window[0];
    for (const p of c.window) {
      if (p[0] * low[1] < low[0] * p[1]) low = p;
      if (p[0] * high[1] > high[0] * p[1]) high = p;
    }
    return [low, high];
  }

  private applyBatch(b: BatchMsg): void {
    // Fills first: pending orders leave the pending sets.
    for (const f of b.fills ?? []) {
      if (f.side === "buy") this.pendingBuy.delete(f.mint);
      else this.pendingSell.delete(f.mint);
    }
    // Account is the truth about cash and holdings.
    this.cash = big(b.account.cash_lamports);
    this.holdings.clear();
    for (const p of b.account.positions ?? []) {
      const tokens = big(p.token_amount);
      if (tokens > 0n) this.holdings.set(p.mint, { tokens, cost: big(p.cost_lamports) });
    }
    // Marks refresh reserves for coins we hold or have orders in.
    for (const m of b.marks ?? []) {
      const c = this.coins.get(m.mint);
      if (!c) continue;
      this.noteReserves(c, big(m.virtual_token_reserves), big(m.virtual_quote_reserves), big(m.real_quote_reserves));
    }
    // Events in chain order.
    for (const e of b.events ?? []) {
      if (e.event === "CreateEvent") {
        const c = this.coin(e.mint);
        this.noteReserves(c, big(e.virtual_token_reserves), big(e.virtual_quote_reserves), 0n);
      } else if (e.event === "TradeEvent") {
        const c = this.coin(e.mint);
        this.noteReserves(c, big(e.virtual_token_reserves), big(e.virtual_quote_reserves), big(e.real_quote_reserves));
        c.trades += 1;
        c.lastTradeWasBuy = e.is_buy === true;
        this.noteTrade(c);
      } else if (e.event === "CompleteEvent") {
        const c = this.coin(e.mint);
        c.complete = true;
      }
    }
    // A fresh position resets its peak to the current price.
    for (const [mint, h] of this.holdings) {
      const c = this.coins.get(mint);
      if (!c) continue;
      if (c.peakQuote === 0n && c.vToken > 0n && c.vQuote > 0n) {
        c.peakQuote = c.vQuote;
        c.peakToken = c.vToken;
        c.tradesAtEntry = c.trades;
      }
    }
  }

  /** Price of a coin, as (quote, token); null when unknown. */
  private price(c: Coin): [bigint, bigint] | null {
    if (c.vToken <= 0n || c.vQuote <= 0n) return null;
    return [c.vQuote, c.vToken];
  }

  /** Should the whole position in this coin be sold now? */
  private exitNow(c: Coin, h: Holding): boolean {
    const p = this.price(c);
    if (!p) return false;
    const [q, t] = p;
    // Cost per token still held, as (cost, tokens).
    if (h.tokens <= 0n || h.cost <= 0n) return false;
    // Take profit: mark at least +30% over cost per token.
    if (atLeastRatio(q, t, h.cost, h.tokens, TAKE_PROFIT_BPS)) return true;
    // Stop loss: mark at least -18% under cost per token.
    if (atMostRatio(q, t, h.cost, h.tokens, STOP_LOSS_BPS)) return true;
    // Trailing stop: mark gave back 20% from the peak since entry.
    if (c.peakQuote > 0n && atMostRatio(q, t, c.peakQuote, c.peakToken, TRAIL_GIVEBACK_BPS)) return true;
    // Stale: many trades since entry and still basically flat.
    if (
      c.trades - c.tradesAtEntry >= STALE_AFTER_TRADES &&
      !atLeastRatio(q, t, h.cost, h.tokens, 500)
    ) {
      return true;
    }
    return false;
  }

  /** Is this coin a fresh buy right now? */
  private enterNow(c: Coin): boolean {
    if (c.complete || !c.seen) return false;
    if (c.trades < MIN_TRADES_TO_ENTER) return false;
    if (c.realQuote < MIN_REAL_QUOTE) return false;
    if (!c.lastTradeWasBuy) return false;
    if (this.holdings.has(c.mint)) return false;
    if (this.pendingBuy.has(c.mint)) return false;
    const p = this.price(c);
    if (!p) return false;
    const [q, t] = p;
    const lh = this.windowLowHigh(c);
    if (!lh) return false;
    const [[lq, lt], [hq, ht]] = lh;
    // Price at least +20% above the recent low...
    if (!atLeastRatio(q, t, lq, lt, LIFT_BPS)) return false;
    // ...and within 5% of the recent high: rising, not bouncing off a bottom.
    if (q * ht * 10000n < hq * t * BigInt(10000 - NEAR_HIGH_BPS)) return false;
    return true;
  }

  decide(b: BatchMsg): Order[] {
    this.applyBatch(b);
    const h = this.hello!;
    const orders: Order[] = [];
    const cap = Math.max(
      0,
      Math.min(h.caps.max_orders_per_batch, ORDERS_PER_BATCH_CAP),
    );
    const id = (): string => `o${this.nextId++}`;

    // 1) Exits first: free cash and cut losers before opening anything new.
    for (const [mint, held] of this.holdings) {
      if (orders.length >= cap) break;
      if (this.pendingSell.has(mint)) continue;
      const c = this.coins.get(mint);
      if (!c || c.complete) continue;
      if (!this.exitNow(c, held)) continue;
      orders.push({
        side: "sell",
        client_id: id(),
        mint,
        token_amount: held.tokens.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      this.pendingSell.add(mint);
    }

    // 2) Entries: small bites into coins showing a real lift.
    const maxPositions = h.caps.max_open_positions;
    const openCount = this.holdings.size + this.pendingBuy.size;
    if (openCount < maxPositions) {
      const txFee = this.txFee();
      // The most one batch's buys on a coin may spend together.
      const orderBps = BigInt(h.caps.max_order_bps_of_real_reserve);
      let freeCash = this.cash - CASH_FLOOR_LAMPORTS;
      for (const c of this.coins.values()) {
        if (orders.length >= cap) break;
        if (this.holdings.size + this.pendingBuy.size >= maxPositions) break;
        if (!this.enterNow(c)) continue;
        const sizeCap = (c.realQuote * orderBps) / 10000n;
        let size = BITE_LAMPORTS;
        if (size > sizeCap) size = sizeCap;
        if (size > freeCash - txFee) size = freeCash - txFee;
        if (size <= 0n) continue;
        // A bite smaller than 0.01 SOL is not worth the fees or the bar.
        if (size < 10_000_000n) continue;
        orders.push({
          side: "buy",
          client_id: id(),
          mint: c.mint,
          quote_lamports: size.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        this.pendingBuy.add(c.mint);
        freeCash -= size + txFee;
      }
    }

    return orders;
  }

  setHello(hello: HelloMsg): void {
    this.hello = hello;
    this.cash = big(hello.capital.lamports);
  }
}

// --- wire loop: newline-delimited JSON on stdin, one reply per batch --------

async function main(): Promise<void> {
  const bot = new Bot();
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += chunk.toString("utf8");
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line === "") continue;
      const msg = JSON.parse(line);
      if (msg.type === "hello") {
        if (msg.protocol !== "agent-fun/replay/v2") {
          throw new Error(`unsupported protocol: ${msg.protocol}`);
        }
        bot.setHello(msg as HelloMsg);
      } else if (msg.type === "batch") {
        const orders = bot.decide(msg as BatchMsg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      } else {
        throw new Error(`unknown message type: ${msg.type}`);
      }
    }
  }
  throw new Error("input ended before done");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

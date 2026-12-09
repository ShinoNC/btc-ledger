// BTC Ledger bot: EMA trend-following on alt/BTC with a 0.5% confirmation
// band, plus a late eligibility probe (step 220, 20% ETH, held to the end).
// See STRATEGY.md for the full rationale and the measured backtests.
//
// Protocol: one JSON candle per stdin line, one JSON decision per line.
// Prices are integer strings in pBTC (1 BTC = 10^12 pBTC). All ledger math
// is exact BigInt; only the EMA indicators use float closes. The bot is
// deterministic: no randomness, no clock, no network, no environment reads.

const PBTC = 10n ** 12n;
const STEP_MS = 15 * 60 * 1000;
const FEE_BPS = 30n;
const BPS = 10000n;
const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];

const FAST = 12;
const SLOW = 24;
const BAND = 0.005;
const BUY_PCT = 30;
const PROBE_STEP = 220;
const PROBE_PCT = 20;
const PROBE_ASSET: Asset = "ETH";

function afterFee(x: bigint): bigint {
  return (x * (BPS - FEE_BPS)) / BPS;
}

function value(qty: bigint, price: bigint): bigint {
  return (qty * price) / PBTC;
}

// EMA over a float series, seeded on the first value, same recurrence as the
// reference backtest: e = x*k + e*(1-k), k = 2/(n+1). Returns null when the
// series is shorter than n.
function ema(series: number[], n: number): number | null {
  if (series.length < n) return null;
  const k = 2 / (n + 1);
  let e = series[0];
  for (let i = 1; i < series.length; i++) {
    e = series[i] * k + e * (1 - k);
  }
  return e;
}

type Pending = { side: "buy" | "sell"; amount: bigint; t: number } | null;

const btc = { v: PBTC };
const qty = new Map<Asset, bigint>(ASSETS.map((a) => [a, 0n]));
const pending = new Map<Asset, Pending>(ASSETS.map((a) => [a, null]));
const latest = new Map<Asset, bigint>();
const closes = new Map<Asset, number[]>(ASSETS.map((a) => [a, []]));
let peak = PBTC;
let equity = PBTC;
let filled = 0;
let probeAsset: Asset | null = null;
let lineIndex = 0;

function recomputeEquity(): void {
  let e = btc.v;
  for (const a of ASSETS) {
    const q = qty.get(a)!;
    if (q > 0n) e += value(q, latest.get(a)!);
  }
  equity = e;
  if (e > peak) peak = e;
}

// Apply (or reject) a pending order for this asset at the current line's
// open. Returns true when an order filled.
function applyPending(a: Asset, cd: { t: number; o: bigint }): boolean {
  const p = pending.get(a)!;
  if (p === null) return false;
  pending.set(a, null);
  if (cd.t !== p.t + STEP_MS) return false; // no next-step candle: rejected
  if (p.side === "buy") {
    const q = (afterFee(p.amount) * PBTC) / cd.o;
    if (q > 0n) {
      btc.v -= p.amount;
      qty.set(a, qty.get(a)! + q);
      return true;
    }
    return false; // zero-qty buy: the engine rejects it, no fill
  } else {
    const gross = value(p.amount, cd.o);
    btc.v += afterFee(gross);
    qty.set(a, qty.get(a)! - p.amount);
    return true;
  }
}

function isFlat(): boolean {
  for (const a of ASSETS) {
    if (qty.get(a)! > 0n) return false;
    if (pending.get(a) !== null) return false;
  }
  return true;
}

function decide(cd: { asset: Asset; t: number; o: bigint; c: bigint }): string {
  const a = cd.asset;
  const step = Math.floor(lineIndex / 3);

  // 1) Mirror the ledger: fill (or reject) any pending order at this open.
  if (applyPending(a, cd)) filled += 1;

  // 2) Record the new close.
  latest.set(a, cd.c);
  closes.get(a)!.push(Number(cd.c) / 1e12);
  recomputeEquity();

  // 3) Probe position: hold it to the end, never exit on the trend signal.
  if (probeAsset !== null && a === probeAsset && qty.get(a)! > 0n) {
    return '{"action":"hold"}';
  }

  // 4) Eligibility probe: if no trade has filled by step 220 and the book is
  // flat, buy 20% of ETH (the lowest-volatility alt vs BTC) and hold it.
  if (step >= PROBE_STEP && filled === 0 && probeAsset === null && isFlat()) {
    if (a === PROBE_ASSET) {
      probeAsset = PROBE_ASSET;
      const amount = (equity * BigInt(PROBE_PCT)) / 100n;
      pending.set(a, { side: "buy", amount, t: cd.t });
      return `{"action":"buy","pct":${PROBE_PCT}}`;
    }
    return '{"action":"hold"}';
  }

  // 5) Trend signal: EMA(12) vs EMA(24) with a 0.5% confirmation band.
  const cs = closes.get(a)!;
  const fast = ema(cs, FAST);
  const slow = ema(cs, SLOW);
  if (fast === null || slow === null) return '{"action":"hold"}';
  const held = qty.get(a)! > 0n;
  if (fast > slow * (1 + BAND) && !held) {
    const amount = (equity * BigInt(BUY_PCT)) / 100n;
    pending.set(a, { side: "buy", amount, t: cd.t });
    return `{"action":"buy","pct":${BUY_PCT}}`;
  }
  if (fast < slow * (1 - BAND) && held) {
    const want = equity; // sell 100% of holdings
    let q = (want * PBTC) / cd.c;
    const left = qty.get(a)!;
    if (q > left) q = left;
    pending.set(a, { side: "sell", amount: q, t: cd.t });
    return '{"action":"sell","pct":100}';
  }
  return '{"action":"hold"}';
}

// Lockstep stdin/stdout: one decision per input line, in order.
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line === "") continue;
    let out = '{"action":"hold"}';
    try {
      const cd = JSON.parse(line) as {
        asset: string;
        t: number;
        open: string;
        high: string;
        low: string;
        close: string;
        volume: string;
      };
      if (
        (cd.asset === "ETH" || cd.asset === "SOL" || cd.asset === "RAY") &&
        typeof cd.t === "number" &&
        typeof cd.open === "string" &&
        typeof cd.close === "string"
      ) {
        out = decide({
          asset: cd.asset as Asset,
          t: cd.t,
          o: BigInt(cd.open),
          c: BigInt(cd.close),
        });
      }
    } catch {
      out = '{"action":"hold"}';
    }
    lineIndex += 1;
    process.stdout.write(out + "\n");
  }
});
process.stdin.on("end", () => {
  // Any trailing partial line without a newline is not a complete candle;
  // the harness closes stdin only after the last decision, so nothing to do.
});

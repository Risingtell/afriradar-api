// Caps on the public RPC relay (/rpc and /rpc/mainnet in src/app.ts). The relay reads through the
// same keyed RPC plan the facilitator settles payments with: about 10 requests a second and a monthly
// allowance of credits, one credit per read. So the relay has three kinds of cap:
// - Per address, a burst cap: requests every 10 seconds, counted by Cloudflare's rate-limit binding
//   (wrangler.toml [[ratelimits]]) in memory at each location. Cloudflare counts approximately and
//   locally, so this is a coarse guard against floods at most: the daily caps below hold the budget.
// - Per address, daily allowances of reads, for each network and each kind of read: ledger reads
//   (getSignaturesForAddress and getTransaction, which a recount makes) and payment reads
//   (everything else, which building a payment on the page makes).
// - For the relay as a whole, a daily ceiling on each of those, so no number of addresses can spend
//   the credits the payments need. Each ceiling is at least twice one address's allowance (ten times
//   for payment reads), so one address alone can never reach it, and devnet traffic never closes
//   mainnet. Many addresses together can reach a ceiling and close that part of the relay until
//   00:00 UTC; that is the price of the credits never running out, which would stop every payment.
// The daily counts live in D1 but are written in batches: each isolate adds up reads in memory and
// writes a relay-wide count every 25 reads and an address's every 50. Writes follow reads, never a
// clock, and the ceilings cap the reads, so the relay writes at most about 1,500 D1 rows a day
// whatever the traffic. Reads not yet written are lost if the isolate stops: fewer than 50 a count.
// When the relay refuses, the page reads devnet through Solana's public RPC instead (web/rpc.ts).
// Without the binding (tests, local dev), or when a check fails, the request goes through: a broken
// limiter must not take the relay down.
import type { Db } from "./db.js";
import { bump, dayOf } from "./limits.js";

/** The part of a Cloudflare rate-limit binding used here. */
export type Limiter = { limit(options: { key: string }): Promise<{ success: boolean }> };
export type RelayNet = "devnet" | "mainnet";
export type ReadKind = "ledger" | "payment";

// RELAY_WINDOW_SECONDS and RELAY_REQUESTS_PER_WINDOW must match wrangler.toml (test/relaycap.test.ts reads it).
export const RELAY_WINDOW_SECONDS = 10;
export const RELAY_REQUESTS_PER_WINDOW = 50;
/**
 * Reads a day through the relay: what one address may make, and what the relay makes for all
 * visitors together. The four relay ceilings add up to 25,000 reads a day, about 775,000 credits in
 * a month, which leaves the rest of the plan's 1,000,000 for the payments themselves.
 * A full recount reads every transaction that paid the treasury. On 18 December 2026 that was 1,743
 * on devnet, growing by about 30 a day, and 9 on mainnet. So the devnet ledger allowance fits two
 * recounts until late February 2027 and one until about August 2027: before then, recounts need to
 * cost fewer reads (for example by caching transactions, which never change), or this must grow.
 * A payment built on the page takes two to five payment reads (blockhash, mint, slot) and its balance
 * line one more, so 300 covers dozens of payments a day from one address.
 */
export const RELAY_DAILY: Record<RelayNet, Record<ReadKind, { perAddress: number; relay: number }>> = {
  devnet: { ledger: { perAddress: 8_000, relay: 16_000 }, payment: { perAddress: 300, relay: 5_000 } },
  mainnet: { ledger: { perAddress: 500, relay: 1_000 }, payment: { perAddress: 300, relay: 3_000 } },
};
/** The reads a ledger recount makes; every other allowed method is a payment read. */
export const LEDGER_METHODS: ReadonlySet<string> = new Set(["getSignaturesForAddress", "getTransaction"]);

const fmt = (n: number) => n.toLocaleString("en-US");
export const RELAY_BURST_NOTE = `Too many relay requests from this address at once: each address may send ${RELAY_REQUESTS_PER_WINDOW} every ${RELAY_WINDOW_SECONDS} seconds. Wait a few seconds and try again.`;
export const addressNote = (net: RelayNet, kind: ReadKind) =>
  `This address has made today's ${fmt(RELAY_DAILY[net][kind].perAddress)} ${kind} reads on ${net} through the relay. It opens again at 00:00 UTC. Until then, read through another Solana RPC.`;
export const ceilingNote = (net: RelayNet, kind: ReadKind) =>
  `The relay has made today's ${kind} reads on ${net} for all visitors. It opens again at 00:00 UTC. Until then, read through another Solana RPC.`;

/** `limit` says which cap refused: "burst" passes in seconds, "daily" at 00:00 UTC. */
export type RelayVerdict = { ok: true } | { ok: false; limit: "burst" | "daily"; retryAfter: number; message: string };

/** Who a request counts against: its IP address, or for IPv6 its /64 network, since one home or phone is usually given a whole /64. */
export function visitorOf(ip: string | null | undefined): string {
  const raw = (ip ?? "").trim().toLowerCase();
  if (!raw) return "unknown";
  const mapped = raw.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  if (!raw.includes(":")) return raw;
  const halves = raw.split("::");
  if (halves.length > 2) return raw;
  const groups = (s: string) => (s ? s.split(":") : []);
  const width = (xs: string[]) => xs.reduce((n, x) => n + (x.includes(".") ? 2 : 1), 0); // a trailing IPv4 fills two groups
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - width(head) - width(tail) : 0;
  if (fill < 0) return raw;
  const first = [...head, ...Array<string>(fill).fill("0"), ...tail].slice(0, 4);
  if (first.length < 4 || first.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return raw;
  return `${first.map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

const NS = "relay";
/** Unsent reads that make a D1 write: for a relay-wide count, and for an address's. */
const WRITE_RELAY_EVERY = 25;
const WRITE_ADDRESS_EVERY = 50;

/** One daily count as this isolate sees it: what D1 last said, plus reads on their way there or not yet sent. */
type Tally = { total: number; inflight: number; pending: number };
const seen = (t: Tally) => t.total + t.inflight + t.pending;

const untilMidnight = (now: Date) => Math.max(1, Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000));

let warned = false;
async function allows(limiter: Limiter, key: string): Promise<boolean> {
  try {
    return (await limiter.limit({ key })).success;
  } catch (e) {
    if (!warned) {
      warned = true; // once per isolate: enough for the logs to show the limiter is down
      console.warn("relay burst limiter failed, so requests go through:", e instanceof Error ? e.message : e);
    }
    return true;
  }
}

/** The relay's caps, with this isolate's daily counts. One per app, so the counts last as long as the isolate. */
export class RelayCaps {
  private tallies = new Map<string, Tally>();
  private loading = new Map<string, Promise<Tally>>();

  /** `maxKeys` bounds the counts held in memory; past it, addresses with nothing left to write go first. */
  constructor(private db: Db, private o: { requests?: Limiter; maxKeys?: number } = {}) {}

  /** Whether one more relay request may go through: `methods` are its JSON-RPC calls. If not, when to come back and why. */
  async check(visitor: string, methods: string[], net: RelayNet, now: Date): Promise<RelayVerdict> {
    if (this.o.requests && !(await allows(this.o.requests, visitor))) return { ok: false, limit: "burst", retryAfter: RELAY_WINDOW_SECONDS, message: RELAY_BURST_NOTE };
    const day = dayOf(now);
    const ledger = methods.filter((m) => LEDGER_METHODS.has(m)).length;
    const reads: Record<ReadKind, number> = { ledger, payment: methods.length - ledger };
    const counts = (["ledger", "payment"] as const)
      .filter((kind) => reads[kind] > 0)
      .flatMap((kind) => [
        { key: `ip:${visitor}:${net}:${kind}:${day}`, n: reads[kind], cap: RELAY_DAILY[net][kind].perAddress, message: addressNote(net, kind) },
        { key: `all:${net}:${kind}:${day}`, n: reads[kind], cap: RELAY_DAILY[net][kind].relay, message: ceilingNote(net, kind) },
      ]);
    this.prune(day);
    const ts = await Promise.all(counts.map((c) => this.tally(c.key, now)));
    // Checked before anything is counted, so a refused request spends nothing.
    const over = counts.find((c, i) => seen(ts[i]) + c.n > c.cap);
    if (over) return { ok: false, limit: "daily", retryAfter: untilMidnight(now), message: over.message };
    counts.forEach((c, i) => (ts[i].pending += c.n));
    await Promise.all(counts.map((c, i) => this.flush(c.key, ts[i], now)));
    return { ok: true };
  }

  private tally(key: string, now: Date): Promise<Tally> {
    const have = this.tallies.get(key);
    if (have) return Promise.resolve(have);
    let loading = this.loading.get(key);
    if (!loading) {
      loading = Promise.resolve()
        .then(() => this.db.first<{ v: string }>("SELECT v FROM kv WHERE ns = ? AND k = ?", NS, key))
        .then((row) => Number(row?.v) || 0, () => 0) // D1 unavailable: count from zero rather than refuse
        .then((total) => {
          const t: Tally = { total, inflight: 0, pending: 0 };
          this.tallies.set(key, t);
          this.loading.delete(key);
          return t;
        });
      this.loading.set(key, loading);
    }
    return loading;
  }

  private async flush(key: string, t: Tally, now: Date): Promise<void> {
    const n = t.pending;
    if (n < (key.startsWith("all:") ? WRITE_RELAY_EVERY : WRITE_ADDRESS_EVERY)) return;
    t.pending = 0;
    t.inflight += n;
    try {
      t.total = Math.max(t.total, await bump(this.db, NS, key, now, n));
    } catch {
      t.pending += n; // D1 unavailable: keep the reads and try again later
    } finally {
      t.inflight -= n;
    }
  }

  /** Keeps memory bounded: drops past days and addresses with nothing left to write, then if still full the oldest addresses. Today's relay-wide counts always stay. */
  private prune(today: string): void {
    const max = this.o.maxKeys ?? 20_000;
    if (this.tallies.size < max) return;
    for (const [k, t] of this.tallies) {
      if (!k.endsWith(`:${today}`) || (k.startsWith("ip:") && !t.pending && !t.inflight)) this.tallies.delete(k);
    }
    if (this.tallies.size < max) return;
    for (const k of this.tallies.keys()) {
      if (this.tallies.size <= max / 2) break;
      if (k.startsWith("ip:")) this.tallies.delete(k); // its unsent reads are lost; the relay-wide counts above them are kept
    }
  }
}

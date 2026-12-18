// The RPC relay's caps (src/relaycap.ts): who counts as one visitor, the per-address burst cap, the
// daily allowances per address and the daily ceilings for the relay as a whole, kept apart for each
// network and each kind of read. Each test reads on its own day, against one shared database.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db.js";
import {
  addressNote, ceilingNote, LEDGER_METHODS, RELAY_BURST_NOTE, RELAY_DAILY, RELAY_REQUESTS_PER_WINDOW, RELAY_WINDOW_SECONDS, RelayCaps, visitorOf,
  type Limiter, type RelayNet,
} from "../src/relaycap.js";
import { sqlite } from "../src/sqlite.js";

const db = sqlite();
const count = async (key: string) => Number((await db.first<{ v: string }>("SELECT v FROM kv WHERE ns = 'relay' AND k = ?", key))?.v ?? 0);
const preset = (key: string, v: number) => db.run("INSERT INTO kv (ns, k, v, updated_at) VALUES ('relay', ?, ?, '2026-01-01T00:00:00.000Z')", key, String(v));
const reads = (method: string, n: number) => Array<string>(n).fill(method);
const at = (iso: string) => new Date(iso);
const DEV = RELAY_DAILY.devnet;

describe("who a relay request counts against", () => {
  it("is the IPv4 address, or the /64 network of an IPv6 address", () => {
    expect(visitorOf("102.89.34.7")).toBe("102.89.34.7");
    expect(visitorOf("2c0f:2a80:00ab:0001:aaaa:bbbb:cccc:dddd")).toBe("2c0f:2a80:ab:1::/64");
    expect(visitorOf("2C0F:2A80:AB:1::9")).toBe("2c0f:2a80:ab:1::/64");
    expect(visitorOf("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(visitorOf("::1")).toBe("0:0:0:0::/64");
    expect(visitorOf("::ffff:102.89.34.7")).toBe("102.89.34.7");
    expect(visitorOf("64:ff9b::102.89.34.7")).toBe("64:ff9b:0:0::/64");
    expect(visitorOf("local")).toBe("local");
    expect(visitorOf("")).toBe("unknown");
    expect(visitorOf(undefined)).toBe("unknown");
    expect(visitorOf("1::2::3")).toBe("1::2::3"); // not an address: counted as given
  });
});

describe("the RPC relay caps", () => {
  it("match the rate-limit binding in wrangler.toml", () => {
    const toml = readFileSync("wrangler.toml", "utf8");
    const block = toml.match(/\[\[ratelimits\]\]\s*name = "RELAY_REQUESTS"\s*namespace_id = "(\d+)"\s*\[ratelimits\.simple\]\s*limit = (\d+)\s*period = (\d+)/);
    expect(block).not.toBeNull();
    expect(Number(block![2])).toBe(RELAY_REQUESTS_PER_WINDOW);
    expect(Number(block![3])).toBe(RELAY_WINDOW_SECONDS);
  });

  it("keep every relay ceiling out of one address's reach, and the month inside the RPC plan's credits", () => {
    for (const net of ["devnet", "mainnet"] as RelayNet[]) {
      expect(RELAY_DAILY[net].payment.relay).toBeGreaterThanOrEqual(10 * RELAY_DAILY[net].payment.perAddress); // paying never closes for one script
      expect(RELAY_DAILY[net].ledger.relay).toBeGreaterThanOrEqual(2 * RELAY_DAILY[net].ledger.perAddress);
    }
    const perDay = Object.values(RELAY_DAILY).flatMap((kinds) => Object.values(kinds)).reduce((a, k) => a + k.relay, 0);
    expect(perDay * 31).toBeLessThanOrEqual(800_000); // of the plan's 1,000,000 credits a month, one per read
    expect([...LEDGER_METHODS]).toEqual(["getSignaturesForAddress", "getTransaction"]);
  });

  it("turns a burst away for one window, spending none of the daily allowance, and lets reads through when the limiter fails", async () => {
    await preset("ip:1.1.1.1:devnet:payment:2026-03-01", DEV.payment.perAddress - 1);
    const keys: string[] = [];
    const refusing = new RelayCaps(db, { requests: { limit: async ({ key }) => (keys.push(key), { success: false }) } });
    expect(await refusing.check("1.1.1.1", ["getSlot"], "devnet", at("2026-03-01T10:00:00Z"))).toEqual({ ok: false, limit: "burst", retryAfter: RELAY_WINDOW_SECONDS, message: RELAY_BURST_NOTE });
    expect(keys).toEqual(["1.1.1.1"]);
    const broken: Limiter = { limit: async () => { throw new Error("binding down"); } };
    const caps = new RelayCaps(db, { requests: broken });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // The last payment read of the day still fits, so the refused one was not counted.
      expect(await caps.check("1.1.1.1", ["getSlot"], "devnet", at("2026-03-01T10:00:00Z"))).toEqual({ ok: true });
      expect(await caps.check("1.1.1.1", ["getSlot"], "devnet", at("2026-03-01T10:00:00Z"))).toMatchObject({ ok: false, limit: "daily", message: addressNote("devnet", "payment") });
      expect(warn).toHaveBeenCalledTimes(1); // a failing limiter shows in the logs, once per isolate
      expect(String(warn.mock.calls[0][0])).toMatch(/relay burst limiter failed/);
    } finally {
      warn.mockRestore();
    }
  });

  it("gives each address a daily allowance for each network and kind of read, refused past it until 00:00 UTC, spending nothing when refused", async () => {
    const caps = new RelayCaps(db);
    const day = "2026-03-02T23:00:00Z";
    await preset("ip:2.2.2.2:devnet:ledger:2026-03-02", DEV.ledger.perAddress - 25);
    expect(await caps.check("2.2.2.2", reads("getTransaction", 20), "devnet", at(day))).toEqual({ ok: true });
    expect(await caps.check("2.2.2.2", reads("getTransaction", 6), "devnet", at(day))).toEqual({ ok: false, limit: "daily", retryAfter: 3600, message: addressNote("devnet", "ledger") });
    expect(await caps.check("2.2.2.2", reads("getTransaction", 5), "devnet", at(day))).toEqual({ ok: true }); // the refused 6 were not counted
    expect(await caps.check("2.2.2.2", ["getSignaturesForAddress"], "devnet", at(day))).toMatchObject({ ok: false, message: addressNote("devnet", "ledger") });
    // The same address can still pay, and read mainnet; another address is not affected; a new day starts afresh.
    expect(await caps.check("2.2.2.2", ["getLatestBlockhash"], "devnet", at(day))).toEqual({ ok: true });
    expect(await caps.check("2.2.2.2", ["getTransaction"], "mainnet", at(day))).toEqual({ ok: true });
    expect(await caps.check("2.2.2.3", ["getTransaction"], "devnet", at(day))).toEqual({ ok: true });
    expect(await caps.check("2.2.2.2", ["getTransaction"], "devnet", at("2026-03-03T00:00:01Z"))).toEqual({ ok: true });
  });

  it("never lets one address close paying for everyone", async () => {
    const caps = new RelayCaps(db);
    const day = at("2026-03-03T12:00:00Z");
    for (let i = 0; i < DEV.payment.perAddress; i++) expect(await caps.check("3.3.3.3", ["getAccountInfo"], "devnet", day)).toEqual({ ok: true });
    expect(await caps.check("3.3.3.3", ["getAccountInfo"], "devnet", day)).toMatchObject({ ok: false, message: addressNote("devnet", "payment") });
    expect(await caps.check("3.3.3.4", ["getLatestBlockhash"], "devnet", day)).toEqual({ ok: true });
  });

  it("has daily ceilings for the whole relay, apart for each network and kind of read", async () => {
    const caps = new RelayCaps(db);
    const day = at("2026-03-05T12:00:00Z");
    await preset("all:devnet:ledger:2026-03-05", DEV.ledger.relay);
    expect(await caps.check("4.4.4.4", ["getTransaction"], "devnet", day)).toEqual({ ok: false, limit: "daily", retryAfter: 43200, message: ceilingNote("devnet", "ledger") });
    // A day of heavy recounting still lets visitors pay, and leaves mainnet open.
    expect(await caps.check("4.4.4.4", ["getLatestBlockhash", "getAccountInfo"], "devnet", day)).toEqual({ ok: true });
    expect(await caps.check("4.4.4.4", ["getTransaction"], "mainnet", day)).toEqual({ ok: true });
    await preset("all:devnet:payment:2026-03-06", DEV.payment.relay);
    const next = at("2026-03-06T12:00:00Z");
    expect(await caps.check("4.4.4.4", ["getLatestBlockhash"], "devnet", next)).toMatchObject({ ok: false, message: ceilingNote("devnet", "payment") });
    expect(await caps.check("4.4.4.4", ["getLatestBlockhash"], "mainnet", next)).toEqual({ ok: true });
    expect(await caps.check("4.4.4.4", ["getTransaction"], "devnet", next)).toEqual({ ok: true });
    // A request with both kinds is refused if either is closed, and then counts for neither.
    expect(await caps.check("4.4.4.4", ["getTransaction", "getSlot"], "devnet", next)).toMatchObject({ ok: false, message: ceilingNote("devnet", "payment") });
  });

  it("writes D1 as reads add up, every 25 for the relay and 50 for an address, never on a clock", async () => {
    const caps = new RelayCaps(db);
    const counts = async () => [await count("all:devnet:ledger:2026-03-07"), await count("ip:5.5.5.5:devnet:ledger:2026-03-07")];
    const check = (n: number, time: string) => caps.check("5.5.5.5", reads("getTransaction", n), "devnet", at(`2026-03-07T${time}Z`));
    expect(await check(20, "10:00:00")).toEqual({ ok: true });
    expect(await check(4, "22:00:00")).toEqual({ ok: true });
    expect(await counts()).toEqual([0, 0]); // 24 reads, twelve hours apart: still in memory
    expect(await check(1, "22:00:01")).toEqual({ ok: true });
    expect(await counts()).toEqual([25, 0]);
    expect(await check(25, "22:00:02")).toEqual({ ok: true });
    expect(await counts()).toEqual([50, 50]);
  });

  it("learns counts other isolates wrote when it next writes, and lets reads through when D1 fails", async () => {
    const caps = new RelayCaps(db);
    expect(await caps.check("6.6.6.6", ["getTransaction"], "devnet", at("2026-03-08T10:00:00Z"))).toEqual({ ok: true });
    await preset("ip:6.6.6.6:devnet:ledger:2026-03-08", DEV.ledger.perAddress - 60); // another isolate's reads, written meanwhile
    expect(await caps.check("6.6.6.6", reads("getTransaction", 49), "devnet", at("2026-03-08T10:01:00Z"))).toEqual({ ok: true }); // writes, and learns the total
    expect(await count("ip:6.6.6.6:devnet:ledger:2026-03-08")).toBe(DEV.ledger.perAddress - 10);
    expect(await caps.check("6.6.6.6", reads("getTransaction", 11), "devnet", at("2026-03-08T10:01:00Z"))).toMatchObject({ ok: false, message: addressNote("devnet", "ledger") });
    const down = { ...db, first: async () => { throw new Error("D1 down"); }, run: async () => { throw new Error("D1 down"); } } as unknown as Db;
    const blind = new RelayCaps(down);
    expect(await blind.check("7.7.7.7", reads("getTransaction", 25), "devnet", at("2026-03-09T10:00:00Z"))).toEqual({ ok: true });
    expect(await blind.check("7.7.7.7", reads("getTransaction", 25), "devnet", at("2026-03-09T10:01:00Z"))).toEqual({ ok: true }); // its write fails too
  });

  it("keeps the relay-wide counts when memory is full of addresses", async () => {
    const caps = new RelayCaps(db, { maxKeys: 6 });
    const day = at("2026-03-10T10:00:00Z");
    for (let i = 0; i < 50; i++) expect(await caps.check(`10.0.0.${i}`, ["getSlot"], "devnet", day)).toEqual({ ok: true });
    // Every address was dropped from memory at some point, but the relay-wide count saw all 50 reads.
    expect(await count("all:devnet:payment:2026-03-10")).toBe(50);
  });
});

// The page's Solana reads (web/rpc.ts): through the relay, and on devnet through Solana's public RPC
// when the relay refuses. Mainnet has no public RPC a page may use, so it gives the relay's reason.
import { describe, expect, it } from "vitest";
import { refusalOf, SolanaReads } from "../web/rpc.js";

const RELAY = { devnet: "https://api.test/rpc", mainnet: "https://api.test/rpc/mainnet" };
const PUBLIC = "https://api.devnet.solana.com";
const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
const refused = (limit: string) => Response.json({ jsonrpc: "2.0", id: null, error: { code: 429, message: `refused: ${limit}`, data: { limit } } }, { status: 429 });

/** A fetch that answers each URL from its own queue, in order, and records the URLs it was called with. */
function node(answers: Record<string, (() => Response)[]>) {
  const calls: string[] = [];
  const fetchFn = async (url: string) => {
    calls.push(url);
    const next = answers[url]?.shift();
    if (!next) throw new Error(`no answer left for ${url}`);
    return next();
  };
  return { calls, fetchFn };
}

describe("the page's Solana reads", () => {
  it("reads a refusal's reason, and takes a 429 without one as a short wait", async () => {
    expect(await refusalOf(ok(1))).toBeNull();
    expect(await refusalOf(refused("daily"))).toEqual({ limit: "daily", message: "refused: daily" });
    expect(await refusalOf(new Response("Too Many Requests", { status: 429 }))).toEqual({ limit: "burst", message: expect.stringMatching(/busy/) });
  });

  it("read through the relay, and on devnet through the public RPC once the relay closes for the day", async () => {
    let day = "2026-03-01";
    const { calls, fetchFn } = node({ [RELAY.devnet]: [() => ok(1), () => refused("daily"), () => ok(4)], [PUBLIC]: [() => ok(2), () => ok(3)] });
    const reads = new SolanaReads(RELAY, PUBLIC, fetchFn, () => day);
    expect(await reads.read("devnet", "getSlot", [])).toBe(1);
    expect(await reads.read("devnet", "getSlot", [])).toBe(2); // refused, so read again through the public RPC
    expect(await reads.read("devnet", "getSlot", [])).toBe(3); // the rest of the day goes straight there
    day = "2026-03-02";
    expect(await reads.read("devnet", "getSlot", [])).toBe(4); // and back to the relay at 00:00 UTC
    expect(calls).toEqual([RELAY.devnet, RELAY.devnet, PUBLIC, PUBLIC, RELAY.devnet]);
  });

  it("go round a short refusal for that read only", async () => {
    const { calls, fetchFn } = node({ [RELAY.devnet]: [() => refused("burst"), () => ok(2)], [PUBLIC]: [() => ok(1)] });
    const reads = new SolanaReads(RELAY, PUBLIC, fetchFn);
    expect(await reads.read("devnet", "getSlot", [])).toBe(1);
    expect(await reads.read("devnet", "getSlot", [])).toBe(2);
    expect(calls).toEqual([RELAY.devnet, PUBLIC, RELAY.devnet]);
  });

  it("give the relay's reason on mainnet, where there is nowhere else to read", async () => {
    const { calls, fetchFn } = node({ [RELAY.mainnet]: [() => refused("daily")] });
    const reads = new SolanaReads(RELAY, PUBLIC, fetchFn);
    await expect(reads.read("mainnet", "getSlot", [])).rejects.toThrow("refused: daily");
    expect(reads.url("mainnet")).toBe(RELAY.mainnet);
    expect(calls).toEqual([RELAY.mainnet]);
  });

  it("tell a payment that failed before signing whether the relay refused it, and where to read instead", async () => {
    const { fetchFn } = node({
      [RELAY.devnet]: [() => refused("daily"), () => ok(1)],
      [RELAY.mainnet]: [() => refused("burst"), () => { throw new TypeError("Failed to fetch"); }],
    });
    const reads = new SolanaReads(RELAY, PUBLIC, fetchFn, () => "2026-03-01");
    expect(await reads.refusing("devnet")).toEqual({ why: { limit: "daily", message: "refused: daily" }, instead: PUBLIC });
    expect(reads.url("devnet")).toBe(PUBLIC); // later payments today read there first
    expect(await reads.refusing("devnet")).toBeNull(); // the relay answered, so the failure was something else
    expect(await reads.refusing("mainnet")).toEqual({ why: { limit: "burst", message: "refused: burst" }, instead: null });
    expect(await reads.refusing("mainnet")).toBeNull(); // the relay could not be asked
  });

  it("throw the node's own error, or its status when it gave none", async () => {
    const { fetchFn } = node({
      [RELAY.devnet]: [() => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid param" } }), () => new Response("bad gateway", { status: 502 })],
    });
    const reads = new SolanaReads(RELAY, PUBLIC, fetchFn);
    await expect(reads.read("devnet", "getSlot", [])).rejects.toThrow("Invalid param");
    await expect(reads.read("devnet", "getSlot", [])).rejects.toThrow("Solana RPC answered 502");
  });
});

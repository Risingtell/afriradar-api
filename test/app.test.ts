// The app's free surface: ledger totals, monitor status, the hosted MCP server, x402 discovery,
// the faucet's input checks and the RPC relay. A real in-process facilitator, no network: nothing
// here signs, settles or reads the chain.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { x402Facilitator } from "@x402/core/facilitator";
import type { FacilitatorClient } from "@x402/core/server";
import type { Network, SupportedResponse } from "@x402/core/types";
import { toFacilitatorSvmSigner } from "@x402/svm";
import { ExactSvmScheme as ExactFacilitator } from "@x402/svm/exact/facilitator";
import { InMemoryPaymentChannelStorage, UptoSvmScheme as UptoFacilitator } from "@x402/svm/upto/facilitator";
import { AGENT_CHECKS_PER_HOUR, createApp, MAINNET_ASKS_PER_HOUR, MAX_BODY_BYTES } from "../src/app.js";
import { AGENT_WALLET_HEADER, VERIFIED_AGENT_ASKS_PER_HOUR } from "../src/concordium/access.js";
import { solanaKeyHex } from "../src/concordium/registry.js";
import { AFRIRADAR_AGENTS, sha256Hex } from "../src/concordium/agents.js";
import { AGENT_ROLES } from "../src/concordium/page.js";
import { MAINNET, NETWORK, PRODUCTS, USDC_DEVNET, USDC_MAINNET } from "../src/catalog.js";
import { hourOf } from "../src/limits.js";
import { MAINNET_CLOSED, MAINNET_CLOSED_NOTE } from "../src/geo.js";
import type { Db } from "../src/db.js";
import { kindsAt, MONITOR, monitorStatus } from "../src/monitor.js";
import { RECORDED_ATTACK } from "../src/proof.js";
import { RELAY_BURST_NOTE, RELAY_WINDOW_SECONDS } from "../src/relaycap.js";
import { loadedDb } from "./helpers.js";

const RPC = "http://127.0.0.1:9"; // nothing listens: any test that reaches the network fails loudly
const NOW = new Date("2026-10-21T12:00:00Z");
let db: Db;
let demo: KeyPairSigner;
let app: Awaited<ReturnType<typeof createApp>>;

async function build(withDemo = true, withMainnet = false, siteWeek?: () => Promise<string | null>, extra: Partial<Parameters<typeof createApp>[0]> = {}, calls?: string[]) {
  const feePayer = await generateKeyPairSigner();
  const svm = toFacilitatorSvmSigner(feePayer, { defaultRpcUrl: RPC });
  const networks = (withMainnet ? [NETWORK, MAINNET] : [NETWORK]) as Network[];
  const facilitator = new x402Facilitator()
    .register(networks, new ExactFacilitator(svm))
    .register(networks, new UptoFacilitator(svm, { channelStorage: new InMemoryPaymentChannelStorage() }));
  const client: FacilitatorClient = {
    verify: (p, r) => (calls?.push("verify"), facilitator.verify(p, r)),
    settle: (p, r) => (calls?.push("settle"), facilitator.settle(p, r)),
    getSupported: async () => facilitator.getSupported() as SupportedResponse,
  };
  return createApp({
    db,
    facilitator: client,
    llm: async () => { throw new Error("no AI in these tests"); },
    treasury: "CEunt52v96nuGTroYhigYhVQyZbDpaWZ69g6isL4BQT8",
    authorizer: await generateKeyPairSigner(),
    rpcUrl: RPC,
    readChain: async () => { throw new Error("no chain in these tests"); },
    mainnet: withMainnet ? { rpcUrl: RPC, readChain: async () => { throw new Error("no chain in these tests"); }, solUsd: async () => 72.4 } : undefined,
    now: () => NOW,
    demoSigner: withDemo ? demo : undefined,
    feePayer: withDemo ? feePayer : undefined,
    siteWeek,
    ...extra,
  });
}

const json = async (path: string, init?: RequestInit) => {
  const res = await app.fetch(new Request(`https://api.afriradar.com${path}`, init));
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any>, res };
};
const mcp = (message: object) => json("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message) });

beforeAll(async () => {
  db = await loadedDb();
  demo = await generateKeyPairSigner();
  app = await build();
  const row = (id: string, payer: string, amount: number, status: string, detail: string | null = null) =>
    db.run("INSERT INTO payments (id, tx, route, scheme, amount, payer, status, detail, created_at) VALUES (?, ?, '/v1/x', 'exact', ?, ?, ?, ?, ?)", id, id, String(amount), payer, status, detail, NOW.toISOString());
  await row("v1", "VisitorA", 2000, "settled");
  await row("v2", "VisitorB", 1000, "settled");
  await row("v3", "VisitorA", 5000, "settled");
  await row("d1", demo.address, 3000, "settled");
  await row("m1", demo.address, 1000, "settled", "monitor");
  await row("f1", "VisitorC", 0, "failed", "invalid_exact_svm_payload_transaction: blockhash expired");
});

describe("ledger totals", () => {
  it("counts visitors apart from the demo wallet, and the monitor apart from everyone", async () => {
    const { body } = await json("/v1/payments");
    expect(body.settled).toEqual({ payments: 4, usdc: 0.011, payers: 3 });
    expect(body.visitors).toEqual({ payments: 3, usdc: 0.008, wallets: 2 });
    expect(body.monitor).toEqual({ payments: 1 });
    const byId = Object.fromEntries((body.recent as { tx: string; demo: boolean; monitor: boolean }[]).map((r) => [r.tx, r]));
    expect([byId.d1.demo, byId.d1.monitor]).toEqual([true, false]);
    expect([byId.m1.demo, byId.m1.monitor]).toEqual([false, true]);
    expect([byId.v1.demo, byId.v1.monitor]).toEqual([false, false]);
  });

  it("keeps the facilitator's explanation on a failed row", async () => {
    const { body } = await json("/v1/payments");
    expect((body.recent as { tx: string; detail: string }[]).find((r) => r.tx === "f1")?.detail).toMatch(/blockhash expired/);
  });
});

describe("monitor status", () => {
  it("asks the analyst every sixth hour and buys data every hour", () => {
    expect(kindsAt(new Date("2026-10-21T06:41:00Z"))).toEqual(["data", "ask"]);
    expect(kindsAt(new Date("2026-10-21T07:41:00Z"))).toEqual(["data"]);
  });

  it("tallies the last day and week, newest first", async () => {
    const check = (h: number, kind: string, ok: boolean) =>
      db.run("INSERT INTO checks (id, at, kind, ok, status, ms, tx, detail) VALUES (?, ?, ?, ?, 200, 900, ?, ?)", `c${h}${kind}`, new Date(NOW.getTime() - h * 3_600_000).toISOString(), kind, ok ? 1 : 0, ok ? `tx${h}` : null, ok ? null : "HTTP 503");
    await check(1, "data", true);
    await check(2, "data", false);
    await check(30, "ask", true);
    await check(24 * 8, "data", true); // older than a week: ignored
    const s = await monitorStatus(db, NOW, (t) => `https://x/${t}`);
    expect(s.last).toMatchObject({ kind: "data", ok: true, tx: "tx1", explorer: "https://x/tx1" });
    expect(s.last24h).toEqual({ runs: 2, passed: 1 });
    expect(s.last7d).toEqual({ runs: 3, passed: 2, data: { runs: 2, passed: 1 }, ask: { runs: 1, passed: 1 } });
    expect(s.monitor).toContain(MONITOR.data);
    const { body } = await json("/v1/status");
    expect(body.last24h).toEqual({ runs: 2, passed: 1 });
    expect(body.payments7d).toEqual({ settled: 5, failed: 1 });
  });

  it("shows when the paid data is behind the website", async () => {
    expect((await json("/v1/status")).body.data).toEqual({ week: "2026-10-02", siteWeek: null, behindSite: false });
    const saved = app;
    try {
      app = await build(true, false, async () => "2026-10-09");
      expect((await json("/v1/status")).body.data).toEqual({ week: "2026-10-02", siteWeek: "2026-10-09", behindSite: true });
      app = await build(true, false, async () => "2026-10-02");
      expect((await json("/v1/status")).body.data.behindSite).toBe(false);
    } finally {
      app = saved;
    }
  });
});

describe("hosted MCP server", () => {
  it("answers the handshake in the client's protocol version", async () => {
    const { body } = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(body.result).toMatchObject({ protocolVersion: "2025-03-26", serverInfo: { name: "afriradar" }, capabilities: { tools: {} } });
  });

  it("acknowledges notifications without a reply", async () => {
    const { status } = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(status).toBe(202);
  });

  it("lists free and paid tools with input schemas", async () => {
    const { body } = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = (body.result.tools as { name: string; inputSchema: object }[]).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["afriradar_search", "afriradar_overview", "afriradar_status", "afriradar_fund", "afriradar_kenya_scheme"]));
    expect(body.result.tools.every((t: { inputSchema: { type: string } }) => t.inputSchema.type === "object")).toBe(true);
  });

  it("answers a free tool directly", async () => {
    const { body } = await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "afriradar_search", arguments: { query: "aiico" } } });
    expect(body.result.isError).toBeUndefined();
    expect(body.result.structuredContent.results[0].id).toBe("money-market/aiico-money-market-fund");
  });

  it("prices a paid tool with an x402 challenge instead of answering", async () => {
    const { body } = await mcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "afriradar_fund", arguments: { id: "money-market/aiico-money-market-fund" } } });
    expect(body.result.isError).toBe(true);
    const required = body.result.structuredContent;
    expect(required.resource.url).toBe("mcp://tool/afriradar_fund");
    expect(required.accepts[0]).toMatchObject({ scheme: "exact", network: NETWORK, amount: String(PRODUCTS.fund.price), payTo: "CEunt52v96nuGTroYhigYhVQyZbDpaWZ69g6isL4BQT8" });
    expect(required.extensions.bazaar).toBeDefined();
  });

  it("refuses a request body over the cap before anything reads it, with or without a stated length", async () => {
    const huge = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(MAX_BODY_BYTES) } });
    const length = (s: string) => String(Buffer.byteLength(s));
    // A stated length, as browsers and curl send: refused on the header alone.
    const big = await json("/mcp", { method: "POST", headers: { "content-type": "application/json", "content-length": length(huge), origin: "https://example.com" }, body: huge });
    expect(big.status).toBe(413);
    expect(big.res.headers.get("access-control-allow-origin")).toBe("*"); // a browser can read the refusal
    // No stated length: refused once the bytes read pass the cap.
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(huge)); c.close(); } });
    expect((await json("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit)).status).toBe(413);
    // Ordinary calls pass, with and without a stated length.
    const small = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((await json("/mcp", { method: "POST", headers: { "content-type": "application/json", "content-length": length(small) }, body: small })).status).toBe(200);
    expect((await mcp({ jsonrpc: "2.0", id: 3, method: "tools/list" })).status).toBe(200);
  });

  it("answers 400, not a server error, when a body cannot be read", async () => {
    const broken = new ReadableStream({ start(c) { c.error(new Error("Network connection lost.")); } });
    const r = await json("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: broken, duplex: "half" } as RequestInit);
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: "could not read the request body" });
  });

  it("refuses an oversized paid question before the payment is looked at", async () => {
    const calls: string[] = [];
    const paid = await build(true, false, undefined, {}, calls);
    const url = `https://api.afriradar.com${PRODUCTS.ask.path}`;
    // A payment for this very route and a valid question padded past the cap: only the cap can stop it
    // before the facilitator is asked.
    const question = "Which money market fund is the largest this week?";
    const challenge = await paid.fetch(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) }));
    const required = JSON.parse(Buffer.from(challenge.headers.get("PAYMENT-REQUIRED") as string, "base64").toString("utf8"));
    const signature = Buffer.from(JSON.stringify({ x402Version: 2, accepted: required.accepts[0], resource: required.resource, payload: {} })).toString("base64");
    const body = JSON.stringify({ question, pad: "x".repeat(MAX_BODY_BYTES) });
    const res = await paid.fetch(new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "PAYMENT-SIGNATURE": signature },
      body,
    }));
    expect(res.status).toBe(413);
    expect(calls).toEqual([]); // never verified, never settled
  });

  it("answers an MCP batch of up to 25 messages and refuses a longer one", async () => {
    const batch = Array.from({ length: 26 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "tools/list" }));
    const send = (b: object[]) => json("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    const long = await send(batch);
    expect(long.status).toBe(400);
    expect(long.body.error.code).toBe(-32600);
    const ok = await send(batch.slice(0, 25));
    expect(ok.status).toBe(200);
    expect(ok.body).toHaveLength(25);
  });

  it("rejects an unknown tool and an unknown method", async () => {
    expect((await mcp({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } })).body.error.code).toBe(-32602);
    expect((await mcp({ jsonrpc: "2.0", id: 6, method: "resources/list" })).body.error.code).toBe(-32601);
  });
});

describe("x402 discovery", () => {
  it("puts Bazaar call instructions in a paid route's 402", async () => {
    const { status, res } = await json(PRODUCTS.fund.example);
    expect(status).toBe(402);
    const required = JSON.parse(Buffer.from(res.headers.get("PAYMENT-REQUIRED") as string, "base64").toString("utf8"));
    expect(required.extensions.bazaar.info.input).toMatchObject({ method: "GET", pathParams: { category: "money-market", slug: "aiico-money-market-fund" } });
  });
});

describe("faucet", () => {
  it("refuses anything that is not a wallet address, and our own wallets", async () => {
    const post = (address: string) => json("/demo/faucet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address }) });
    expect((await post("not-an-address")).status).toBe(400);
    expect((await post(demo.address)).status).toBe(400);
  });
});

describe("live cap proof", () => {
  it("links the same attack recorded on chain by scripts/cap-proof.ts", () => {
    const doc = JSON.parse(readFileSync("docs/cap-proof.json", "utf8"));
    expect(RECORDED_ATTACK.tx).toBe(doc.attack.tx);
    expect(RECORDED_ATTACK.ceiling).toBe(doc.ceilingMicroUsdc);
  });

  it("needs the demo wallet", async () => {
    const bare = await build(false);
    const res = await bare.fetch(new Request("https://api.afriradar.com/v1/proof/cap"));
    expect(res.status).toBe(503);
  });
});

describe("RPC relay", () => {
  const rpc = (body: unknown) => json("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("refuses anything that writes, and oversized batches", async () => {
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [] })).status).toBe(400);
    expect((await rpc(Array.from({ length: 26 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "getSlot" })))).status).toBe(400);
  });

  const slot = (from: string) => new Request("https://api.afriradar.com/rpc", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": from }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }) });

  it("turns a burst away with 429 and Retry-After, before the node is reached", async () => {
    const capped = await build(true, false, undefined, { relayRequests: { limit: async () => ({ success: false }) } });
    const node = vi.spyOn(globalThis, "fetch");
    try {
      const res = await capped.fetch(slot("203.0.113.9"));
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe(String(RELAY_WINDOW_SECONDS));
      expect(res.headers.get("Access-Control-Expose-Headers")).toMatch(/Retry-After/);
      expect(((await res.json()) as { error: unknown }).error).toEqual({ code: 429, message: RELAY_BURST_NOTE, data: { limit: "burst" } });
      expect(node).not.toHaveBeenCalled();
    } finally {
      node.mockRestore();
    }
  });

  it("passes allowed reads to the node, counted against the caller's address", async () => {
    const keys: string[] = [];
    const open = await build(true, false, undefined, { relayRequests: { limit: async ({ key }) => (keys.push(key), { success: true }) } });
    const node = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ jsonrpc: "2.0", id: 1, result: 42 }));
    try {
      const res = await open.fetch(slot("2001:db8:1:2:3:4:5:6"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: 42 });
      expect(node).toHaveBeenCalledWith(RPC, expect.objectContaining({ method: "POST" }));
      expect(keys).toEqual(["2001:db8:1:2::/64"]);
    } finally {
      node.mockRestore();
    }
  });
});

describe("mainnet", () => {
  let main: Awaited<ReturnType<typeof createApp>>;
  const get = async (path: string, init?: RequestInit) => {
    const res = await main.fetch(new Request(`https://api.afriradar.com${path}`, init));
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any>, res };
  };
  const required = (res: Response) => JSON.parse(Buffer.from(res.headers.get("PAYMENT-REQUIRED") as string, "base64").toString("utf8"));
  const header = (network: string) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network } })).toString("base64");
  const ask = (question: string, network?: string) =>
    get(PRODUCTS.ask.path, { method: "POST", headers: { "content-type": "application/json", ...(network ? { "PAYMENT-SIGNATURE": header(network) } : {}) }, body: JSON.stringify({ question }) });

  beforeAll(async () => {
    main = await build(true, true);
    await db.run("INSERT INTO payments (id, tx, network, route, scheme, amount, payer, status, created_at) VALUES ('mn1', 'mn1', ?, '/v1/x', 'exact', '2000', 'VisitorD', 'settled', ?)", MAINNET, NOW.toISOString());
  });

  it("prices every paid route on devnet first, then mainnet, each in its own USDC", async () => {
    for (const r of [await get(PRODUCTS.fund.example), await ask("What is the best fund?")]) {
      expect(r.status).toBe(402);
      const accepts = required(r.res).accepts as { network: string; asset: string; amount: string; payTo: string }[];
      // Default x402 clients pay the first option they support, so "any Solana network" means devnet.
      expect(accepts.map((a) => [a.network, a.asset])).toEqual([[NETWORK, USDC_DEVNET], [MAINNET, USDC_MAINNET]]);
      expect(new Set(accepts.map((a) => a.payTo)).size).toBe(1);
      // Without the Concordium setting, no agent allowance is advertised.
      expect(required(r.res).extensions?.["concordium-agent"]).toBeUndefined();
    }
  });

  it("charges mainnet buyers their own network fee on top of the list price, never us", async () => {
    // SOL at $72.40: a data request's fee is $0.0016, a question's $0.005 (src/netfee.ts).
    const fund = required((await get(PRODUCTS.fund.example)).res).accepts as { network: string; amount: string }[];
    expect(fund.map((a) => [a.network, a.amount])).toEqual([[NETWORK, String(PRODUCTS.fund.price)], [MAINNET, String(PRODUCTS.fund.price + 1_600)]]);
    const question = required((await ask("What is the best fund?")).res).accepts as { network: string; amount: string }[];
    expect(question.map((a) => a.amount)).toEqual([String(PRODUCTS.ask.price), String(PRODUCTS.ask.price + 5_000)]);
    const fundProduct = (await get("/v1")).body.products.find((p: { id: string }) => p.id === "fund");
    expect(fundProduct.mainnet).toEqual({ price: "$0.0026", priceMicroUsdc: 2_600, networkFee: "$0.0016" });
    const tool = await get("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "afriradar_fund", arguments: { id: "money-market/aiico-money-market-fund" } } }) });
    const toolAccepts = tool.body.result.structuredContent.accepts as { network: string; amount: string }[];
    expect(toolAccepts.map((a) => [a.network, a.amount])).toEqual([[NETWORK, String(PRODUCTS.fund.price)], [MAINNET, String(PRODUCTS.fund.price + 1_600)]]);
  });

  it("sells on devnet only without a mainnet RPC", async () => {
    const { res } = await json(PRODUCTS.fund.example);
    expect(required(res).accepts.map((a: { network: string }) => a.network)).toEqual([NETWORK]);
    expect((await json("/rpc/mainnet", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    expect((await json("/v1")).body.networks.map((n: { id: string }) => n.id)).toEqual(["devnet"]);
  });

  it("lists both networks in the catalog, the MCP challenge and the discovery listing", async () => {
    expect((await get("/v1")).body.networks.map((n: { id: string; asset: { mint: string } }) => [n.id, n.asset.mint])).toEqual([["devnet", USDC_DEVNET], ["mainnet", USDC_MAINNET]]);
    const tool = await get("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "afriradar_fund", arguments: { id: "money-market/aiico-money-market-fund" } } }) });
    expect(tool.body.result.structuredContent.accepts.map((a: { network: string }) => a.network)).toEqual([NETWORK, MAINNET]);
    const listing = await get("/discovery/resources");
    expect(listing.body.items[0].accepts.map((a: { network: string }) => a.network)).toEqual([NETWORK, MAINNET]);
  });

  it("keeps the ledger's networks apart: devnet rows by default, mainnet on request, totals for each", async () => {
    const dev = await get("/v1/payments");
    expect(dev.body.recent.some((r: { tx: string }) => r.tx === "mn1")).toBe(false);
    expect(dev.body.networks).toEqual({ devnet: { payments: 4, usdc: 0.011, payers: 3 }, mainnet: { payments: 1, usdc: 0.002, payers: 1 } });
    const only = await get("/v1/payments?network=mainnet");
    expect(only.body.recent).toHaveLength(1);
    expect(only.body.recent[0]).toMatchObject({ tx: "mn1", network: MAINNET, chain: "mainnet", explorer: "https://explorer.solana.com/tx/mn1" });
    expect((await get("/v1/payments?network=all")).body.recent.map((r: { tx: string }) => r.tx)).toEqual(expect.arrayContaining(["mn1", "v1"]));
    expect((await get("/v1/payments?network=testnet")).status).toBe(400);
  });

  it("turns a paid question away before any deposit when the question is bad, and still prices an unpaid one", async () => {
    const bad = await ask("", MAINNET);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/not charged/);
    expect((await ask("")).status).toBe(402);
  });

  it("caps mainnet questions per visitor, and not devnet ones", async () => {
    await db.run("INSERT INTO kv (ns, k, v, updated_at) VALUES ('mainnet-ask', ?, ?, ?)", `ip:local:${hourOf(NOW)}`, String(MAINNET_ASKS_PER_HOUR), NOW.toISOString());
    const capped = await ask("What is the best fund?", MAINNET);
    expect(capped.status).toBe(429);
    expect(capped.body.error).toMatch(/not charged/);
    expect((await ask("What is the best fund?", NETWORK)).status).not.toBe(429);
  });

  it("relays reads to the mainnet RPC under the same allow-list", async () => {
    const write = await get("/rpc/mainnet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [] }) });
    expect(write.status).toBe(400);
  });
});

describe("Concordium agents", () => {
  const AGENT = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const STRANGER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const badge = "JyP9X11eGJ1sYCvZWkWg6";
  // A registry where AGENT is bound, Active and its card matches; every other wallet has no agent.
  let lookups = 0;
  const rpc = async (tool: string, args: Record<string, any>) => {
    if (tool === "agent_by_external_reference") {
      lookups++;
      return args.external_reference.key.public_key_hex === solanaKeyHex(AGENT)
        ? { token_id: "1189", token_address: badge, owner_account: "4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj", agent_uri: "https://api.afriradar.com/a.json", status: "Active" }
        : null;
    }
    if (tool === "check_badge") return { agent_uri: "https://api.afriradar.com/a.json", on_chain: { agent_uri: "https://api.afriradar.com/a.json" }, checks: { on_chain_agent_found: true, status_active: true, card_fetched: true, hash_matches_on_chain: true, token_address_matches: true, contracts_match: true, owner_matches: true }, badge_valid: true, issues: [] };
    if (tool === "owner_of_key") return args.external_key.public_key_hex === solanaKeyHex(AGENT) ? { owner: "4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj", status: "Active" } : null;
    return null;
  };
  let ccd: Awaited<ReturnType<typeof createApp>>;
  const get = async (path: string, init?: RequestInit) => {
    const res = await ccd.fetch(new Request(`https://api.afriradar.com${path}`, init));
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> };
  };
  const header = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: MAINNET } })).toString("base64");
  const ask = (claimed?: string) => get(PRODUCTS.ask.path, {
    method: "POST",
    headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": header, ...(claimed ? { [AGENT_WALLET_HEADER]: claimed } : {}) },
    body: JSON.stringify({ question: "What is the best fund?" }),
  });

  beforeAll(async () => {
    ccd = await build(true, true, undefined, { agents: { rpc } });
  });

  it("says whether a wallet is a verified agent, free, with the registry it read", async () => {
    const yes = await get(`/v1/agents/${AGENT}?network=mainnet`);
    expect(yes.status).toBe(200);
    expect(yes.body).toMatchObject({ verified: true, solanaNetwork: MAINNET, agent: { badge, status: "Active", cardMatches: true }, registry: { concordium: "testnet", cis8004: "12802,0", cis8: "12801,0" } });
    expect(yes.body.allowance).toEqual({ network: "mainnet", asksPerHour: VERIFIED_AGENT_ASKS_PER_HOUR, visitor: MAINNET_ASKS_PER_HOUR, verifiedAgent: VERIFIED_AGENT_ASKS_PER_HOUR });
    expect((await get(`/v1/agents/${STRANGER}?network=mainnet`)).body.allowance.asksPerHour).toBe(MAINNET_ASKS_PER_HOUR);
    // A devnet verdict never promises the mainnet allowance: only mainnet questions are limited.
    expect((await get(`/v1/agents/${STRANGER}`)).body.allowance).toMatchObject({ network: "devnet", asksPerHour: null, note: expect.stringMatching(/no hourly limit/) });
    expect((await get(`/v1/agents/${STRANGER}`)).body).toMatchObject({ verified: false, solanaNetwork: NETWORK, reason: "this wallet is not bound to any Concordium account (CIS-8), and no agent is registered for it", binding: null, agent: null });
    expect((await get(`/v1/agents/${AGENT}?network=testnet`)).status).toBe(400);
    expect((await get("/v1")).body.free).toContain("GET /v1/agents/:wallet");
  });

  it("is off, and not advertised, without the Concordium setting", async () => {
    expect((await json(`/v1/agents/${AGENT}`)).status).toBe(404);
    expect((await json("/v1")).body.free).not.toContain("GET /v1/agents/:wallet");
  });

  it("shows the badge beside each payment from a verified agent in the public ledger", async () => {
    await db.run("INSERT INTO payments (id, tx, network, route, scheme, amount, payer, status, created_at) VALUES ('ag1', 'ag1', ?, '/v1/x', 'exact', '1000', ?, 'settled', ?)", MAINNET, AGENT, NOW.toISOString());
    await db.run("INSERT INTO payments (id, tx, network, route, scheme, amount, payer, status, created_at) VALUES ('st1', 'st1', ?, '/v1/x', 'exact', '1000', ?, 'settled', ?)", MAINNET, STRANGER, NOW.toISOString());
    await get(`/v1/agents/${AGENT}?network=mainnet`);
    await get(`/v1/agents/${STRANGER}?network=mainnet`);
    const rows = (await get("/v1/payments?network=mainnet")).body.recent as { tx: string; agent: unknown }[];
    expect(rows.find((r) => r.tx === "ag1")?.agent).toEqual({ verified: true, badge, checkedAt: NOW.toISOString(), check: `/v1/agents/${AGENT}?network=mainnet` });
    expect(rows.find((r) => r.tx === "st1")?.agent).toBeNull();
    // A check older than a day no longer shows: a revoked agent that never pays again loses its badge.
    await db.run("UPDATE agent_checks SET checked_at = ? WHERE wallet = ?", new Date(NOW.getTime() - 25 * 3600_000).toISOString(), AGENT);
    const stale = (await get("/v1/payments?network=mainnet")).body.recent as { tx: string; agent: unknown }[];
    expect(stale.find((r) => r.tx === "ag1")?.agent).toBeNull();
    await db.run("UPDATE agent_checks SET checked_at = ? WHERE wallet = ?", NOW.toISOString(), AGENT);
  });

  it("an unverified ask naming a wallet stores nothing and looks it up at most the hourly allowance per visitor", async () => {
    const from = "198.51.100.23";
    const forged = () => get(PRODUCTS.ask.path, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": from, "PAYMENT-SIGNATURE": header, [AGENT_WALLET_HEADER]: STRANGER },
      body: JSON.stringify({ question: "What is the best fund?" }),
    });
    await db.run("DELETE FROM agent_checks WHERE wallet = ?", STRANGER);
    const before = lookups;
    for (let i = 0; i < AGENT_CHECKS_PER_HOUR + 5; i++) await forged();
    expect(lookups - before).toBe(AGENT_CHECKS_PER_HOUR);
    expect(await db.first("SELECT 1 AS x FROM agent_checks WHERE wallet = ?", STRANGER)).toBeNull();
  });

  it("puts the mainnet allowance in the 402 for a question, and shows what naming a verified agent changes", async () => {
    const allowance = async (claimed?: string) => {
      const res = await ccd.fetch(new Request(`https://api.afriradar.com${PRODUCTS.ask.path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.77", ...(claimed ? { [AGENT_WALLET_HEADER]: claimed } : {}) },
        body: JSON.stringify({ question: "What is the best fund?" }),
      }));
      expect(res.status).toBe(402);
      const required = JSON.parse(Buffer.from(res.headers.get("PAYMENT-REQUIRED") as string, "base64").toString("utf8"));
      // Still a full x402 offer, with the discovery extension kept beside the new one.
      expect(required.accepts.map((a: { network: string }) => a.network)).toEqual([NETWORK, MAINNET]);
      expect(Object.keys(required.extensions).length).toBeGreaterThan(1);
      return required.extensions["concordium-agent"].info;
    };
    await db.run("INSERT INTO kv (ns, k, v, updated_at) VALUES ('mainnet-ask', ?, '7', ?) ON CONFLICT (ns, k) DO UPDATE SET v = excluded.v", `ip:203.0.113.77:${hourOf(NOW)}`, NOW.toISOString());
    expect(await allowance()).toMatchObject({ header: AGENT_WALLET_HEADER, network: MAINNET, asksPerHour: MAINNET_ASKS_PER_HOUR, usedThisHour: 7, visitorAsksPerHour: MAINNET_ASKS_PER_HOUR, verifiedAgentAsksPerHour: VERIFIED_AGENT_ASKS_PER_HOUR, named: null });
    expect(await allowance(AGENT)).toMatchObject({ asksPerHour: VERIFIED_AGENT_ASKS_PER_HOUR, usedThisHour: 0, named: { wallet: AGENT, verified: true, badge, check: `/v1/agents/${AGENT}?network=mainnet` } });
    expect(await allowance(STRANGER)).toMatchObject({ asksPerHour: MAINNET_ASKS_PER_HOUR, usedThisHour: 7, named: { wallet: STRANGER, verified: false, badge: null } });
  });

  it("a payment that echoes the allowance extension back still passes x402's extension check", async () => {
    // The server checks only the extensions its route advertises, and the allowance is added after.
    const { x402ResourceServer } = await import("@x402/hono");
    const advertised = { bazaar: { info: { input: { type: "http" } } } };
    const echoed = { ...advertised, "concordium-agent": { info: { asksPerHour: VERIFIED_AGENT_ASKS_PER_HOUR, named: { wallet: AGENT, verified: true, badge } } } };
    expect(new x402ResourceServer().validateExtensions({ x402Version: 2, accepts: [], extensions: advertised } as never, { x402Version: 2, extensions: echoed } as never)).toEqual({ valid: true });
  });

  it("gives a verified agent that names its wallet the agents' mainnet cap, counted per badge", async () => {
    // This visitor's own cap is used up.
    await db.run("INSERT INTO kv (ns, k, v, updated_at) VALUES ('mainnet-ask', ?, ?, ?) ON CONFLICT (ns, k) DO UPDATE SET v = excluded.v", `ip:local:${hourOf(NOW)}`, String(MAINNET_ASKS_PER_HOUR), NOW.toISOString());
    expect((await ask()).status).toBe(429);
    const stranger = await ask(STRANGER);
    expect(stranger.status).toBe(429);
    expect(stranger.body.error).toMatch(/verified Concordium agent/);
    expect((await ask(AGENT)).status).not.toBe(429);
    await db.run("INSERT INTO kv (ns, k, v, updated_at) VALUES ('mainnet-ask', ?, ?, ?) ON CONFLICT (ns, k) DO UPDATE SET v = excluded.v", `agent:${badge}:ip:local:${hourOf(NOW)}`, String(VERIFIED_AGENT_ASKS_PER_HOUR), NOW.toISOString());
    const full = await ask(AGENT);
    expect(full.status).toBe(429);
    expect(full.body.error).toMatch(/verified agents may ask/);
  });
});

describe("Concordium registration surface", () => {
  it("serves each Agent Card byte for byte, and the plan names that exact card's hash", async () => {
    const plan = (await json("/concordium/agents")).body;
    expect(plan.owner).toBe("4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj");
    for (const a of plan.agents as { id: string; agentUri: string; cardSha256: string; proof: { scheme: string } }[]) {
      const res = await app.fetch(new Request(a.agentUri));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/application\/json/);
      const text = await res.text();
      expect(await sha256Hex(text)).toBe(a.cardSha256);
      expect(a.proof.scheme).toBe("solana-ed25519");
    }
    expect(Object.keys(plan.schemas)).toEqual(["cis8004", "cis8"]);
  });

  it("states the mainnet buyer's allowance as the limits are, in its anchored card and its role", async () => {
    // The card's text is hashed on chain: if a limit changes, this fails, and the card is re-pinned on purpose.
    const texts = [AFRIRADAR_AGENTS["buyer-mainnet"].description, AGENT_ROLES["buyer-mainnet"]];
    for (const t of texts) {
      expect(t).toContain(`${VERIFIED_AGENT_ASKS_PER_HOUR} `);
      expect(t).toContain(`instead of ${MAINNET_ASKS_PER_HOUR}`);
    }
  });

  it("lists every agent with its role, and the test agents as left incomplete on purpose, saying why", async () => {
    const plan = (await json("/concordium/agents")).body as { agents: { id: string; role: string; stopsAfter: { step: number; why: string } | null }[] };
    for (const a of plan.agents) expect(a.role.length).toBeGreaterThan(20);
    const stops = Object.fromEntries(plan.agents.map((a) => [a.id, a.stopsAfter?.step ?? null]));
    expect(stops).toEqual({ seller: null, buyer: null, "buyer-mainnet": null, "test-bound": 1, "test-changed-card": 2 });
    for (const a of plan.agents.filter((x) => x.stopsAfter)) expect(a.stopsAfter!.why).toMatch(/test agent/);
  });

  it("serves the registration page, loading pinned versions of Concordium's wallet libraries", async () => {
    const res = await app.fetch(new Request("https://api.afriradar.com/concordium"));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("@concordium/browser-wallet-api-helpers@3.3.0");
    expect(html).toContain("@concordium/web-sdk@12.0.2");
    expect(html).not.toMatch(/[–—]/);
  });
});

describe("Concordium agent checks cannot be used to spend the database", () => {
  const rpc = async () => null;
  it("writes nothing for a wallet that never paid here, and limits checks per visitor", async () => {
    const ccd = await build(true, true, undefined, { agents: { rpc } });
    const stranger = "3Hm1aYSzPUqRmAqvkmGTEnhVw6W4ZbWJ5NoQ4Rg4fBsN";
    const before = (await db.first<{ n: number }>("SELECT count(*) AS n FROM agent_checks"))!.n;
    const r = await ccd.fetch(new Request(`https://api.afriradar.com/v1/agents/${stranger}`, { headers: { "cf-connecting-ip": "10.0.0.9" } }));
    expect(r.status).toBe(200);
    expect((await db.first<{ n: number }>("SELECT count(*) AS n FROM agent_checks"))!.n).toBe(before);
    await db.run("INSERT INTO kv (ns, k, v, updated_at) VALUES ('agent-check', ?, ?, ?) ON CONFLICT (ns, k) DO UPDATE SET v = excluded.v", `ip:10.0.0.9:${hourOf(NOW)}`, String(AGENT_CHECKS_PER_HOUR), NOW.toISOString());
    expect((await ccd.fetch(new Request(`https://api.afriradar.com/v1/agents/${stranger}`, { headers: { "cf-connecting-ip": "10.0.0.9" } }))).status).toBe(429);
  });

  it("a stranger naming a verified agent's wallet uses up only their own allowance, not the agent's", async () => {
    const { mainnetAskCap } = await import("../src/concordium/access.js");
    const verified = async () => ({ verified: true, agent: { badge: "BadgeX" } }) as never;
    for (let i = 0; i < VERIFIED_AGENT_ASKS_PER_HOUR; i++) {
      await mainnetAskCap({ db, now: NOW, ip: "6.6.6.6", claimed: "AgentWallet", check: verified, visitorCap: MAINNET_ASKS_PER_HOUR });
    }
    expect((await mainnetAskCap({ db, now: NOW, ip: "6.6.6.6", claimed: "AgentWallet", check: verified, visitorCap: MAINNET_ASKS_PER_HOUR })).ok).toBe(false);
    expect((await mainnetAskCap({ db, now: NOW, ip: "7.7.7.7", claimed: "AgentWallet", check: verified, visitorCap: MAINNET_ASKS_PER_HOUR })).ok).toBe(true);
  });
});


describe("no real USDC from Nigeria", () => {
  let main: Awaited<ReturnType<typeof createApp>>;
  const get = async (path: string, country: string | null, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (country) headers.set("cf-ipcountry", country);
    const res = await main.fetch(new Request(`https://api.afriradar.com${path}`, { ...init, headers }));
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any>, res };
  };
  const required = (res: Response) => JSON.parse(Buffer.from(res.headers.get("PAYMENT-REQUIRED") as string, "base64").toString("utf8"));
  const header = (network: string) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network } })).toString("base64");
  const call = (country: string | null, name: string, network?: string) =>
    get("/mcp", country, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { id: "money-market/x" }, ...(network ? { _meta: { "x402/payment": { x402Version: 2, accepted: { network } } } } : {}) } }),
    });

  // Aurora on, so the top-up routes and MCP tools exist; nothing here reaches it.
  const aurora = { appKey: "test", fetch: (async () => { throw new Error("no network in these tests"); }) as typeof fetch };

  beforeAll(async () => {
    main = await build(true, true, undefined, { aurora });
  });

  it("lists devnet only for a visitor in Nigeria, with the reason, and no mainnet prices or top-up", async () => {
    const ng = (await get("/v1", "NG")).body;
    expect(ng.networks.map((n: { id: string }) => n.id)).toEqual(["devnet"]);
    expect(ng.mainnetClosed).toBe(MAINNET_CLOSED_NOTE);
    expect(ng.products.some((p: { mainnet?: unknown }) => p.mainnet)).toBe(false);
    expect(ng.free.filter((r: string) => r.includes("topup"))).toEqual(["GET /v1/topup/status/:address"]);
    for (const country of ["GB", null]) {
      const other = (await get("/v1", country)).body;
      expect(other.networks.map((n: { id: string }) => n.id)).toEqual(["devnet", "mainnet"]);
      expect(other.mainnetClosed).toBeUndefined();
      expect(other.free.some((r: string) => r.includes("topup"))).toBe(true);
    }
  });

  it("offers devnet only in a 402 sent to Nigeria, without the mainnet ask allowance, and both networks elsewhere", async () => {
    const ask = (country: string | null) => get(PRODUCTS.ask.path, country, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "What is the best fund?" }) });
    for (const r of [await get(PRODUCTS.fund.example, "NG"), await ask("NG")]) {
      expect(r.status).toBe(402);
      expect(required(r.res).accepts.map((a: { network: string }) => a.network)).toEqual([NETWORK]);
      expect(required(r.res).extensions?.["concordium-agent"]).toBeUndefined();
    }
    for (const r of [await get(PRODUCTS.fund.example, "KE"), await ask("KE")]) {
      expect(required(r.res).accepts.map((a: { network: string }) => a.network)).toEqual([NETWORK, MAINNET]);
    }
  });

  it("refuses a mainnet payment from Nigeria before any check, and lets a devnet one through", async () => {
    const calls: string[] = [];
    const tracked = await build(true, true, undefined, { aurora }, calls);
    const send = (path: string, country: string, init: RequestInit): Promise<{ status: number; body: Record<string, any> }> => {
      const headers = new Headers(init.headers);
      headers.set("cf-ipcountry", country);
      return Promise.resolve(tracked.fetch(new Request(`https://api.afriradar.com${path}`, { ...init, headers }))).then(async (res) => ({ status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> }));
    };
    for (const country of ["NG", "ng"]) {
      const data = await send(PRODUCTS.fund.example, country, { headers: { "PAYMENT-SIGNATURE": header(MAINNET) } });
      expect(data.status).toBe(451);
      expect(data.body.error).toBe(MAINNET_CLOSED);
      const ask = await send(PRODUCTS.ask.path, country, { method: "POST", headers: { "content-type": "application/json", "X-PAYMENT": header(MAINNET) }, body: JSON.stringify({ question: "What is the best fund?" }) });
      expect(ask.status).toBe(451);
    }
    // Either payment header, and any network that is not plainly devnet, is refused too.
    const v1 = Buffer.from(JSON.stringify({ x402Version: 1, network: "solana" })).toString("base64");
    for (const headers of <Record<string, string>[]>[{ "PAYMENT-SIGNATURE": "", "X-PAYMENT": header(MAINNET) }, { "PAYMENT-SIGNATURE": header(NETWORK), "X-PAYMENT": header(MAINNET) }, { "X-PAYMENT": v1 }, { "PAYMENT-SIGNATURE": "not base64 json" }]) {
      expect((await send(PRODUCTS.fund.example, "NG", { headers })).status).toBe(451);
    }
    expect(calls).toEqual([]);
    // A devnet payment from Nigeria, and a mainnet one from elsewhere, go on to the usual checks.
    expect((await send(PRODUCTS.fund.example, "NG", { headers: { "PAYMENT-SIGNATURE": header(NETWORK) } })).status).not.toBe(451);
    expect((await send(PRODUCTS.fund.example, "GH", { headers: { "PAYMENT-SIGNATURE": header(MAINNET) } })).status).not.toBe(451);
  });

  it("refuses new top-ups from Nigeria, but still shows the status of one under way", async () => {
    expect((await get("/v1/topup", "NG")).status).toBe(451);
    expect((await get("/v1/topup", "GB")).status).toBe(200);
    expect((await get("/v1/topup", "NG", { method: "HEAD" })).status).toBe(451);
    expect((await get("/v1/topup/quote", "NG", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(451);
    expect((await get("/v1/topup/status/abc", "NG")).status).not.toBe(451);
  });

  it("refuses a paid MCP call made on mainnet from Nigeria, and MCP top-ups, but not devnet or elsewhere", async () => {
    const ng = await call("NG", "afriradar_fund", MAINNET);
    expect(ng.body.result).toMatchObject({ isError: true, content: [{ text: MAINNET_CLOSED }] });
    expect((await call("NG", "afriradar_topup_sources")).body.result.content[0].text).toBe(MAINNET_CLOSED);
    expect((await call("NG", "afriradar_fund", NETWORK)).body.result?.content?.[0]?.text).not.toBe(MAINNET_CLOSED);
    expect((await call("GB", "afriradar_fund", MAINNET)).body.result?.content?.[0]?.text).not.toBe(MAINNET_CLOSED);
    expect((await call("NG", "afriradar_search")).body.result?.content?.[0]?.text).not.toBe(MAINNET_CLOSED);
    const odd = await get("/mcp", "NG", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "afriradar_fund", arguments: {}, _meta: { "x402/payment": { x402Version: 1, network: "solana" } } } }) });
    expect(odd.body.result.content[0].text).toBe(MAINNET_CLOSED);
  });

  it("prices MCP tools on devnet only for Nigeria, and lists no top-up tools there", async () => {
    const offered = async (country: string) => JSON.stringify((await call(country, "afriradar_fund")).body.result);
    expect(await offered("NG")).toContain(NETWORK);
    expect(await offered("NG")).not.toContain(MAINNET);
    expect(await offered("GB")).toContain(MAINNET);
    const list = async (country: string) =>
      ((await get("/mcp", country, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).body.result.tools as { name: string }[]).map((t) => t.name);
    expect((await list("NG")).filter((n) => n.startsWith("afriradar_topup_"))).toEqual(["afriradar_topup_status"]);
    expect((await list("GB")).some((n) => n.startsWith("afriradar_topup_"))).toBe(true);
    const init = async (country: string) =>
      (await get("/mcp", country, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) })).body.result.instructions as string;
    expect(await init("NG")).toContain(MAINNET_CLOSED_NOTE);
    expect(await init("GB")).toContain("real USDC on mainnet");
  });

  it("lists devnet payment options only in the discovery catalog sent to Nigeria", async () => {
    const networks = async (country: string) => new Set(((await get("/discovery/resources", country)).body.items as { accepts: { network: string }[] }[]).flatMap((i) => i.accepts.map((a) => a.network)));
    expect([...(await networks("GB"))].sort()).toEqual([MAINNET, NETWORK].sort());
    expect([...(await networks("NG"))]).toEqual([NETWORK]);
    expect([...(await networks("GB"))].sort()).toEqual([MAINNET, NETWORK].sort()); // the shared cache is not filtered
  });
});

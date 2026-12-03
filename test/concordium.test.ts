// Concordium Agent Registry checks for paying Solana wallets: verified only when Concordium's five checks
// (trusted registry, Active, same URL, same bytes, same owner) all pass; failures never verify, never cache.
import { describe, expect, it } from "vitest";
import { claimMismatch } from "../src/concordium/access.js";
import { agentCheck, CHECK_TTL_MS, CONCORDIUM, decodeBadge, lookUpAgent, registryRpc, sameAccount, solanaKeyHex } from "../src/concordium/registry.js";
import { base58 } from "@scure/base";
import { readFileSync } from "node:fs";
import { MAINNET, NETWORK, PRODUCTS } from "../src/catalog.js";
import { AFRIRADAR_AGENTS, agentCard, sha256Hex } from "../src/concordium/agents.js";
import { sqlite } from "../src/sqlite.js";

const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const T0 = new Date("2026-11-20T10:00:00Z");

const record = (over: Record<string, unknown> = {}) => ({
  network: "testnet", token_address: "JyP9X11eGJ1sYCvZWkWg6", token_id: "1189", owner_account: "4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj",
  agent_uri: "https://api.afriradar.com/.well-known/agent-card.json", metadata_hash_hex: "ab".repeat(32), status: "Active", ...over,
});

const OWNER_ACCT = "4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj";
const BADGE = "JyP9X11eGJ1sYCvZWkWg6"; // contract 12802,0, token 1189

/** check_badge's verdict for a healthy badge; override the parts a test breaks. */
const verdict = (over: Record<string, unknown> = {}, checks: Record<string, unknown> = {}) => ({
  token_id: 1189, token_address: BADGE, agent_uri: record().agent_uri, http_status: 200,
  on_chain: { owner_account: OWNER_ACCT, status: "Active", agent_uri: record().agent_uri, metadata_hash_hex: "ab".repeat(32) },
  checks: { on_chain_agent_found: true, status_active: true, has_agent_uri: true, card_fetched: true, hash_matches_on_chain: true, badge_present: true, token_address_matches: true, owner_matches: true, contracts_match: true, ...checks },
  badge_valid: true, issues: [], ...over,
});
/** owner_of_key's answer: the wallet's CIS-8 binding. */
const binding = (over: Record<string, unknown> = {}) => ({ network: "testnet", owner: OWNER_ACCT, status: "Active", ...over });
/** A registry where the wallet is bound, registered, Active and passes everything. */
const healthy = (over: Record<string, unknown> = {}) => ({ agent_by_external_reference: record(), check_badge: verdict(), owner_of_key: binding(), ...over });

/** Concordium Base58Check: version byte + payload + 4 bytes of double SHA-256. */
async function b58check(version: number, payload: Uint8Array): Promise<string> {
  const body = new Uint8Array([version, ...payload]);
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", await crypto.subtle.digest("SHA-256", body)));
  return base58.encode(new Uint8Array([...body, ...sum.subarray(0, 4)]));
}
/** The account address with one of its 32 bytes changed: byte 29 or later gives an alias, earlier another account. */
async function withByte(account: string, at: number): Promise<string> {
  const raw = Uint8Array.from(base58.decode(account).subarray(1, 33));
  raw[at] ^= 0x5a;
  return b58check(1, raw);
}
/** Another of the owner's 2^24 address aliases: same first 29 bytes, different last 3. */
async function aliasOf(account: string): Promise<string> {
  const raw = base58.decode(account).subarray(1, 33);
  return b58check(1, new Uint8Array([...raw.subarray(0, 29), 0x00, 0x00, 0x07]));
}
const STRANGER_ACCT = "3gihs3XZDT4cMZw1C3N9P2RCGX8wDEQrRbh8hP42jWabPNhjAV";

/** A fake registry: answers per tool, and records every call. */
function fakeRpc(answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const rpc = async (tool: string, args: Record<string, unknown>) => {
    calls.push({ tool, args });
    const a = answers[tool];
    if (a instanceof Error) throw a;
    return typeof a === "function" ? (a as (x: Record<string, unknown>) => unknown)(args) : (a ?? null);
  };
  return { rpc, calls };
}

describe("looking a paying wallet up in the Agent Registry", () => {
  it("asks for the wallet's ed25519 key under the CIS-8 registry and the Solana network it paid on", async () => {
    const { rpc, calls } = fakeRpc({ agent_by_external_reference: null });
    await lookUpAgent(WALLET, NETWORK, { rpc });
    expect(calls[0]).toEqual({
      tool: "agent_by_external_reference",
      args: {
        network: "testnet",
        external_reference: { kind: "Cis8", contract_address: CONCORDIUM.testnet.cis8, key: { namespace: NETWORK, key_type: "ed25519", public_key_hex: solanaKeyHex(WALLET) } },
      },
    });
    expect(solanaKeyHex(WALLET)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("says which half is missing when no agent is registered: the binding, or the badge", async () => {
    const none = await lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc({ agent_by_external_reference: null, owner_of_key: null }).rpc });
    expect(none).toMatchObject({ verified: false, agent: null, binding: null, reason: "this wallet is not bound to any Concordium account (CIS-8), and no agent is registered for it" });
    const bound = await lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc({ agent_by_external_reference: null, owner_of_key: { owner: OWNER_ACCT, status: "Active" } }).rpc });
    expect(bound).toMatchObject({ verified: false, agent: null, binding: { owner: OWNER_ACCT, status: "Active" }, reason: `this wallet is bound to the Concordium account ${OWNER_ACCT} (CIS-8), but no agent is registered for it` });
    expect(bound.transient).toBeUndefined();
    // A revoked binding is named as revoked, never as a binding that counts.
    const revoked = await lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc({ agent_by_external_reference: null, owner_of_key: { owner: OWNER_ACCT, status: "Revoked" } }).rpc });
    expect(revoked).toMatchObject({ binding: { owner: OWNER_ACCT, status: "Revoked" }, reason: `this wallet's CIS-8 binding to the Concordium account ${OWNER_ACCT} is Revoked, and no agent is registered for it` });
    // If the binding cannot be read, the answer is still a plain no.
    const unread = await lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc({ agent_by_external_reference: null, owner_of_key: new Error("down") }).rpc });
    expect(unread).toMatchObject({ verified: false, reason: "no Concordium agent is registered for this wallet" });
    expect(unread.binding).toBeUndefined();
  });

  it("verifies only when all five checks pass, asking for the badge verdict and the wallet's binding", async () => {
    const { rpc, calls } = fakeRpc(healthy());
    const c = await lookUpAgent(WALLET, NETWORK, { rpc, now: T0 });
    expect(c.verified).toBe(true);
    expect(c.reason).toMatch(/all five checks pass/);
    expect(c.agent).toMatchObject({ tokenId: "1189", badge: BADGE, status: "Active", cardMatches: true, badgeValid: true, issues: [] });
    expect(c.agent!.checks).toEqual({ trustedRegistry: true, active: true, sameUrl: true, sameBytes: true, sameOwner: true });
    expect(calls.find((x) => x.tool === "check_badge")!.args).toEqual({ network: "testnet", id: BADGE });
    expect(calls.find((x) => x.tool === "owner_of_key")!.args).toEqual({ network: "testnet", external_key: { namespace: NETWORK, key_type: "ed25519", public_key_hex: solanaKeyHex(WALLET) } });
  });

  it("does not verify a wallet with no agent, or a revoked agent, and fetches no card for a revoked one", async () => {
    expect((await lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc({}).rpc })).reason).toMatch(/no agent is registered/);
    const { rpc, calls } = fakeRpc(healthy({ agent_by_external_reference: record({ status: "Revoked" }) }));
    expect(await lookUpAgent(WALLET, NETWORK, { rpc })).toMatchObject({ verified: false, reason: "the agent is Revoked, not Active", agent: { checks: null } });
    expect(calls.map((x) => x.tool)).not.toContain("check_badge");
  });

  it("check 1, trusted registry: refuses a badge from another contract, or one naming another token", async () => {
    const foreign = await b58check(2, new Uint8Array([99, 0, 0xa5, 0x04, 0, 0, 0, 0, 0, 0]));
    expect(await decodeBadge(foreign)).toEqual({ index: 99, subindex: 0, tokenId: "1189" });
    const otherSubindex = await b58check(2, new Uint8Array([0x82, 0x64, 1, 0xa5, 0x04, 0, 0, 0, 0, 0, 0]));
    expect(await decodeBadge(otherSubindex)).toEqual({ index: 12802, subindex: 1, tokenId: "1189" });
    for (const rec of [record({ token_address: foreign }), record({ token_address: otherSubindex }), record({ token_id: "1190" }), record({ token_address: "not-a-badge" })]) {
      const c = await lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc(healthy({ agent_by_external_reference: rec })).rpc });
      expect(c).toMatchObject({ verified: false, reason: "its badge is not from the trusted Concordium registry" });
      expect(c.agent!.checks!.trustedRegistry).toBe(false);
    }
    // The card must name this badge and the trusted contracts too.
    for (const broken of [{ token_address_matches: false }, { contracts_match: false }]) {
      const c = await lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc(healthy({ check_badge: verdict({}, broken) })).rpc });
      expect(c).toMatchObject({ verified: false, reason: "the card does not name its badge or the trusted contracts", agent: { checks: { trustedRegistry: false } } });
    }
  });

  it("checks 2 to 4: Active, the card fetched from the on-chain URL, and the same bytes", async () => {
    const run = async (v: unknown) => lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc(healthy({ check_badge: v })).rpc });
    expect((await run(verdict({}, { status_active: false }))).reason).toBe("the agent is not Active");
    expect((await run(verdict({}, { card_fetched: false }))).reason).toMatch(/could not be fetched from the URL anchored/);
    expect((await run(verdict({ agent_uri: "https://elsewhere.example/card.json" }))).reason).toBe("its card was not served from the URL anchored on chain");
    expect((await run(verdict({ on_chain: { ...verdict().on_chain, agent_uri: "https://elsewhere.example/card.json" } }))).reason).toMatch(/not served from the URL anchored/);
    // No URL anywhere is not "the same URL", even if every source agrees on nothing.
    const noUri = await lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc(healthy({
      agent_by_external_reference: record({ agent_uri: null }),
      check_badge: verdict({ agent_uri: null, on_chain: { ...verdict().on_chain, agent_uri: null } }),
    })).rpc });
    expect(noUri).toMatchObject({ verified: false, reason: "its card was not served from the URL anchored on chain" });
    expect(await run(verdict({}, { hash_matches_on_chain: false }))).toMatchObject({ verified: false, reason: "the agent's card does not match its on-chain hash", agent: { cardMatches: false } });
    // Concordium's own issues are kept as words, at most three.
    const issues = [1, 2, 3, 4].map((n) => ({ severity: "error", field: "agent_uri", message: `issue ${n}` }));
    expect((await run(verdict({ badge_valid: false, issues }))).agent).toMatchObject({ badgeValid: false, issues: ["issue 1", "issue 2", "issue 3"] });
    // An odd issues field from the service does not turn verification off.
    expect(await run(verdict({ issues: { odd: true } }))).toMatchObject({ verified: true, agent: { issues: [] } });
    expect((await run(verdict({ on_chain: { ...verdict().on_chain, metadata_hash_hex: "cd".repeat(32) } }))).verified).toBe(false);
    expect((await run(null)).verified).toBe(false);
  });

  it("check 5, same owner: the card's owner, the agent's owner and the wallet's binding must be one account", async () => {
    const run = async (over: Record<string, unknown>) => lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc(healthy(over)).rpc });
    const owner = /do not all name the same owner/;
    expect((await run({ check_badge: verdict({}, { owner_matches: false }) })).reason).toMatch(owner);
    expect((await run({ owner_of_key: binding({ owner: STRANGER_ACCT }) })).reason).toMatch(owner);
    expect((await run({ owner_of_key: binding({ status: "Revoked" }) })).reason).toMatch(owner);
    expect((await run({ owner_of_key: null })).reason).toMatch(owner);
    // An alias of the owner's account is the owner: compared on the first 29 bytes, not as strings.
    const alias = await aliasOf(OWNER_ACCT);
    expect(alias).not.toBe(OWNER_ACCT);
    expect((await run({ owner_of_key: binding({ owner: alias }) })).verified).toBe(true);
  });

  it("compares Concordium accounts alias-safe and decodes badges to their contract and token", async () => {
    expect(await sameAccount(OWNER_ACCT, OWNER_ACCT)).toBe(true);
    expect(await sameAccount(OWNER_ACCT, await aliasOf(OWNER_ACCT))).toBe(true);
    // The line is between byte 28 (another account) and byte 29 (an alias).
    expect(await sameAccount(OWNER_ACCT, await withByte(OWNER_ACCT, 0))).toBe(false);
    expect(await sameAccount(OWNER_ACCT, await withByte(OWNER_ACCT, 28))).toBe(false);
    expect(await sameAccount(OWNER_ACCT, await withByte(OWNER_ACCT, 29))).toBe(true);
    expect(await sameAccount(OWNER_ACCT, await withByte(OWNER_ACCT, 31))).toBe(true);
    expect(await sameAccount(OWNER_ACCT, STRANGER_ACCT)).toBe(false);
    expect(await sameAccount(OWNER_ACCT, OWNER_ACCT.slice(0, -1) + (OWNER_ACCT.endsWith("j") ? "k" : "j"))).toBe(false); // bad checksum
    expect(await sameAccount(OWNER_ACCT, BADGE)).toBe(false); // a token address is not an account
    expect(await decodeBadge(BADGE)).toEqual({ index: 12802, subindex: 0, tokenId: "1189" });
    expect(await decodeBadge("JyP9X1292fn3vnWcEyqnn")).toEqual({ index: 12802, subindex: 0, tokenId: "1701" });
    expect(await decodeBadge(OWNER_ACCT)).toBeNull();
  });

  it("never verifies when the registry cannot be read, and never throws", async () => {
    const c = await lookUpAgent(WALLET, NETWORK, { rpc: fakeRpc({ agent_by_external_reference: new Error("HTTP 503") }).rpc });
    expect(c).toMatchObject({ verified: false, agent: null, transient: true });
    expect(c.reason).toMatch(/could not be read: HTTP 503/);
    expect((await lookUpAgent("not-an-address", NETWORK, { rpc: fakeRpc({}).rpc })).reason).toBe("not a Solana address");
  });
});

describe("the hour-long cache", () => {
  it("looks a wallet up once an hour, not once a payment", async () => {
    const db = sqlite();
    const { rpc, calls } = fakeRpc(healthy());
    expect((await agentCheck(db, WALLET, NETWORK, { rpc, now: T0 })).verified).toBe(true);
    expect((await agentCheck(db, WALLET, NETWORK, { rpc, now: new Date(T0.getTime() + CHECK_TTL_MS - 1) })).verified).toBe(true);
    expect(calls.filter((x) => x.tool === "agent_by_external_reference")).toHaveLength(1);
    await agentCheck(db, WALLET, NETWORK, { rpc, now: new Date(T0.getTime() + CHECK_TTL_MS) });
    expect(calls.filter((x) => x.tool === "agent_by_external_reference")).toHaveLength(2);
  });

  it("picks up a revocation within the hour after it happens", async () => {
    const db = sqlite();
    let status = "Active";
    const { rpc } = fakeRpc(healthy({ agent_by_external_reference: () => record({ status }) }));
    expect((await agentCheck(db, WALLET, NETWORK, { rpc, now: T0 })).verified).toBe(true);
    status = "Revoked";
    expect((await agentCheck(db, WALLET, NETWORK, { rpc, now: new Date(T0.getTime() + CHECK_TTL_MS) })).verified).toBe(false);
  });

  it("keeps no lookup that could not finish, whichever call failed, and verifies once it can", async () => {
    const outages: Record<string, unknown>[] = [
      { check_badge: new Error("timeout") },
      { owner_of_key: new Error("timeout") },
      { check_badge: null },
      { check_badge: verdict({ http_status: 502 }, { card_fetched: false }) },
      { check_badge: verdict({}, { on_chain_agent_found: false }) },
    ];
    for (const outage of outages) {
      const db = sqlite();
      const down = await agentCheck(db, WALLET, NETWORK, { rpc: fakeRpc(healthy(outage)).rpc, now: T0 });
      expect(down).toMatchObject({ verified: false, transient: true });
      expect(await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM agent_checks")).toEqual({ n: 0 });
      expect((await agentCheck(db, WALLET, NETWORK, { rpc: fakeRpc(healthy()).rpc, now: new Date(T0.getTime() + 1000) })).verified).toBe(true);
    }
    // A real "no": kept for the hour like a "yes".
    const db = sqlite();
    expect((await agentCheck(db, WALLET, NETWORK, { rpc: fakeRpc(healthy({ owner_of_key: binding({ owner: STRANGER_ACCT }) })).rpc, now: T0 })).transient).toBeUndefined();
    expect(await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM agent_checks")).toEqual({ n: 1 });
  });

  it("asks the budget only when it would call the registry, and skips the lookup when it says no", async () => {
    const db = sqlite();
    let asked = 0;
    const { rpc, calls } = fakeRpc(healthy());
    const no = await agentCheck(db, WALLET, NETWORK, { rpc, now: T0, budget: async () => { asked++; return false; } });
    expect(no).toMatchObject({ verified: false, transient: true, reason: expect.stringMatching(/lookups for the hour are used up/) });
    expect(calls).toHaveLength(0);
    expect((await agentCheck(db, WALLET, NETWORK, { rpc, now: T0, budget: async () => { asked++; return true; } })).verified).toBe(true);
    // Now cached: the budget is not asked again within the hour.
    expect((await agentCheck(db, WALLET, NETWORK, { rpc, now: T0, budget: async () => { asked++; return false; } })).verified).toBe(true);
    expect(asked).toBe(2);
  });

  it("does not keep a failed lookup, so the next payment tries again", async () => {
    const db = sqlite();
    let down = true;
    const { rpc } = fakeRpc(healthy({ agent_by_external_reference: () => { if (down) throw new Error("timeout"); return record(); } }));
    expect((await agentCheck(db, WALLET, NETWORK, { rpc, now: T0 })).verified).toBe(false);
    down = false;
    expect((await agentCheck(db, WALLET, NETWORK, { rpc, now: new Date(T0.getTime() + 1000) })).verified).toBe(true);
  });
});

describe("the registry client", () => {
  it("sends one MCP tools/call and returns the tool's JSON, or the error it reported", async () => {
    const sent: unknown[] = [];
    const ok = (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: '{"match":true}' }] } }));
    }) as unknown as typeof fetch;
    expect(await registryRpc(ok)("verify_agent_card", { token_id: "1" })).toEqual({ match: true });
    expect(sent[0]).toMatchObject({ jsonrpc: "2.0", method: "tools/call", params: { name: "verify_agent_card", arguments: { token_id: "1" } } });
    const toolError = (async () => new Response(JSON.stringify({ result: { isError: true, content: [{ text: "bad token" }] } }))) as unknown as typeof fetch;
    await expect(registryRpc(toolError)("agent_of", {})).rejects.toThrow(/bad token/);
    const down = (async () => new Response("no", { status: 502 })) as unknown as typeof fetch;
    await expect(registryRpc(down)("agent_of", {})).rejects.toThrow(/HTTP 502/);
  });
});

describe("holding a named agent wallet to account", () => {
  it("refuses, before any charge, a payment signed by a different wallet than the one named", () => {
    expect(claimMismatch(null, "anything")).toBeNull();
    expect(claimMismatch(WALLET, WALLET)).toBeNull();
    expect(claimMismatch(WALLET, "OtherWallet")).toMatch(/signed by OtherWallet, not the agent named/);
    expect(claimMismatch(WALLET, null)).toMatch(/could not be read/);
  });
});

describe("AfriRadar's own agents", () => {
  const canonical = JSON.parse(readFileSync("test/fixtures/cis8-canonical.json", "utf8")) as Record<string, string>;
  const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));

  it("holds a valid solana-ed25519 signature from each wallet over its CIS-8 canonical bytes", async () => {
    for (const a of Object.values(AFRIRADAR_AGENTS)) {
      const key = await crypto.subtle.importKey("raw", fromHex(solanaKeyHex(a.wallet)), { name: "Ed25519" }, false, ["verify"]);
      expect(await crypto.subtle.verify({ name: "Ed25519" }, key, fromHex(a.cis8Signature!), fromHex(canonical[a.id]))).toBe(true);
      // The bytes name the owner's account, the CIS-8 registry and the wallet's network and key.
      const text = Buffer.from(fromHex(canonical[a.id])).toString("latin1");
      expect(text.startsWith("CIS-8/v1/canonical")).toBe(true);
      expect(text).toContain(a.solanaNetwork);
      expect(canonical[a.id]).toContain(solanaKeyHex(a.wallet));
    }
    // A signature from the wrong wallet does not pass.
    const key = await crypto.subtle.importKey("raw", fromHex(solanaKeyHex(AFRIRADAR_AGENTS.buyer.wallet)), { name: "Ed25519" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "Ed25519" }, key, fromHex(AFRIRADAR_AGENTS.seller.cis8Signature!), fromHex(canonical.buyer))).toBe(false);
  });

  it("names, for each registered agent, a badge from the trusted registry with that agent's own token id", async () => {
    const registered = Object.values(AFRIRADAR_AGENTS).filter((a) => a.tokenId !== null);
    expect(registered.map((a) => a.id)).toEqual(expect.arrayContaining(["seller", "buyer"]));
    for (const a of registered) {
      expect(a.badge).not.toBeNull();
      expect(await decodeBadge(a.badge!)).toEqual({ index: 12802, subindex: 0, tokenId: a.tokenId });
    }
    // A badge without a token id, or the other way round, is a half-filled entry.
    for (const a of Object.values(AFRIRADAR_AGENTS)) expect(a.badge === null).toBe(a.tokenId === null);
  });

  it("writes each card the same way every time, naming the testnet registry and the bound wallet", async () => {
    const seller = agentCard({ ...AFRIRADAR_AGENTS.seller, tokenId: null, badge: null });
    expect(agentCard({ ...AFRIRADAR_AGENTS.seller, tokenId: null, badge: null })).toBe(seller);
    const card = JSON.parse(seller);
    expect(card.x402Support).toBe(true);
    expect(card.url).toBe(AFRIRADAR_AGENTS.seller.agentUri);
    expect(card.skills.map((s: { id: string }) => s.id)).toEqual(Object.keys(PRODUCTS));
    const ext = card.capabilities.extensions[0];
    expect(ext.uri).toBe("https://docs.concordium.com/a2a-extensions/concordium-badge/v1");
    expect(ext.params.contracts).toEqual({ cis8004: "ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0", cis8: "ccd:4221332d34e1694168c2a0c0b3fd0f27:12801.0" });
    // Before the agent NFT exists: no token address and no ERC-8004 registration.
    expect(ext.params.tokenAddress).toBeNull();
    expect(ext.params.owner).toEqual({ account: "ccd:4221332d34e1694168c2a0c0b3fd0f27:4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj" });
    expect(card.registrations).toBeUndefined();
    expect(await sha256Hex(seller)).toMatch(/^[0-9a-f]{64}$/);
    // After: the badge in Concordium's CAIP form, its verify URL, and the registry entry.
    const minted = JSON.parse(agentCard({ ...AFRIRADAR_AGENTS.seller, tokenId: "1701", badge: "JyP9X1292fn3vnWcEyqnn" }));
    const params = minted.capabilities.extensions[0].params;
    expect(params.tokenAddress).toBe("ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9X1292fn3vnWcEyqnn");
    expect(params.verification.verifyUrl).toBe("https://agent-registry-mcp.concordium.com/v1/badge-check/JyP9X1292fn3vnWcEyqnn");
    expect(minted.registrations).toEqual([{ agentId: 1701, agentRegistry: "ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0" }]);
    // Only fields the registry's badge layout has, so its conformance check passes.
    expect(Object.keys(params)).toEqual(["tokenAddress", "owner", "agentWallet", "contracts", "verify", "verification"]);
  });
});

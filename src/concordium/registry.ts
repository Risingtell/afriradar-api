// Which AI agent is paying? Buyers pay AfriRadar in USDC on Solana (x402). Concordium's Agent Registry says
// who stands behind a Solana wallet: its owner binds the wallet's ed25519 key to their Concordium account
// (CIS-8, the signature is checked on chain), then registers an agent (a CIS-8004 NFT, the "Verified by
// Concordium" badge) whose external reference is that key, with an Agent Card whose SHA-256 is anchored on
// chain. Registered is not the same as verified: a paying wallet counts as a verified agent only when the
// five checks Concordium's team set out for verifiers in this hackathon's Workshop 6 ("check every card,
// every time") all pass, each time the cache runs out:
//
//   1. trusted registry  the badge decodes to the pinned CIS-8004 contract and the agent's own token id,
//                        and the card names that same badge and the trusted contracts
//   2. active            the agent is Active on chain
//   3. same URL          the card was fetched from the URL anchored on chain
//   4. same bytes        the fetched card's SHA-256 equals the hash anchored on chain
//   5. same owner        the card names the on-chain owner, and that same account holds the wallet's CIS-8
//                        binding (compared alias-safe: one account has 16,777,216 address aliases)
//
// Reads go through Concordium's public Agent Registry MCP service, which reads the chain and holds no keys;
// its check_badge verdict supplies the card checks. Two parts are worked out here as well: decoding the badge
// it returns to a contract and token id (check 1), and the alias-safe comparison of the binding's owner with
// the agent's owner (check 5). Results are kept for an hour in agent_checks, so a busy buyer costs one lookup
// an hour, not one per call. A lookup that could not finish (the service, or the card's host, did not answer)
// never verifies and is never kept, so the next payment tries again.
import { getAddressEncoder, type Address } from "@solana/kit";
import { base58 } from "@scure/base";
import type { Db } from "../db.js";

export const REGISTRY_MCP = "https://agent-registry-mcp.concordium.com/mcp";

/** Concordium testnet, where the hackathon build runs; mainnet is a setting, not a code change. */
export const CONCORDIUM = {
  testnet: { network: "testnet", cis8004: { index: 12802, subindex: 0 }, cis8: { index: 12801, subindex: 0 }, explorer: "https://testnet.ccdscan.io" },
  mainnet: { network: "mainnet", cis8004: { index: 10082, subindex: 0 }, cis8: { index: 10081, subindex: 0 }, explorer: "https://ccdscan.io" },
} as const;
export type ConcordiumNet = keyof typeof CONCORDIUM;

export const CHECK_TTL_MS = 60 * 60 * 1000;
/** The public ledger shows a payer's badge only while its last passed check is this recent. */
export const LEDGER_BADGE_MS = 24 * 60 * 60 * 1000;

/** Concordium's five checks for an agent badge, each true only when it passed. */
export type FiveChecks = {
  trustedRegistry: boolean;
  active: boolean;
  sameUrl: boolean;
  sameBytes: boolean;
  sameOwner: boolean;
};

export type AgentCheck = {
  /** The Solana wallet (base58) and the Solana network (CAIP-2) its key was bound for. */
  wallet: string;
  solanaNetwork: string;
  verified: boolean;
  /** Why it is or is not verified, in plain words. */
  reason: string;
  agent: null | {
    tokenId: string;
    /** The badge: the agent NFT's token address. */
    badge: string;
    owner: string;
    agentUri: string | null;
    status: string;
    /** Check 4 on its own, kept for older readers of this shape. */
    cardMatches: boolean | null;
    /** The five checks; null when the agent is not Active, so the card was never fetched. */
    checks: FiveChecks | null;
    /** Concordium's own verdict on the whole badge (well-formed card block too), with its first issues. */
    badgeValid: boolean | null;
    issues: string[];
  };
  /**
   * When no agent is registered: the wallet's CIS-8 binding, if it has one, so a wallet that is bound but
   * has no badge reads differently from one Concordium has never seen. Undefined when not looked up.
   */
  binding?: { owner: string; status: string } | null;
  concordium: ConcordiumNet;
  checkedAt: string;
  /** True when the lookup could not finish (service or card host down): never stored, retried next time. */
  transient?: boolean;
};

type Rpc = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

/** One tools/call to the registry service; the tool's JSON answer, or null when it answered null. */
export function registryRpc(fetchImpl: typeof fetch = fetch, url = REGISTRY_MCP): Rpc {
  let id = 0;
  return async (tool, args) => {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: tool, arguments: args } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`registry ${tool}: HTTP ${res.status}`);
    const body = (await res.json()) as { error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[] } };
    if (body.error) throw new Error(`registry ${tool}: ${body.error.message ?? "error"}`);
    const text = body.result?.content?.[0]?.text ?? "null";
    if (body.result?.isError) throw new Error(`registry ${tool}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  };
}

/** A Solana address is its ed25519 public key in base58; the registry wants the 32 bytes in hex. */
export function solanaKeyHex(wallet: string): string {
  const bytes = getAddressEncoder().encode(wallet as Address);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Concordium's Base58Check: version byte, payload, then the first 4 bytes of a double SHA-256. Null if bad. */
async function base58check(text: string, version: number): Promise<Uint8Array | null> {
  let raw: Uint8Array;
  try {
    raw = base58.decode(text);
  } catch {
    return null;
  }
  if (raw.length < 6 || raw[0] !== version) return null;
  const body = raw.slice(0, raw.length - 4);
  const once = await crypto.subtle.digest("SHA-256", body);
  const twice = new Uint8Array(await crypto.subtle.digest("SHA-256", once));
  for (let i = 0; i < 4; i++) if (twice[i] !== raw[raw.length - 4 + i]) return null;
  return body.subarray(1);
}

/** Reads one unsigned LEB128 number from bytes at i; returns it and the next position, or null. */
function leb128(bytes: Uint8Array, i: number): [number, number] | null {
  let n = 0;
  let shift = 0;
  for (; i < bytes.length && shift < 49; shift += 7) {
    const b = bytes[i++];
    n += (b & 0x7f) * 2 ** shift;
    if (!(b & 0x80)) return [n, i];
  }
  return null;
}

/**
 * The contract and token id a badge (a CIS-2 token address) points at: version 2, the contract index and
 * subindex as LEB128, then the token id's bytes, read little-endian. Null when it is not a token address.
 */
export async function decodeBadge(badge: string): Promise<{ index: number; subindex: number; tokenId: string } | null> {
  const body = await base58check(badge, 2);
  if (!body) return null;
  const index = leb128(body, 0);
  if (!index) return null;
  const subindex = leb128(body, index[1]);
  if (!subindex) return null;
  let id = 0n;
  const rest = body.subarray(subindex[1]);
  for (let i = rest.length - 1; i >= 0; i--) id = (id << 8n) | BigInt(rest[i]);
  return { index: index[0], subindex: subindex[0], tokenId: id.toString() };
}

/**
 * Whether two Concordium account addresses are the same account. Each account has 2^24 aliases that share
 * the first 29 of the address's 32 bytes, so comparing the strings would call an alias a stranger.
 */
export async function sameAccount(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([base58check(a, 1), base58check(b, 1)]);
  if (!x || !y || x.length !== 32 || y.length !== 32) return false;
  for (let i = 0; i < 29; i++) if (x[i] !== y[i]) return false;
  return true;
}

type AgentRecord = {
  token_id?: string | number;
  token_address?: string;
  owner_account?: string;
  owner?: string;
  agent_uri?: string | null;
  metadata_hash_hex?: string | null;
  status?: string;
};

type BadgeVerdict = {
  agent_uri?: string | null;
  http_status?: number | null;
  on_chain?: { agent_uri?: string | null; metadata_hash_hex?: string | null; owner_account?: string | null };
  checks?: Record<string, boolean | string | null | undefined>;
  badge_valid?: boolean;
  issues?: unknown[];
};

/** The first failed check, in plain words, in Concordium's order. */
function firstFailure(c: FiveChecks, badgeInRegistry: boolean): string | null {
  if (!c.trustedRegistry) return badgeInRegistry ? "the card does not name its badge or the trusted contracts" : "its badge is not from the trusted Concordium registry";
  if (!c.active) return "the agent is not Active";
  if (!c.sameUrl) return "its card was not served from the URL anchored on chain";
  if (!c.sameBytes) return "the agent's card does not match its on-chain hash";
  if (!c.sameOwner) return "the card, the agent and the wallet binding do not all name the same owner";
  return null;
}

/** Looks the wallet up on chain now, without the cache. Never throws: a failed lookup is "not verified". */
export async function lookUpAgent(wallet: string, solanaNetwork: string, opts: { rpc: Rpc; concordium?: ConcordiumNet; now?: Date }): Promise<AgentCheck> {
  const net = CONCORDIUM[opts.concordium ?? "testnet"];
  const base = { wallet, solanaNetwork, concordium: net.network as ConcordiumNet, checkedAt: (opts.now ?? new Date()).toISOString() };
  let keyHex: string;
  try {
    keyHex = solanaKeyHex(wallet);
  } catch {
    return { ...base, verified: false, reason: "not a Solana address", agent: null };
  }
  const key = { namespace: solanaNetwork, key_type: "ed25519", public_key_hex: keyHex };
  try {
    const foundP = opts.rpc("agent_by_external_reference", {
      network: net.network,
      external_reference: { kind: "Cis8", contract_address: net.cis8, key },
    });
    // The binding is read alongside the agent, so a wallet with no agent costs one round trip, not two.
    const bindingP = opts.rpc("owner_of_key", { network: net.network, external_key: key }) as Promise<{ owner?: string; status?: string } | null>;
    bindingP.catch(() => undefined); // its failure is handled where it is read
    const found = (await foundP) as { agent?: AgentRecord } & AgentRecord | null;
    const rec: AgentRecord | null = found ? (found.agent ?? found) : null;
    if (!rec || rec.token_id === undefined) {
      // Say which half is missing. If the binding cannot be read, the answer is still a plain no.
      const bound = await bindingP.catch(() => undefined);
      if (bound === undefined) return { ...base, verified: false, reason: "no Concordium agent is registered for this wallet", agent: null };
      const binding = bound && bound.owner ? { owner: String(bound.owner), status: String(bound.status ?? "unknown") } : null;
      const reason = !binding
        ? "this wallet is not bound to any Concordium account (CIS-8), and no agent is registered for it"
        : binding.status === "Active"
          ? `this wallet is bound to the Concordium account ${binding.owner} (CIS-8), but no agent is registered for it`
          : `this wallet's CIS-8 binding to the Concordium account ${binding.owner} is ${binding.status}, and no agent is registered for it`;
      return { ...base, verified: false, reason, agent: null, binding };
    }
    const tokenId = String(rec.token_id);
    const status = String(rec.status ?? "unknown");
    const badge = String(rec.token_address ?? "");
    const owner = String(rec.owner_account ?? rec.owner ?? "");
    const agent = { tokenId, badge, owner, agentUri: rec.agent_uri ?? null, status, cardMatches: null as boolean | null, checks: null as FiveChecks | null, badgeValid: null as boolean | null, issues: [] as string[] };
    if (status !== "Active") return { ...base, verified: false, reason: `the agent is ${status}, not Active`, agent };

    const [verdict, binding, decoded] = await Promise.all([
      opts.rpc("check_badge", { network: net.network, id: badge }) as Promise<BadgeVerdict | null>,
      bindingP,
      decodeBadge(badge),
    ]);
    const vc = (verdict?.checks && typeof verdict.checks === "object" ? verdict.checks : {}) as NonNullable<BadgeVerdict["checks"]>;
    const onChain = verdict?.on_chain ?? {};
    const bindingOwner = binding && binding.status === "Active" ? String(binding.owner ?? "") : "";
    const badgeInRegistry = !!decoded && decoded.index === net.cis8004.index && decoded.subindex === net.cis8004.subindex && decoded.tokenId === tokenId;
    const checks: FiveChecks = {
      trustedRegistry: badgeInRegistry && vc.token_address_matches === true && vc.contracts_match === true,
      active: vc.status_active === true,
      sameUrl: vc.card_fetched === true && !!rec.agent_uri && verdict?.agent_uri === rec.agent_uri && onChain.agent_uri === rec.agent_uri,
      sameBytes: vc.hash_matches_on_chain === true && (!rec.metadata_hash_hex || onChain.metadata_hash_hex === rec.metadata_hash_hex),
      sameOwner: vc.owner_matches === true && !!bindingOwner && (await sameAccount(bindingOwner, owner)),
    };
    agent.checks = checks;
    agent.cardMatches = checks.sameBytes;
    agent.badgeValid = verdict?.badge_valid ?? null;
    // Issues come as { severity, field, message }; keep the words.
    agent.issues = (Array.isArray(verdict?.issues) ? verdict.issues : []).slice(0, 3).map((i) => {
      const m = typeof i === "string" ? i : (i as { message?: unknown })?.message;
      return (typeof m === "string" ? m : JSON.stringify(i)).slice(0, 160);
    });
    // Could not finish: no verdict, the badge not found on chain right after it was, or the card's host not
    // answering. Not a judgement on the agent, so it is not kept and the next payment asks again.
    if (!verdict || vc.on_chain_agent_found !== true) {
      return { ...base, verified: false, reason: "the registry could not check the badge right now", agent, transient: true };
    }
    if (vc.card_fetched !== true) {
      return { ...base, verified: false, reason: `its card could not be fetched from the URL anchored on chain right now${verdict.http_status ? ` (HTTP ${verdict.http_status})` : ""}`, agent, transient: true };
    }
    const failed = firstFailure(checks, badgeInRegistry);
    if (failed) return { ...base, verified: false, reason: failed, agent };
    return { ...base, verified: true, reason: "all five checks pass: trusted registry, Active, same URL, same bytes, same owner", agent };
  } catch (e) {
    return { ...base, verified: false, reason: `the registry could not be read: ${String((e as Error).message ?? e).slice(0, 120)}`, agent: null, transient: true };
  }
}

/**
 * The check for a wallet, from the hour-long cache when fresh. A lookup that could not finish is never kept, and with
 * store: false nothing is written at all (the free endpoint, for wallets that have never paid, so random
 * lookups cannot spend the database's daily write allowance).
 */
export async function agentCheck(db: Db, wallet: string, solanaNetwork: string, opts: {
  rpc: Rpc; concordium?: ConcordiumNet; now?: Date; store?: boolean;
  /** Asked only when the registry would be called (not on a cache hit); false skips the lookup. */
  budget?: () => Promise<boolean>;
}): Promise<AgentCheck> {
  const now = opts.now ?? new Date();
  const row = await db.first<{ body: string; checked_at: string }>(
    "SELECT body, checked_at FROM agent_checks WHERE wallet = ? AND solana_network = ?", wallet, solanaNetwork,
  );
  if (row && now.getTime() - Date.parse(row.checked_at) < CHECK_TTL_MS) return JSON.parse(row.body) as AgentCheck;
  if (opts.budget && !(await opts.budget())) {
    return { wallet, solanaNetwork, verified: false, reason: "not checked: this visitor's agent lookups for the hour are used up", agent: null, concordium: opts.concordium ?? "testnet", checkedAt: now.toISOString(), transient: true };
  }
  const check = await lookUpAgent(wallet, solanaNetwork, { ...opts, now });
  if (opts.store !== false && !check.transient) {
    await db.run(
      `INSERT INTO agent_checks (wallet, solana_network, verified, badge, body, checked_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (wallet, solana_network) DO UPDATE SET verified = excluded.verified, badge = excluded.badge, body = excluded.body, checked_at = excluded.checked_at`,
      wallet, solanaNetwork, check.verified ? 1 : 0, check.agent?.badge ?? null, JSON.stringify(check), check.checkedAt,
    );
  }
  return check;
}

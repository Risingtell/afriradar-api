// AfriRadar's own agents in the Concordium Agent Registry, and the Agent Cards the registry anchors.
//
// - seller: AfriRadar itself. Its Solana wallet is the treasury every payment goes to, bound on Solana
//   mainnet, so a buyer can check, before paying, that the payTo address belongs to a registered agent.
// - buyer: the demo buyer that pays the API every hour (the monitor) on Solana devnet, so the public ledger
//   shows a verified agent's payments around the clock.
// - buyer-mainnet: the same wallet, registered for Solana mainnet, where the agent allowance applies.
// - test-bound, test-changed-card: two test agents that fail the check on purpose, so anyone can see what a
//   failure says: one is bound and never registered, the other's card changed after registering.
//
// The cards are served byte for byte from the API (/.well-known/agent-card.json for the seller, /agents/<id>.json
// for the others): the registry stores their SHA-256, and anyone can fetch, hash and compare. A card names its own badge only
// after the agent NFT exists, so registration takes two steps: register with the first card, then publish
// the card with its tokenId and pin the new hash (setAgentURI). tokenId stays null until then.
import { MAINNET, NETWORK, PRODUCTS, usd } from "../catalog.js";
import { CONCORDIUM, type ConcordiumNet } from "./registry.js";

/** The Concordium testnet account that owns every agent here and signs their registry transactions. */
export const OWNER = "4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj";
export const CONCORDIUM_NET: ConcordiumNet = "testnet";
/** CAIP-2 ids of the Concordium networks, as cards name them. */
const CCD_CHAIN = { testnet: "ccd:4221332d34e1694168c2a0c0b3fd0f27", mainnet: "ccd:9dd9ca4d19e9393877d2c44b70f89acb" } as const;

export type AgentId = "seller" | "buyer" | "buyer-mainnet" | "test-bound" | "test-changed-card";
export type AfriradarAgent = {
  id: AgentId;
  name: string;
  description: string;
  agentUri: string;
  /** The Solana wallet bound to OWNER through CIS-8, and the Solana network (CAIP-2) of the binding. */
  wallet: string;
  solanaNetwork: string;
  /** solana-ed25519 signature over the CIS-8 canonical bytes, from scripts/concordium-sign.ts. Public. */
  cis8Signature: string | null;
  /** The agent NFT's token id once registered; null before. */
  tokenId: string | null;
  /** Its badge (token address) once registered. */
  badge: string | null;
  /** A test agent left incomplete on purpose: the last registration step it takes, and why. */
  stopsAfter?: { step: 1 | 2; why: string };
};

export const AFRIRADAR_AGENTS: Record<AgentId, AfriradarAgent> = {
  seller: {
    id: "seller",
    name: "AfriRadar Data API",
    description: "Official Nigerian and Kenyan mutual fund data from SEC Nigeria and CMA Kenya, sold per request to people and AI agents over x402, paid in USDC on Solana. No account or subscription.",
    agentUri: "https://api.afriradar.com/.well-known/agent-card.json",
    wallet: "CEunt52v96nuGTroYhigYhVQyZbDpaWZ69g6isL4BQT8",
    solanaNetwork: MAINNET,
    cis8Signature: "b90c7711ce4f5f4e3f61f8b94ea04e211cc704df7ad06b43ac386a4dc383a2b8379d27b0c4d88f0fadf8cd74a44abe35df66b47430571048cf11231ff7beaa08",
    // Registered on Concordium testnet on 3 Dec 2026.
    tokenId: "1708",
    badge: "JyP9X8gWYrGYjfB3DkZch",
  },
  buyer: {
    id: "buyer",
    name: "AfriRadar demo buyer",
    description: "The AfriRadar monitor's buying agent: every hour it pays the AfriRadar Data API for one fund over x402 on Solana devnet, and every six hours asks its analyst a question, so the payment path is checked end to end around the clock.",
    agentUri: "https://api.afriradar.com/agents/buyer.json",
    wallet: "2VJtvNGAYZiFAejH4nVWDmw2pjoFtgEQsVFsAV2LpXTK",
    solanaNetwork: NETWORK,
    cis8Signature: "7acb841c49a3ce45532263bdc3d0471f7655889252fb0691a6e54cec2ad6e422fb9969901eb1ed599d95c94c7a066b7c0ee4ab130909fd0f481487a39099e405",
    // Registered on Concordium testnet on 3 Dec 2026.
    tokenId: "1709",
    badge: "JyP9X9mzUsmUZnQoYUytX",
  },
  "buyer-mainnet": {
    id: "buyer-mainnet",
    name: "AfriRadar demo buyer on Solana mainnet",
    description: "The AfriRadar demo buyer's wallet, registered for Solana mainnet, where AfriRadar limits questions per hour: a verified agent that names this wallet may ask 300 mainnet questions an hour instead of 30.",
    agentUri: "https://api.afriradar.com/agents/buyer-mainnet.json",
    wallet: "2VJtvNGAYZiFAejH4nVWDmw2pjoFtgEQsVFsAV2LpXTK",
    solanaNetwork: MAINNET,
    cis8Signature: "7003332256ab1977114087ab3eb2300f1c477d8b8de539d121a21ebd0c3c9202edaf26ef931713510dfa0b9ecbbf10fa999f9c7328b2432c6fdad8c07669a109",
    // Registered on Concordium testnet on 3 Dec 2026.
    tokenId: "1713",
    badge: "JyP9XE9vCymBtHMwCFfsH",
  },
  "test-bound": {
    id: "test-bound",
    name: "AfriRadar test agent: bound, no badge",
    description: "A test agent that fails AfriRadar's agent check on purpose: its Solana wallet is bound to a Concordium account (CIS-8), but no agent is registered for it.",
    agentUri: "https://api.afriradar.com/agents/test-bound.json",
    wallet: "HesEzhNyj2f6RaKwUVZkb31VC7DFKsV8kuT6Coif6gwY",
    solanaNetwork: NETWORK,
    cis8Signature: "d7a850019404fd8419cd84f001fea6f569a5debc1b34441afcc1f982bffb4b3ad3654d4b7552bc3a4a9fcd0a03842fcca07193a679a4511e41be7918d1fe7e08",
    tokenId: null,
    badge: null,
    stopsAfter: { step: 1, why: "this test agent shows what a bound wallet with no badge looks like." },
  },
  "test-changed-card": {
    id: "test-changed-card",
    name: "AfriRadar test agent: card changed after registering",
    description: "A test agent that fails AfriRadar's agent check on purpose: it was registered with its first card, the card was then changed to name its badge, and the new card's hash was never pinned.",
    agentUri: "https://api.afriradar.com/agents/test-changed-card.json",
    wallet: "DhYK9ab73nHUcA1rqhf5RPvHZBVEL3eE9gkCRwEhNUtx",
    solanaNetwork: NETWORK,
    cis8Signature: "0fecacf06cf189c789b044d2f1aa8d9a5e70f3e322a20590b4a7dc335d33a4eb7fb2e44de7df9a32b44ddae8072c65f71d041f2a32adbc899cd755f8767dcb09",
    // Registered on Concordium testnet on 3 Dec 2026, and never pinned again on purpose.
    tokenId: "1715",
    badge: "JyP9XGLt52m3YXqZNN9G9",
    stopsAfter: { step: 2, why: "the served card stays different from the hash on chain, so this test agent fails the same-bytes check." },
  },
};

/**
 * The agent's card, as the exact bytes served and hashed. Byte for byte what the registry's
 * build_agent_badge returns for this card (checked against the live service on 3 Dec 2026, before and after
 * a token id), so Concordium's badge check finds it well-formed and conformant.
 */
export function agentCard(agent: AfriradarAgent, net: ConcordiumNet = CONCORDIUM_NET): string {
  const c = CONCORDIUM[net];
  const chain = CCD_CHAIN[net];
  const registry = `${chain}:${c.cis8004.index}.${c.cis8004.subindex}`;
  const skills = agent.id === "seller"
    ? Object.entries(PRODUCTS).map(([id, p]) => ({
      id,
      name: `${p.method} ${p.path}`,
      description: `${p.summary} Price ${usd(p.price)}${p.scheme === "upto" ? " at most, metered" : ""}, paid over x402.`,
      tags: ["x402", "solana", "usdc", p.scheme],
      examples: [p.example],
    }))
    : agent.stopsAfter
      ? [{ id: "fail-on-purpose", name: "Fail AfriRadar's agent check on purpose", description: "A test agent: checking its wallet shows how AfriRadar reports a failed Concordium agent check.", tags: ["test", "concordium"], examples: [`GET https://api.afriradar.com/v1/agents/${agent.wallet}?network=devnet`] }]
      : [{ id: "buy-fund-data", name: "Buy AfriRadar fund data", description: agent.id === "buyer-mainnet" ? "Buys AfriRadar fund data over x402 on Solana mainnet, naming this wallet as a verified Concordium agent." : "Pays for /v1/funds and /v1/ask over x402 on Solana devnet, on a schedule.", tags: ["x402", "solana", "buyer"], examples: ["GET https://api.afriradar.com/v1/funds/money-market/stanbic-ibtc-money-market-fund"] }];
  const card = {
    name: agent.name,
    description: agent.description,
    url: agent.agentUri,
    version: "1.0.0",
    provider: { organization: "Rising Technology", url: "https://www.afriradar.com" },
    documentationUrl: "https://api.afriradar.com/",
    x402Support: true,
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    authentication: { schemes: [] },
    skills,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [
        {
          uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1",
          description: "Verified by Concordium badge — on-chain agent identity in a CIS-8004 registry",
          required: false,
          params: {
            tokenAddress: agent.badge ? `${chain}/cis-2:${agent.badge}` : null,
            owner: { account: `${chain}:${OWNER}` },
            agentWallet: `${chain}:${OWNER}`,
            contracts: { cis8004: registry, cis8: `${chain}:${c.cis8.index}.${c.cis8.subindex}` },
            verify: "Resolve tokenAddress via CIS-8004 agent_of; confirm owner + status=Active + card SHA-256 == metadata_hash.",
            verification: {
              service: "Concordium Agent Registry",
              verifyUrl: `https://agent-registry-mcp.concordium.com/v1/badge-check/${agent.badge ?? OWNER}`,
              mcp: "https://agent-registry-mcp.concordium.com/mcp",
              docs: "https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html",
            },
          },
        },
      ],
    },
    // ERC-8004 discoverability, once the agent NFT exists.
    ...(agent.tokenId ? { registrations: [{ agentId: Number(agent.tokenId), agentRegistry: registry }] } : {}),
  };
  return JSON.stringify(card, null, 2);
}

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

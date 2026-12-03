# AfriRadar on Concordium: pay, prove, then access

AfriRadar sells official Nigerian and Kenyan fund data to AI agents, one request at a time, paid in USDC on Solana over x402. **Payments stay on Solana; Concordium decides which agent is paying.** Before a buyer gets more access, AfriRadar checks on Concordium's Agent Registry that the Solana wallet signing the payment belongs to a registered, active agent, owned by the same Concordium account the wallet is bound to. Buyers check AfriRadar the same way before they pay.

**Identity, precisely.** Every Concordium account is opened from an identity that an identity provider issued, which is what puts a person behind an agent's owner. This build runs on Concordium testnet, where identities are test identities that anyone can make, so on testnet the checks prove the mechanism rather than a person. The owner's mainnet account is verified by Digital Trust Solutions, and the [path to mainnet](#path-to-mainnet) runs the same three steps from it.

| | |
|---|---|
| Registration page, live status from Concordium | https://api.afriradar.com/concordium |
| Check the agent behind any wallet, in the browser (free, no wallet) | https://api.afriradar.com/#agents |
| Is this wallet a verified agent? As JSON | https://api.afriradar.com/v1/agents/2VJtvNGAYZiFAejH4nVWDmw2pjoFtgEQsVFsAV2LpXTK?network=devnet |
| Check the seller before you pay it (the `payTo` in every 402) | https://api.afriradar.com/v1/agents/CEunt52v96nuGTroYhigYhVQyZbDpaWZ69g6isL4BQT8?network=mainnet |
| Public payment ledger, with badges | https://api.afriradar.com/v1/payments |
| AfriRadar's Agent Card (seller) | https://api.afriradar.com/.well-known/agent-card.json |
| Demo buyer's Agent Card | https://api.afriradar.com/agents/buyer.json |
| Registry contracts (Concordium testnet) | CIS-8004 Agent Registry [`12802,0`](https://ccdexplorer.io/testnet/contract/12802/0), CIS-8 external keys [`12801,0`](https://ccdexplorer.io/testnet/contract/12801/0), on CCDExplorer |
| Owner account | `4mX6mBtX2FUgoW8hMio2hcjZsh57hcPG2gN9vTi71bYrb5FoTj` |
| Seller badge | [`JyP9X8gWYrGYjfB3DkZch`](https://agent-registry-mcp.concordium.com/v1/badge-check/JyP9X8gWYrGYjfB3DkZch) (token 1708), checked by Concordium |
| Buyer badge | [`JyP9X9mzUsmUZnQoYUytX`](https://agent-registry-mcp.concordium.com/v1/badge-check/JyP9X9mzUsmUZnQoYUytX) (token 1709), checked by Concordium |
| Demo video (2:25) | https://youtu.be/6LM4ywNfyB8 |

## The problem

Agents already pay for data with x402: a wallet signs a USDC payment and gets the answer back. But a wallet is only a key. A data seller cannot tell a well-run agent from a throwaway wallet, so it treats every buyer as a stranger: the same tight limits for everyone, and nothing a buyer can earn. Buyers have the same blind spot in reverse: the `payTo` address in a 402 says nothing about who receives the money.

## What Concordium adds

Concordium's Agent Registry gives a Solana wallet an owner and a record anyone can check:

1. **The wallet is bound to a Concordium account (CIS-8).** The wallet signs Concordium's canonical bytes with its own ed25519 key, and the CIS-8 contract checks that signature on chain before it records the binding. Only the holder of the Solana key can create it, and only the named Concordium account can submit it.
2. **The agent is registered (CIS-8004).** The owner mints the agent's badge, an NFT whose external reference is the bound Solana key, and which anchors the SHA-256 of the agent's public Agent Card.
3. **AfriRadar checks all of it when a wallet pays.** Registered is not the same as verified. A paying wallet counts as a verified agent only when all five checks that Concordium's team set out for verifiers in this hackathon's Workshop 6 pass, and a revoked agent stops counting within the hour:

| Check | What AfriRadar requires |
|---|---|
| 1. Trusted registry | The badge the registry returns decodes, in AfriRadar's own code, to the pinned CIS-8004 contract (`12802,0` on testnet) and to the agent's own token id; and the card names that badge and the trusted contracts. |
| 2. Active | The agent's status on chain is `Active`. |
| 3. Same URL | The card was fetched from the URL anchored on chain. |
| 4. Same bytes | The card served today hashes (SHA-256) to the value anchored on chain. |
| 5. Same owner | The card names the on-chain owner (Concordium's badge check), and that same account holds the wallet's CIS-8 binding. That second comparison is AfriRadar's own and alias-safe (first 29 bytes), because every account has 16,777,216 address aliases. |

```mermaid
sequenceDiagram
    participant A as Buyer agent (Solana wallet)
    participant R as AfriRadar API
    participant C as Concordium Agent Registry
    participant S as Solana
    A->>R: POST /v1/ask, X-Concordium-Agent-Wallet: <wallet>
    R->>C: agent_by_external_reference(Cis8 key of <wallet>)
    C-->>R: badge, owner, status Active
    R->>C: check_badge(badge), owner_of_key(Cis8 key)
    C-->>R: card fetched from on-chain URL, SHA-256 == on-chain hash, owners
    R->>R: badge decodes to the trusted registry? binding owner == agent owner (alias-safe)?
    R-->>A: 402 with the agents' allowance
    A->>R: x402 payment signed by <wallet>
    R->>R: signer == named wallet? (else refuse, nothing charged)
    R->>S: settle USDC
    R-->>A: answer + PAYMENT-RESPONSE
    R->>R: public ledger row carries the badge
```

## What a verified agent gets

| | Any visitor | Verified Concordium agent |
|---|---|---|
| Paid questions on Solana mainnet | 30 an hour per visitor | 300 an hour, per badge and visitor |
| Public ledger | wallet address | wallet address and badge while its last check passed within a day, with a link to check it again |
| How it is earned | nothing to do | name the wallet in `X-Concordium-Agent-Wallet` and pay from it; for the mainnet allowance, the wallet is bound and registered for Solana mainnet |

The allowance is visible before paying. The 402 for a question carries it as an x402 extension, `concordium-agent`, in its `PAYMENT-REQUIRED` header: the visitor's mainnet questions an hour and how many are used, and, when the request names a wallet in `X-Concordium-Agent-Wallet`, that wallet's verdict and the 300 it would get. Clients that do not know the extension ignore it.

Only mainnet questions are limited; questions paid on devnet with free test USDC have no hourly limit. The demo buyer's wallet is registered on both networks: on devnet (token 1709) it pays the hourly monitor, so its badge shows in the ledger; on mainnet (token 1713) a question that names it may ask 300 an hour, and the 402 says so before it pays.

The claim is held to account at payment time, before anything settles: for a question, before its payment channel opens (AfriRadar asks its own facilitator which wallet signed the deposit); for a data request, after x402 verifies the payment. AfriRadar compares the wallet that actually signed with the wallet the buyer named. If they differ, the request is refused and nothing is charged. The allowance is counted per badge and per IP address, so a stranger who names someone else's verified wallet uses up only the count for its own address. Run the attack yourself on devnet, with nothing to set up: `npx tsx scripts/wrong-wallet.ts` makes a fresh wallet, gets it free test USDC, names our demo buyer and pays from itself; it is refused and its balance does not move.

That also makes the public ledger the kind of record Article 12 of the EU AI Act asks of high-risk AI systems: which agent acted, what it got, and which owner stood behind it, checkable later by anyone.

## AfriRadar's own agents

All five are registered from the owner's Concordium Browser Wallet on the [registration page](https://api.afriradar.com/concordium), which builds each call with Concordium's registry service and shows each step's status read back from the chain.

| Agent | Solana wallet | Bound on | Why |
|---|---|---|---|
| AfriRadar Data API (seller) | `CEunt52v96nuGTroYhigYhVQyZbDpaWZ69g6isL4BQT8` | Solana mainnet | The treasury every payment goes to. A buyer can check, before paying, that the `payTo` in the 402 belongs to a registered agent. |
| AfriRadar demo buyer | `2VJtvNGAYZiFAejH4nVWDmw2pjoFtgEQsVFsAV2LpXTK` | Solana devnet | Pays the API every hour (the monitor at `/v1/status`), so verified-agent payments appear in the ledger around the clock. |
| AfriRadar demo buyer on Solana mainnet | `2VJtvNGAYZiFAejH4nVWDmw2pjoFtgEQsVFsAV2LpXTK` | Solana mainnet | The same wallet, registered where the agent allowance applies: a mainnet question that names it may ask 300 an hour instead of 30. |
| Test agent: bound, no badge | `HesEzhNyj2f6RaKwUVZkb31VC7DFKsV8kuT6Coif6gwY` | Solana devnet | Fails on purpose: bound to the owner account, never registered. |
| Test agent: card changed | `DhYK9ab73nHUcA1rqhf5RPvHZBVEL3eE9gkCRwEhNUtx` | Solana devnet | Fails on purpose: registered with its first card; the card it serves now names its badge, and that new hash was never pinned. |

Each card is served byte for byte, so anyone can fetch it, hash it and compare with the registry. A card names its own badge only after the badge exists, so registration has three steps per agent: bind the wallet, register with the first card, then pin the card that carries its token address (`setAgentURI`).

All were registered on Concordium testnet on 3 December 2026. Every transaction, on CCDExplorer:

| Agent | Badge | 1. Bind wallet (CIS-8) | 2. Register (CIS-8004) | 3. Pin card (`setAgentURI`) |
|---|---|---|---|---|
| Seller | `JyP9X8gWYrGYjfB3DkZch` (token 1708) | [`4380cf45`](https://ccdexplorer.io/testnet/transaction/4380cf456f851d6b3236d01588d173e637a8e6d6e6453b777a12575e96dfc7d4) | [`1b5935cf`](https://ccdexplorer.io/testnet/transaction/1b5935cf1de0f14f17f2b5c4f8a373f310f8adf392e28be69d0ea75c1def8f38) | [`56c0514c`](https://ccdexplorer.io/testnet/transaction/56c0514cbeb3cb337059dafa2ec1852a2a901931a3643f10e27429d8fc1291af) |
| Buyer | `JyP9X9mzUsmUZnQoYUytX` (token 1709) | [`06950b61`](https://ccdexplorer.io/testnet/transaction/06950b618a65a1bd1fd8af673bb4aa29c81a346db5dd3cf5b7c2da03fc74d4bd) | [`4149802c`](https://ccdexplorer.io/testnet/transaction/4149802c61440a0a6f7b59420e347009564048712a6fedc9809de9ce60e29f34) | [`1c6339c3`](https://ccdexplorer.io/testnet/transaction/1c6339c31b98199f1b7bccd13ae72c4f3ae8f019f9895be14b168b1e5aac677f) |
| Buyer on mainnet | `JyP9XE9vCymBtHMwCFfsH` (token 1713) | [`6f91362f`](https://ccdexplorer.io/testnet/transaction/6f91362fd4549850b455a40f1b321965f8a1205aaf4abc14e269e2563e13da9c) | [`a44f6e95`](https://ccdexplorer.io/testnet/transaction/a44f6e950c110e96debe123b01ea2d4705303b3666a8f0904aab49b01a30dec8) | [`50ac6f39`](https://ccdexplorer.io/testnet/transaction/50ac6f391ae8679fc478678e016df99b0e9acc1182ce06419c0523cd5eac8da1) |
| Test: bound, no badge | none, on purpose | [`6ddeb293`](https://ccdexplorer.io/testnet/transaction/6ddeb29394df70442e4bf16928191d81ec01d823f87a58289b9619e253c42b13) | left undone | left undone |
| Test: card changed | `JyP9XGLt52m3YXqZNN9G9` (token 1715) | [`5b539320`](https://ccdexplorer.io/testnet/transaction/5b5393203ae2cdd7e13bfb6da0876783ced28071327c4a2cc38de70f3b42ea46) | [`1b9b8126`](https://ccdexplorer.io/testnet/transaction/1b9b8126a65f2a732276e3740494bfa15669894157277efc08bce9404678f9b4) | left undone, so the card no longer matches |

## Concordium features used

| Concordium | Where in AfriRadar |
|---|---|
| CIS-8 `registerExternalKey`, scheme `solana-ed25519` | Every agent's Solana wallet bound to the owner account: five bindings (the seller, the demo buyer on devnet and on mainnet, two test agents). Signatures made offline from the key files by `scripts/concordium-sign.ts`; the public signatures are in `src/concordium/agents.ts` and checked by test. |
| CIS-8004 `register` with a `Cis8` external reference | Four agents, from the registration page; the bound-only test agent stops before this step on purpose. |
| CIS-8004 `setAgentURI` | Pins each card once it carries its badge. |
| CIS-8004 `agent_of` status and metadata hash | Every verification (`src/concordium/registry.ts`). |
| Verified by Concordium badge, A2A extension `concordium-badge/v1` | In each registered agent's Agent Card, with `x402Support: true`. |
| Agent Registry MCP service | Every read (`agent_by_external_reference`, `check_badge`, `owner_of_key`, `verify_agent_card`) and every transaction builder (`build_cis8_register`, `build_register`, `build_set_agent_uri`). It holds no keys. AfriRadar's Agent Cards are byte for byte what its `build_agent_badge` produces, so `check_badge` finds them well-formed. |
| Concordium Browser Wallet | Signs and sends each registry call, with the contracts' embedded schemas so the wallet can show what it signs. Encoding the service's parameters with those schemas gives byte for byte the service's own `parameter_hex` for all three calls. |
| x402 | Payments stay on Solana; Concordium decides who the payer is and what it may do. |

## Check it in a minute

In the browser: open https://api.afriradar.com/#agents and press **Our demo buyer**, **Our demo buyer, on mainnet**, **The seller, before you pay it**, then the two test agents and **A random wallet**. From a terminal:

```bash
# 1. Is the demo buyer a verified agent? (free, no wallet)
curl -s "https://api.afriradar.com/v1/agents/2VJtvNGAYZiFAejH4nVWDmw2pjoFtgEQsVFsAV2LpXTK?network=devnet"

# 1b. The same wallet on Solana mainnet: verified, so 300 questions an hour instead of 30
curl -s "https://api.afriradar.com/v1/agents/2VJtvNGAYZiFAejH4nVWDmw2pjoFtgEQsVFsAV2LpXTK?network=mainnet"

# 1c. The 402 says so before anyone pays: name the wallet, read the allowance in PAYMENT-REQUIRED
curl -s -D - -o /dev/null -X POST https://api.afriradar.com/v1/ask -H 'content-type: application/json'   -H 'X-Concordium-Agent-Wallet: 2VJtvNGAYZiFAejH4nVWDmw2pjoFtgEQsVFsAV2LpXTK' --data '{"question":"Which fund grew fastest?"}'   | grep -i '^payment-required:' | cut -d' ' -f2 | tr -d '' | base64 -d | jq '.extensions["concordium-agent"].info'

# 1d. Is the seller, the payTo in every 402, a verified agent? Check before you pay.
curl -s "https://api.afriradar.com/v1/agents/CEunt52v96nuGTroYhigYhVQyZbDpaWZ69g6isL4BQT8?network=mainnet"

# 2. Ask Concordium directly, without AfriRadar in the middle
curl -s "https://agent-registry-mcp.concordium.com/v1/badge-check/JyP9X9mzUsmUZnQoYUytX"

# 3. Hash the buyer's card yourself and compare with on_chain.metadata_hash_hex from step 2
curl -s https://api.afriradar.com/agents/buyer.json | sha256sum

# 4. See the badge beside the demo buyer's payments in the public ledger
curl -s "https://api.afriradar.com/v1/payments?limit=5"
```

Or open the [registration page](https://api.afriradar.com/concordium): it reads every agent's binding, badge and card hash live from Concordium testnet, with no wallet needed to read.

## What a failed check says

A check that fails says which part failed, in the `reason` field of `/v1/agents/<wallet>` and on the page. Every row has a test, and two of AfriRadar's own test agents fail on purpose, live.

| What is wrong | What the check says |
|---|---|
| The wallet is bound to no Concordium account ([try a random wallet](https://api.afriradar.com/#agents)) | `this wallet is not bound to any Concordium account (CIS-8), and no agent is registered for it` |
| Bound, but no agent registered for it ([live test agent](https://api.afriradar.com/v1/agents/HesEzhNyj2f6RaKwUVZkb31VC7DFKsV8kuT6Coif6gwY?network=devnet)) | `this wallet is bound to the Concordium account <owner> (CIS-8), but no agent is registered for it` |
| The agent was revoked or suspended | `the agent is <status>, not Active` |
| A badge from another contract, or naming another token | `its badge is not from the trusted Concordium registry` |
| The card does not name its badge or the trusted contracts | `the card does not name its badge or the trusted contracts` |
| The card is served from another URL | `its card was not served from the URL anchored on chain` |
| The card changed after it went on chain ([live test agent](https://api.afriradar.com/v1/agents/DhYK9ab73nHUcA1rqhf5RPvHZBVEL3eE9gkCRwEhNUtx?network=devnet): four checks pass, same bytes fails) | `the agent's card does not match its on-chain hash` |
| The card, the agent and the binding name different owners | `the card, the agent and the wallet binding do not all name the same owner` |
| The registry or the card's host did not answer | `the registry could not be read: ...`, or a reason ending `right now`, marked `transient: true`. It never verifies, is never kept, and is asked again on the next payment. |

## Tests

`npm test` runs the whole API suite (251 tests). The Concordium tests are in `test/concordium.test.ts`, `test/agentwallet.test.ts` and `test/app.test.ts`, named after what they defend, for example:

- `verifies only when all five checks pass, asking for the badge verdict and the wallet's binding`
- `says which half is missing when no agent is registered: the binding, or the badge`
- `check 1, trusted registry: refuses a badge from another contract, or one naming another token`
- `checks 2 to 4: Active, the card fetched from the on-chain URL, and the same bytes`
- `check 5, same owner: the card's owner, the agent's owner and the wallet's binding must be one account`
- `compares Concordium accounts alias-safe and decodes badges to their contract and token`
- `keeps no lookup that could not finish, whichever call failed, and verifies once it can`
- `an unverified ask naming a wallet stores nothing and looks it up at most the hourly allowance per visitor`
- `never verifies when the registry cannot be read, and never throws`
- `picks up a revocation within the hour after it happens`
- `refuses, before any charge, a payment signed by a different wallet than the one named`
- `refuses a question paid from another wallet before its channel opens, saying who signed`
- `lets a deposit that fails the check reach settle, for its real reason or a pending recovery, only when the named wallet signed it`
- `fails closed: a check that throws refuses the question, saying the agent could not be checked`
- `holds a valid solana-ed25519 signature from each wallet over its CIS-8 canonical bytes`
- `serves each Agent Card byte for byte, and the plan names that exact card's hash`
- `writes nothing for a wallet that never paid here, and limits checks per visitor`
- `a stranger naming a verified agent's wallet uses up only their own allowance, not the agent's`

## How it is built

- `src/concordium/registry.ts`: the lookup and the five checks. A Solana address is its ed25519 key; the registry is asked for the agent whose `Cis8` external reference is that key, then for its badge verdict and the key's binding. Concordium's `check_badge` verdict supplies the card checks; two parts are worked out here as well: decoding the badge to its contract and token id (Base58Check, LEB128, little-endian token id) and the alias-safe comparison of the binding's owner with the agent's owner. Results are kept for an hour. A lookup that could not finish (the registry or the card's host did not answer) never verifies and is never kept, so the next payment asks again.
- `src/concordium/access.ts`: the agents' allowance and the check that the payment's signer is the named wallet.
- `src/concordium/agents.ts`: AfriRadar's five agents and their Agent Cards.
- `src/concordium/page.ts`, `src/concordium/schemas.ts`: the registration page and the registry contracts' schemas.
- `src/app.ts`: `GET /v1/agents/:wallet`, badges in `/v1/payments`, the x402 hooks that hold a named wallet to account (a data request after x402 verifies it, a question before its payment channel opens), and the cards.

The feature is a setting: `CONCORDIUM_AGENTS=testnet` (or `mainnet`) turns the checks on. The free check stores results only for wallets that have paid AfriRadar, and runs 60 times an hour per visitor. A question that names a wallet before its payment is verified stores nothing and counts against the same 60 lookups. So neither can be used to spend the database's write allowance or the registry service.

## Path to mainnet

AfriRadar already sells on Solana mainnet for real USDC. Moving the Concordium side is a setting and a registration, not a rewrite:

1. **Contracts:** the mainnet Agent Registry (`10082,0`) and CIS-8 registry (`10081,0`) are already in `src/concordium/registry.ts`; `CONCORDIUM_AGENTS=mainnet` selects them.
2. **Owner identity:** the owner already holds a mainnet Concordium account with a verified identity (Digital Trust Solutions), so the same three steps run there from the same page.
3. **Cards:** the cards switch their chain ids and contract references to mainnet by the same setting.
4. **Reads without a middleman:** the registry service is convenient but optional. The same reads (`agent_of`, the CIS-8 key lookup) go straight to a Concordium node over gRPC with `@concordium/web-sdk`, which keeps the check working even if the service is down.
5. **For other sellers:** the check is one function with no AfriRadar-specific logic. Any x402 seller can ask "is the wallet that just paid me a verified Concordium agent?" with the same call.

## Who built it

Oluwasogo Ajala, Rising Technology, Kano, Nigeria. AfriRadar's fund data site and its paid API are live at [afriradar.com](https://afriradar.com) and [api.afriradar.com](https://api.afriradar.com).

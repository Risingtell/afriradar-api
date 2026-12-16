# Judge quickstart: verify AfriRadar Data API in five minutes

The API is live on **Solana mainnet for real USDC** and on devnet with free test USDC. The first real-USDC payments: data [3m6KcD...](https://explorer.solana.com/tx/3m6KcDXypfBW9TWsjzJTi2EFYHuWZSZzi2MWejF6ZdcNJjVTZCF7bUETnSeeuRg746wb2tbpN9VbVpdFKqopfX6D); analyst deposit [SoC3i4...](https://explorer.solana.com/tx/SoC3i4vuaTZuNczNEW6o5H1NWBgWiDiBKK2AE4SWPFwK12MT3VRZQg92BwJn1EMeDGyV7nPdtUr9eYnRm3eHPXS) and settlement of 0.004328 with the rest refunded [5XmChR...](https://explorer.solana.com/tx/5XmChRiNPYeeAM4tudd2DRFfFKEUXBrnzt5gW28DLdBHqc3rADkipJrpBvKBpzEvrpknjXaVmiKP4tYtxp6PEr72).

## 0. Which agent is paying: Concordium (1 minute, no wallet)

Payments stay on Solana; Concordium's Agent Registry says which agent is paying. Open https://api.afriradar.com/#agents.

1. Press **Our demo buyer**. **What proves it:** all five checks pass (trusted registry, Active, same URL, same bytes, same owner), with its badge `JyP9X9mzUsmUZnQoYUytX` and its owner account. Press the badge to get Concordium's own verdict, with AfriRadar out of the middle.
2. Press **Our demo buyer, on mainnet**: the same wallet, registered for Solana mainnet (token 1713). **What proves it:** the five checks pass, and a mainnet question that names it may ask 300 an hour instead of a visitor's 30. The 402 for a question says the same before anyone pays: its `PAYMENT-REQUIRED` header carries the allowance as the x402 extension `concordium-agent`.
3. Press **Test: bound, no badge**, **Test: card changed** and **A random wallet**. **What proves it:** each is refused and says why. Two are AfriRadar's own test agents, failing on purpose: one is bound with no agent registered; the other passes four checks and fails only same bytes, because its card changed after it went on chain. The random wallet is bound to nothing.
4. Press **The seller, before you pay it**. That wallet is the `payTo` in every 402 (`CEunt52v96nuGTroYhigYhVQyZbDpaWZ69g6isL4BQT8`, Solana mainnet). **What proves it:** a buyer can check who receives the money before paying. AfriRadar's own badge, `JyP9X8gWYrGYjfB3DkZch`, passes the same five checks.
5. In **Public ledger** on the same page, the demo buyer's payments carry a **Concordium agent** label that runs the check again.

What makes the badge worth something: a buyer who names a verified wallet in `X-Concordium-Agent-Wallet` must pay from that wallet. A payment signed by any other wallet is refused before anything settles, so nothing is charged. Try it on devnet after `npm install`: `npx tsx scripts/wrong-wallet.ts` names our demo buyer, pays from a fresh wallet and is refused, with its balance unchanged. The mechanism, every registry transaction and the tests: [CONCORDIUM.md](CONCORDIUM.md).

Steps 1 to 3 use devnet so you spend nothing. Nothing needs an account, an API key or a wallet until step 4, and even there the page sends you free test USDC, or you can pay real USDC on mainnet.

## 1. Pay for data with no setup (1 minute)

Open https://api.afriradar.com, keep **Demo wallet** selected and press **Pay and run**.

**What proves it:** the result shows the answer, the itemized bill and a Solana devnet transaction. Open the transaction: USDC moved from the demo wallet to the treasury `CEunt52v96nuGTroYhigYhVQyZbDpaWZ69g6isL4BQT8`. For a question, the deposit row and the settled row both appear in the public ledger further down the page, and the rest of the $0.05 deposit went back in the same settlement.

## 2. Try to overcharge a buyer (30 seconds)

On the same page, in **Proof**, press **Run the attack now**.

**What proves it:** our server signs a claim for one micro-USDC more than a buyer's $0.05 deposit and a Solana validator simulates it with the buyer's real channel-open transaction. The claim for exactly $0.05 is accepted; the claim for $0.050001 is refused by the Solana Foundation payment-channel program (`CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX`, custom error 235). The same attack sent for real on 18 October 2026 failed on chain: [3rQ1ea...](https://explorer.solana.com/tx/3rQ1eaaojMQ8i66S9fDg3gt12gnFiE2x4Enok8WRHZJ12uCzxB3JzTp1Jhc6zGv5444NVpttTGjxwHoGQTu6qkfG?cluster=devnet). The cap is enforced by Solana, not by our code.

Same thing as JSON: https://api.afriradar.com/v1/proof/cap

## 3. Check our ledger against the chain (30 seconds)

In **Public ledger**, press **Check the latest 50**, or **Recount everything**. Choose **Mainnet** to recount the real-USDC payments. Choose **Solana public RPC** if you do not want to read through our relay.

**What proves it:** your browser reads each payment from Solana and compares the amount with our ledger. Every settled row must be on chain, paid to the treasury, for exactly the amount listed. The same check from a terminal:

```bash
npx afriradar verify --mainnet   # the real-USDC payments
npx afriradar verify             # devnet, about 30 seconds once installed
```

It shows its progress and names the server it read through. Mainnet is read from Solana's own public server. Devnet has far more payments, so, like the page, it goes through our read-only relay by default: Solana's free devnet server allows about one transaction read a second. To check devnet without going through us, add `--rpc` and any Solana devnet RPC that keeps full history.

## 4. Pay from your own wallet (2 minutes)

1. Set Phantom, Solflare or Backpack to **devnet**.
2. On the page choose **My wallet** and connect.
3. If the wallet has no devnet USDC, press **Send me 0.25 test USDC**. You need no SOL: on devnet our facilitator pays the test network fee.
4. Press **Pay and run** and approve in the wallet.

**What proves it:** the payer in the receipt and in the ledger is your own address.

**With real USDC:** set **Network** to **Mainnet** and connect a wallet that holds a few cents of USDC on Solana (Phantom, Solflare, Backpack or MetaMask). The cheapest request costs $0.001 plus its network fee (about $0.002 in all), paid in USDC, so you still need no SOL and AfriRadar pays no fee for you. The receipt and the ledger row are tagged mainnet. No USDC on Solana? See step 8.

## 5. See the 402 yourself (30 seconds)

```bash
curl -i https://api.afriradar.com/v1/kenya/unit-trusts
```

**What proves it:** `402 Payment Required` with a `PAYMENT-REQUIRED` header (base64 JSON): price, payee and x402 Bazaar call instructions for agents, offered twice: devnet USDC first, then mainnet USDC.

## 6. Let an agent pay over MCP (1 minute)

Point any MCP client at `https://api.afriradar.com/mcp`. Search, overview and status are free; the data tools are paid per call over x402 inside MCP. To watch one paid call end to end with the official `@x402/mcp` client, from a clone of the repo with a funded devnet key in `keys/buyer.json`:

```bash
npx tsx scripts/mcp-pay.ts
```

**What proves it:** the first call returns the price, the client pays, and the data comes back with a Solana transaction. The settlement appears in the ledger as `mcp://tool/afriradar_kenya_scheme`, for example [3JTxW7...](https://explorer.solana.com/tx/3JTxW71bRBWVb6BNDDHQpvfXddChS42PBHj2eohNYnyTfAVQD6STmzRqbYo9wxUtb4egoqy7W4WPMUBGkpfDUTZg?cluster=devnet).

## 7. Reliability, measured every hour

https://api.afriradar.com/v1/status

**What proves it:** every hour the demo wallet buys a fund through the normal x402 flow, and every six hours it also asks the analyst a question. A check passes only if the payment settled on Solana and the data came back. The page shows the last check and the 7-day pass rate.

## 8. Top up from another chain, through Aurora Intents (30 seconds, free)

```bash
curl -s -X POST https://api.afriradar.com/v1/topup/quote -H "content-type: application/json" -d '{"from":"bsc-usdt","amount":"0.5","dry":true}'
```

**What proves it:** a live Aurora Intents price: the USDC on Solana that 0.5 USDT on BNB Chain buys, the least it will deliver and how long it takes. A dry quote creates nothing. Without `"dry"`, and with your Solana `wallet` and your own `refundTo` address, the same call returns a one-time deposit address. The **Top up** panel on the page does this for you and tracks the deposit until the USDC lands in your wallet. The first live top-up: 0.22 USDC sent on Base ([0x1ba28f...](https://basescan.org/tx/0x1ba28fa61b82e4bb0fa783b268f27a4074b6c458088a3841a0b17685fed71c1c)) arrived as 0.209926 USDC on Solana ([xrK4Zt...](https://explorer.solana.com/tx/xrK4ZtUVrAgSiA8BrWcum3s98yEZFU3YhxcJFxDtULM5Nuyry2YFWxK7bQoxr8WpfXLS4DzS7C66MkPdXjZFLVT)) 89 seconds later.

## Run the tests

```bash
git clone https://github.com/Risingtell/afriradar-api && cd afriradar-api
npm install
npm run typecheck
npm test
```

The same commands run in CI on every push.

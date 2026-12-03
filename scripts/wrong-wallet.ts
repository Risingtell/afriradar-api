// The attack a verified badge has to survive: a stranger names a verified agent's wallet to get its
// allowance, but pays from a wallet of its own. Run it yourself, on Solana devnet, with nothing to set up:
//   npx tsx scripts/wrong-wallet.ts
// It makes a fresh wallet, gets it 0.25 free test USDC from the API's faucet, then asks a question that
// names AfriRadar's demo buyer (a verified Concordium agent) in X-Concordium-Agent-Wallet while signing
// the payment with the fresh wallet. AfriRadar refuses it before the question's payment channel opens,
// so the balance is the same before and after. The faucet gives each visitor 3 tries a day. Exits 0 only
// when the refusal is this one (agent_wallet_mismatch) and the balance did not move.
import { address, createSolanaRpc, generateKeyPairSigner, isSolanaError, SOLANA_ERROR__JSON_RPC__INVALID_PARAMS } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { x402Client } from "@x402/core/client";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { UptoSvmScheme } from "@x402/svm/upto/client";
import { wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";

const BASE = process.argv[2] ?? "https://api.afriradar.com";
const RPC = process.env.SVM_RPC_URL ?? "https://api.devnet.solana.com";
const DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const USDC_DEVNET = address("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
// AfriRadar's demo buyer: verified on devnet (badge JyP9X9mzUsmUZnQoYUytX) and on mainnet (JyP9XE9vCymBtHMwCFfsH).
const VERIFIED = "2VJtvNGAYZiFAejH4nVWDmw2pjoFtgEQsVFsAV2LpXTK";
const QUESTION = "Which Nigerian money market fund has the highest yield this week?";

const rpc = createSolanaRpc(RPC);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const usdc = (micro: bigint) => (Number(micro) / 1e6).toFixed(6).replace(/0{1,4}$/, "");

async function balance(owner: string): Promise<bigint> {
  const [ata] = await findAssociatedTokenPda({ owner: address(owner), mint: USDC_DEVNET, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  for (let attempt = 1; ; attempt++) {
    try {
      return BigInt((await rpc.getTokenAccountBalance(ata, { commitment: "confirmed" }).send()).value.amount);
    } catch (e) {
      if (isSolanaError(e, SOLANA_ERROR__JSON_RPC__INVALID_PARAMS)) return 0n; // "could not find account": no USDC account yet
      if (attempt === 4) throw new Error(`could not read the balance of ${owner}: ${(e as Error).message}`);
      await sleep(1500);
    }
  }
}

const stranger = await generateKeyPairSigner();
console.log(`stranger's new wallet   ${stranger.address}`);
console.log(`names, in the header    X-Concordium-Agent-Wallet: ${VERIFIED}`);
const check = (await (await fetch(`${BASE}/v1/agents/${VERIFIED}?network=devnet`)).json()) as { verified: boolean; agent?: { badge?: string } };
console.log(`which is                ${check.verified ? `a verified Concordium agent, badge ${check.agent?.badge}` : "NOT verified right now"}`);

const faucet = await fetch(`${BASE}/demo/faucet`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: stranger.address }) });
if (!faucet.ok) {
  console.error(`the faucet said ${faucet.status}: ${(await faucet.text()).slice(0, 300)}`);
  process.exit(1);
}
let before = 0n;
for (let i = 0; i < 30 && before === 0n; i++) {
  await sleep(2000);
  before = await balance(stranger.address);
}
if (before === 0n) {
  console.error("the faucet's test USDC did not arrive within a minute; try again later");
  process.exit(1);
}
console.log(`stranger's balance      ${usdc(before)} USDC (free test USDC from the faucet)`);

// Pay on devnet, from the stranger's wallet, while naming the verified one.
const client = new x402Client()
  .register("solana:*", new ExactSvmScheme(stranger, { rpcUrl: RPC }))
  .register("solana:*", new UptoSvmScheme(stranger, { rpcUrl: RPC }))
  .registerPolicy((_v, reqs) => reqs.filter((r) => r.network === DEVNET));
const paidFetch = wrapFetchWithPayment(fetch, client);
console.log(`\nasks, and signs the payment with its own wallet:  "${QUESTION}"`);
const res = await paidFetch(`${BASE}/v1/ask`, {
  method: "POST",
  headers: { "content-type": "application/json", "X-Concordium-Agent-Wallet": VERIFIED },
  body: JSON.stringify({ question: QUESTION }),
});
const header = res.headers.get("PAYMENT-RESPONSE");
const receipt = header ? decodePaymentResponseHeader(header) : null;
console.log(`AfriRadar answers       HTTP ${res.status}`);
if (receipt && !receipt.success) {
  console.log(`refused                 ${receipt.errorReason}`);
  console.log(`                        ${receipt.errorMessage ?? ""}`);
} else {
  console.log(`                        ${(await res.text()).replace(/\s+/g, " ").slice(0, 300)}`);
  if (receipt) console.log(`settled                 ${receipt.amount} micro-USDC, transaction ${receipt.transaction}`);
}

await sleep(4000);
const after = await balance(stranger.address);
console.log(`\nstranger's balance      ${usdc(after)} USDC ${after === before ? "(unchanged: nothing was charged)" : `(CHANGED by ${usdc(before - after)})`}`);
process.exitCode = receipt?.success === false && receipt.errorReason === "agent_wallet_mismatch" && after === before ? 0 : 1;

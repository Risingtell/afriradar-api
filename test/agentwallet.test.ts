// A buyer that names a wallet in X-Concordium-Agent-Wallet must pay from it, on both kinds of payment:
// a data request (verified before its handler) and a question (a payment channel, opened before its
// handler with no verify step). A mismatch is refused before anything settles; a payment that fails
// for another reason keeps that reason; and the check fails closed.
import { beforeAll, describe, expect, it } from "vitest";
import {
  appendTransactionMessageInstructions, createTransactionMessage, generateKeyPairSigner, getBase64EncodedWireTransaction,
  partiallySignTransactionMessageWithSigners, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash, type KeyPairSigner,
} from "@solana/kit";
import { getTransferInstruction } from "@solana-program/token";
import { x402Facilitator } from "@x402/core/facilitator";
import type { FacilitatorClient } from "@x402/core/server";
import type { Network, PaymentPayload, PaymentRequirements, SupportedResponse } from "@x402/core/types";
import { toFacilitatorSvmSigner } from "@x402/svm";
import { ExactSvmScheme as ExactFacilitator } from "@x402/svm/exact/facilitator";
import { InMemoryPaymentChannelStorage, UptoSvmScheme as UptoFacilitator } from "@x402/svm/upto/facilitator";
import { createApp } from "../src/app.js";
import { AGENT_WALLET_HEADER, signedBy } from "../src/concordium/access.js";
import { MAINNET, NETWORK, PRODUCTS } from "../src/catalog.js";
import type { Db } from "../src/db.js";
import { loadedDb } from "./helpers.js";

const NAMED = "2VJtvNGAYZiFAejH4nVWDmw2pjoFtgEQsVFsAV2LpXTK";
const STRANGER = "GYw8Svbo8kx4fE6ZszR7cDUJCmeHEtX1DAYrTvWJvjT5";

/** A transaction signed by `signer` (as its fee payer), in base64 wire bytes, like a buyer's channel open. */
async function signedTx(signer: KeyPairSigner) {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 1n }, m),
    (m) => appendTransactionMessageInstructions([getTransferInstruction({ source: signer.address, destination: signer.address, authority: signer, amount: 1n })], m),
  );
  return getBase64EncodedWireTransaction(await partiallySignTransactionMessageWithSigners(msg));
}

describe("a named agent wallet must be the payment's signer", () => {
  let db: Db;
  beforeAll(async () => {
    db = await loadedDb();
  });

  type Verify = "valid" | "invalid" | "throws" | "real";
  /** One paid request whose payment the facilitator's check says `payer` signed, or refuses, or throws on. */
  async function pay(kind: "data" | "question", o: { payer: string; named?: string; verify?: Verify; open?: string }) {
    const RPC = "http://127.0.0.1:9"; // nothing listens
    const svm = toFacilitatorSvmSigner(await generateKeyPairSigner(), { defaultRpcUrl: RPC });
    const networks = [NETWORK, MAINNET] as Network[];
    const real = new x402Facilitator()
      .register(networks, new ExactFacilitator(svm))
      .register(networks, new UptoFacilitator(svm, { channelStorage: new InMemoryPaymentChannelStorage() }));
    const verifies: PaymentPayload[] = [];
    const settles: PaymentRequirements[] = [];
    const facilitator: FacilitatorClient = {
      verify: async (p, r) => {
        verifies.push(p);
        if (o.verify === "throws") throw new Error("RPC down");
        if (o.verify === "real") return real.verify(p, r);
        return o.verify === "invalid" ? { isValid: false, invalidReason: "network_fee_above_price", invalidMessage: "the fee is above the price", payer: "" } : { isValid: true, payer: o.payer };
      },
      settle: async (_p, r) => (settles.push(r), { success: false, errorReason: "not_in_this_test", transaction: "", network: r.network, payer: o.payer }),
      getSupported: async () => real.getSupported() as SupportedResponse,
    };
    const app = await createApp({
      db,
      facilitator,
      llm: async () => { throw new Error("no AI in these tests"); },
      treasury: "CEunt52v96nuGTroYhigYhVQyZbDpaWZ69g6isL4BQT8",
      authorizer: await generateKeyPairSigner(),
      rpcUrl: RPC,
      readChain: async () => { throw new Error("no chain in these tests"); },
      now: () => new Date("2026-10-21T12:00:00Z"),
    });
    const question = kind === "question";
    const url = `https://api.afriradar.com${question ? PRODUCTS.ask.path : PRODUCTS.fund.example}`;
    const init = (extra: Record<string, string> = {}): RequestInit => question
      ? { method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify({ question: "What is the best fund?" }) }
      : { headers: extra };
    const challenge = await app.fetch(new Request(url, init()));
    expect(challenge.status).toBe(402);
    const required = JSON.parse(Buffer.from(challenge.headers.get("PAYMENT-REQUIRED") as string, "base64").toString("utf8"));
    const accepted = required.accepts.find((a: PaymentRequirements) => a.network === NETWORK);
    expect(accepted.scheme).toBe(question ? "upto" : "exact");
    const payload = { from: o.payer, ...(o.open ? { openTransaction: o.open } : {}) };
    const signature = Buffer.from(JSON.stringify({ x402Version: 2, accepted, resource: required.resource, payload })).toString("base64");
    const res = await app.fetch(new Request(url, init({ "PAYMENT-SIGNATURE": signature, ...(o.named ? { [AGENT_WALLET_HEADER]: o.named } : {}) })));
    const header = (name: string) => { const v = res.headers.get(name); return v ? JSON.parse(Buffer.from(v, "base64").toString("utf8")) : null; };
    return { res, verifies, settles, receipt: header("PAYMENT-RESPONSE"), required: header("PAYMENT-REQUIRED") };
  }

  it("refuses a question paid from another wallet before its channel opens, saying who signed", async () => {
    const { res, settles, receipt } = await pay("question", { payer: STRANGER, named: NAMED });
    expect(res.status).toBe(402);
    expect(settles).toHaveLength(0); // nothing reached the facilitator's settle: no deposit, no charge
    expect(receipt).toMatchObject({ success: false, errorReason: "agent_wallet_mismatch", errorMessage: `the payment was signed by ${STRANGER}, not the agent named in ${AGENT_WALLET_HEADER}; you were not charged` });
  });

  it("reaches settle when the named wallet signed the deposit, and checks nothing when no wallet is named", async () => {
    const own = await pay("question", { payer: NAMED, named: NAMED });
    expect(own.settles).toHaveLength(1);
    expect(own.verifies).toHaveLength(1);
    const plain = await pay("question", { payer: STRANGER });
    expect(plain.settles).toHaveLength(1);
    expect(plain.verifies).toHaveLength(0); // no extra facilitator call for a buyer that named nobody
  });

  it("lets a deposit that fails the check reach settle, for its real reason or a pending recovery, only when the named wallet signed it", async () => {
    const agent = await generateKeyPairSigner();
    const stranger = await generateKeyPairSigner();
    const own = await pay("question", { payer: agent.address, named: agent.address, verify: "invalid", open: await signedTx(agent) });
    expect(own.settles).toHaveLength(1); // settle refuses it with its own reason, as for any buyer
    expect(own.receipt?.errorReason).toBe("not_in_this_test");
    // The payload's "from" names the agent, but the stranger signed the open: refused before settle.
    const forged = await pay("question", { payer: agent.address, named: agent.address, verify: "invalid", open: await signedTx(stranger) });
    expect(forged.settles).toHaveLength(0);
    expect(forged.receipt).toMatchObject({ errorReason: "agent_wallet_mismatch", errorMessage: expect.stringMatching(/signer could not be read/) });
    const none = await pay("question", { payer: agent.address, named: agent.address, verify: "invalid" });
    expect(none.settles).toHaveLength(0);
  });

  it("fails closed: a check that throws refuses the question, saying the agent could not be checked", async () => {
    const { res, settles, receipt } = await pay("question", { payer: NAMED, named: NAMED, verify: "throws" });
    expect(res.status).toBe(402);
    expect(settles).toHaveLength(0);
    expect(receipt).toMatchObject({ errorReason: "agent_check_failed", errorMessage: expect.stringMatching(/could not be checked right now; you were not charged/) });
  });

  it("with the real facilitator's check, refuses a stranger-signed deposit that names the agent, and lets the agent's own reach settle", async () => {
    const agent = await generateKeyPairSigner();
    const stranger = await generateKeyPairSigner();
    // Neither is a full channel open, so the real check refuses both without throwing; the signature decides.
    const forged = await pay("question", { payer: agent.address, named: agent.address, verify: "real", open: await signedTx(stranger) });
    expect(forged.settles).toHaveLength(0);
    expect(forged.receipt?.errorReason).toBe("agent_wallet_mismatch");
    const own = await pay("question", { payer: agent.address, named: agent.address, verify: "real", open: await signedTx(agent) });
    expect(own.settles).toHaveLength(1);
  });

  it("refuses a data request paid from another wallet before anything settles, and keeps another refusal's own reason", async () => {
    const wrong = await pay("data", { payer: STRANGER, named: NAMED });
    expect(wrong.res.status).toBe(402);
    expect(wrong.settles).toHaveLength(0);
    expect(wrong.required?.error).toBe("agent_wallet_mismatch");
    const own = await pay("data", { payer: NAMED, named: NAMED });
    expect(own.settles).toHaveLength(1); // this test's settle always fails, but it was reached
    const fee = await pay("data", { payer: NAMED, named: NAMED, verify: "invalid" });
    expect(fee.settles).toHaveLength(0);
    expect(fee.required?.error).toBe("network_fee_above_price");
  });

  it("reads a valid signature only: another wallet's, a forged one or junk is not the named wallet's", async () => {
    const agent = await generateKeyPairSigner();
    const other = await generateKeyPairSigner();
    const tx = await signedTx(agent);
    expect(await signedBy(tx, agent.address)).toBe(true);
    expect(await signedBy(tx, other.address)).toBe(false);
    const bytes = Buffer.from(tx, "base64");
    bytes[5] ^= 0xff; // inside the agent's signature
    expect(await signedBy(bytes.toString("base64"), agent.address)).toBe(false);
    expect(await signedBy("not a transaction", agent.address)).toBe(false);
    expect(await signedBy(undefined, agent.address)).toBe(false);
  });
});

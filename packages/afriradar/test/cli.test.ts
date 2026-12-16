// What someone running `npx afriradar verify` sees: where the chain was read from, that the read is moving,
// and a result a script can parse. Runs the real command against a fake API, its relay and a separate fake RPC.
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { progressLine } from "../src/progress.js";

const TREASURY = "Treasury1111111111111111111111111111111111";
const MINT = "Mint111111111111111111111111111111111111111";
const SIGNATURES = Array.from({ length: 45 }, (_, i) => `sig${i}`);
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

type Call = { id: number; method: string };
const answer = ({ id, method }: Call) => {
  const balance = (amount: string) => [{ owner: TREASURY, mint: MINT, uiTokenAmount: { amount } }];
  if (method === "getTokenAccountsByOwner") return { jsonrpc: "2.0", id, result: { value: [{ pubkey: "TreasuryUsdcAccount" }] } };
  if (method === "getSignaturesForAddress") return { jsonrpc: "2.0", id, result: SIGNATURES.map((signature) => ({ signature, err: null })) };
  return { jsonrpc: "2.0", id, result: { slot: 1, blockTime: 1_790_000_000, meta: { err: null, preTokenBalances: balance("0"), postTokenBalances: balance("1000") } } };
};

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

/** Serves the API, and Solana reads on any POST. Like the live relay, it refuses a batch above 25. `forgets`: an RPC that no longer holds the transactions. */
async function serve({ forgets = false } = {}): Promise<{ url: string; posts: string[] }> {
  const posts: string[] = [];
  const read = async (req: IncomingMessage) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    return body;
  };
  const server = createServer(async (req, res) => {
    const send = (status: number, v: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
    if (req.method === "POST") {
      posts.push(req.url ?? "");
      const call = JSON.parse(await read(req)) as Call | Call[];
      if (Array.isArray(call) && call.length > 25) return send(400, { error: "batch too large" });
      const reply = (c: Call) => (forgets && c.method === "getTransaction" ? { jsonrpc: "2.0", id: c.id, result: null } : answer(c));
      return send(200, Array.isArray(call) ? call.map(reply) : reply(call));
    }
    if (req.url === "/v1") return send(200, { payTo: TREASURY, asset: { mint: MINT } });
    return send(200, { recent: SIGNATURES.map((tx) => ({ tx, amount: "1000", status: "settled" })) });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, posts };
}

/** Runs the command the way a script or an AI agent does: with its output captured, not in a terminal. */
function run(args: string[], env: Record<string, string> = {}) {
  const { AFRIRADAR_API: _api, AFRIRADAR_RPC: _rpc, ...clean } = process.env;
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const p = spawn(process.execPath, ["--import", "tsx", CLI, ...args], { env: { ...clean, ...env } });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => done({ code, stdout, stderr }));
  });
}

describe("afriradar verify", () => {
  it("reads devnet through the API's own relay, says so, and names the way around it", async () => {
    const api = await serve();
    const r = await run(["verify", "--api", `${api.url}/`]);
    expect(r).toMatchObject({ code: 0 });
    expect(new Set(api.posts)).toEqual(new Set(["/rpc"]));
    expect(r.stderr).toContain(`relay, ${api.url}/rpc`);
    expect(r.stderr).toContain("add --rpc");
    expect(r.stderr).toContain("https://api.devnet.solana.com");
    expect(r.stdout).toMatch(new RegExp(`^read through +the API's own relay, ${api.url}/rpc`, "m"));
    expect(r.stdout).toContain("matched         45 of 45");
    expect(r.stdout).toContain("OK: every payment the API claims is on chain, as read through its own relay. To check without it, add --rpc <url>.");
  }, 30_000);

  it("shows progress, and keeps it out of the --json output", async () => {
    const api = await serve();
    const r = await run(["verify", "--json", "--api", api.url], { AFRIRADAR_RPC: "" }); // a blank variable names no RPC
    expect(r.stderr).toContain("read 20 of 45 transactions\n");
    expect(r.stderr).toContain("read 45 of 45 transactions\n");
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, matched: 45, readThrough: `${api.url}/rpc` });
  }, 30_000);

  it("reads only through the RPC it is given, and never prints the key in that RPC's address", async () => {
    const ways: ((rpc: string) => [string[], Record<string, string>?])[] = [(rpc) => [["--rpc", rpc]], (rpc) => [[`--rpc=${rpc}`]], (rpc) => [[], { AFRIRADAR_RPC: rpc }]];
    for (const way of ways) {
      const api = await serve();
      const own = await serve();
      const [args, env] = way(`${own.url}/SECRET-KEY?api-key=SECRET-KEY`);
      const r = await run(["verify", "--api", api.url, ...args], env);
      expect(r).toMatchObject({ code: 0 });
      expect(api.posts).toEqual([]);
      expect(own.posts.length).toBeGreaterThan(0);
      expect(r.stdout).toMatch(new RegExp(`^read through +${new URL(own.url).host}$`, "m"));
      expect(r.stdout + r.stderr).not.toContain("SECRET-KEY");
      expect(r.stdout + r.stderr).not.toContain("relay");
      expect(r.stdout).toContain("OK: every payment the API claims is on chain.\n");
    }
  }, 60_000);

  it("refuses an unusable --rpc instead of reading through us, and never repeats a password in it", async () => {
    const api = await serve();
    const unusable = [["--rpc"], ["--rpc="], ["--rpc", "--json"], ["--rpc", "api.devnet.solana.com"], ["--rpc", "localhost:8899"], ["--rpc", "http://me:SECRET-KEY@127.0.0.1:1"]];
    for (const r of await Promise.all(unusable.map((rpc) => run(["verify", "--api", api.url, ...rpc])))) {
      expect(r).toMatchObject({ code: 1, stdout: "" });
      expect(r.stderr).toContain("the RPC must be a full address with no username or password in it, such as https://api.devnet.solana.com");
      expect(r.stderr).not.toContain("SECRET-KEY");
    }
    expect(api.posts).toEqual([]);
  }, 60_000);

  it("names both reasons a payment can be missing: never made, or no longer held by this RPC", async () => {
    const api = await serve();
    const forgetful = await serve({ forgets: true });
    const r = await run(["verify", "--api", api.url, "--rpc", forgetful.url]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("FAIL: 45 ledger rows are not backed by the chain:");
    expect(r.stdout).toContain("45 of these showed no payment at all. Either it was never made, or this RPC no longer holds it");
  }, 30_000);

  it("reads mainnet from Solana's own server by default, not through us", async () => {
    const api = await serve(); // sells on devnet only, so the command stops before it reads the chain
    const r = await run(["verify", "--mainnet", "--api", api.url]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Reading Solana mainnet through api.mainnet-beta.solana.com");
    expect(r.stderr).toContain("this API does not sell on mainnet");
    expect(api.posts).toEqual([]);
  }, 30_000);
});

describe("progressLine", () => {
  const recorder = (isTTY: boolean) => {
    const wrote: string[] = [];
    let at = 1_000;
    const line = progressLine({ isTTY, write: (t) => wrote.push(t) }, () => at);
    return { wrote, line, wait: (ms: number) => (at += ms) };
  };

  it("updates one line in place in a terminal, and leaves the cursor on a new line", () => {
    const { wrote, line, wait } = recorder(true);
    line.show(20, 45);
    wait(100);
    line.show(40, 45);
    line.end();
    line.end();
    expect(wrote.map((t) => t.trimEnd())).toEqual(["\rread 20 of 45 transactions", "\rread 40 of 45 transactions", ""]);
    expect(wrote.at(-1)).toBe("\n");
    expect(new Set(wrote.slice(0, 2).map((t) => t.length)).size).toBe(1); // a shorter line fully covers a longer one
  });

  it("writes a log line at most every five seconds, and always the last one", () => {
    const { wrote, line, wait } = recorder(false);
    line.show(1, 100);
    wait(1_000);
    line.show(2, 100);
    wait(4_000);
    line.show(6, 100);
    wait(10);
    line.show(100, 100);
    line.end();
    expect(wrote).toEqual(["read 1 of 100 transactions\n", "read 6 of 100 transactions, about 2 min left\n", "read 100 of 100 transactions\n"]);
  });

  it("estimates the time left from the pace of the reads, not from the wait before the first one", () => {
    const { wrote, line, wait } = recorder(true);
    wait(60_000);
    line.show(20, 1620);
    wait(40_000);
    line.show(40, 1620); // 20 more in 40 seconds leaves 1580 at two seconds each
    expect(wrote.map((t) => t.trim())).toEqual(["read 20 of 1620 transactions", "read 40 of 1620 transactions, about 53 min left"]);
  });
});

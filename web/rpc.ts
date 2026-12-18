// How the page reads Solana for a wallet payment and its balance line: through our relay (/rpc and
// /rpc/mainnet). Past its caps (src/relaycap.ts) the relay answers HTTP 429 with its reason in
// error.data.limit. Devnet then reads Solana's public devnet RPC instead, for the rest of the UTC day
// after a daily refusal. Solana's public mainnet RPC refuses requests from web pages (HTTP 403), so
// on mainnet there is nowhere else to read: the page says why instead.
export type Net = "devnet" | "mainnet";
/** Why the relay refused: a "burst" passes in seconds, a "daily" limit at 00:00 UTC. */
export type Refusal = { limit: "burst" | "daily"; message: string };

const BUSY = "Our Solana relay is busy. Wait a few seconds and try again.";
const call = (method: string, params: unknown[]): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
});

/** The relay's reason if `res` is a refusal, else null. A 429 without one (the node's own) counts as a short wait. */
export async function refusalOf(res: Response): Promise<Refusal | null> {
  if (res.status !== 429) return null;
  const body = (await res.clone().json().catch(() => null)) as { error?: { message?: unknown; data?: { limit?: unknown } } } | null;
  const message = typeof body?.error?.message === "string" ? body.error.message : BUSY;
  return { limit: body?.error?.data?.limit === "daily" ? "daily" : "burst", message };
}

export class SolanaReads {
  private closed: Partial<Record<Net, string>> = {};

  /** `relays` are the relay's full URLs; `devnetPublic` is where devnet reads go when the relay refuses. */
  constructor(
    private relays: Record<Net, string>,
    private devnetPublic: string,
    private fetchFn: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
    private today: () => string = () => new Date().toISOString().slice(0, 10),
  ) {}

  /** Where reads on `n` go now: the relay, or on devnet once it has closed for today, the public RPC. */
  url(n: Net): string {
    return n === "devnet" && this.closed[n] === this.today() ? this.devnetPublic : this.relays[n];
  }

  isRelay(n: Net, url: string): boolean {
    return url === this.relays[n];
  }

  /** One JSON-RPC read. If the relay refuses it, devnet reads it again through the public RPC; mainnet throws the relay's reason. */
  async read<T>(n: Net, method: string, params: unknown[]): Promise<T> {
    const url = this.url(n);
    let res = await this.fetchFn(url, call(method, params));
    const why = this.isRelay(n, url) ? await this.note(n, res) : null;
    if (why && n === "devnet") res = await this.fetchFn(this.devnetPublic, call(method, params));
    else if (why) throw new Error(why.message);
    const body = (await res.json().catch(() => null)) as { result?: T; error?: { message?: unknown } } | null;
    if (!body || body.result === undefined) throw new Error(typeof body?.error?.message === "string" ? body.error.message : `Solana RPC answered ${res.status}`);
    return body.result;
  }

  /**
   * For a payment that failed before it was signed: whether the relay is refusing this visitor now
   * (one cheap read), and where to read instead, which is nowhere on mainnet.
   */
  async refusing(n: Net): Promise<{ why: Refusal; instead: string | null } | null> {
    try {
      const why = await this.note(n, await this.fetchFn(this.relays[n], call("getSlot", [])));
      return why && { why, instead: n === "devnet" ? this.devnetPublic : null };
    } catch {
      return null;
    }
  }

  private async note(n: Net, res: Response): Promise<Refusal | null> {
    const why = await refusalOf(res);
    if (why?.limit === "daily") this.closed[n] = this.today();
    return why;
  }
}

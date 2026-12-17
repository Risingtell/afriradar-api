// Real USDC on Solana mainnet is switched off for visitors in Nigeria. The CBN's regulations for
// non-security virtual assets (in force 5 November 2026) leave open whether a Nigerian business may take
// USDC, so until that is settled a visitor there pays nothing real: devnet test USDC still works, and
// Nigerian companies pay by naira invoice. The country is Cloudflare's reading of the visitor's address.
import type { Context, MiddlewareHandler } from "hono";
import { MAINNET } from "./catalog.js";

/** Nigeria only: the messages below name it. */
export const MAINNET_CLOSED_COUNTRIES: ReadonlySet<string> = new Set(["NG"]);

/** What a visitor in Nigeria is told up front (/v1, MCP initialize). */
export const MAINNET_CLOSED_NOTE =
  "Payments in real USDC on Solana mainnet are switched off for visitors in Nigeria for now. Devnet, with free test USDC, still works, and companies in Nigeria can pay by naira invoice: write to hello@afriradar.com.";

/** The refusal of a payment or a new top-up from Nigeria. */
export const MAINNET_CLOSED = MAINNET_CLOSED_NOTE.replace(" for now. ", " for now. You were not charged. ");

declare module "hono" {
  interface ContextVariableMap {
    country: string | null;
  }
}

/** Cloudflare's reading of the visitor's country: request.cf first, then its CF-IPCountry header (local runs and tests). */
const readCountry = (c: Context): string | null => {
  const cf = (c.req.raw as Request & { cf?: { country?: unknown } }).cf;
  const country = typeof cf?.country === "string" ? cf.country : c.req.header("cf-ipcountry");
  return country ? country.toUpperCase() : null;
};

/**
 * Reads the country once, from the request as it arrived. Mount it ahead of anything that may rebuild
 * the request (the body limiter does, for a body sent without a length), which could lose request.cf.
 */
export const rememberCountry: MiddlewareHandler = async (c, next) => {
  c.set("country", readCountry(c));
  await next();
};

export const countryOf = (c: Context): string | null => {
  const kept = c.get("country");
  return kept === undefined ? readCountry(c) : kept;
};

export const mainnetClosed = (c: Context): boolean => MAINNET_CLOSED_COUNTRIES.has(countryOf(c) ?? "");

/** The network an MCP tool call's x402 payment (in _meta) was made on, or null. */
export const metaNetwork = (meta: Record<string, unknown> | undefined): string | null => {
  const p = meta?.["x402/payment"] as { accepted?: { network?: unknown }; network?: unknown } | undefined;
  const n = p?.accepted?.network ?? p?.network;
  return typeof n === "string" ? n : null;
};

export const isMainnet = (network: string | null | undefined) => network === MAINNET;

/** Top-up routes and tools that start a new top-up; checking one under way stays open everywhere. */
export const NEW_TOPUP_ROUTES = ["GET /v1/topup", "POST /v1/topup/quote"];
export const NEW_TOPUP_TOOLS = ["afriradar_topup_sources", "afriradar_topup_quote"];

/** A discovery listing with only the payment options open to a visitor where real USDC is off. */
export const withoutMainnet = <T extends { items: { accepts: { network: string }[] }[] }>(body: T): T => ({
  ...body,
  items: body.items.map((item) => ({ ...item, accepts: item.accepts.filter((a) => a.network !== MAINNET) })),
});

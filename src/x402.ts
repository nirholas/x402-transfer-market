/**
 * x402 v2 protocol layer.
 *
 * Everything protocol-specific lives here so the paywall code in
 * `payments.ts` only decides *what* to charge and *when*:
 *
 *  - networks are CAIP-2 ids (`eip155:8453`, `solana:5eykt…`); the old v1
 *    names (`base`, `base-sepolia`, `solana`, `solana-devnet`) are still
 *    accepted in env vars and translated here,
 *  - the 402 challenge goes out in the `PAYMENT-REQUIRED` header (base64
 *    `PaymentRequired`), with the same object as the JSON body for humans,
 *  - the client's payment arrives in `PAYMENT-SIGNATURE`; the receipt goes
 *    back in `PAYMENT-RESPONSE`,
 *  - verify/settle, asset addresses, EIP-712 domain and the Solana fee payer
 *    come from the official `@x402/*` packages and the facilitator's
 *    `/supported` list, so they cannot drift from what the facilitator settles.
 *
 * Spec: https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md
 */
import type { Request, Response } from "express";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type {
  Network,
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";

export type { Network, PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, VerifyResponse };

export const X402_VERSION = 2 as const;

// ---------------------------------------------------------------------------
// Networks
// ---------------------------------------------------------------------------

export const BASE_MAINNET = "eip155:8453" as const;
export const BASE_SEPOLIA = "eip155:84532" as const;
export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" as const;
export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" as const;

/** v1 network names (and a few common aliases) → CAIP-2. */
const LEGACY_NETWORKS: Record<string, Network> = {
  base: BASE_MAINNET,
  "base-mainnet": BASE_MAINNET,
  "base-sepolia": BASE_SEPOLIA,
  solana: SOLANA_MAINNET,
  "solana-mainnet": SOLANA_MAINNET,
  "mainnet-beta": SOLANA_MAINNET,
  mainnet: SOLANA_MAINNET,
  "solana-devnet": SOLANA_DEVNET,
  devnet: SOLANA_DEVNET,
};

/** Accepts a CAIP-2 id or a v1 network name; returns CAIP-2. */
export function toCaip2(network: string): Network {
  const n = network.trim();
  if (/^[a-z0-9-]{3,8}:[-_a-zA-Z0-9]{1,32}$/.test(n)) return n as Network;
  const mapped = LEGACY_NETWORKS[n.toLowerCase()];
  if (!mapped) throw new Error(`unknown network "${network}" — use a CAIP-2 id like eip155:8453`);
  return mapped;
}

/** Short human label for logs, banners and manifests. */
export function networkLabel(network: string): string {
  switch (network) {
    case BASE_MAINNET:
      return "Base";
    case BASE_SEPOLIA:
      return "Base Sepolia";
    case SOLANA_MAINNET:
      return "Solana";
    case SOLANA_DEVNET:
      return "Solana Devnet";
    default:
      return network;
  }
}

export function isSolana(network: string): boolean {
  return network.startsWith("solana:");
}

export function isTestnet(network: string): boolean {
  return network === BASE_SEPOLIA || network === SOLANA_DEVNET;
}

// ---------------------------------------------------------------------------
// Config from env
// ---------------------------------------------------------------------------

/** Public receive addresses used when the operator sets none. Safe to commit. */
export const DEFAULT_EVM_PAY_TO = "0x40252CFDF8B20Ed757D61ff157719F33Ec332402";
export const DEFAULT_SOLANA_PAY_TO = "WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW";

/** Free, no-key testnet facilitator (Base Sepolia + Solana Devnet only). */
export const TESTNET_FACILITATOR = "https://x402.org/facilitator";
/** Free, no-key facilitator that also settles Base and Solana mainnet. */
export const MAINNET_FACILITATOR = "https://facilitator.payai.network";

export interface Rail {
  rail: "evm" | "solana";
  network: Network;
  payTo: string;
  asset: "USDC";
}

const EVM_NETWORK = toCaip2(process.env.NETWORK?.trim() || "base-sepolia");
/**
 * Solana follows the EVM side unless set: a Base Sepolia server takes Solana
 * Devnet, a Base mainnet server takes Solana mainnet. (Mixing a testnet EVM rail
 * with a mainnet Solana rail made the default facilitator reject every Solana
 * payment.)
 */
const SOLANA_NETWORK = toCaip2(
  process.env.SOLANA_NETWORK?.trim() || (isTestnet(EVM_NETWORK) ? "solana-devnet" : "solana"),
);

const FACILITATOR_URL = (
  process.env.FACILITATOR_URL?.trim() ||
  (isTestnet(EVM_NETWORK) && isTestnet(SOLANA_NETWORK) ? TESTNET_FACILITATOR : MAINNET_FACILITATOR)
).replace(/\/$/, "");

const EVM_PAY_TO = process.env.PAY_TO_ADDRESS?.trim() || DEFAULT_EVM_PAY_TO;
const SOLANA_PAY_TO = process.env.SOLANA_PAY_TO_ADDRESS?.trim() || DEFAULT_SOLANA_PAY_TO;

const configuredRails: Rail[] = [];
if (/^0x[0-9a-fA-F]{40}$/.test(EVM_PAY_TO)) {
  configuredRails.push({ rail: "evm", network: EVM_NETWORK, payTo: EVM_PAY_TO, asset: "USDC" });
} else {
  console.warn("[x402] EVM rail disabled: PAY_TO_ADDRESS is not a valid 0x address");
}
if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(SOLANA_PAY_TO)) {
  configuredRails.push({ rail: "solana", network: SOLANA_NETWORK, payTo: SOLANA_PAY_TO, asset: "USDC" });
} else {
  console.warn("[x402] Solana rail disabled: SOLANA_PAY_TO_ADDRESS is not a valid Solana address");
}

export function facilitatorUrl(): string {
  return FACILITATOR_URL;
}

/** True when the operator has not set their own receive addresses. */
export function usingDefaultPayTo(): boolean {
  return EVM_PAY_TO === DEFAULT_EVM_PAY_TO && SOLANA_PAY_TO === DEFAULT_SOLANA_PAY_TO;
}

// ---------------------------------------------------------------------------
// Resource server (official @x402/core) — lazily initialised
// ---------------------------------------------------------------------------

export const resourceServer = new x402ResourceServer(
  new HTTPFacilitatorClient({ url: FACILITATOR_URL }),
)
  .register(EVM_NETWORK, new ExactEvmScheme())
  .register(SOLANA_NETWORK, new ExactSvmScheme())
  .registerExtension(bazaarResourceServerExtension);

let activeRails: Rail[] = [];
let initPromise: Promise<void> | null = null;

/**
 * Fetch the facilitator's `/supported` list once and keep only the rails it can
 * settle. Retries on the next request if the facilitator was unreachable.
 */
export function ready(): Promise<void> {
  initPromise ??= resourceServer
    .initialize()
    .then(() => {
      activeRails = configuredRails.filter((r) => {
        const ok = !!resourceServer.getSupportedKind(X402_VERSION, r.network, "exact");
        if (!ok) {
          console.warn(
            `[x402] ${r.rail} rail (${r.network}) disabled: facilitator ${FACILITATOR_URL} does not settle it`,
          );
        }
        return ok;
      });
    })
    .catch((err: unknown) => {
      initPromise = null;
      throw err;
    });
  return initPromise;
}

/** Rails currently accepted (configured and supported by the facilitator). */
export function rails(): Rail[] {
  return initPromise && activeRails.length ? activeRails : configuredRails;
}

/** Rails from config, before the facilitator check (for boot banners). */
export function configuredRailList(): Rail[] {
  return configuredRails;
}

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

const USDC_DECIMALS = 6;

/** `"$0.01"` → `"10000"` (USDC atomic units, 6 decimals). */
export function usdToBaseUnits(price: string | number): string {
  const usd = Number(String(price).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`invalid price: ${price}`);
  return BigInt(Math.round(usd * 10 ** USDC_DECIMALS)).toString();
}

/** `"10000"` → `0.01`. */
export function baseUnitsToUsd(amount: string | bigint): number {
  return Number(BigInt(amount)) / 10 ** USDC_DECIMALS;
}

// ---------------------------------------------------------------------------
// Challenge
// ---------------------------------------------------------------------------

export interface BuildAcceptsArgs {
  /** USD price like `"$0.01"` / `0.01`, or USDC atomic units as `{ atomic: "10000" }`. */
  price: string | number | { atomic: string | bigint };
  /** Override the receive address per rail (escrow, split or per-seller payments). */
  payTo?: Partial<Record<Rail["rail"], string>>;
  maxTimeoutSeconds?: number;
}

/** Exact decimal USD string for a USDC atomic amount (no float rounding). */
function atomicToUsd(atomic: string | bigint): string {
  const v = BigInt(atomic);
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** One `exact` USDC requirement per active rail. */
export async function buildAccepts(args: BuildAcceptsArgs): Promise<PaymentRequirements[]> {
  await ready();
  const usd =
    typeof args.price === "object"
      ? atomicToUsd(args.price.atomic)
      : String(args.price).replace(/[$,\s]/g, "");
  const out: PaymentRequirements[] = [];
  for (const r of activeRails) {
    const reqs = await resourceServer.buildPaymentRequirements({
      scheme: "exact",
      network: r.network,
      payTo: args.payTo?.[r.rail] ?? r.payTo,
      price: `$${usd}`,
      maxTimeoutSeconds: args.maxTimeoutSeconds ?? 120,
    });
    out.push(...reqs);
  }
  return out;
}

export interface ResourceDescription {
  url: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
}

export async function paymentRequired(
  accepts: PaymentRequirements[],
  resource: ResourceDescription,
  error?: string,
  extensions?: Record<string, unknown>,
): Promise<PaymentRequired> {
  return resourceServer.createPaymentRequiredResponse(
    accepts,
    {
      url: resource.url,
      description: resource.description ?? "",
      mimeType: resource.mimeType ?? "application/json",
      ...(resource.serviceName ? { serviceName: resource.serviceName.slice(0, 32) } : {}),
      ...(resource.tags?.length ? { tags: resource.tags.slice(0, 5) } : {}),
    },
    error,
    extensions,
  );
}

/** Send a 402: `PAYMENT-REQUIRED` header plus the same object as the body. */
export function sendPaymentRequired(
  res: Response,
  required: PaymentRequired,
  bodyExtra: Record<string, unknown> = {},
): void {
  res.setHeader("PAYMENT-REQUIRED", encodePaymentRequiredHeader(required));
  res.status(402).json({ ...required, ...bodyExtra });
}

/** A small example value shaped like a JSON Schema (the Bazaar wants one). */
function exampleFromSchema(schema: unknown, depth = 0): unknown {
  if (!schema || typeof schema !== "object" || depth > 4) return null;
  const s = schema as Record<string, unknown>;
  if ("example" in s) return s.example;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== "null") : s.type;
  switch (type) {
    case "object": {
      const props = (s.properties ?? {}) as Record<string, unknown>;
      const required = new Set((s.required as string[] | undefined) ?? Object.keys(props));
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(props)) if (required.has(k)) out[k] = exampleFromSchema(v, depth + 1);
      return out;
    }
    case "array":
      return [exampleFromSchema(s.items, depth + 1)].filter((v) => v !== null);
    case "string":
      return s.format === "date-time" ? "2026-01-01T00:00:00Z" : s.format === "uri" ? "https://example.com" : "string";
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return true;
    default:
      return null;
  }
}

/**
 * Bazaar discovery extension (`extensions.bazaar`) from a route schema of the
 * form `{ input: { method, queryParams?, bodyFields?, pathParams? }, output }`.
 * This replaces the v1 `outputSchema` field on each requirement.
 */
export function bazaarExtension(schema?: {
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  if (!schema) return undefined;
  const input = (schema.input ?? {}) as Record<string, unknown>;
  const method = String(input.method ?? "GET").toUpperCase();
  const isBody = method === "POST" || method === "PUT" || method === "PATCH";
  const fields = (isBody ? input.bodyFields : input.queryParams) as Record<string, unknown> | undefined;
  const required = (isBody ? input.bodyFieldsRequired : input.queryParamsRequired) as string[] | undefined;
  const pathParams = input.pathParams as Record<string, unknown> | undefined;
  const common = {
    ...(fields
      ? { inputSchema: { type: "object", properties: fields, ...(required?.length ? { required } : {}) } }
      : {}),
    ...(pathParams ? { pathParamsSchema: { type: "object", properties: pathParams } } : {}),
    ...(schema.output
      ? { output: { example: exampleFromSchema(schema.output), schema: schema.output } }
      : {}),
  };
  const ext = isBody
    ? declareDiscoveryExtension({ ...common, bodyType: "json" })
    : declareDiscoveryExtension(common);
  return ext as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Reading and settling the client's payment
// ---------------------------------------------------------------------------

export type ReadPaymentResult =
  | { status: "none" }
  | { status: "ok"; payload: PaymentPayload }
  | { status: "invalid"; error: string };

/** Read `PAYMENT-SIGNATURE`. A v1 `X-PAYMENT` header gets a clear upgrade error. */
export function readPayment(req: Request): ReadPaymentResult {
  const header = req.header("payment-signature");
  if (!header) {
    if (req.header("x-payment")) {
      return {
        status: "invalid",
        error:
          "x402 v1 X-PAYMENT header is not accepted: this server speaks x402 v2, resend the payment in PAYMENT-SIGNATURE",
      };
    }
    return { status: "none" };
  }
  try {
    const payload = decodePaymentSignatureHeader(header);
    if (payload?.x402Version !== X402_VERSION || !payload.accepted || !payload.payload) {
      return { status: "invalid", error: "PAYMENT-SIGNATURE must carry an x402 v2 PaymentPayload" };
    }
    return { status: "ok", payload };
  } catch {
    return { status: "invalid", error: "invalid PAYMENT-SIGNATURE header: expected base64 JSON" };
  }
}

/** The requirement the client accepted, or undefined if it matches none of ours. */
export function matchRequirement(
  accepts: PaymentRequirements[],
  payload: PaymentPayload,
): PaymentRequirements | undefined {
  return resourceServer.findMatchingRequirements(accepts, payload);
}

export async function verifyPayment(
  payload: PaymentPayload,
  requirement: PaymentRequirements,
): Promise<VerifyResponse> {
  return resourceServer.verifyPayment(payload, requirement);
}

export async function settlePayment(
  payload: PaymentPayload,
  requirement: PaymentRequirements,
): Promise<SettleResponse> {
  return resourceServer.settlePayment(payload, requirement);
}

/** Set `PAYMENT-RESPONSE` (base64 `SettleResponse`). */
export function setPaymentResponse(res: Response, settlement: SettleResponse): void {
  res.setHeader("PAYMENT-RESPONSE", encodePaymentResponseHeader(settlement));
}

export interface SettleOnSuccessOptions {
  /** Called once the payment settled, before the buffered response is sent. */
  onSettled?: (settlement: SettleResponse) => void | Promise<void>;
  /** Called when the handler failed (status >= 400) or settlement failed: undo holds here. */
  onNotSettled?: (reason: string, settlement?: SettleResponse) => void | Promise<void>;
}

/**
 * The x402 v2 default ("authorization") flow: verify → handler → settle.
 *
 * Call after a successful verify and before `next()`. The handler's response is
 * held back; if its status is below 400 the payment is settled, `PAYMENT-RESPONSE`
 * is added and the response goes out. If the handler failed, nothing is
 * settled, so the buyer is not charged for an error. If settlement fails the
 * buyer gets a 402 instead of the paid content.
 */
export function settleOnSuccess(
  res: Response,
  payload: PaymentPayload,
  requirement: PaymentRequirements,
  opts: SettleOnSuccessOptions = {},
): void {
  const chunks: Buffer[] = [];
  const toBuffer = (chunk: unknown, enc?: unknown): Buffer =>
    Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as string, typeof enc === "string" ? (enc as BufferEncoding) : "utf8");
  const origWrite = res.write.bind(res) as (...a: unknown[]) => boolean;
  const origEnd = res.end.bind(res) as (...a: unknown[]) => Response;
  const origWriteHead = res.writeHead.bind(res) as (...a: unknown[]) => Response;
  let head: unknown[] | null = null;
  let ended = false;

  const restore = () => {
    res.write = origWrite as Response["write"];
    res.end = origEnd as Response["end"];
    res.writeHead = origWriteHead as Response["writeHead"];
  };

  res.writeHead = ((...args: unknown[]) => {
    head = args;
    if (typeof args[0] === "number") res.statusCode = args[0];
    return res;
  }) as Response["writeHead"];

  res.write = ((chunk: unknown, enc?: unknown, cb?: unknown) => {
    if (chunk != null) chunks.push(toBuffer(chunk, enc));
    const done = typeof enc === "function" ? enc : cb;
    if (typeof done === "function") process.nextTick(done as () => void);
    return true;
  }) as Response["write"];

  res.end = ((chunk?: unknown, enc?: unknown, cb?: unknown) => {
    if (ended) return res;
    ended = true;
    if (typeof chunk === "function") {
      cb = chunk;
      chunk = undefined;
    } else if (typeof enc === "function") {
      cb = enc;
      enc = undefined;
    }
    if (chunk != null) chunks.push(toBuffer(chunk, enc));
    restore();

    const flush = () => {
      if (head) origWriteHead(...head);
      origEnd(Buffer.concat(chunks), cb);
    };
    const fail = (status: number, error: string, settlement?: SettleResponse) => {
      for (const h of res.getHeaderNames()) {
        if (h !== "payment-response" && !h.startsWith("access-control-")) res.removeHeader(h);
      }
      if (settlement) setPaymentResponse(res, settlement);
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      origEnd(JSON.stringify({ x402Version: X402_VERSION, error, ...(settlement ? { settlement } : {}) }), cb);
    };

    if (res.statusCode >= 400) {
      void Promise.resolve(opts.onNotSettled?.(`handler returned ${res.statusCode}`))
        .catch(() => undefined)
        .finally(flush);
      return res;
    }

    settlePayment(payload, requirement)
      .then(async (settlement) => {
        if (!settlement.success) {
          await opts.onNotSettled?.(settlement.errorReason ?? "settlement_failed", settlement);
          fail(402, settlement.errorReason ?? "settlement_failed", settlement);
          return;
        }
        setPaymentResponse(res, settlement);
        await opts.onSettled?.(settlement);
        flush();
      })
      .catch(async (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        await Promise.resolve(opts.onNotSettled?.(msg)).catch(() => undefined);
        fail(402, `settlement error: ${msg}`);
      });
    return res;
  }) as Response["end"];
}

/**
 * `/.well-known/x402` with the live payment rails: takes the static manifest
 * from `public/.well-known/x402` and rewrites `x402Version`, `payment` and each
 * `resources[].accepts` from the running config, so the manifest never
 * advertises a network or address the server would not accept.
 */
export async function liveManifest(doc: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ready().catch(() => undefined);
  const live = rails();
  const out: Record<string, unknown> = {
    ...doc,
    x402Version: X402_VERSION,
    payment: {
      ...((doc.payment as Record<string, unknown>) ?? {}),
      protocol: "x402",
      x402Version: X402_VERSION,
      facilitator: FACILITATOR_URL,
      headers: { challenge: "PAYMENT-REQUIRED", payment: "PAYMENT-SIGNATURE", receipt: "PAYMENT-RESPONSE" },
      rails: live.map((r) => ({ ...r, label: networkLabel(r.network), decimals: USDC_DECIMALS })),
    },
  };
  if (Array.isArray(doc.resources)) {
    out.resources = await Promise.all(
      (doc.resources as Record<string, unknown>[]).map(async (r) => {
        const price = typeof r.price === "string" || typeof r.price === "number" ? r.price : null;
        const accepts = price != null ? await buildAccepts({ price }).catch(() => []) : [];
        const { accepts: _old, network: _n, networks: _ns, ...rest } = r;
        return {
          ...rest,
          ...(accepts.length
            ? {
                network: accepts[0].network,
                networks: accepts.map((a) => a.network),
                accepts: accepts.map((a) => ({ ...a, mimeType: "application/json" })),
              }
            : {}),
        };
      }),
    );
  }
  return out;
}

/** CORS headers a browser client needs to read and send x402 v2 headers. */
export const X402_CORS = {
  allowHeaders: ["PAYMENT-SIGNATURE", "Content-Type", "Authorization"],
  exposeHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE"],
};

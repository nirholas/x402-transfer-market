/**
 * Dual-rail x402 v2 paywall — USDC on Base (EVM) *and* USDC on Solana (SVM).
 *
 * Every paid route answers an unpaid request with a 402 carrying the x402 v2
 * `PaymentRequired` object in the `PAYMENT-REQUIRED` header (base64) and as
 * the JSON body. Its `accepts` array lists BOTH rails, with CAIP-2 networks:
 *
 *   accepts[0] → { network: "eip155:84532" | "eip155:8453", payTo: <EVM address>  }
 *   accepts[1] → { network: "solana:EtWTRA…" | "solana:5eykt…", payTo: <Solana pubkey> }
 *
 * When the client retries with a `PAYMENT-SIGNATURE` header we decode the v2
 * payload, match its `accepted` requirement, and verify it with the
 * facilitator (one facilitator settles both rails). Then, per route:
 *
 *  - default: run the handler and settle only if it answered below 400, so a
 *    buyer is never charged for an error (the x402 v2 "verify → handler →
 *    settle" flow). A handler that changed state can register an undo in
 *    `res.locals.x402Rollback`; it runs if the payment does not settle.
 *  - `settleFirst: true`: settle before the handler, for handlers that must
 *    know the funds moved before they act (see the route table in server.ts).
 *
 * The receipt goes back in `PAYMENT-RESPONSE`. Protocol details (headers,
 * CAIP-2, asset addresses, the Solana fee payer, the Bazaar extension) live
 * in `./x402.ts`, on the official `@x402/*` packages. A rail whose config is
 * missing, or that the facilitator cannot settle, is left out of `accepts`
 * (logged) rather than crashing the server.
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import * as x402 from "./x402.js";

export { DEFAULT_EVM_PAY_TO, DEFAULT_SOLANA_PAY_TO } from "./x402.js";

// ---------------------------------------------------------------------------
// Route pricing
// ---------------------------------------------------------------------------

export interface PriceSpec {
  /** Dollar string, e.g. "$0.005". */
  price: string;
  description: string;
  mimeType?: string;
  /** Route schema `{ input, output }`, published as the x402 v2 Bazaar extension. */
  outputSchema?: Record<string, unknown>;
  /**
   * Settle BEFORE the handler runs. Only for handlers that must know the funds
   * moved before they act; every other route settles after it answers < 400.
   */
  settleFirst?: boolean;
}

/**
 * A route entry is either a fixed price or a resolver. A resolver returning
 * `null` means "don't charge for this request" — used so unknown ids get a free
 * 404 instead of a paid one.
 */
export type RouteEntry = PriceSpec | ((req: Request) => PriceSpec | null);

export type RoutePrices = Record<string, RouteEntry>;

interface CompiledRoute {
  method: string;
  pattern: RegExp;
  entry: RouteEntry;
}

/** "POST /execute/:id" → { method: "POST", pattern: /^\/execute\/[^/]+$/ } */
function compile(key: string): { method: string; pattern: RegExp } {
  const [rawMethod, rawPath] = key.includes(" ") ? key.split(/\s+/, 2) : ["*", key];
  const source = rawPath
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/:[A-Za-z0-9_]+/g, "[^/]+")
    .replace(/\*/g, ".*");
  return { method: rawMethod.toUpperCase(), pattern: new RegExp(`^${source}/?$`) };
}

function resourceUrl(req: Request): string {
  const host = req.get("host") || `localhost:${process.env.PORT || 4021}`;
  const proto = (req.get("x-forwarded-proto") || req.protocol || "http").split(",")[0];
  return `${proto}://${host}${req.originalUrl.split("?")[0]}`;
}

/** Both rails for one price, ready to drop into a 402 `accepts` array. */
export function buildAccepts(spec: PriceSpec): Promise<x402.PaymentRequirements[]> {
  return x402.buildAccepts({ price: spec.price });
}

// ---------------------------------------------------------------------------
// Browser checkout compatibility
// ---------------------------------------------------------------------------

/**
 * The demo page's browser checkout, `@three-ws/x402-payment-modal` 1.2.x, signs
 * an x402 v2 `PaymentPayload` but still sends it in the old `X-PAYMENT` header
 * (and reads the receipt from `X-PAYMENT-RESPONSE`). Accept exactly that case
 * as if it came in `PAYMENT-SIGNATURE` and return true; a v1 payload in
 * `X-PAYMENT` still gets the upgrade error from `readPayment`.
 */
function acceptModalV2Header(req: Request): boolean {
  if (req.header("payment-signature")) return false;
  const legacy = req.header("x-payment");
  if (!legacy) return false;
  try {
    const p = JSON.parse(Buffer.from(legacy, "base64").toString("utf8")) as Record<string, unknown>;
    if (p?.x402Version === 2 && p.accepted && p.payload) {
      req.headers["payment-signature"] = legacy;
      return true;
    }
  } catch {
    // not base64 JSON: leave it to readPayment
  }
  return false;
}

/** For the browser modal: repeat `PAYMENT-RESPONSE` under its old header name. */
function copyLegacyReceipt(res: Response): void {
  const receipt = res.getHeader("PAYMENT-RESPONSE");
  if (receipt) res.setHeader("X-PAYMENT-RESPONSE", receipt);
}

// ---------------------------------------------------------------------------
// The middleware
// ---------------------------------------------------------------------------

/**
 * Dual-rail paywall. Mount once, before the routes:
 *
 *   app.use(paywall({ "POST /cases": { price: "$0.01", description: "…" } }));
 */
export function paywall(routes: RoutePrices): RequestHandler {
  const compiled: CompiledRoute[] = Object.entries(routes).map(([key, entry]) => {
    const { method, pattern } = compile(key);
    return { method, pattern, entry };
  });

  return async (req: Request, res: Response, next: NextFunction) => {
    const match = compiled.find(
      (r) => (r.method === "*" || r.method === req.method.toUpperCase()) && r.pattern.test(req.path),
    );
    if (!match) return next();

    const spec = typeof match.entry === "function" ? match.entry(req) : match.entry;
    if (!spec) return next(); // resolver declined to charge

    let accepts: x402.PaymentRequirements[];
    try {
      accepts = await buildAccepts(spec);
    } catch (err) {
      return res.status(503).json({
        error: "FACILITATOR_UNAVAILABLE",
        message: `Could not reach the x402 facilitator: ${(err as Error).message}`,
      });
    }
    if (accepts.length === 0) {
      return res.status(500).json({
        error: "NO_PAYMENT_RAIL",
        message: "No payment rail could be configured for this route.",
      });
    }

    // Browsers (and the drop-in checkout modal) need to read the challenge and receipt.
    res.setHeader(
      "Access-Control-Expose-Headers",
      [...x402.X402_CORS.exposeHeaders, "X-PAYMENT-RESPONSE"].join(", "),
    );

    const resource: x402.ResourceDescription = {
      url: resourceUrl(req),
      description: spec.description,
      mimeType: spec.mimeType || "application/json",
      serviceName: "x402-transfer-market",
    };
    const extensions = x402.bazaarExtension(spec.outputSchema as Parameters<typeof x402.bazaarExtension>[0]);
    const challenge = async (error: string): Promise<void> =>
      x402.sendPaymentRequired(res, await x402.paymentRequired(accepts, resource, error, extensions));

    // 1. Decode the payload.
    const legacyHeader = acceptModalV2Header(req);
    const payment = x402.readPayment(req);
    if (payment.status === "none") return challenge("PAYMENT-SIGNATURE header is required");
    if (payment.status === "invalid") return challenge(payment.error);

    // 2. Match it to the rail it was built for.
    const selected = x402.matchRequirement(accepts, payment.payload);
    if (!selected) {
      return challenge(
        `No accepted rail matches network "${payment.payload.accepted.network}" at this price`,
      );
    }

    // 3. Verify with the facilitator (one facilitator settles both rails).
    let context: PaymentContext;
    try {
      const verification = await x402.verifyPayment(payment.payload, selected);
      if (!verification.isValid) {
        return challenge(verification.invalidReason || "Payment verification failed");
      }
      context = {
        rail: x402.isSolana(selected.network) ? "solana" : "evm",
        network: selected.network,
        transaction: null,
        payer: verification.payer ?? null,
        amount: selected.amount,
      };
    } catch (err) {
      return challenge(`Facilitator error (${x402.facilitatorUrl()}): ${(err as Error).message}`);
    }
    (req as Request & { x402?: PaymentContext }).x402 = context;

    // 4a. Settle-first routes: settle, then hand off to the handler.
    if (spec.settleFirst) {
      try {
        const receipt = await x402.settlePayment(payment.payload, selected);
        if (!receipt.success) {
          return challenge(receipt.errorReason || "Payment settlement failed");
        }
        context.transaction = receipt.transaction || null;
        context.payer = receipt.payer ?? context.payer;
        x402.setPaymentResponse(res, receipt);
        if (legacyHeader) copyLegacyReceipt(res);
      } catch (err) {
        return challenge(`Facilitator error (${x402.facilitatorUrl()}): ${(err as Error).message}`);
      }
      return next();
    }

    // 4b. Everything else: run the handler, settle only if it answered < 400.
    x402.settleOnSuccess(res, payment.payload, selected, {
      onSettled: (receipt) => {
        context.transaction = receipt.transaction || null;
        context.payer = receipt.payer ?? context.payer;
        if (legacyHeader) copyLegacyReceipt(res);
      },
      // The payment did not settle (or the handler failed after changing
      // state): undo whatever the handler registered for this request.
      onNotSettled: (reason) => {
        const rollback = res.locals.x402Rollback as (() => void) | undefined;
        if (!rollback) return;
        try {
          rollback();
        } catch (err) {
          console.error(`[x402] rollback after "${reason}" failed`, err);
        }
      },
    });
    return next();
  };
}

/** Payment details attached to the request once the payment is verified. */
export interface PaymentContext {
  rail: "evm" | "solana";
  /** CAIP-2 network id. */
  network: string;
  /**
   * Settlement tx hash / signature. Set before the handler runs on settle-first
   * routes; `null` while the handler runs on the others (they settle after it
   * answers, and the transaction is in `PAYMENT-RESPONSE`).
   */
  transaction: string | null;
  payer: string | null;
  /** USDC atomic units. */
  amount: string;
}

export function paymentOf(req: Request): PaymentContext | undefined {
  return (req as Request & { x402?: PaymentContext }).x402;
}

/**
 * Echo the payment into a paid response alongside the artifact.
 *
 * It goes under `settlement` — a key `verify()` in sign.ts deliberately
 * excludes — so the response body can be handed straight to `POST /verify`
 * and still check out. It is added *after* signing; it is a convenience copy,
 * not signed content. The authoritative receipt is the `PAYMENT-RESPONSE`
 * header.
 */
export function withSettlement<T extends object>(
  artifact: T,
  req: Request,
): T & { settlement: PaymentContext | null } {
  const payment = paymentOf(req);
  return { ...artifact, settlement: payment ? { ...payment } : null };
}

/** Startup banner lines. */
export function payToBanner(): string[] {
  const lines = x402
    .configuredRailList()
    .map(
      (r, i) =>
        `  rail ${i + 1}  ${r.rail === "evm" ? "EVM   " : "Solana"}  network=${r.network.padEnd(40)}  payTo=${r.payTo}`,
    );
  lines.push(`  facilitator (both rails): ${x402.facilitatorUrl()}`);
  if (
    x402
      .configuredRailList()
      .some((r) => r.payTo === (r.rail === "evm" ? x402.DEFAULT_EVM_PAY_TO : x402.DEFAULT_SOLANA_PAY_TO))
  ) {
    lines.push(
      "  note: using suite default payTo — set PAY_TO_ADDRESS/SOLANA_PAY_TO_ADDRESS to receive funds yourself",
    );
  }
  return lines;
}

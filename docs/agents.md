# For AI agents — x402-transfer-market

## What an agent gets

A secondary market for held bookings. The unit of trade is a **booking token**: a signed, transferable claim on a reservation (a table, a seat, a slot), owned by a wallet on either rail — an EVM address *or* a Solana pubkey. Minting a token is free. Listing one costs a $0.005 fee and returns the **signed listing** in the response. Buying costs the listing's own ask and returns the **same token reassigned to the buyer's wallet**, re-signed, with a fresh `holderKey` only the buyer sees, plus a signed transfer receipt naming the seller's payout. Nothing is delivered later.

Every paid route hands back the artifact **in the 200 body**. There is no
"payment accepted, check back later" path to babysit.

## 1. Discover

Two machine-readable entry points:

| Artifact | URL | Purpose |
|---|---|---|
| Skill file | [`skill.md`](https://github.com/nirholas/x402-transfer-market/blob/main/skill.md) | Endpoints, prices, request/response schemas, error codes — drop it into an agent's tool context |
| Manifest | `{BASE_URL}/.well-known/x402` | The x402 discovery format: resources, prices, accepted networks, output schemas |
| OpenAPI | [`openapi.json`](https://github.com/nirholas/x402-transfer-market/blob/main/openapi.json) | OpenAPI 3.1 including the dual-rail 402 response |

```bash
curl -s http://localhost:4023/.well-known/x402 | jq '.resources[] | {resource, price, accepts}'
```

## 2. Pay — pick a rail

An unpaid call to a paid route returns `402` (x402 v2) with the `PaymentRequired`
object in the `PAYMENT-REQUIRED` header and the body, holding two `accepts` entries
with CAIP-2 network ids:

| Rail | Network (default / mainnet) | Asset | payTo |
|---|---|---|---|
| EVM | `eip155:84532` / `eip155:8453` | USDC `0x036CbD…dCF7e` | `0x40252CFDF8B20Ed757D61ff157719F33Ec332402` |
| Solana | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` / `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` | USDC `4zMMC9…ncDU` (Devnet) | `WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW` |

An agent holding an EVM key uses the first entry; an agent holding a Solana
keypair uses the second. One facilitator verifies and settles both rails:
`https://x402.org/facilitator` on testnets, `https://facilitator.payai.network`
on mainnet. `POST /buy/:listingId` settles before the token moves; `POST /list`
settles only after the listing is created.

```ts
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client().register("eip155:*", new ExactEvmScheme(privateKeyToAccount(process.env.PRIVATE_KEY)));
// @x402/fetch has no spending cap of its own: refuse anything above $1.
client.onBeforePaymentCreation(async ({ selectedRequirements }) =>
  BigInt(selectedRequirements.amount) > 1_000_000n ? { abort: true, reason: "over cap" } : undefined,
);
const payFetch = wrapFetchWithPayment(fetch, client);

// free: browse the market
const { listings } = await (await fetch(`${BASE}/listings`)).json();
const pick = listings.find((l) => l.booking.kind === "table");

// paid: the 402 quotes this listing's own ask, on both rails
const bought = await (await payFetch(`${BASE}/buy/${pick.listingId}`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ buyer: myWallet }),   // EVM address or Solana pubkey
})).json();

bought.token.holder;       // now the agent's wallet
bought.transfer.payout;    // what the operator owes the seller
```

On the Solana side, the `accepts` entry carries `extra.feePayer` — the
facilitator's account that pays the SOL network fee, so an agent needs only USDC,
never SOL for gas. That value is read from the facilitator's `/supported` list at
startup, so pointing `FACILITATOR_URL` elsewhere advertises that facilitator's fee
payer instead. A Solana agent registers `ExactSvmScheme` from
`@x402/svm/exact/client` for `"solana:*"` on the same client.

### Protocol version and route schemas

This service speaks **x402 v2**: `{"x402Version": 2, "resource": {...}, "accepts": [...], "extensions": {...}}`,
with CAIP-2 network ids. v1 clients (`x402-fetch` 1.x) send an `X-PAYMENT` header
with a v1 payload; this server answers that with a 402 asking for `PAYMENT-SIGNATURE`.
Use a v2 client such as `@x402/fetch`.

The challenge carries the Bazaar discovery extension, generated from `openapi.json`,
so the challenge itself tells you how to spend your money:

| Field | What it is |
|---|---|
| `extensions.bazaar.info.input` | How to invoke the route — HTTP method plus its path/query parameters or JSON body fields |
| `extensions.bazaar.schema` | JSON Schema of the input and of the paid `200` body, i.e. exactly what you are buying |

An agent can therefore construct a valid call and validate the artifact it receives
straight from the 402, with no out-of-band documentation.

## 3. Verify what you bought

Artifacts are HMAC-SHA256 signed over canonical JSON. Re-check any of them for
free:

```bash
curl -s -X POST http://localhost:4023/verify -H 'content-type: application/json' -d @artifact.json
# {"valid": true}
```

The `PAYMENT-RESPONSE` header on every paid 200 carries the facilitator's x402 v2
settlement receipt, so an agent can log `{ success, transaction, network, payer }`
next to the artifact it paid for.

## 4. MCP integration

[`examples/mcp-tool.md`](https://github.com/nirholas/x402-transfer-market/blob/main/examples/mcp-tool.md) wraps these
routes as MCP tools for Claude Desktop / Claude Code, including the
`claude_desktop_config.json` block.

## 5. Listing

Deploy it, then list the deployment so paying agents can find it:

- **[x402scan.com](https://x402scan.com)** — submit the base URL; it reads `/.well-known/x402`.
- **x402 Bazaar** — the facilitator-hosted resource directory; the manifest is already in the right shape.
- **[agentic.market](https://agentic.market)** — agent-facing marketplace listing; point it at `skill.md`.

Keep `/.well-known/x402` reachable without payment (it is, by design) and keep
`resource` URLs in the 402 matching your public hostname.

## Contact

nichxbt@gmail.com

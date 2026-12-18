# x402-transfer-market

x402-transfer-market is a TypeScript Express service that resells held bookings between wallets and charges for each step with x402 micropayments: a seller pays $0.005 to list a signed booking token, and a buyer pays the listing's own ask in USDC (Base or Solana) to receive the same token reassigned to their wallet, signed, in the 200 response body. It runs from a single process with file-based state and no external APIs or keys. Booking tokens here are demo inventory: nothing in this repo is connected to a real reservation system.

## Quickstart

```bash
git clone https://github.com/nirholas/x402-transfer-market && cd x402-transfer-market
npm install
cp .env.example .env       # optional, every value has a default
npm run dev                # http://localhost:4023

# in another terminal: the full paid flow on Base Sepolia
PRIVATE_KEY=0xYourFundedBaseSepoliaKey npm run client
```

Requires Node `^22.20.0 || >=24.5.0`. The browser demo at <http://localhost:4023/> uses the drop-in `@three-ws/x402-payment-modal` loaded from a CDN (an EVM wallet or Phantom). See [examples/curl.md](examples/curl.md) for the 402, pay, 200 flow by hand.

## API

| Route | Price | What you get back |
|---|---|---|
| `POST /list` | $0.005 | Signed listing for a booking token you hold (`{ tokenId, holderKey, ask, payoutTo }`) |
| `POST /buy/:listingId` | the listing's own ask (0.01 to 5.00 USDC) | The booking token reassigned to the `buyer` wallet, plus a signed transfer receipt |
| `POST /bookings` | free | Mints a demo booking token and its secret `holderKey` |
| `GET /listings`, `GET /listings/:id` | free | Open signed listings, or one listing |
| `GET /holdings/:wallet` | free | Booking tokens held by a wallet (holderKey redacted) |
| `GET /transfers/:id` | free | Signed transfer receipt |
| `POST /verify` | free | `{ valid: true \| false }` for any artifact this service signed |
| `GET /stats`, `GET /health` | free | Market counters, liveness |
| `GET /.well-known/x402`, `GET /skill.md` | free | Discovery manifest, agent-facing docs |

Wallets on either rail are accepted as a holder, seller payout target or buyer: an EVM address (`0x` plus 40 hex) or a Solana public key (base58).

## What the 402 asks for

The service speaks x402 v2. An unpaid request to a paid route returns `402` with the `PaymentRequired` object in the `PAYMENT-REQUIRED` header (base64) and as the JSON body. Its `accepts` array quotes both rails: scheme `exact`, CAIP-2 network ids, USDC with 6 decimals in `amount` (so $0.005 is `5000` atomic units), `maxTimeoutSeconds` 120; the route's input and output schema are in `extensions.bazaar`. Pay by retrying with a `PAYMENT-SIGNATURE` header; the receipt comes back in `PAYMENT-RESPONSE`. A v1 `X-PAYMENT` payload is refused with a 402 that says so (the browser checkout modal's v2 payload in `X-PAYMENT` is accepted, and its receipt is repeated in `X-PAYMENT-RESPONSE`).

| Rail | Network (default) | Mainnet switch |
|---|---|---|
| EVM | `eip155:84532` (Base Sepolia) | `NETWORK=base` (`eip155:8453`) |
| Solana | follows `NETWORK`: `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (Devnet) | mainnet `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` with `NETWORK=base`, or set `SOLANA_NETWORK` |

One facilitator, `FACILITATOR_URL`, verifies and settles both rails: `https://x402.org/facilitator` when both are testnets (it settles only Base Sepolia and Solana Devnet), `https://facilitator.payai.network` otherwise (free, no key). Rails it cannot settle are dropped at startup. On Solana the fee payer is the facilitator's, read from its `/supported` list, so a payer needs USDC but no SOL.

The unpaid `POST /buy/:listingId` quote is the listing's ask when the listing exists and is open. For any other id it quotes the floor price `$0.25`, so that a probe can always read the terms (see Known limitations).

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `PAY_TO_ADDRESS` | suite demo address | EVM address that receives USDC. Set your own. |
| `SOLANA_PAY_TO_ADDRESS` | suite demo address | Solana address that receives USDC. Set your own. |
| `NETWORK` | `base-sepolia` | `base` for Base mainnet |
| `SOLANA_NETWORK` | follows `NETWORK` (Devnet with `base-sepolia`) | `devnet` or `mainnet-beta` to set it explicitly |
| `FACILITATOR_URL` | x402.org on testnets, PayAI on mainnet | One facilitator for both rails |
| `SIGNING_SECRET` | `dev-secret-change-me` | HMAC-SHA256 key for tokens, listings and receipts |
| `MAX_ASK` | `5.00` | Highest allowed listing ask in USDC (lowest is `0.01`) |
| `PORT`, `DATA_DIR` | `4023`, `data/` | Listen port, folder for `tokens.json`, `listings.json`, `transfers.json` |

## Known limitations

- **`POST /buy` settles before the request is validated.** It reassigns the token and records the seller's payout, which must not happen unless the buyer's USDC moved, so the paywall settles first and only then runs the handler. A `POST /buy` for an unknown, sold or expired listing is quoted $0.25 and charged it before the 404, 409 or 410, and a buyer who loses a race on a listing, or sends an invalid or self-purchase `buyer`, is charged the full ask. There is no automatic refund. Read `GET /listings/:id` before paying. `POST /list` is different: it settles only after the listing is created, so a wrong `holderKey`, an unknown, expired or already listed token or a bad `payoutTo` is rejected without charge, and a listing whose fee fails to settle is withdrawn.
- **The default `SIGNING_SECRET` is public** and the server prints no warning when it is unset. Anyone can forge tokens, listings and receipts against a deployment that keeps it.
- **Sellers are not paid on-chain.** The buyer's USDC settles to `payTo`. The receipt only records `payout.status: "owed"` for the seller, so the operator has to send the money.
- **Demo inventory.** `POST /bookings` mints tokens for any caller. There is no connection to a real venue.
- **No automated tests** are included.

## FAQ

### What is a booking token?
A JSON document signed with HMAC-SHA256 that names a holder wallet, a booking (kind `table`, `seat` or `slot`, venue, start time, party size, reference, face price), a transfer count and an expiry equal to the booking start. Anyone with the signing secret can check it offline, or via the free `POST /verify`.

### How does a resale work?
The holder calls `POST /list` with the token id, the token's `holderKey`, an `ask` and an optional `payoutTo`, and pays the listing fee. The service returns a signed listing. A buyer calls `POST /buy/:listingId` with a `buyer` wallet and pays the ask. The token is reassigned to the buyer, its transfer count goes up, and a signed transfer receipt comes back in the response.

### What does a listing cost and what can I ask for?
Listing costs a flat $0.005. The ask is clamped to 0.01 through `MAX_ASK` (5.00 by default); a missing or unparsable ask becomes 0.25.

### Which networks and wallets work?
USDC on Base (Base Sepolia, `eip155:84532`, by default; Base with `NETWORK=base`) and on Solana (Devnet by default; mainnet with `NETWORK=base`). Holders, sellers and buyers can be an EVM address or a Solana public key, independent of which rail paid.

### Does the seller get paid automatically?
No. The buyer's payment goes to the operator's `payTo` address. The signed receipt records the amount owed to the seller and the address to pay (`payout.to`, `payout.amount`, status `owed`).

### Can I use it in production?
Not as is. Set your own `payTo` addresses and `SIGNING_SECRET`, set `NETWORK=base` (the default facilitator then becomes PayAI's, which settles Base and Solana mainnet), replace the demo `POST /bookings` mint with your own source of real reservations, and read the known limitations above.

### How does an AI agent use it?
Read [skill.md](skill.md) or `GET /.well-known/x402`, browse `GET /listings`, then call `POST /buy/:listingId`. An x402 v2 client library such as `@x402/fetch` handles the 402, signs the payment and retries with the `PAYMENT-SIGNATURE` header. [examples/agent-client.ts](examples/agent-client.ts) and [examples/mcp-tool.md](examples/mcp-tool.md) show both.

## Docs

Site: **https://nirholas.github.io/x402-transfer-market/**. [Tutorial](docs/tutorial.md), [API reference](docs/api.md), [for agents](docs/agents.md). Part of the [x402 Suite](https://github.com/nirholas/x402-suite).

Support: nichxbt@gmail.com

## License

[Apache-2.0](LICENSE)

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=nirholas/x402-transfer-market&type=Date)](https://www.star-history.com/#nirholas/x402-transfer-market&Date)

<!-- three.ws:growth -->
## Support the project

If x402-transfer-market saves you time, **[star it on GitHub](https://github.com/nirholas/x402-transfer-market)**. Stars are how other developers and AI agents find the repositories worth trusting, and they cost you one click.

Know someone who would use it? [Post on X](https://twitter.com/intent/tweet?text=x402-transfer-market%3A%20Transfer%20or%20resell%20held%20bookings%20between%20wallets%3A%20signed%20listings%20and%20reassigned%20booking%20tokens&url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-transfer-market) · [Share on Bluesky](https://bsky.app/intent/compose?text=x402-transfer-market%3A%20Transfer%20or%20resell%20held%20bookings%20between%20wallets%3A%20signed%20listings%20and%20reassigned%20booking%20tokens%20https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-transfer-market) · [Share on LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-transfer-market) · [Submit to Hacker News](https://news.ycombinator.com/submitlink?u=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-transfer-market&t=x402-transfer-market%3A%20Transfer%20or%20resell%20held%20bookings%20between%20wallets%3A%20signed%20listings%20and%20reassigned%20booking%20tokens) · [Share on Reddit](https://www.reddit.com/submit?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-transfer-market&title=x402-transfer-market%3A%20Transfer%20or%20resell%20held%20bookings%20between%20wallets%3A%20signed%20listings%20and%20reassigned%20booking%20tokens)

## Built for AI agents too

Coding agents and LLM tooling can read this repo directly: [AGENTS.md](./AGENTS.md), [llms.txt](./llms.txt), [llms-full.txt](./llms-full.txt). Point an agent at `https://github.com/nirholas/x402-transfer-market` and it has the context it needs.

## More from the same author

- [All repositories by nirholas](https://github.com/nirholas/nirholas#readme): the full catalog, grouped by topic
- [three.ws](https://three.ws): the platform for 3D AI agents with Solana wallets, a skill marketplace and x402 payments
- Questions or ideas: [open an issue](https://github.com/nirholas/x402-transfer-market/issues) or [start a discussion](https://github.com/nirholas/x402-transfer-market/discussions)

## Contributors

[![Contributors](https://contrib.rocks/image?repo=nirholas/x402-transfer-market)](https://github.com/nirholas/x402-transfer-market/graphs/contributors)

<!-- /three.ws:growth -->

<!-- nirholas:watermark -->

---

<p align="center">
  Built by <a href="https://github.com/nirholas"><b>nirholas</b></a> · <a href="https://x.com/nichxbt">@nichxbt</a> · <a href="https://github.com/nirholas">github.com/nirholas</a>
</p>

<!-- /nirholas:watermark -->

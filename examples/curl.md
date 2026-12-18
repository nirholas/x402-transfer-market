# Raw 402 → pay → 200 walkthrough (curl)

Start the server:

```bash
npm run dev
```

## 1. Mint a booking token (free)

The market needs inventory. Minting is free and returns the token plus its
secret `holderKey`.

```bash
curl -s -X POST http://localhost:4023/bookings \
  -H 'content-type: application/json' \
  -d '{"holder":"0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
       "booking":{"kind":"table","venue":"Osteria Fiorentina","party":2,"startsAt":"2026-02-14T19:30:00Z"}}' | jq
```

Keep `tokenId` and `holderKey`.

## 2. List it — $0.005 → dual-rail 402

```bash
curl -s -i -X POST http://localhost:4023/list \
  -H 'content-type: application/json' \
  -d '{"tokenId":"bkt_YOUR_ID","holderKey":"hk_YOUR_KEY","ask":"$0.75",
       "payoutTo":"WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW"}'
```

```json
{
  "x402Version": 2,
  "error": "PAYMENT-SIGNATURE header is required",
  "resource": { "url": "http://localhost:4023/list", "description": "…",
                "mimeType": "application/json", "serviceName": "x402-transfer-market" },
  "accepts": [
    { "scheme": "exact", "network": "eip155:84532", "amount": "5000",
      "payTo": "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "extra": { "name": "USDC", "version": "2" } },
    { "scheme": "exact", "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "amount": "5000",
      "payTo": "WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW",
      "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      "extra": { "feePayer": "<the facilitator's fee payer>" } }
  ],
  "extensions": { "bazaar": { "info": { … }, "schema": { … } } }
}
```

This is x402 v2: the same object is sent base64-encoded in the `PAYMENT-REQUIRED`
header, networks are CAIP-2 ids (`eip155:84532` is Base Sepolia, `solana:EtWTRABZ…`
is Solana Devnet), and `amount` is in USDC atomic units (6 decimals): `5000` =
$0.005. The listing fee settles only after the listing is created, so a wrong
`holderKey` or a token that cannot be listed is answered without charge.

## 3. Browse and buy

```bash
curl -s http://localhost:4023/listings | jq '.listings[] | {listingId, ask, booking}'

# unpaid buy → 402 quoting THIS listing's ask ($0.75 → 750000 atomic units)
curl -s -i -X POST http://localhost:4023/buy/lst_YOUR_ID \
  -H 'content-type: application/json' \
  -d '{"buyer":"WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW"}'
```

Building the `PAYMENT-SIGNATURE` header by hand means signing an EIP-3009
`transferWithAuthorization` (EVM) or a serialized SPL transfer (Solana) — use an
x402 v2 client (`@x402/fetch`) instead. The purchase settles before the token is
reassigned, so check that the listing is still open first:

```bash
PRIVATE_KEY=0x... npm run client
```

Or open `http://localhost:4023/` and buy in the browser with an EVM wallet or
Phantom.

The `200` body carries the **reassigned token** (new `holder`, bumped
`transferCount`, fresh `holderKey`) and the signed transfer receipt. That is the
artifact you bought.

## 4. Confirm the transfer (free)

```bash
curl -s http://localhost:4023/holdings/WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW | jq
curl -s http://localhost:4023/transfers/trf_YOUR_ID | jq '.payout'
curl -s -X POST http://localhost:4023/verify \
  -H 'content-type: application/json' -d @transfer.json | jq
```

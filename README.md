# WRHSE Arc buyer MCP

Customer-operated local MCP for Arc Testnet USDC checkout. The buyer uses a
dedicated, pre-funded EVM burner wallet whose private key is stored in a
user-scoped environment variable on the buyer's computer. The key is loaded by
the local MCP and signs transactions there; it is never sent to WRHSE or put
in MCP prompts, logs, or checkout state. Each checkout requires explicit MCP
approval.

The package uses WRHSE's agent-authorized checkout endpoint with the
`checkout:purchase` scope, creates payer-bound EVM intents on Arc Testnet
(`evm:5042002`). After approval, the MCP submits an exact USDC allowance
transaction and then one IVANA quote-bound router payment transaction. The
router pays all checkout recipients atomically. The separate allowance is
limited to the quote total. On an uncertain payment result, use
`recover_checkout`; the recovery tool never submits another payment.

## Requirements

- Node.js 22 or newer.
- A WRHSE agent key with `checkout:purchase` permission.
- A dedicated, pre-funded Arc Testnet burner wallet. Do not use a treasury,
  production wallet, or a wallet containing funds unrelated to WRHSE checkout.
- Arc Testnet USDC for the checkout and native USDC for network fees.

Set these as user-scoped environment variables before starting Codex:

| Variable | Purpose |
| --- | --- |
| `WRHSE_ARC_BUYER_AGENT_KEY` | WRHSE agent key with purchase permission. Do not put its value in prompts or source control. |
| `WRHSE_ARC_BUYER_PRIVATE_KEY` | The `0x`-prefixed private key for the dedicated Arc Testnet burner wallet. Store it in the operating system's user environment; never paste it into prompts or source control. |
| `WRHSE_ARC_BUYER_API_URL` | Optional WRHSE API override; defaults to `https://api.wrhse.top/api`. |
| `WRHSE_ARC_BUYER_MAX_USDC` | Optional per-checkout cap; defaults to 150 and cannot exceed 150. |

The MCP does not use WalletConnect and does not need a WalletConnect project
ID. The private key stays in the local MCP process. The Arc RPC receives only
signed transactions, while WRHSE receives the agent key for checkout API
authorization.

## Install for Codex or GitHub Copilot CLI

After setting both required user environment variables, open PowerShell and
run one of these commands:

```powershell
npx --yes wrhse-arc-buyer-mcp@0.1.8 setup codex
npx --yes wrhse-arc-buyer-mcp@0.1.8 setup copilot
```

Run the command for your client only. Setup preserves existing MCP entries,
backs up Codex config before a confirmed replacement, forwards only the
environment variable names and configures the purchase approval prompt. Codex
also needs MCP elicitation enabled so the approval form can appear. Restart the
selected client after setup.

For local development, run `npm install` in this directory and launch
`npm start` with both required user environment variables set. This compiles
the TypeScript source before starting the CLI.

Run `npm run typecheck` to validate the source and `npm test` to run the
automated tests.

## Buyer workflow

1. Call `search_public_products` to find available public products. Results
   include `productUrl` and a Markdown `viewProduct` link; show that supplied
   **View product** link rather than guessing a URL. Prices are denominated in
   USDC and results include `priceCurrency` and `priceDisplay`; never convert
   them to KSh or another local currency. `buyerCountry` filters availability
   and does not change the price currency.
2. For reserved-seat cinema, call `check_cinema_seat_availability` immediately
   before offering seats, show `availableSeatIds` exactly, and ask the buyer to
   choose. Cinema screenings are checked out separately.
3. Select the intended products, then call `initialize_local_arc_wallet` with
   their product IDs. Confirm the returned burner address and Arc Testnet.
4. The wallet initializer already returns its address and network. Call
   `check_local_arc_wallet` only when the buyer wants to verify them again.
5. Call `prepare_checkout` with the buyer's cart and delivery details. Show
   the item subtotal, VAT, transaction fee, **full amount to pay**, Arc Testnet,
   wallet and quote expiry before continuing.
6. Call `purchase_checkout` only after the buyer asks to pay. Review the MCP
   approval form, which repeats the store, item quantities and line totals,
   full price breakdown, delivery details, Arc Testnet, expiry and recipient
   addresses. The local signer submits an exact allowance transaction and then
   the router payment; there is no wallet QR or popup.
7. If the result is pending or uncertain, call `recover_checkout` with the
   same intent ID. Do not submit another payment. Once WRHSE records the order,
   the MCP saves a local PDF receipt; use `download_checkout_receipt` to get
   its path again or recreate the file if it was removed. Ticket and collection
   QR codes in the PDF are private.
8. If an exact allowance was set but checkout will not continue, load the same
   burner wallet and call `revoke_arc_usdc_allowance` with the intent ID. It
   asks for MCP approval, sets the router allowance to zero, and does not pay.

Only `completed` means WRHSE has recorded the paid order. Report `totalUsdc`
and the top-level `breakdown` as the amount charged. The nested order's
legacy `totalAmount` is merchandise subtotal only; use `totalPaidUsdc` for
the full charged amount. The local recovery
file is stored under `%LOCALAPPDATA%/WRHSE/arc-buyer-agent/checkouts.json` on
Windows (or the platform state directory). It contains checkout tokens,
customer/order details, quote data and transaction recovery state, but no
wallet secret. Treat it as sensitive.

## Available tools

- `search_public_products`: read-only search of public listings.
- `initialize_local_arc_wallet`: load the user-configured burner key and find
  the Arc RPC for selected products.
- `check_local_arc_wallet`: verify the loaded wallet address and chain.
- `prepare_checkout`: create and persist a server-priced, payer-bound quote.
- `purchase_checkout`: request MCP approval, set the exact USDC allowance and
  submit the quote-bound router payment.
- `recover_checkout`: check a submitted payment and retry order recording;
  never submits a payment.
- `revoke_arc_usdc_allowance`: request approval to clear the quote's router
  allowance after resolving any pending payment.
- `download_checkout_receipt`: retry saving the PDF for a completed order.
- `clear_local_arc_wallet`: clear the signer and RPC provider from MCP memory.

The initial Arc package is for catalog and ticket purchases on Arc Testnet. It
does not support donations, HBX, unattended payments or production networks.

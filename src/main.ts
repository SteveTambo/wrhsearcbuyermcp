import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { formatUnits } from "ethers";
import { parseConfig } from "./config.js";
import { createWrhseApi, BuyerApiError } from "./api.js";
import { PriceAlertMonitor } from "./price-alerts.js";
import { CheckoutStore } from "./state-store.js";
import { ArcBuyer } from "./buyer.js";
import { clearLocalArcWallet, createLocalArcWallet } from "./local-wallet.js";
import { registerArcTools } from "./tools.js";

const config = parseConfig();
const pkg = JSON.parse(
  await readFile(new URL("../../package.json", import.meta.url), "utf8"),
);
const api = createWrhseApi(config.apiBaseUrl, { agentKey: config.agentKey });
const store = new CheckoutStore(config.statePath);
await store.load();
const priceAlerts = new PriceAlertMonitor({
  filePath: join(dirname(config.statePath), "price-alerts.json"),
  getTrends: (days) => api.getAreaPriceTrends(days),
  onError: (error, alert) =>
    process.stderr.write(
      `${JSON.stringify({
        level: "error",
        component: "wrhse-arc-buyer",
        event: "price_alert_check_failed",
        alertId: alert.id,
        areaName: alert.areaName,
        message: error instanceof Error ? error.message : "Unknown error",
      })}\n`,
    ),
  onSchedulerError: (error) =>
    process.stderr.write(
      `${JSON.stringify({
        level: "error",
        component: "wrhse-arc-buyer",
        event: "price_alert_scheduler_failed",
        message: error instanceof Error ? error.message : "Unknown error",
      })}\n`,
    ),
});
await priceAlerts.load();
const server = new McpServer({
  name: "wrhse-arc-buyer",
  version: pkg.version,
}, {
  instructions:
    "WRHSE Arc buyer tools. Search products; their price and priceDisplay values are USDC, not KSh or another local currency. State the supplied priceDisplay and never convert it. buyerCountry only filters product availability. Use get_market_price_analytics for public daily area-average prices; this is not demand, sales, revenue, or the Price × Quantity estimate. A recurring price alert is stored locally and only runs while this MCP is connected; alert notifications are local desktop notifications. Read get_wishlist.productGroups[].stores[] to browse saved products by canonical store. When the buyer selects a store, pass its tenantSlug as storeTenantSlug to prepare_wishlist_group_checkouts so only that store is quoted; omit it only when the buyer requests quotes for every store in a product group. A price alert only notifies; do not prepare a checkout until the buyer confirms. Read a wishlist group only when the buyer key has wishlist:read. Initialize the customer's locally stored Arc Testnet burner wallet, then prepare a checkout. The wallet initializer already returns its address and network; use check_local_arc_wallet only when the buyer wants to confirm them again. For cinema seats call check_cinema_seat_availability, show the exact availableSeatIds and ask the buyer to choose. Show the server-priced item subtotal, VAT, fee, full amount to pay, wallet, Arc Testnet and expiry before purchase_checkout. Request explicit approval before paying. The local private key signs an exact USDC router allowance and quote-bound payment; it is never sent to WRHSE or included in prompts. Never claim payment success until recover_checkout returns completed. For any uncertain payment submission, recover and never pay again. After an expired quote with an unsubmitted allowance, recover_checkout may request explicit approval to revoke the exact allowance. Report totalUsdc and the breakdown as the charged total; the nested order's legacy totalAmount is merchandise subtotal only. Keep receipt and admission QR files private. Never request or expose wallet private keys.",
});
const walletState: {
  active: Awaited<ReturnType<typeof createLocalArcWallet>> | null;
} = { active: null };
const buyer = new ArcBuyer({
  api,
  config,
  store,
  requestApproval: async ({ kind, entry, recipients = [], allowance }) => {
    try {
      const isRevoke = kind === "revoke";
      const response = await server.server.elicitInput({
        mode: "form",
        message: [
          isRevoke
            ? "Review this Arc Testnet allowance cleanup. Approving sends one transaction that sets this WRHSE router allowance to zero. It does not send a payment."
            : "This one MCP approval authorizes the local signer to clear any old router allowance if needed, set an exact USDC allowance, then submit the quote-bound payment. The allowance and payment appear on chain as separate transactions; the router payment sends USDC to the listed recipients.",
          ...(isRevoke
            ? []
            : [
                `Store: ${entry.intent.catalogItems.map((item: Record<string, any>) => item.storeName).filter(Boolean)[0] ?? "WRHSE merchant"}`,
                ...entry.intent.catalogItems.map(
                  (item: Record<string, any>) =>
                    `- ${item.title} × ${item.quantity}: ${item.unitPriceUsdc} USDC each; ${Number(item.unitPriceUsdc * item.quantity).toFixed(2)} USDC line total`,
                ),
                `Items subtotal: ${Number(entry.intent.breakdown.netAmount).toFixed(2)} USDC`,
                `VAT: ${Number(entry.intent.breakdown.vatAmount).toFixed(2)} USDC`,
                `Transaction fee: ${Number(entry.intent.breakdown.transactionFee).toFixed(2)} USDC`,
                `TOTAL TO PAY: ${Number(entry.intent.breakdown.total).toFixed(2)} USDC`,
                `Delivery details: ${[entry.customer?.name, entry.customer?.address, entry.customer?.city, entry.customer?.province, entry.customer?.country, entry.customer?.phone, entry.customer?.email].filter(Boolean).join(", ") || "Not provided"}`,
              ]),
          `Network: ARC TESTNET (chain ${config.chainId}; test network)`,
          `USDC: ${entry.intent.tokenIdentifier}`,
          `Router: ${entry.intent.paymentContract}`,
          `Payer: ${entry.walletAddress}`,
          ...(isRevoke
            ? [
                `Current allowance: ${formatUnits(allowance, 6)} USDC`,
                "No funds are transferred.",
              ]
            : [
                "Router payout recipients:",
                ...recipients.map((recipient: string) => `- ${recipient}`),
              ]),
          `Quote expires: ${entry.intent.expiresAt}`,
          isRevoke
            ? "This MCP form is the user's approval; there is no separate wallet prompt. The private key stays on this computer. Declining sends no transaction."
            : "This MCP form is the user's approval; there is no separate wallet prompt. The private key stays on this computer, and the router allowance is limited to this quote's exact USDC total. Declining or unavailable approval sends no transaction.",
        ].join("\n\n"),
        requestedSchema: {
          type: "object",
          properties: {
            approve: {
              type: "boolean",
              title: isRevoke
                ? "Approve allowance revocation"
                : "Approve this Arc purchase",
              default: false,
            },
          },
          required: ["approve"],
        },
      });
      return response.action === "accept" && response.content?.approve === true;
    } catch {
      throw new BuyerApiError(
        "The MCP client could not request approval; no payment was signed or sent.",
        503,
        "APPROVAL_UNAVAILABLE",
      );
    }
  },
});
registerArcTools(server, buyer, walletState, async (productIds) => {
  const chainRows = (await api.checkoutChains(productIds)).chains;
  const arc = chainRows?.find(
    (item) => item.chainId === config.chainId && item.enabled && item.ready,
  );
  if (!arc?.rpcUrl)
    throw new BuyerApiError(
      "Arc Testnet is not ready for checkout.",
      503,
      "CHAIN_NOT_READY",
    );
  if (walletState.active) clearLocalArcWallet(walletState.active);
  walletState.active = null;
  buyer.clearWallet();
  const wallet = await createLocalArcWallet(config.privateKey, arc.rpcUrl);
  if (wallet.account.toLowerCase() !== config.walletAddress.toLowerCase()) {
    clearLocalArcWallet(wallet);
    throw new BuyerApiError(
      "The loaded burner wallet does not match the configured Arc buyer key.",
      400,
      "ARC_WALLET_MISMATCH",
    );
  }
  walletState.active = wallet;
  buyer.setWallet(wallet);
  return wallet;
}, api, priceAlerts);
await server.connect(new StdioServerTransport());
priceAlerts.start();
const close = async () => {
  priceAlerts.stop();
  try {
    clearLocalArcWallet(walletState.active);
    buyer.clearWallet();
  } catch {}
  await server.close();
};
process.once("SIGINT", close);
process.once("SIGTERM", close);

import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { BuyerApiError } from "./api.js";
import type { createWrhseApi } from "./api.js";
import type { ArcBuyer } from "./buyer.js";
import type { createLocalArcWallet } from "./local-wallet.js";
import type { PriceAlertTools } from "./price-alerts.js";
import { prepareWishlistGroupCheckouts } from "./wishlist-group-checkout.js";
import { groupWishlistProductsByStore } from "./wishlist-view.js";

type ArcWallet = Awaited<ReturnType<typeof createLocalArcWallet>>;
import { clearLocalArcWallet } from "./local-wallet.js";

function result(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}
function toolError(name: string, error: unknown): CallToolResult {
  const known = error instanceof BuyerApiError;
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          tool: name,
          code: known ? error.code : "ARC_CHECKOUT_FAILED",
          message: known
            ? error.message
            : "The Arc checkout operation failed. For a pending payment, call recover_checkout; do not pay again.",
        }),
      },
    ],
  };
}
function register(
  server: McpServer,
  name: string,
  description: string,
  schema: any,
  handler: (args: any) => unknown,
) {
  server.registerTool(
    name,
    { description, inputSchema: schema },
    async (args: any) => {
      try {
        return result(await handler(args));
      } catch (error) {
        return toolError(name, error);
      }
    },
  );
}

function priceAlertToolError(name: string, error: unknown): CallToolResult {
  const message =
    error instanceof BuyerApiError
      ? error.message
      : error instanceof Error
        ? error.message
        : "The price analytics operation failed.";
  process.stderr.write(
    `${JSON.stringify({
      level: "error",
      component: "wrhse-arc-buyer",
      event: "price_alert_tool_failed",
      tool: name,
      message,
    })}\n`,
  );
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

export function registerArcTools(
  server: McpServer,
  buyer: ArcBuyer,
  walletState: { active: ArcWallet | null },
  loadLocalWallet: (productIds: Array<string | number>) => Promise<ArcWallet>,
  wishlistApi?: ReturnType<typeof createWrhseApi>,
  priceAlerts?: PriceAlertTools,
) {
  register(
    server,
    "search_public_products",
    "Search approved public WRHSE listings. This is read-only. Each result's numeric price is denominated in USDC and includes priceCurrency: USDC and a human-readable priceDisplay. Never convert or relabel prices as KSh or another local currency; buyerCountry filters availability only. Prices at checkout are set by WRHSE. Each result includes productUrl and a Markdown viewProduct link; use the supplied View product link as-is rather than guessing a URL.",
    {
      query: z.string().min(1).max(100).describe("Product search terms"),
      buyerCountry: z
        .string()
        .length(2)
        .optional()
        .describe("ISO country code for availability filtering"),
    },
    (args) => buyer.searchProducts(args),
  );

  if (priceAlerts) {
    const registerPriceAlertTool = (
      name: string,
      description: string,
      inputSchema: any,
      run: (args: any) => unknown,
      readOnlyHint: boolean,
    ) => {
      server.registerTool(
        name,
        {
          title: name.replace(/_/g, " "),
          description,
          inputSchema,
          annotations: {
            readOnlyHint,
            destructiveHint: false,
            openWorldHint: false,
          },
        },
        async (args: any) => {
          try {
            return result(await run(args));
          } catch (error) {
            return priceAlertToolError(name, error);
          }
        },
      );
    };

    registerPriceAlertTool(
      "get_market_price_analytics",
      "Read public daily WRHSE area-average prices in USDC. This is average listing price, not demand, sales, revenue, or the Price × Quantity estimate. If areaName is provided, it must match one WRHSE area. Returns real snapshot dates; never infer or fabricate missing history.",
      {
        areaName: z.string().trim().min(1).max(100).optional(),
        days: z
          .union([
            z.literal(7),
            z.literal(30),
            z.literal(90),
            z.literal(365),
          ])
          .default(30),
      },
      ({ days, areaName }: { days: number; areaName?: string }) =>
        priceAlerts.getAnalytics(days, areaName),
      true,
    );
    registerPriceAlertTool(
      "create_recurring_price_alert",
      "Persist a daily area-price alert on this computer and show a local desktop notification when the latest two consecutive real daily averages fall by at least the threshold. Runs only while this Buyer MCP is connected; it may check the latest data after restart if the scheduled time was missed. It does not prepare a checkout or make a payment.",
      {
        areaName: z.string().trim().min(1).max(100),
        thresholdPercent: z.number().positive().max(100).default(5),
        localTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        timeZone: z.string().min(1).max(100),
      },
      (args: {
        areaName: string;
        thresholdPercent: number;
        localTime: string;
        timeZone: string;
      }) => priceAlerts.create(args),
      false,
    );
    registerPriceAlertTool(
      "list_recurring_price_alerts",
      "List daily price alerts stored by this Buyer MCP on this computer.",
      {},
      () => priceAlerts.list(),
      true,
    );
    registerPriceAlertTool(
      "cancel_recurring_price_alert",
      "Remove a saved daily price alert from this computer. This does not affect alerts in another Buyer MCP installation.",
      { alertId: z.string().uuid() },
      ({ alertId }: { alertId: string }) =>
        priceAlerts.cancel(alertId).then(() => ({ cancelled: true, alertId })),
      false,
    );
  }

  if (wishlistApi) {
    register(
      server,
      "get_wishlist",
      "Read saved products, product groups, and stores. productGroups nests each group's products under canonical store groups, including tenantSlug for store-specific checkout. Requires wishlist:read.",
      {},
      async () => {
        const [items, groups] = await Promise.all([
          wishlistApi.getWishlist(),
          wishlistApi.getWishlistGroups(),
        ]);
        return {
          items,
          groups,
          productGroups: groupWishlistProductsByStore(
            items?.data,
            groups?.data,
          ),
        };
      },
    );

    register(
      server,
      "prepare_wishlist_group_checkouts",
      "Read the named wishlist product group and prepare server-priced checkout quotes grouped by canonical store tenantSlug. Pass storeTenantSlug from get_wishlist.productGroups[].stores[] to prepare only that store's quote; omit it to prepare one quote per store. One quantity per product is the default. Ask the buyer to choose missing sizes or cinema seats before retrying. This prepares quotes only and never pays.",
      {
        groupName: z.string().trim().min(1).max(100),
        storeTenantSlug: z.string().trim().min(1).max(64).optional(),
        selections: z
          .array(
            z.object({
              productId: z.number().int().positive(),
              quantity: z.number().int().min(1).max(10),
              size: z.string().trim().min(1).max(20).optional(),
              seatIds: z
                .array(z.string().trim().min(1).max(8))
                .max(10)
                .optional(),
            }),
          )
          .optional(),
        customer: z
          .object({
            name: z.string().max(120).optional(),
            email: z.string().email().max(254).or(z.literal("")).optional(),
            phone: z.string().max(40).optional(),
            address: z.string().max(500).optional(),
            city: z.string().max(120).optional(),
            province: z.string().max(120).optional(),
            country: z.string().regex(/^[A-Za-z]{2}$/).optional(),
          })
          .optional(),
      },
      async (args) => {
        if (!walletState.active)
          throw new BuyerApiError(
            "Load and confirm the Arc Testnet burner wallet before preparing wishlist group checkouts.",
            409,
            "ARC_WALLET_NOT_CONNECTED",
          );
        return prepareWishlistGroupCheckouts({
          api: wishlistApi,
          buyer,
          ...args,
        });
      },
    );
  }

  register(
    server,
    "check_cinema_seat_availability",
    "Read the latest availability for one cinema screening. Show availableSeatIds exactly and ask the buyer which seats they choose. WRHSE rechecks and holds seats when preparing checkout.",
    {
      productId: z.union([z.string(), z.number()]),
    },
    (args) => buyer.checkCinemaSeatAvailability(args),
  );

  register(
    server,
    "initialize_local_arc_wallet",
    "Load the dedicated Arc Testnet burner wallet from the local WRHSE_ARC_BUYER_PRIVATE_KEY environment variable and verify its RPC. This reveals only the public address and does not sign or pay.",
    {
      productIds: z
        .array(z.union([z.string(), z.number()]))
        .min(1)
        .max(50)
        .describe(
          "The selected product IDs; WRHSE uses these to find the merchant's Arc Testnet RPC.",
        ),
    },
    async ({ productIds }) => {
      const wallet = await loadLocalWallet(productIds);
      walletState.active = wallet;
      return {
        network: "Arc Testnet",
        chainId: 5042002,
        walletAddress: wallet.account,
        loaded: true,
        nextStep:
          "Check the address and Arc Testnet, then prepare checkout. No private key was sent to WRHSE.",
      };
    },
  );

  register(
    server,
    "check_local_arc_wallet",
    "Show the loaded burner wallet's public address and network. This does not reveal the key or initiate payment.",
    {},
    async () => {
      if (!walletState.active)
        return {
          loaded: false,
          message: "Call initialize_local_arc_wallet first.",
        };
      return {
        loaded: true,
        walletAddress: walletState.active.account,
        network: "Arc Testnet",
        chainId: walletState.active.chainId,
      };
    },
  );

  register(
    server,
    "prepare_checkout",
    "Create a server-priced Arc Testnet USDC checkout quote for selected public products. Requires a loaded local burner wallet. Returns the item subtotal, VAT, transaction fee, full amount to pay, network, wallet and expiry. Does not sign or pay.",
    {
      items: z
        .array(
          z.object({
            productId: z.union([z.string(), z.number()]),
            quantity: z.number().int().min(1).max(10),
            size: z.string().optional(),
            seatIds: z.array(z.string()).optional(),
          }),
        )
        .min(1)
        .max(20),
      customer: z
        .object({
          name: z.string().optional(),
          email: z.string().optional(),
          phone: z.string().optional(),
          address: z.string().optional(),
          city: z.string().optional(),
          province: z.string().optional(),
          country: z.string().optional(),
        })
        .optional(),
      idempotencyKey: z.string().min(16).max(255).optional(),
    },
    (args) => buyer.prepareCheckout(args),
  );

  register(
    server,
    "purchase_checkout",
    "Request explicit user approval, then use the locally stored burner key to submit an exact USDC router allowance transaction followed by the quote-bound router payment. The payout itself is one router transaction. If payment submission is uncertain, recover; never pay again.",
    {
      intentId: z
        .string()
        .min(1)
        .describe("intentId returned by prepare_checkout"),
    },
    (args) => buyer.purchaseCheckout(args.intentId),
  );

  register(
    server,
    "recover_checkout",
    "Check and recover an existing Arc checkout. Never submits a new payment. If an unsubmitted quote expired with an allowance set, it may request explicit approval to revoke that allowance.",
    {
      intentId: z.string().min(1),
    },
    (args) => buyer.recoverCheckout(args.intentId),
  );

  register(
    server,
    "revoke_arc_usdc_allowance",
    "After resolving any pending checkout, request explicit MCP approval to set the USDC allowance for this quote's router to zero. This never submits a payment.",
    {
      intentId: z.string().min(1),
    },
    (args) => buyer.revokeArcAllowance(args.intentId),
  );

  register(
    server,
    "download_checkout_receipt",
    "Return the local PDF receipt path for a completed Arc checkout, recreating the file if it was removed. The receipt contains a private collection or admission QR; share it only with the authorized collector or attendee. Never initiates or retries a payment.",
    {
      intentId: z.string().min(1),
    },
    (args) => buyer.downloadCheckoutReceipt(args.intentId),
  );

  register(
    server,
    "clear_local_arc_wallet",
    "Clear the in-memory signer and RPC provider from this MCP process. This does not alter checkout, payment state, or the locally configured environment variable.",
    {},
    async () => {
      clearLocalArcWallet(walletState.active);
      walletState.active = null;
      buyer.clearWallet();
      return { cleared: true };
    },
  );
}

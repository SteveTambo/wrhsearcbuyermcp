import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { BuyerApiError } from "./api.js";
import type { createWrhseApi } from "./api.js";
import {
  ArcFundsError,
  arcApprovalData,
  checkArcFunds,
  readArcAllowance,
  validateArcIntent,
} from "./arc-payment.js";
import { saveCheckoutReceipt } from "./receipt.js";
import type { createLocalArcWallet } from "./local-wallet.js";
import type { parseConfig } from "./config.js";
import type { ArcCheckoutEntry, CheckoutStore } from "./state-store.js";

const MAX_LINES = 20;
const MAX_TOTAL_QTY = 20;
const PRODUCT_PAGE_BASE_URL = "https://www.wrhse.top/product/";

type ArcBuyerWallet = Awaited<ReturnType<typeof createLocalArcWallet>>;

interface ArcBuyerOptions {
  api: ReturnType<typeof createWrhseApi>;
  config: ReturnType<typeof parseConfig>;
  store: CheckoutStore;
  requestApproval: (approval: Record<string, any>) => Promise<unknown>;
  now?: () => number;
}

type ArcCartItem = {
  productId: string | number;
  quantity: number;
  size?: string;
  seatIds?: string[];
};

function formatProductPriceUsdc(value: unknown) {
  if (
    value === null ||
    value === undefined ||
    (typeof value === "string" && value.trim() === "")
  ) {
    return undefined;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return undefined;
  const fixed = numeric.toFixed(2);
  return `${fixed.endsWith(".00") ? fixed.slice(0, -3) : fixed} USDC`;
}
const amount = (value: number) =>
  Number(value).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");

function customerFields(input: Record<string, unknown> = {}) {
  const result: Record<string, string> = {};
  for (const key of [
    "name",
    "email",
    "phone",
    "address",
    "city",
    "province",
    "country",
  ]) {
    const value = typeof input[key] === "string" ? input[key].trim() : "";
    if (value) result[key] = value.slice(0, 200);
  }
  if (result.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result.email))
    throw new BuyerApiError(
      "Enter a valid email address or leave it blank.",
      400,
      "INVALID_CUSTOMER",
    );
  return result;
}

export class ArcBuyer {
  private api: ArcBuyerOptions["api"];
  private config: ArcBuyerOptions["config"];
  private store: CheckoutStore;
  private requestApproval: ArcBuyerOptions["requestApproval"];
  private now: () => number;
  private products = new Map<string, Record<string, any>>();
  private wallet: ArcBuyerWallet | null = null;
  private locks = new Set<string>();

  constructor({
    api,
    config,
    store,
    requestApproval,
    now = () => Date.now(),
  }: ArcBuyerOptions) {
    this.api = api;
    this.config = config;
    this.store = store;
    this.requestApproval = requestApproval;
    this.now = now;
  }
  setWallet(wallet: ArcBuyerWallet) {
    this.wallet = wallet;
  }
  clearWallet() {
    this.wallet = null;
  }
  async assertLiveWallet(expectedAddress: string) {
    if (!this.wallet?.provider || !this.wallet?.signer)
      throw new BuyerApiError(
        "Load the local Arc burner wallet before continuing.",
        409,
        "ARC_WALLET_NOT_LOADED",
      );
    const [account, network] = await Promise.all([
      this.wallet.signer.getAddress(),
      this.wallet.provider.getNetwork(),
    ]);
    const chainId = Number(network.chainId);
    if (account.toLowerCase() !== expectedAddress.toLowerCase())
      throw new BuyerApiError(
        "The configured burner key changed. Load the matching Arc wallet and prepare a new quote.",
        409,
        "ARC_WALLET_MISMATCH",
      );
    if (chainId !== this.config.chainId)
      throw new BuyerApiError(
        "The local wallet RPC is not connected to Arc Testnet.",
        409,
        "WRONG_CHAIN",
      );
  }
  async searchProducts({
    query,
    buyerCountry,
  }: {
    query: string;
    buyerCountry?: string;
  }) {
    const rows = await this.api.searchProducts({
      query: query.trim().slice(0, 100),
      buyerCountry: buyerCountry?.toUpperCase(),
    });
    const products = await Promise.all(
      rows.slice(0, 10).map(async (row) => {
        const detail = (await this.api.getProduct(row.id))?.data;
        const productUrl = new URL(
          encodeURIComponent(String(row.id)),
          PRODUCT_PAGE_BASE_URL,
        ).toString();
        const price = detail?.price ?? row.price;
        const priceDisplay = formatProductPriceUsdc(price);
        const product = {
          id: row.id,
          productId: row.id,
          productUrl,
          viewProduct: `[View product](${productUrl})`,
          title: detail?.title ?? row.title,
          price,
          priceCurrency: "USDC",
          ...(priceDisplay ? { priceDisplay } : {}),
          quantity: detail?.quantity ?? row.quantity,
          sizes: detail?.sizes ?? row.sizes,
          tenantSlug: detail?.tenantSlug ?? row.tenantSlug,
          store: row.store ?? null,
          storeName: row.store?.name ?? null,
          location: row.store
            ? {
                city: row.store.locationCity ?? null,
                region: row.store.locationRegion ?? null,
                country: row.store.locationCountry ?? null,
              }
            : null,
          ...(detail?.admissionKind
            ? { admissionKind: detail.admissionKind }
            : {}),
          ...(detail?.eventStage ? { eventStage: detail.eventStage } : {}),
          ...(detail?.eventDate ? { eventDate: detail.eventDate } : {}),
        };
        this.products.set(String(row.id), product);
        return product;
      }),
    );
    return products;
  }
  async checkCinemaSeatAvailability({
    productId,
  }: {
    productId: string | number;
  }) {
    const product = (await this.api.getProduct(productId))?.data;
    const screening = product?.cinemaScreening;
    if (!product || product.id !== productId || !screening)
      throw new BuyerApiError(
        "This product is not an available cinema screening.",
        404,
        "NOT_CINEMA_SCREENING",
      );
    const salesClose = Date.parse(screening.salesCloseAt);
    const open =
      screening.status !== "CANCELLED" &&
      Number.isFinite(salesClose) &&
      salesClose > this.now();
    if (screening.seating) {
      const { rows, seatsPerRow } = screening.seating;
      if (
        !Number.isInteger(rows) ||
        rows < 1 ||
        rows > 26 ||
        !Number.isInteger(seatsPerRow) ||
        seatsPerRow < 1 ||
        seatsPerRow > 40 ||
        !Array.isArray(screening.takenSeats)
      )
        throw new BuyerApiError(
          "WRHSE did not return a complete cinema seat map.",
          502,
          "CINEMA_AVAILABILITY_UNAVAILABLE",
        );
      const taken = new Set(screening.takenSeats);
      const all = Array.from({ length: rows }, (_, row) =>
        Array.from(
          { length: seatsPerRow },
          (_, index) => `${String.fromCharCode(65 + row)}${index + 1}`,
        ),
      ).flat();
      const availableSeatIds = open
        ? all.filter((seat) => !taken.has(seat))
        : [];
      return {
        productId,
        title: product.title,
        status: !open
          ? "sales_closed"
          : availableSeatIds.length
            ? "on_sale"
            : "sold_out",
        availableCount: availableSeatIds.length,
        availableSeatIds,
        seating: screening.seating,
        salesCloseAt: screening.salesCloseAt,
      };
    }
    if (!Number.isFinite(product.quantity))
      throw new BuyerApiError(
        "WRHSE did not return general admission availability.",
        502,
        "CINEMA_AVAILABILITY_UNAVAILABLE",
      );
    return {
      productId,
      title: product.title,
      status: !open
        ? "sales_closed"
        : product.quantity > 0
          ? "on_sale"
          : "sold_out",
      availableCount: open ? Math.max(0, product.quantity) : 0,
      seating: null,
      salesCloseAt: screening.salesCloseAt,
    };
  }
  async prepareCheckout({
    items,
    customer = {},
    idempotencyKey = randomUUID(),
  }: {
    items: ArcCartItem[];
    customer?: Record<string, unknown>;
    idempotencyKey?: string;
  }) {
    if (!this.wallet)
      throw new BuyerApiError(
        "Load the local Arc burner wallet before preparing checkout.",
        409,
        "ARC_WALLET_NOT_CONNECTED",
      );
    await this.assertLiveWallet(this.wallet.account);
    if (
      !Array.isArray(items) ||
      !items.length ||
      items.length > MAX_LINES ||
      items.reduce((n, item) => n + item.quantity, 0) > MAX_TOTAL_QTY
    )
      throw new BuyerApiError(
        "A checkout may contain at most 20 product lines and 20 units.",
        400,
        "CART_LIMIT",
      );
    if (
      typeof idempotencyKey !== "string" ||
      idempotencyKey.length < 16 ||
      idempotencyKey.length > 255
    )
      throw new BuyerApiError(
        "idempotencyKey must contain 16–255 characters.",
        400,
        "INVALID_IDEMPOTENCY_KEY",
      );
    const normalizedCustomer = customerFields(customer);
    const selected = items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      ...(item.size ? { size: item.size.trim() } : {}),
      ...(Array.isArray(item.seatIds) && item.seatIds.length
        ? { seatIds: item.seatIds }
        : {}),
    }));
    const productDetails: Record<string, any>[] = [];
    for (const item of selected) {
      if (
        !Number.isInteger(item.quantity) ||
        item.quantity < 1 ||
        item.quantity > 10
      )
        throw new BuyerApiError(
          "Each line must have quantity 1–10.",
          400,
          "INVALID_QUANTITY",
        );
      const detail = (await this.api.getProduct(item.productId))?.data;
      if (
        !detail ||
        detail.id !== item.productId ||
        detail.isDraft ||
        detail.archivedAt ||
        (detail.acceptedPaymentMethods &&
          !detail.acceptedPaymentMethods.includes("USDC"))
      )
        throw new BuyerApiError(
          "A selected product is unavailable or does not accept USDC.",
          400,
          "UNSUPPORTED_PRODUCT",
        );
      productDetails.push(detail);
      if (
        item.seatIds?.length &&
        (detail.admissionKind !== "CINEMA" || !detail.cinemaScreening?.seating)
      )
        throw new BuyerApiError(
          "Seat IDs can only be used for reserved-seat cinema screenings.",
          400,
          "CINEMA_SEATS_INVALID",
        );
      if (
        detail.admissionKind === "CINEMA" &&
        detail.cinemaScreening?.seating
      ) {
        const ids: string[] = item.seatIds ?? [];
        if (
          ids.length !== item.quantity ||
          new Set(ids).size !== ids.length ||
          ids.some((id) => !/^[A-Z](?:[1-9]|[1-3]\d|40)$/.test(id))
        )
          throw new BuyerApiError(
            "Choose one valid, unique available seat for every cinema ticket.",
            400,
            "CINEMA_SEATS_INVALID",
          );
        const available = await this.checkCinemaSeatAvailability({
          productId: item.productId,
        });
        if (ids.some((id) => !available.availableSeatIds?.includes(id)))
          throw new BuyerApiError(
            "One or more selected seats are no longer available. Refresh the seat map and choose again.",
            409,
            "CINEMA_SEAT_UNAVAILABLE",
          );
      }
    }
    if (
      productDetails.some((product) => product.admissionKind === "CINEMA") &&
      (selected.length !== 1 ||
        productDetails.filter((product) => product.admissionKind === "CINEMA")
          .length !== 1)
    )
      throw new BuyerApiError(
        "Check out one cinema screening per checkout.",
        400,
        "CINEMA_SEPARATE_CHECKOUT",
      );
    const { chains } = await this.api.checkoutChains(
      selected.map((item) => item.productId),
    );
    const arc = chains.find(
      (entry) =>
        entry.chainId === this.config.chainId && entry.enabled && entry.ready,
    );
    if (!arc?.rpcUrl)
      throw new BuyerApiError(
        "Arc Testnet is not enabled and ready for this merchant.",
        503,
        "CHAIN_NOT_READY",
      );
    const response = await this.api.createIntent({
      checkoutProtocol: 1,
      customer: normalizedCustomer,
      lineItems: selected,
      idempotencyKey,
      paymentMethod: "USDC",
      paymentChain: this.config.chain,
      walletAddress: this.wallet.account,
    });
    const intent = response?.intentId ? response : response?.data;
    validateArcIntent(intent, {
      chainId: this.config.chainId,
      usdc: this.config.usdc,
      payer: this.wallet.account,
      now: this.now(),
    });
    const quotedTotal = Number(intent.breakdown?.total);
    const totalUnitsFromBreakdown = Number.isFinite(quotedTotal)
      ? BigInt(Math.round(quotedTotal * 1_000_000))
      : -1n;
    const quotedItemsCents = Array.isArray(intent.catalogItems)
      ? intent.catalogItems.reduce(
        (sum: number, item: Record<string, any>) =>
            sum +
            Math.round(Number(item.unitPriceUsdc) * 100) *
              Number(item.quantity),
          0,
        )
      : -1;
    if (
      intent.breakdown?.currency !== "USDC" ||
      !Number.isFinite(quotedTotal) ||
      quotedTotal <= 0 ||
      quotedTotal > this.config.maxUsdc ||
      totalUnitsFromBreakdown !== BigInt(intent.amountUnits) ||
      !Number.isSafeInteger(quotedItemsCents) ||
      quotedItemsCents !== Math.round(Number(intent.breakdown.netAmount) * 100)
    )
      throw new BuyerApiError(
        `The Arc quote has invalid prices or exceeds the ${this.config.maxUsdc} USDC checkout limit.`,
        400,
        "INVALID_CHECKOUT_QUOTE",
      );
    const entry = {
      intentId: intent.intentId,
      checkoutToken: intent.checkoutToken,
      idempotencyKey,
      intent,
      walletAddress: this.wallet.account,
      chainId: this.config.chainId,
      customer: normalizedCustomer,
      requestItems: selected,
      status: "prepared",
      createdAt: new Date(this.now()).toISOString(),
    };
    await this.store.save(entry);
    return this.quoteResult(entry);
  }
  quoteResult(entry: ArcCheckoutEntry) {
    return {
      status: entry.status,
      intentId: entry.intentId,
      walletAddress: entry.walletAddress,
      chain: entry.intent.chain,
      network: "Arc Testnet",
      items: entry.intent.catalogItems,
      breakdown: entry.intent.breakdown,
      totalUsdc: entry.intent.breakdown.total,
      expiresAt: entry.intent.expiresAt,
      maximumUsdc: this.config.maxUsdc,
      approvalRequired: true,
    };
  }
  async purchaseCheckout(intentId: string) {
    if (this.locks.size)
      throw new BuyerApiError(
        "Another Arc wallet transaction is already in progress.",
        409,
        "CHECKOUT_IN_PROGRESS",
      );
    this.locks.add(intentId);
    try {
      const entry = this.store.get(intentId);
      if (!entry)
        throw new BuyerApiError(
          "Checkout not found in local recovery state.",
          404,
          "CHECKOUT_NOT_FOUND",
        );
      if (entry.status === "completed") return entry.result;
      if (
        entry.status === "payment_pending" ||
        entry.status === "paid_order_pending" ||
        entry.status === "approval_pending"
      )
        return this.recoverCheckout(intentId);
      if (!new Set(["prepared", "approval_ready"]).has(entry.status))
        return this.recoverCheckout(intentId);
      if (
        !this.wallet ||
        this.wallet.account.toLowerCase() !== entry.walletAddress.toLowerCase()
      )
        throw new BuyerApiError(
          "Load the same local Arc burner wallet used to prepare this quote.",
          409,
          "ARC_WALLET_MISMATCH",
        );
      await this.assertLiveWallet(entry.walletAddress);
      if (Date.parse(entry.intent.expiresAt) <= this.now()) {
        if (entry.status !== "approval_ready") {
          entry.status = "expired";
          await this.store.save(entry);
        }
        throw new BuyerApiError(
          entry.status === "approval_ready"
            ? "This Arc quote expired with an allowance still set. Call recover_checkout to review and revoke it before preparing another checkout."
            : "This Arc quote expired. Prepare a new checkout.",
          409,
          "QUOTE_EXPIRED",
        );
      }
      validateArcIntent(entry.intent, {
        chainId: this.config.chainId,
        usdc: this.config.usdc,
        routerAddress: this.config.routerAddress,
        authorizerAddress: this.config.quoteAuthorizer,
        payer: this.wallet.account,
        now: this.now(),
      });
      try {
        await checkArcFunds(
          this.wallet.provider,
          entry.intent,
          this.wallet.account,
        );
      } catch (error) {
        if (error instanceof ArcFundsError)
          throw new BuyerApiError(error.message, 400, error.code);
        throw error;
      }
      const recipients = entry.intent.transfers.map(
        (leg: Record<string, any>) =>
          `${leg.to}: ${amount(Number(BigInt(leg.amountUnits)) / 1_000_000)} USDC`,
      );
      const approved = await this.requestApproval({
        kind: "purchase",
        entry,
        recipients,
      });
      if (!approved)
        throw new BuyerApiError(
          "Purchase declined; no payment was sent.",
          400,
          "PURCHASE_DECLINED",
        );
      await this.assertLiveWallet(entry.walletAddress);

      let allowance = await readArcAllowance(
        this.wallet.provider,
        entry.intent,
        this.wallet.account,
      );
      const total = BigInt(entry.intent.amountUnits);
      if (allowance !== total && allowance !== 0n) {
        const reset = await this.submitArcApproval(entry, 0n, "reset");
        if (reset !== "confirmed") return this.approvalPendingResult(entry);
        allowance = 0n;
      }
      if (allowance !== total) {
        const set = await this.submitArcApproval(entry, total, "set");
        if (set !== "confirmed") return this.approvalPendingResult(entry);
      }

      const paymentRequest = {
        from: this.wallet.account,
        to: entry.intent.paymentContract,
        data: entry.intent.routerCallData,
        value: 0n,
      };
      try {
        const [gasLimit, feeData, gasBalance] = await Promise.all([
          this.wallet.provider.estimateGas(paymentRequest),
          this.wallet.provider.getFeeData(),
          this.wallet.provider.getBalance(this.wallet.account),
        ]);
        const maxFeePerGas = feeData.maxFeePerGas ?? feeData.gasPrice;
        if (!maxFeePerGas || gasBalance < gasLimit * maxFeePerGas)
          throw new BuyerApiError(
            "The burner wallet does not have enough native USDC for the router payment fee. Top it up or clear the exact allowance; no payment transaction was sent.",
            400,
            "INSUFFICIENT_ARC_GAS",
          );
      } catch (error) {
        entry.status = "approval_ready";
        await this.store.save(entry);
        if (error instanceof BuyerApiError) throw error;
        throw new BuyerApiError(
          "Could not verify the router transaction and its network fee. No payment transaction was sent; the exact quote allowance remains set.",
          503,
          "PAYMENT_PREFLIGHT_FAILED",
        );
      }

      entry.status = "payment_pending";
      entry.paymentRequestedAt = new Date(this.now()).toISOString();
      await this.store.save(entry);
      let transaction;
      try {
        transaction = await this.wallet.signer.sendTransaction({
          ...paymentRequest,
        });
      } catch (error) {
        const failure =
          typeof error === "object" && error !== null
            ? (error as Record<string, any>)
            : {};
        if (failure.code === "INSUFFICIENT_FUNDS") {
          entry.status = "approval_ready";
          await this.store.save(entry);
          throw new BuyerApiError(
            "The burner wallet cannot cover the Arc router transaction fee. No router payment was submitted; the exact allowance remains set. Fund the wallet or revoke the allowance.",
            400,
            "INSUFFICIENT_ARC_GAS",
          );
        }
        throw new BuyerApiError(
          "The router payment submission is uncertain. Call recover_checkout; do not pay again.",
          503,
          "PAYMENT_PENDING",
        );
      }
      entry.signature = transaction.hash;
      await this.store.save(entry);
      let receipt;
      try {
        receipt = await this.wallet.provider.waitForTransaction(
          transaction.hash,
          1,
          90_000,
        );
      } catch (error) {
        const failure =
          typeof error === "object" && error !== null
            ? (error as Record<string, any>)
            : {};
        receipt = failure.receipt ?? null;
      }
      if (!receipt) return this.recoverCheckout(intentId);
      if (receipt.status !== 1) {
        entry.status = "approval_ready";
        delete entry.signature;
        await this.store.save(entry);
        throw new BuyerApiError(
          "The Arc router transaction reverted; no payment was completed. The exact quote allowance remains set. Call purchase_checkout to retry before the quote expires, or let WRHSE support know if it keeps reverting.",
          400,
          "PAYMENT_REVERTED",
        );
      }
      return this.recoverCheckout(intentId);
    } finally {
      this.locks.delete(intentId);
    }
  }
  async submitArcApproval(
    entry: ArcCheckoutEntry,
    approval: bigint,
    stage: string,
  ) {
    const wallet = this.wallet;
    if (!wallet)
      throw new BuyerApiError(
        "Load the local Arc burner wallet before continuing.",
        409,
        "ARC_WALLET_NOT_LOADED",
      );
    entry.status = "approval_pending";
    entry.approvalStage = stage;
    entry.approvalRequestedAt = new Date(this.now()).toISOString();
    await this.store.save(entry);
    let transaction;
    try {
      transaction = await wallet.signer.sendTransaction({
        to: entry.intent.tokenIdentifier,
        data: arcApprovalData(entry.intent, approval),
        value: 0n,
      });
    } catch {
      return "pending";
    }
    entry.approvalHash = transaction.hash;
    await this.store.save(entry);
    let receipt;
    try {
      receipt = await wallet.provider.waitForTransaction(
        transaction.hash,
        1,
        90_000,
      );
    } catch (error) {
      const failure =
        typeof error === "object" && error !== null
          ? (error as Record<string, any>)
          : {};
      receipt = failure.receipt ?? null;
    }
    if (!receipt) return "pending";
    if (receipt.status !== 1) {
      entry.status =
        stage === "reset"
          ? "prepared"
          : stage === "revoke"
            ? (entry.allowanceRevokeReturnStatus ?? "prepared")
            : "approval_ready";
      delete entry.approvalHash;
      delete entry.allowanceRevokeReturnStatus;
      await this.store.save(entry);
      throw new BuyerApiError(
        "The Arc USDC allowance transaction reverted; no router payment was sent.",
        400,
        "APPROVAL_REVERTED",
      );
    }
    if (stage === "reset") {
      entry.status = "prepared";
      delete entry.approvalHash;
      delete entry.approvalStage;
    } else if (stage === "revoke") {
      entry.status = entry.allowanceRevokeReturnStatus ?? "prepared";
      delete entry.allowanceRevokeReturnStatus;
      delete entry.approvalHash;
      delete entry.approvalStage;
    } else {
      entry.status = "approval_ready";
    }
    await this.store.save(entry);
    return "confirmed";
  }
  approvalPendingResult(entry: ArcCheckoutEntry) {
    return {
      status: "approval_pending",
      intentId: entry.intentId,
      transactionHash: entry.approvalHash ?? null,
      message:
        entry.approvalStage === "revoke"
          ? "The allowance revocation is not confirmed yet. Call recover_checkout; no router payment has been submitted."
          : entry.approvalStage === "reset"
            ? "The previous allowance reset is not confirmed yet. Call recover_checkout; no router payment has been submitted."
          : "The exact USDC router allowance is not confirmed yet. Call recover_checkout; no router payment has been submitted.",
    };
  }
  async revokeArcAllowance(intentId: string) {
    if (this.locks.size)
      throw new BuyerApiError(
        "Another Arc wallet transaction is already in progress.",
        409,
        "CHECKOUT_IN_PROGRESS",
      );
    this.locks.add(`revoke:${intentId}`);
    try {
      const entry = this.store.get(intentId);
      if (!entry)
        throw new BuyerApiError(
          "Checkout not found in local recovery state.",
          404,
          "CHECKOUT_NOT_FOUND",
        );
      if (
        ["payment_pending", "paid_order_pending", "approval_pending"].includes(
          entry.status,
        )
      )
        throw new BuyerApiError(
          "Resolve the pending checkout with recover_checkout before changing its USDC allowance.",
          409,
          "CHECKOUT_PENDING",
        );
      if (!this.wallet || this.wallet.account.toLowerCase() !== entry.walletAddress.toLowerCase())
        throw new BuyerApiError(
          "Load the same local Arc burner wallet used for this checkout.",
          409,
          "ARC_WALLET_MISMATCH",
        );
      await this.assertLiveWallet(entry.walletAddress);
      const allowance = await readArcAllowance(
        this.wallet.provider,
        entry.intent,
        entry.walletAddress,
      );
      if (allowance === 0n)
        return { status: "allowance_zero", intentId, allowanceUsdc: "0" };
      const approved = await this.requestApproval({
        kind: "revoke",
        entry,
        allowance,
        recipients: [],
      });
      if (!approved)
        throw new BuyerApiError(
          "Allowance revocation declined; no transaction was sent.",
          400,
          "REVOCATION_DECLINED",
        );
      entry.allowanceRevokeReturnStatus = entry.status;
      const submitted = await this.submitArcApproval(entry, 0n, "revoke");
      if (submitted !== "confirmed") return this.approvalPendingResult(entry);
      return {
        status: "allowance_revoked",
        intentId,
        allowanceUsdc: amount(Number(allowance) / 1_000_000),
      };
    } finally {
      this.locks.delete(`revoke:${intentId}`);
    }
  }
  async recoverCheckout(intentId: string) {
    const entry = this.store.get(intentId);
    if (!entry)
      throw new BuyerApiError(
        "Checkout not found in local recovery state.",
        404,
        "CHECKOUT_NOT_FOUND",
      );
    if (entry.status === "completed") return entry.result;
    if (entry.status === "approval_pending") {
      if (!this.wallet || this.wallet.account.toLowerCase() !== entry.walletAddress.toLowerCase())
        return this.approvalPendingResult(entry);
      let receipt: Awaited<
        ReturnType<typeof this.wallet.provider.getTransactionReceipt>
      > = null;
      if (entry.approvalHash) {
        try {
          receipt = await this.wallet.provider.getTransactionReceipt(entry.approvalHash);
        } catch {}
      }
      if (!receipt) {
        let allowance: bigint | null = null;
        try {
          allowance = await readArcAllowance(
            this.wallet.provider,
            entry.intent,
            entry.walletAddress,
          );
          if (
            entry.approvalStage !== "revoke" &&
            allowance === BigInt(entry.intent.amountUnits)
          ) {
            entry.status = "approval_ready";
            await this.store.save(entry);
            return {
              status: "approval_ready",
              intentId,
              message:
                "The exact allowance is confirmed. No router payment was sent; call purchase_checkout to approve the payment step.",
            };
          }
          if (allowance === 0n && entry.approvalStage === "revoke") {
            entry.status = entry.allowanceRevokeReturnStatus ?? "prepared";
            delete entry.allowanceRevokeReturnStatus;
            delete entry.approvalHash;
            delete entry.approvalStage;
            await this.store.save(entry);
            return {
              status: "allowance_revoked",
              intentId,
              message: "The router allowance is zero. No payment was sent.",
            };
          }
        } catch {}
        try {
          const [latestNonce, pendingNonce, pendingTransaction] =
            await Promise.all([
              this.wallet.provider.getTransactionCount(entry.walletAddress, "latest"),
              this.wallet.provider.getTransactionCount(entry.walletAddress, "pending"),
              entry.approvalHash
                ? this.wallet.provider.getTransaction(entry.approvalHash)
                : Promise.resolve(null),
            ]);
          if (latestNonce === pendingNonce && !pendingTransaction) {
            entry.status = "prepared";
            delete entry.approvalHash;
            delete entry.approvalStage;
            await this.store.save(entry);
            return {
              status: "approval_not_submitted",
              intentId,
              message:
                "No allowance transaction is pending and no payment was sent. Call purchase_checkout to try again.",
            };
          }
        } catch {}
        return this.approvalPendingResult(entry);
      }
      if (receipt.status !== 1) {
        entry.status =
          entry.approvalStage === "revoke"
            ? (entry.allowanceRevokeReturnStatus ?? "prepared")
            : "prepared";
        delete entry.allowanceRevokeReturnStatus;
        delete entry.approvalHash;
        delete entry.approvalStage;
        await this.store.save(entry);
        return {
          status: "approval_failed",
          intentId,
          message:
            "The USDC allowance transaction reverted. No router payment was sent; call purchase_checkout to try again.",
        };
      }
      if (entry.approvalStage === "reset") {
        entry.status = "prepared";
        delete entry.approvalHash;
        delete entry.approvalStage;
        await this.store.save(entry);
        return {
          status: "approval_reset",
          intentId,
          message:
            "The previous router allowance was cleared. No payment was sent; call purchase_checkout to continue.",
        };
      }
      if (entry.approvalStage === "revoke") {
        entry.status = entry.allowanceRevokeReturnStatus ?? "prepared";
        delete entry.allowanceRevokeReturnStatus;
        delete entry.approvalHash;
        delete entry.approvalStage;
        await this.store.save(entry);
        return {
          status: "allowance_revoked",
          intentId,
          message: "The router allowance is zero. No payment was sent.",
        };
      }
      entry.status = "approval_ready";
      await this.store.save(entry);
      return {
        status: "approval_ready",
        intentId,
        message:
          "The exact allowance is confirmed. No router payment was sent; call purchase_checkout to approve the payment step.",
      };
    }
    if (entry.status === "approval_ready" && Date.parse(entry.intent.expiresAt) <= this.now()) {
      const cleanup = await this.revokeArcAllowance(intentId);
      if (cleanup.status === "allowance_revoked" || cleanup.status === "allowance_zero") {
        entry.status = "expired";
        await this.store.save(entry);
      }
      return cleanup;
    }
    if (entry.status === "approval_ready")
      return {
        status: "approval_ready",
        intentId,
        message:
          "The exact quote allowance is set. No router payment was sent; call purchase_checkout to continue.",
      };
    const response = await this.api.checkoutStatus({
      checkoutToken: entry.checkoutToken,
      items: entry.intent.catalogItems,
      ...(entry.signature ? { signature: entry.signature } : {}),
    });
    if (
      response.intentId !== entry.intentId ||
      response.chain !== this.config.chain ||
      response.walletAddress?.toLowerCase() !==
        entry.walletAddress.toLowerCase()
    )
      throw new BuyerApiError(
        "WRHSE returned a status for a different checkout.",
        502,
        "PAYMENT_MISMATCH",
      );
    if (response.status !== "completed" || !response.success)
      return {
        status:
          response.status === "expired" && response.safeToReplace
            ? "expired"
            : "payment_pending",
        intentId,
        signature: response.signature || entry.signature || null,
        message:
          "Payment is not yet confirmed. Do not send another payment; retry recover_checkout.",
      };
    entry.signature = response.signature || entry.signature;
    try {
      const order = await this.api.recordOrder({
        checkoutToken: entry.checkoutToken,
        type: "purchase",
        productIds: [
          ...new Set(
            entry.requestItems.map((item: ArcCartItem) => item.productId),
          ),
        ],
        items: entry.requestItems,
        customer: entry.customer,
        externalOrderId: entry.intentId,
        txSignature: entry.signature,
        walletAddress: entry.walletAddress,
        paymentMethod: "USDC",
      });
      entry.status = "completed";
      entry.order = {
        ...(order?.data ?? order),
        id: (order?.data ?? order)?.id ?? intentId,
        paymentMethod: "USDC",
        completedAt: new Date(this.now()).toISOString(),
      };
      entry.catalogItems = entry.intent.catalogItems;
      entry.total = entry.intent.breakdown.total;
      entry.breakdown = entry.intent.breakdown;
      let receipt;
      try {
        receipt = await saveCheckoutReceipt(entry);
      } catch {
        receipt = {
          status: "failed",
          message:
            "Order completed, but the local PDF receipt could not be saved.",
        };
      }
      const safeOrder = {
        id: entry.order.id,
        paymentMethod: entry.order.paymentMethod,
        // The WRHSE order total is the merchandise subtotal. Keep the legacy
        // field for consumers that already use it, while making the charged
        // amount explicit alongside the complete server quote.
        totalAmount: entry.order.totalAmount,
        itemsSubtotalUsdc: entry.intent.breakdown.netAmount,
        totalPaidUsdc: entry.intent.breakdown.total,
        completedAt: entry.order.completedAt,
      };
      const safeTickets = Array.isArray(entry.order.tickets)
        ? entry.order.tickets.map((ticket: Record<string, any>) => {
            const {
              productTitle,
              productId,
              eventStage,
              eventDate,
              admissionKind,
              cinema,
              seat,
            } = ticket;
            return {
              productTitle,
              productId,
              eventStage,
              eventDate,
              admissionKind,
              cinema,
              seat,
            };
          })
        : undefined;
      const result = {
        status: "completed",
        intentId,
        signature: entry.signature,
        order: safeOrder,
        ...(safeTickets ? { tickets: safeTickets } : {}),
        items: entry.intent.catalogItems,
        breakdown: entry.intent.breakdown,
        itemsSubtotalUsdc: entry.intent.breakdown.netAmount,
        totalUsdc: entry.intent.breakdown.total,
        paymentChain: entry.intent.chain,
        network: "Arc Testnet",
        chainId: this.config.chainId,
        receipt,
      };
      entry.result = result;
      await this.store.save(entry);
      return result;
    } catch {
      entry.status = "paid_order_pending";
      await this.store.save(entry);
      return {
        status: entry.status,
        intentId,
        signature: entry.signature,
        message:
          "Payment is verified but WRHSE has not confirmed the order. Call recover_checkout; do not pay again.",
      };
    }
  }
  async downloadCheckoutReceipt(intentId: string) {
    const entry = this.store.get(intentId);
    if (!entry || entry.status !== "completed" || !entry.order)
      throw new BuyerApiError(
        "A receipt is available only after WRHSE confirms the order.",
        409,
        "RECEIPT_NOT_AVAILABLE",
      );
    if (entry.result?.receipt?.status === "saved") {
      try {
        await access(entry.result.receipt.filePath);
        return entry.result.receipt;
      } catch (error) {
        const failure =
          typeof error === "object" && error !== null
            ? (error as Record<string, any>)
            : {};
        if (failure.code !== "ENOENT") throw error;
      }
    }
    try {
      const receipt = await saveCheckoutReceipt(entry);
      entry.result = { ...entry.result, receipt };
      await this.store.save(entry);
      return receipt;
    } catch {
      throw new BuyerApiError(
        "The local PDF receipt could not be saved. Check the Downloads folder and retry; no payment was attempted.",
        500,
        "RECEIPT_SAVE_FAILED",
      );
    }
  }
}

export function newIdempotencyKey() {
  return randomUUID();
}

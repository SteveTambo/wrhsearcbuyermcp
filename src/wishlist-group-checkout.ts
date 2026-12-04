import { randomUUID } from "node:crypto";
import { BuyerApiError } from "./api.js";

interface WishlistGroupApi {
  getWishlist(): Promise<{ data?: Array<Record<string, any>> }>;
  getWishlistGroups(): Promise<{ data?: Array<Record<string, any>> }>;
  getProduct(id: number): Promise<{ data?: Record<string, any> }>;
}

interface GroupCheckoutBuyer {
  prepareCheckout(input: {
    items: GroupCheckoutSelection[];
    customer?: Record<string, unknown>;
    idempotencyKey: string;
  }): Promise<unknown>;
  checkCinemaSeatAvailability(input: {
    productId: number;
  }): Promise<{ availableSeatIds?: string[] }>;
}

export interface GroupCheckoutSelection {
  productId: number;
  quantity: number;
  size?: string;
  seatIds?: string[];
}

interface ProductLine {
  productId: number;
  title: string;
  storeSlug: string;
  storeName: string;
  admissionKind?: string;
  sizes: string[];
  item: GroupCheckoutSelection;
}

function sizeOptions(value: unknown): string[] {
  if (Array.isArray(value))
    return value.filter((size): size is string => typeof size === "string");
  if (value && typeof value === "object") return Object.keys(value);
  return [];
}

export async function prepareWishlistGroupCheckouts({
  api,
  buyer,
  groupName,
  storeTenantSlug,
  selections = [],
  customer,
}: {
  api: WishlistGroupApi;
  buyer: GroupCheckoutBuyer;
  groupName: string;
  storeTenantSlug?: string;
  selections?: GroupCheckoutSelection[];
  customer?: Record<string, unknown>;
}) {
  const [wishlistResponse, groupsResponse] = await Promise.all([
    api.getWishlist(),
    api.getWishlistGroups(),
  ]);
  const normalizedName = groupName.trim().toLocaleLowerCase();
  const matchingGroups = (groupsResponse?.data ?? []).filter(
    (group: Record<string, unknown>) =>
      typeof group.name === "string" &&
      group.name.trim().toLocaleLowerCase() === normalizedName,
  );
  if (matchingGroups.length !== 1)
    throw new BuyerApiError(
      matchingGroups.length
        ? `Wishlist group "${groupName}" is ambiguous.`
        : `Wishlist group "${groupName}" was not found.`,
      404,
      "WISHLIST_GROUP_NOT_FOUND",
    );
  const group = matchingGroups[0];
  const savedProducts = (wishlistResponse?.data ?? []).filter(
    (item: Record<string, unknown>) =>
      item.type === "product" && item.groupId === group.id,
  );
  if (!savedProducts.length)
    throw new BuyerApiError(
      `Wishlist group "${groupName}" has no available products.`,
      404,
      "WISHLIST_GROUP_EMPTY",
    );

  const ids = savedProducts.map((item: Record<string, unknown>) => {
    const productId = Number(item.id);
    if (!Number.isSafeInteger(productId) || productId < 1)
      throw new BuyerApiError(
        "A wishlist product has an invalid ID.",
        502,
        "INVALID_WISHLIST_PRODUCT",
      );
    return productId;
  });
  const selectionsById = new Map<number, GroupCheckoutSelection>();
  for (const selection of selections) {
    if (!ids.includes(selection.productId) || selectionsById.has(selection.productId))
      throw new BuyerApiError(
        "Selections must identify distinct products in the chosen wishlist group.",
        400,
        "INVALID_GROUP_SELECTION",
      );
    selectionsById.set(selection.productId, selection);
  }

  const lines: ProductLine[] = await Promise.all(
    savedProducts.map(async (saved: Record<string, any>, index: number) => {
      const productId = ids[index];
      const detail = (await api.getProduct(productId))?.data;
      if (
        !detail ||
        Number(detail.id) !== productId ||
        typeof detail.tenantSlug !== "string" ||
        !detail.tenantSlug
      )
        throw new BuyerApiError(
          "WRHSE could not verify the store for a wishlist product.",
          502,
          "WISHLIST_STORE_UNAVAILABLE",
        );
      const selection = selectionsById.get(productId);
      return {
        productId,
        title: String(detail.title ?? saved.title ?? `Product ${productId}`),
        storeSlug: detail.tenantSlug,
        storeName: String(
          detail.store?.name ??
            detail.storeName ??
            saved.storeName ??
            detail.vendor ??
            detail.tenantSlug,
        ),
        admissionKind: detail.admissionKind,
        sizes: sizeOptions(detail.sizes),
        item: {
          productId,
          quantity: selection?.quantity ?? 1,
          ...(selection?.size ? { size: selection.size } : {}),
          ...(selection?.seatIds ? { seatIds: selection.seatIds } : {}),
        },
      };
    }),
  );

  const checkoutLines =
    storeTenantSlug !== undefined
      ? lines.filter((line) => line.storeSlug === storeTenantSlug)
      : lines;
  if (storeTenantSlug !== undefined && !checkoutLines.length)
    throw new BuyerApiError(
      `Wishlist group "${group.name}" has no products from store "${storeTenantSlug}".`,
      404,
      "WISHLIST_STORE_NOT_IN_GROUP",
    );
  if (
    [...selectionsById.keys()].some(
      (productId) =>
        !checkoutLines.some((line) => line.productId === productId),
    )
  )
    throw new BuyerApiError(
      "Selections must identify distinct products in the chosen wishlist store group.",
      400,
      "INVALID_GROUP_SELECTION",
    );

  const missingSelections: Array<Record<string, unknown>> = [];
  for (const line of checkoutLines) {
    if (line.sizes.length && !line.item.size) {
      missingSelections.push({
        productId: line.productId,
        title: line.title,
        storeName: line.storeName,
        required: "size",
        availableSizes: line.sizes,
      });
    } else if (line.item.size && line.sizes.length && !line.sizes.includes(line.item.size)) {
      missingSelections.push({
        productId: line.productId,
        title: line.title,
        storeName: line.storeName,
        required: "valid_size",
        availableSizes: line.sizes,
      });
    }

    if (
      line.admissionKind === "CINEMA" &&
      !line.item.seatIds?.length
    ) {
      const availability = await buyer.checkCinemaSeatAvailability({
        productId: line.productId,
      });
      if (Array.isArray(availability.availableSeatIds)) {
        missingSelections.push({
          productId: line.productId,
          title: line.title,
          storeName: line.storeName,
          required: "seat_selection",
          availableSeatIds: availability.availableSeatIds,
        });
      }
    }
  }
  if (missingSelections.length)
    return {
      status: "needs_user_input" as const,
      groupName: group.name,
      ...(storeTenantSlug !== undefined ? { storeTenantSlug } : {}),
      quantityDefault: "one per product",
      missingSelections,
      checkoutsPrepared: [],
    };

  const byStore = new Map<
    string,
    { storeName: string; merchandise: ProductLine[]; cinema: ProductLine[] }
  >();
  for (const line of checkoutLines) {
    const store =
      byStore.get(line.storeSlug) ??
      { storeName: line.storeName, merchandise: [], cinema: [] };
    if (line.admissionKind === "CINEMA") store.cinema.push(line);
    else store.merchandise.push(line);
    byStore.set(line.storeSlug, store);
  }

  const checkoutGroups: Array<{
    storeSlug: string;
    storeName: string;
    lines: ProductLine[];
  }> = [];
  for (const [storeSlug, store] of byStore) {
    if (store.merchandise.length)
      checkoutGroups.push({
        storeSlug,
        storeName: store.storeName,
        lines: store.merchandise,
      });
    for (const line of store.cinema)
      checkoutGroups.push({
        storeSlug,
        storeName: line.storeName,
        lines: [line],
      });
  }

  const checkoutsPrepared = [];
  for (const checkoutGroup of checkoutGroups) {
    try {
      const quote = await buyer.prepareCheckout({
        items: checkoutGroup.lines.map((line) => line.item),
        customer,
        idempotencyKey: randomUUID(),
      });
      checkoutsPrepared.push({
        status: "prepared",
        store: {
          tenantSlug: checkoutGroup.storeSlug,
          name: checkoutGroup.storeName,
        },
        products: checkoutGroup.lines.map(({ productId, title }) => ({
          productId,
          title,
          quantity:
            checkoutGroup.lines.find((line) => line.productId === productId)
              ?.item.quantity ?? 1,
        })),
        quote,
      });
    } catch (error) {
      checkoutsPrepared.push({
        status: "failed",
        store: {
          tenantSlug: checkoutGroup.storeSlug,
          name: checkoutGroup.storeName,
        },
        products: checkoutGroup.lines.map(({ productId, title }) => ({
          productId,
          title,
        })),
        error: {
          code:
            error instanceof BuyerApiError
              ? error.code
              : "CHECKOUT_PREPARATION_FAILED",
          message:
            error instanceof BuyerApiError
              ? error.message
              : "Could not prepare this store's checkout. No payment was made.",
        },
      });
    }
  }
  return {
    status: checkoutsPrepared.every((checkout) => checkout.status === "prepared")
      ? "prepared"
      : "partial_failure",
    groupName: group.name,
    ...(storeTenantSlug !== undefined ? { storeTenantSlug } : {}),
    quantityDefault: "one per product",
    checkoutsPrepared,
    paymentStatus: "not_paid",
  };
}

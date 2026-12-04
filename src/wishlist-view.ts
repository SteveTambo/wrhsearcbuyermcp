type WishlistRecord = Record<string, unknown>;

interface WishlistStoreGroup {
  tenantSlug: string | null;
  name: string;
  products: WishlistRecord[];
}

function isRecord(value: unknown): value is WishlistRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): WishlistRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function groupWishlistProductsByStore(items: unknown, groups: unknown) {
  const products = records(items).filter(
    (product) => product.type === "product",
  );
  return records(groups)
    .filter(
      (group) => typeof group.id === "string" && typeof group.name === "string",
    )
    .map((group) => {
      const stores = new Map<string, WishlistStoreGroup>();
      for (const product of products) {
        if (product.groupId !== group.id) continue;
        const tenantSlug =
          typeof product.tenantSlug === "string" && product.tenantSlug.trim()
            ? product.tenantSlug.trim()
            : null;
        const storeName =
          typeof product.storeName === "string" && product.storeName.trim()
            ? product.storeName.trim()
            : tenantSlug || "Unknown store";
        const key = tenantSlug
          ? `slug:${tenantSlug}`
          : `name:${storeName.toLocaleLowerCase()}`;
        const store = stores.get(key) ?? {
          tenantSlug,
          name: storeName,
          products: [],
        };
        store.products.push(product);
        stores.set(key, store);
      }

      return {
        ...group,
        stores: [...stores.values()].sort((a, b) =>
          a.name.localeCompare(b.name),
        ),
      };
    });
}

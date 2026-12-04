import test from "node:test";
import assert from "node:assert/strict";
import { prepareWishlistGroupCheckouts } from "../src/wishlist-group-checkout.js";
import { groupWishlistProductsByStore } from "../src/wishlist-view.js";

test("groups products under wishlist groups by canonical store", () => {
  const grouped = groupWishlistProductsByStore(
    [
      {
        type: "product",
        id: "1",
        groupId: "to-buy",
        tenantSlug: "shop-a",
        storeName: "Shop A",
      },
      {
        type: "product",
        id: "2",
        groupId: "to-buy",
        tenantSlug: "shop-a",
        storeName: "Shop A Vendor",
      },
      {
        type: "product",
        id: "3",
        groupId: "gift-ideas",
        tenantSlug: "shop-b",
        storeName: "Shop B",
      },
    ],
    [
      { id: "to-buy", name: "To buy" },
      { id: "gift-ideas", name: "Gift ideas" },
    ],
  );

  assert.deepEqual(
    grouped.map((group) => ({
      name: group.name,
      stores: group.stores.map((store) => ({
        tenantSlug: store.tenantSlug,
        productIds: store.products.map((product) => product.id),
      })),
    })),
    [
      {
        name: "To buy",
        stores: [{ tenantSlug: "shop-a", productIds: ["1", "2"] }],
      },
      {
        name: "Gift ideas",
        stores: [{ tenantSlug: "shop-b", productIds: ["3"] }],
      },
    ],
  );
});

test("prepares separate quotes for products grouped by canonical store", async () => {
  const products = new Map([
    [1, { id: 1, title: "Boots", tenantSlug: "shop-a", store: { name: "Shop A" } }],
    [2, { id: 2, title: "Hat", tenantSlug: "shop-a", store: { name: "Shop A" } }],
    [3, { id: 3, title: "Book", tenantSlug: "shop-b", store: { name: "Shop B" } }],
  ]);
  const api = {
    async getWishlist() {
      return {
        data: [1, 2, 3].map((id) => ({
          type: "product",
          id: String(id),
          title: `Product ${id}`,
          storeName: `Display ${id}`,
          groupId: "to-buy",
        })),
      };
    },
    async getWishlistGroups() {
      return { data: [{ id: "to-buy", name: "TO BUY" }] };
    },
    async getProduct(id: number) {
      return { data: products.get(id) };
    },
  };
  const calls: Array<{ items: Array<{ productId: number }> }> = [];
  const buyer = {
    async prepareCheckout(input: { items: Array<{ productId: number }> }) {
      calls.push(input);
      return { intentId: `intent-${calls.length}` };
    },
    async checkCinemaSeatAvailability() {
      return { availableSeatIds: [] };
    },
  };

  const result = await prepareWishlistGroupCheckouts({
    api,
    buyer,
    groupName: "to buy",
  });

  assert.deepEqual(
    calls.map(({ items }) => items.map(({ productId }) => productId)),
    [[1, 2], [3]],
  );
  assert.deepEqual(
    result.checkoutsPrepared.map((checkout) => checkout.store.tenantSlug),
    ["shop-a", "shop-b"],
  );
  assert.equal(result.paymentStatus, "not_paid");
});

test("prepares only the selected canonical store group", async () => {
  const products = new Map([
    [1, { id: 1, title: "Boots", tenantSlug: "shop-a" }],
    [2, { id: 2, title: "Book", tenantSlug: "shop-b" }],
  ]);
  const api = {
    async getWishlist() {
      return {
        data: [1, 2].map((id) => ({
          type: "product",
          id: String(id),
          groupId: "to-buy",
        })),
      };
    },
    async getWishlistGroups() {
      return { data: [{ id: "to-buy", name: "To buy" }] };
    },
    async getProduct(id: number) {
      return { data: products.get(id) };
    },
  };
  const calls: number[][] = [];
  const buyer = {
    async prepareCheckout(input: { items: Array<{ productId: number }> }) {
      calls.push(input.items.map(({ productId }) => productId));
      return { intentId: `intent-${calls.length}` };
    },
    async checkCinemaSeatAvailability() {
      return { availableSeatIds: [] };
    },
  };

  const result = await prepareWishlistGroupCheckouts({
    api,
    buyer,
    groupName: "To buy",
    storeTenantSlug: "shop-b",
  });

  assert.deepEqual(calls, [[2]]);
  assert.equal(result.storeTenantSlug, "shop-b");
  assert.deepEqual(
    result.checkoutsPrepared.map((checkout) => checkout.store.tenantSlug),
    ["shop-b"],
  );
});

test("rejects a store that is not in the selected wishlist group", async () => {
  let prepareCalls = 0;
  const api = {
    async getWishlist() {
      return {
        data: [
          {
            type: "product",
            id: "1",
            groupId: "to-buy",
          },
        ],
      };
    },
    async getWishlistGroups() {
      return { data: [{ id: "to-buy", name: "To buy" }] };
    },
    async getProduct(id: number) {
      return { data: { id, tenantSlug: "shop-a" } };
    },
  };
  const buyer = {
    async prepareCheckout() {
      prepareCalls += 1;
      return {};
    },
    async checkCinemaSeatAvailability() {
      return { availableSeatIds: [] };
    },
  };

  await assert.rejects(
    prepareWishlistGroupCheckouts({
      api,
      buyer,
      groupName: "To buy",
      storeTenantSlug: "shop-b",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "WISHLIST_STORE_NOT_IN_GROUP",
  );
  assert.equal(prepareCalls, 0);
});

test("does not prepare any quote before required size or seat choices are supplied", async () => {
  let prepareCalls = 0;
  const api = {
    async getWishlist() {
      return {
        data: [
          {
            type: "product",
            id: "8",
            title: "Dress",
            storeName: "Fashion Shop",
            groupId: "to-buy",
          },
        ],
      };
    },
    async getWishlistGroups() {
      return { data: [{ id: "to-buy", name: "TO BUY" }] };
    },
    async getProduct(id: number) {
      return {
        data: {
          id,
          title: "Dress",
          tenantSlug: "fashion-shop",
          sizes: ["S", "M"],
        },
      };
    },
  };
  const buyer = {
    async prepareCheckout() {
      prepareCalls += 1;
      return {};
    },
    async checkCinemaSeatAvailability() {
      return { availableSeatIds: [] };
    },
  };

  const result = await prepareWishlistGroupCheckouts({
    api,
    buyer,
    groupName: "TO BUY",
  });

  assert.equal(result.status, "needs_user_input");
  assert.equal(result.checkoutsPrepared.length, 0);
  assert.equal(prepareCalls, 0);
});

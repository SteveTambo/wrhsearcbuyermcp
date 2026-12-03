import test from "node:test";
import assert from "node:assert/strict";
import { prepareWishlistGroupCheckouts } from "../src/wishlist-group-checkout.js";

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

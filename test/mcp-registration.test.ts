import test from "node:test";
import assert from "node:assert/strict";
import { ArcBuyer } from "../src/buyer.js";
import { registerArcTools } from "../src/tools.js";

test("registers analytics, wishlist-group and local alert tools", () => {
  const registeredTools = new Map();
  const server = {
    registerTool(name, config, handler) {
      registeredTools.set(name, { config, handler });
    },
  };
  const buyer = new ArcBuyer({
    api: {
      async searchProducts() {
        return [];
      },
      async getProduct() {
        return { data: {} };
      },
    },
    config: {},
    store: {},
    requestApproval: async () => {},
  });
  const api = {
    async getWishlist() {
      return { data: [] };
    },
    async getWishlistGroups() {
      return { data: [] };
    },
    async getProduct() {
      return { data: {} };
    },
  };
  const priceAlerts = {
    async getAnalytics(days, areaName) {
      return { days, areaName };
    },
    async create(input) {
      return { id: "alert-1", ...input };
    },
    list() {
      return [];
    },
    async cancel() {},
  };

  registerArcTools(
    server,
    buyer,
    { active: null },
    async () => {
      throw new Error("not used");
    },
    api,
    priceAlerts,
  );

  for (const name of [
    "get_market_price_analytics",
    "create_recurring_price_alert",
    "list_recurring_price_alerts",
    "cancel_recurring_price_alert",
    "get_wishlist",
    "prepare_wishlist_group_checkouts",
  ]) {
    assert.ok(registeredTools.has(name), `expected ${name} to be registered`);
  }
});

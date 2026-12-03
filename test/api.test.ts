import test from "node:test";
import assert from "node:assert/strict";
import { createWrhseApi } from "../src/api.js";

test("reads public area price trends without sending buyer credentials", async () => {
  const calls = [];
  const api = createWrhseApi("https://api.example.test/api", {
    agentKey: "test-agent-key",
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return Response.json({ generatedAt: "2026-12-03T00:00:00.000Z" });
    },
  });

  await api.getAreaPriceTrends(30);

  assert.equal(
    calls[0].url,
    "https://api.example.test/api/status/price-trends?days=30",
  );
  assert.equal(calls[0].options.headers.Authorization, undefined);
});

test("reads wishlist and groups with the buyer agent credential", async () => {
  const calls = [];
  const api = createWrhseApi("https://api.example.test/api", {
    agentKey: "test-agent-key",
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return Response.json({ data: [] });
    },
  });

  await api.getWishlist();
  await api.getWishlistGroups();

  assert.deepEqual(
    calls.map(({ url }) => url),
    [
      "https://api.example.test/api/agent/wishlist",
      "https://api.example.test/api/agent/wishlist/groups",
    ],
  );
  assert.ok(
    calls.every(
      ({ options }) =>
        options.headers.Authorization === "Bearer test-agent-key",
    ),
  );
});

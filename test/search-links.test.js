import test from "node:test";
import assert from "node:assert/strict";
import { ArcBuyer } from "../src/buyer.js";

test("public product search returns a direct WRHSE product link", async () => {
  const buyer = new ArcBuyer({
    api: {
      async searchProducts() {
        return [{ id: 82, title: "Test product", price: 5.25 }];
      },
      async getProduct() {
        return {
          data: { id: 82, title: "Test product", price: 5.25 },
        };
      },
    },
    config: {},
    store: {},
    requestApproval: async () => {},
  });

  const [product] = await buyer.searchProducts({ query: "test product" });

  assert.equal(product.productUrl, "https://www.wrhse.top/product/82");
  assert.equal(
    product.viewProduct,
    "[View product](https://www.wrhse.top/product/82)",
  );
  assert.equal(product.price, 5.25);
  assert.equal(product.priceCurrency, "USDC");
  assert.equal(product.priceDisplay, "5.25 USDC");
});

import test from "node:test";
import assert from "node:assert/strict";
import { Interface } from "ethers";
import { ArcBuyer } from "../src/buyer.js";
import { parseConfig } from "../src/config.js";
import type { ArcCheckoutEntry, CheckoutStore } from "../src/state-store.js";

const usdc = "0x3600000000000000000000000000000000000000";
const routerAddress = "0x2222222222222222222222222222222222222222";
const walletAddress = "0x1111111111111111111111111111111111111111";
const token = new Interface(["function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);

function fixture(expiry: number) {
  const entry: ArcCheckoutEntry = {
    intentId: "evm:5042002:00000000-0000-4000-8000-000000000001",
    checkoutToken: "test-checkout-token",
    walletAddress,
    status: "approval_ready",
    intent: {
      paymentContract: routerAddress,
      tokenIdentifier: usdc,
      amountUnits: "1000000",
      expiresAt: new Date(expiry).toISOString(),
    },
  };
  const saves: ArcCheckoutEntry[] = [];
  const store = {
    get: (intentId: string) => intentId === entry.intentId ? entry : undefined,
    save: async (value: ArcCheckoutEntry) => { Object.assign(entry, value); saves.push({ ...value }); },
    list: () => [entry],
  } as unknown as CheckoutStore;
  const approvalCalls: Record<string, unknown>[] = [];
  const sentTransactions: Record<string, unknown>[] = [];
  const provider = {
    getNetwork: async () => ({ chainId: 5042002n }),
    call: async () => token.encodeFunctionResult("allowance", [1_000_000n]),
    waitForTransaction: async () => ({ status: 1 }),
  };
  const signer = {
    getAddress: async () => walletAddress,
    sendTransaction: async (transaction: Record<string, unknown>) => {
      sentTransactions.push(transaction);
      return { hash: `0x${"a".repeat(64)}` };
    },
  };
  const config = parseConfig({
    WRHSE_ARC_BUYER_AGENT_KEY: `wrhse_agent_00000000-0000-4000-8000-000000000000.${"a".repeat(43)}`,
    WRHSE_ARC_BUYER_PRIVATE_KEY: `0x${"1".repeat(64)}`,
    WRHSE_ARC_BUYER_ROUTER_ADDRESS: routerAddress,
    WRHSE_ARC_BUYER_QUOTE_AUTHORIZER: "0x3333333333333333333333333333333333333333",
    XDG_STATE_HOME: "C:\\temp",
  });
  const buyer = new ArcBuyer({
    api: {} as never,
    config,
    store,
    requestApproval: async approval => {
      approvalCalls.push(approval);
      return true;
    },
    now: () => Date.now(),
  });
  buyer.setWallet({
    account: walletAddress,
    provider,
    signer,
  } as never);
  return { buyer, entry, approvalCalls, sentTransactions, saves };
}

test("expired approval-ready checkout requests explicit allowance revocation", async () => {
  const { buyer, entry, approvalCalls, sentTransactions } = fixture(Date.now() - 10_000);
  const result = await buyer.recoverCheckout(entry.intentId);
  assert.equal(result.status, "allowance_revoked");
  assert.equal(entry.status, "expired");
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0].kind, "revoke");
  assert.equal(sentTransactions.length, 1);
  assert.equal(sentTransactions[0].to, usdc);
  assert.equal(sentTransactions[0].data, token.encodeFunctionData("approve", [routerAddress, 0n]));
});

test("a live approval-ready quote remains recoverable without revocation", async () => {
  const { buyer, entry, approvalCalls, sentTransactions } = fixture(Date.now() + 60_000);
  const result = await buyer.recoverCheckout(entry.intentId);
  assert.equal(result.status, "approval_ready");
  assert.equal(approvalCalls.length, 0);
  assert.equal(sentTransactions.length, 0);
});

import test from "node:test";
import assert from "node:assert/strict";
import { AbiCoder, Interface, Wallet, id, keccak256 } from "ethers";
import { validateArcIntent } from "../src/arc-payment.js";

const auth = new Wallet(`0x${"1".padStart(64, "0")}`);
const payer = "0x1111111111111111111111111111111111111111";
const routerAddress = "0x2222222222222222222222222222222222222222";
const merchant = "0x3333333333333333333333333333333333333333";
const supplier = "0x4444444444444444444444444444444444444444";
const usdc = "0x3600000000000000000000000000000000000000";
const router = new Interface([
  "function settle(bytes32 intentHash,address payer,uint256 total,uint256 expiry,address[] recipients,uint256[] amounts,bytes signature)",
]);
const types = {
  Checkout: [
    { name: "intentHash", type: "bytes32" },
    { name: "payer", type: "address" },
    { name: "token", type: "address" },
    { name: "total", type: "uint256" },
    { name: "expiry", type: "uint256" },
    { name: "payoutsHash", type: "bytes32" },
  ],
};

async function signedIntent() {
  const intentId = "evm:5042002:00000000-0000-4000-8000-000000000001";
  const intentHash = id(intentId);
  const total = 10_000_000n;
  const expiry = BigInt(Math.floor(Date.now() / 1000) + 60);
  const recipients = [merchant, supplier];
  const amounts = [7_000_000n, 3_000_000n];
  const payoutsHash = keccak256(
    AbiCoder.defaultAbiCoder().encode(["address[]", "uint256[]"], [recipients, amounts]),
  );
  const signature = await auth.signTypedData(
    { name: "WRHSE Arc Settlement", version: "1", chainId: 5042002, verifyingContract: routerAddress },
    types,
    { intentHash, payer, token: usdc, total, expiry, payoutsHash },
  );
  return {
    intentId,
    chain: "evm:5042002",
    chainId: 5042002,
    paymentMode: "arc-router",
    payer,
    tokenIdentifier: usdc,
    paymentContract: routerAddress,
    amountUnits: total.toString(),
    expiresAt: new Date(Number(expiry) * 1000).toISOString(),
    transfers: [
      { to: merchant, amountUnits: amounts[0].toString() },
      { to: supplier, amountUnits: amounts[1].toString() },
    ],
    breakdown: { total: 10 },
    routerCallData: router.encodeFunctionData("settle", [
      intentHash, payer, total, expiry, recipients, amounts, signature,
    ]),
  };
}

const trusted = {
  chainId: 5042002,
  usdc,
  routerAddress,
  authorizerAddress: auth.address,
  payer,
};

test("validates the trusted router, signed quote, payouts and displayed total", async () => {
  const intent = await signedIntent();
  assert.equal(validateArcIntent(intent, trusted), intent);
});

test("rejects a router address that is not pinned by local configuration", async () => {
  const intent = await signedIntent();
  assert.throws(
    () => validateArcIntent({ ...intent, paymentContract: "0x5555555555555555555555555555555555555555" }, trusted),
    /untrusted payment router/,
  );
});

test("rejects an incorrect quote signer and any mismatch in the displayed amount", async () => {
  const intent = await signedIntent();
  assert.throws(
    () => validateArcIntent(intent, { ...trusted, authorizerAddress: "0x5555555555555555555555555555555555555555" }),
    /trusted authorizer/,
  );
  assert.throws(
    () => validateArcIntent({ ...intent, breakdown: { total: 11 } }, trusted),
    /displayed checkout total/,
  );
});

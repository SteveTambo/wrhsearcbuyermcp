import {
  AbiCoder,
  Interface,
  ZeroAddress,
  getAddress,
  id,
  keccak256,
  verifyTypedData,
  type AbstractProvider,
} from "ethers";

const erc20 = new Interface([
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
]);
const router = new Interface([
  "function settle(bytes32 intentHash,address payer,uint256 total,uint256 expiry,address[] recipients,uint256[] amounts,bytes signature)",
]);
const quoteTypes = {
  Checkout: [
    { name: "intentHash", type: "bytes32" },
    { name: "payer", type: "address" },
    { name: "token", type: "address" },
    { name: "total", type: "uint256" },
    { name: "expiry", type: "uint256" },
    { name: "payoutsHash", type: "bytes32" },
  ],
};

export class ArcFundsError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "ArcFundsError";
    this.code = code;
  }
}

export function validateArcIntent(
  intent: Record<string, any>,
  {
    chainId = 5042002,
    usdc = "0x3600000000000000000000000000000000000000",
    routerAddress,
    authorizerAddress,
    payer,
    now = Date.now(),
  }: {
    chainId?: number;
    usdc?: string;
    routerAddress?: string;
    authorizerAddress?: string;
    payer?: string;
    now?: number;
  } = {},
) {
  if (!routerAddress || !authorizerAddress)
    throw new Error("Trusted Arc router and quote-authorizer configuration is required.");
  if (
    !intent ||
    intent.chainId !== chainId ||
    intent.chain !== `evm:${chainId}` ||
    intent.paymentMode !== "arc-router"
  )
    throw new Error("WRHSE did not return an Arc Testnet router quote.");
  if (!payer || getAddress(intent.payer) !== getAddress(payer))
    throw new Error("The Arc quote is bound to a different wallet.");
  if (getAddress(intent.tokenIdentifier) !== getAddress(usdc))
    throw new Error(
      "The quote does not use the configured Arc Testnet USDC contract.",
    );
  if (
    !/^0x[0-9a-fA-F]{40}$/.test(intent.paymentContract || "") ||
    !/^0x[0-9a-fA-F]+$/.test(intent.routerCallData || "")
  )
    throw new Error("The Arc quote is missing its router payment call.");
  if (getAddress(intent.paymentContract) !== getAddress(routerAddress))
    throw new Error("The Arc quote uses an untrusted payment router.");
  if (
    !/^\d+$/.test(String(intent.amountUnits)) ||
    BigInt(intent.amountUnits) <= 0n
  )
    throw new Error("The Arc quote has an invalid USDC amount.");
  if (Date.parse(intent.expiresAt) <= now)
    throw new Error("WRHSE returned an expired Arc quote.");
  if (
    !Array.isArray(intent.transfers) ||
    !intent.transfers.length ||
    intent.transfers.some(
      (leg) =>
        !/^0x[0-9a-fA-F]{40}$/.test(leg.to || "") ||
        !/^\d+$/.test(String(leg.amountUnits)),
    )
  )
    throw new Error("The Arc quote contains invalid payout legs.");
  const decoded = router.decodeFunctionData("settle", intent.routerCallData);
  if (
    String(decoded.intentHash).toLowerCase() !==
    id(intent.intentId).toLowerCase()
  )
    throw new Error("The Arc router call is not bound to this WRHSE intent.");
  if (
    !payer ||
    getAddress(decoded.payer) !== getAddress(payer) ||
    BigInt(decoded.total) !== BigInt(intent.amountUnits)
  )
    throw new Error(
      "The Arc router call does not match the quote payer or total.",
    );
  const recipients = [...decoded.recipients].map(getAddress);
  const amounts = [...decoded.amounts].map(String);
  if (
    recipients.length !== intent.transfers.length ||
    amounts.length !== intent.transfers.length ||
    intent.transfers.some(
      (leg, index) =>
        recipients[index] === ZeroAddress ||
        recipients.indexOf(recipients[index]) !== index ||
        recipients[index] !== getAddress(leg.to) ||
        amounts[index] !== String(leg.amountUnits),
    ) ||
    amounts.reduce((sum, amount) => sum + BigInt(amount), 0n) !==
      BigInt(intent.amountUnits)
  )
    throw new Error(
      "The Arc router call payouts do not match the displayed quote recipients.",
    );
  if (!decoded.signature || decoded.signature === "0x")
    throw new Error("The Arc router call has no IVANA quote signature.");
  if (
    intent.expiry !== undefined &&
    BigInt(decoded.expiry) !== BigInt(intent.expiry)
  )
    throw new Error("The Arc router call expiry does not match the quote.");
  if (
    BigInt(decoded.expiry) !==
    BigInt(Math.floor(Date.parse(intent.expiresAt) / 1000))
  )
    throw new Error(
      "The Arc router call expiry does not match the displayed expiry.",
    );
  const displayCents = Math.round(Number(intent.breakdown?.total) * 100);
  if (
    !Number.isSafeInteger(displayCents) ||
    BigInt(displayCents) * 10_000n !== BigInt(intent.amountUnits)
  )
    throw new Error("The signed Arc total does not match the displayed checkout total.");
  const payoutsHash = keccak256(
    AbiCoder.defaultAbiCoder().encode(["address[]", "uint256[]"], [recipients, amounts]),
  );
  const recoveredAuthorizer = verifyTypedData(
    {
      name: "WRHSE Arc Settlement",
      version: "1",
      chainId,
      verifyingContract: getAddress(routerAddress),
    },
    quoteTypes,
    {
      intentHash: String(decoded.intentHash),
      payer: getAddress(decoded.payer),
      token: getAddress(intent.tokenIdentifier),
      total: BigInt(decoded.total),
      expiry: BigInt(decoded.expiry),
      payoutsHash,
    },
    String(decoded.signature),
  );
  if (recoveredAuthorizer !== getAddress(authorizerAddress))
    throw new Error("The Arc quote signature does not match the trusted authorizer.");
  return intent;
}

export function arcApprovalData(
  intent: Record<string, any>,
  amount: bigint = BigInt(intent.amountUnits),
) {
  const token = getAddress(intent.tokenIdentifier);
  const router = getAddress(intent.paymentContract);
  return erc20.encodeFunctionData("approve", [router, BigInt(amount)]);
}

export async function readArcAllowance(
  provider: AbstractProvider,
  intent: Record<string, any>,
  account: string,
) {
  const data = erc20.encodeFunctionData("allowance", [
    getAddress(account),
    getAddress(intent.paymentContract),
  ]);
  const result = await provider.call({
    to: getAddress(intent.tokenIdentifier),
    data,
  });
  return BigInt(erc20.decodeFunctionResult("allowance", result)[0]);
}

export async function checkArcFunds(
  provider: AbstractProvider,
  intent: Record<string, any>,
  account: string,
) {
  const data = erc20.encodeFunctionData("balanceOf", [getAddress(account)]);
  let balance;
  let gas;
  try {
    [balance, gas] = await Promise.all([
      provider.call({ to: getAddress(intent.tokenIdentifier), data }).then(
        (result) => BigInt(erc20.decodeFunctionResult("balanceOf", result)[0]),
      ),
      provider.getBalance(getAddress(account)),
    ]);
  } catch {
    throw new ArcFundsError(
      "Could not verify the wallet's USDC and network-fee balances. No payment was sent.",
      "BALANCE_CHECK_UNAVAILABLE",
    );
  }
  if (balance < BigInt(intent.amountUnits))
    throw new ArcFundsError(
      "The connected wallet does not have enough Arc Testnet USDC for this quote. No payment was sent.",
      "INSUFFICIENT_USDC",
    );
  if (gas === 0n)
    throw new ArcFundsError(
      "The connected wallet has no Arc Testnet network-fee balance. Fund it before paying. No payment was sent.",
      "INSUFFICIENT_ARC_GAS",
    );
}

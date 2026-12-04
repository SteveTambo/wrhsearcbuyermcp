import { homedir } from "node:os";
import { join } from "node:path";
import { getAddress, Wallet, ZeroAddress } from "ethers";

const ARC_CHAIN_ID = 5042002;
const DEFAULT_API_URL = "https://api.wrhse.top/api";
const ARC_TESTNET_USDC = "0x3600000000000000000000000000000000000000";

function requiredAddress(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  try {
    if (!value) throw new Error("missing");
    const address = getAddress(value);
    if (address === ZeroAddress) throw new Error("zero address");
    return address;
  } catch {
    throw new Error(`${name} must be a non-zero EVM address from the reviewed Arc Testnet deployment.`);
  }
}

function url(value: string, name: string) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL.`);
  }
  if (
    parsed.protocol !== "https:" &&
    !(
      parsed.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(parsed.hostname)
    )
  )
    throw new Error(`${name} must use HTTPS.`);
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new Error(
      `${name} must not contain credentials, a query or fragment.`,
    );
  return parsed.toString().replace(/\/+$/, "");
}

export function parseConfig(env: NodeJS.ProcessEnv = process.env) {
  const agentKey = env.WRHSE_ARC_BUYER_AGENT_KEY?.trim();
  if (
    !agentKey ||
    !/^wrhse_agent_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/i.test(agentKey)
  )
    throw new Error(
      "WRHSE_ARC_BUYER_AGENT_KEY must be a WRHSE agent key with checkout:purchase permission.",
    );
  const privateKey = env.WRHSE_ARC_BUYER_PRIVATE_KEY?.trim();
  if (!privateKey || !/^0x[0-9a-f]{64}$/i.test(privateKey))
    throw new Error(
      "WRHSE_ARC_BUYER_PRIVATE_KEY must be a 32-byte 0x-prefixed EVM private key for a dedicated burner wallet.",
    );
  let walletAddress;
  try {
    walletAddress = new Wallet(privateKey).address;
  } catch {
    throw new Error(
      "WRHSE_ARC_BUYER_PRIVATE_KEY is not a valid EVM private key.",
    );
  }
  const routerAddress = requiredAddress(env, "WRHSE_ARC_BUYER_ROUTER_ADDRESS");
  const quoteAuthorizer = requiredAddress(env, "WRHSE_ARC_BUYER_QUOTE_AUTHORIZER");
  if (routerAddress === ARC_TESTNET_USDC || quoteAuthorizer === ARC_TESTNET_USDC || routerAddress === quoteAuthorizer)
    throw new Error("The Arc router, USDC token and quote authorizer must be distinct addresses.");
  const maxUsdc = Number(env.WRHSE_ARC_BUYER_MAX_USDC ?? "150");
  if (!Number.isFinite(maxUsdc) || maxUsdc <= 0 || maxUsdc > 150)
    throw new Error(
      "WRHSE_ARC_BUYER_MAX_USDC must be greater than 0 and at most 150.",
    );
  const stateRoot =
    env.LOCALAPPDATA ||
    env.XDG_STATE_HOME ||
    join(
      homedir(),
      ...(process.platform === "win32"
        ? ["AppData", "Local"]
        : [".local", "state"]),
    );
  return Object.freeze({
    agentKey,
    privateKey,
    walletAddress,
    apiBaseUrl: url(
      env.WRHSE_ARC_BUYER_API_URL || DEFAULT_API_URL,
      "WRHSE_ARC_BUYER_API_URL",
    ),
    maxUsdc,
    statePath: join(stateRoot, "WRHSE", "arc-buyer-agent", "checkouts.json"),
    chainId: ARC_CHAIN_ID,
    chain: `evm:${ARC_CHAIN_ID}`,
    usdc: ARC_TESTNET_USDC,
    routerAddress,
    quoteAuthorizer,
  });
}

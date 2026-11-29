import { JsonRpcProvider, Wallet } from "ethers";

const ARC_TESTNET_CHAIN_ID = 5042002;

export async function createLocalArcWallet(
  privateKey: string,
  rpcUrl: string,
) {
  let parsed;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    throw new Error("WRHSE returned an invalid Arc RPC URL.");
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))
  )
    throw new Error("The Arc RPC URL must use HTTPS.");
  if (parsed.username || parsed.password)
    throw new Error("The Arc RPC URL must not contain credentials.");

  const provider = new JsonRpcProvider(parsed.toString(), ARC_TESTNET_CHAIN_ID);
  try {
    const network = await provider.getNetwork();
    if (network.chainId !== BigInt(ARC_TESTNET_CHAIN_ID))
      throw new Error("The configured RPC endpoint is not Arc Testnet.");
    const signer = new Wallet(privateKey, provider);
    return {
      provider,
      signer,
      account: signer.address,
      chainId: Number(network.chainId),
    };
  } catch (error) {
    provider.destroy();
    throw error;
  }
}

export function clearLocalArcWallet(
  wallet: Awaited<ReturnType<typeof createLocalArcWallet>> | null | undefined,
) {
  wallet?.provider?.destroy();
}

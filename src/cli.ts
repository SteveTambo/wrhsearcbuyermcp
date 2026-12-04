#!/usr/bin/env node
import { parseConfig } from "./config.js";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { readFile } from "node:fs/promises";
import { registerBuyerMcp } from "./copilot-config.js";
import { registerBuyerCodexMcp } from "./codex-config.js";

const [command, ...args] = process.argv.slice(2);
if (command === "start") {
  await import("./main.js");
} else if (command === "check") {
  const config = parseConfig();
  process.stdout.write(
    JSON.stringify(
      {
        apiBaseUrl: config.apiBaseUrl,
        network: "Arc Testnet",
        chainId: config.chainId,
        usdc: config.usdc,
        routerAddress: config.routerAddress,
        quoteAuthorizer: config.quoteAuthorizer,
        maxUsdc: config.maxUsdc,
        secretsConfigured: true,
      },
      null,
      2,
    ) + "\n",
  );
} else if (command === "setup") {
  for (const name of [
    "WRHSE_ARC_BUYER_AGENT_KEY",
    "WRHSE_ARC_BUYER_PRIVATE_KEY",
    "WRHSE_ARC_BUYER_ROUTER_ADDRESS",
    "WRHSE_ARC_BUYER_QUOTE_AUTHORIZER",
  ]) {
    if (!process.env[name]?.trim())
      throw new Error(
        `${name} is not available in this terminal. Set it as a user environment variable, restart the terminal, then rerun setup.`,
      );
  }
  // Setup must catch malformed credentials before it reports an existing
  // MCP entry as current. In particular, Codex cannot start the server if
  // the EVM key is missing its required 0x prefix.
  parseConfig();
  const client = args[0] || "codex";
  if (!["codex", "copilot"].includes(client))
    throw new Error('Choose a supported client: "codex" or "copilot".');
  const packageJson = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  const register =
    client === "codex" ? registerBuyerCodexMcp : registerBuyerMcp;
  let result = await register({ version: packageJson.version });
  if (!result.configured && result.reason === "already-configured") {
    const prompt = createInterface({ input: stdin, output: stdout });
    try {
      const answer = await prompt.question(
        `A wrhse-arc-buyer MCP entry already exists for ${client}. Replace it? (y/N) `,
      );
      if (/^(y|yes)$/i.test(answer.trim()))
        result = await register({
          version: packageJson.version,
          replaceExisting: true,
        });
    } finally {
      prompt.close();
    }
  }
  if (!result.configured)
    process.stdout.write(
      result.reason === "already-current"
        ? `wrhse-arc-buyer is already configured for ${client} at this version.\n`
        : `Kept the existing wrhse-arc-buyer MCP configuration for ${client}.\n`,
    );
  else
    process.stdout.write(
      `Configured wrhse-arc-buyer for ${client} in ${result.configPath}. Restart ${client === "codex" ? "Codex" : "GitHub Copilot CLI"} to load the Arc buyer tools.\n`,
    );
} else {
  process.stderr.write(
    "Usage: wrhse-arc-buyer-mcp [start|check|setup codex|setup copilot]\n",
  );
  process.exitCode = 2;
}

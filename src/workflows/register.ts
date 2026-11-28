import type { PosterClient } from "./aws.js";
import { assertSingleConfigStyle, parseConfigOrThrow, readConfigText } from "./config-file.js";
import { enforceMcpPolicy, type McpPolicyDeps } from "./mcp-policy-check.js";

export interface RegisterDeps {
  workspace: string;
  root?: string | undefined;
  mcpPolicy?: McpPolicyDeps | undefined;
  poster: PosterClient;
  fetchToken: () => Promise<string>;
  mask: (value: string) => void;
}

export async function registerRepo({
  workspace,
  root,
  mcpPolicy,
  poster,
  fetchToken,
  mask,
}: RegisterDeps) {
  await assertSingleConfigStyle(workspace, root);
  const config = await readConfigText(workspace, root);
  const parsed = parseConfigOrThrow(config);
  const token = await fetchToken();
  mask(token);
  const registered = await poster.call({ operation: "register", token, config });
  // The policy is read once the bot is bound to this repository: the poster refuses the read of
  // a bot with no binding or one bound elsewhere.
  await enforceMcpPolicy(parsed, mcpPolicy);
  return registered;
}

import { type CentaurConfig, formatIssues } from "../config/index.js";
import {
  evaluateMcpPolicy,
  formatApprovals,
  type McpPolicyResult,
  type PolicyLayer,
  type PolicyLayers,
} from "../config/mcp-policy.js";
import { type PolicyLintContext, policyProblems } from "../config/mcp-policy-lint.js";
import { CHAT_SERVER_NAME, IMAGE_SERVER_NAME } from "../mcp/server-config.js";
import type { PosterClient } from "./aws.js";
import { fetchDefaultBranchFile, repoFilePath } from "./default-branch-file.js";
import type { GitHubRequester } from "./resolve.js";

export const MCP_POLICY_FILE = ".centaur/mcp-policy.cedar";

export interface McpPolicyDeps {
  repository: string;
  /** The Centaur root inside the repository (default `.`). */
  root?: string | undefined;
  github: GitHubRequester;
  poster: Pick<PosterClient, "call">;
}

/** The repo-relative path of the policy file for a Centaur root, as a URL path. */
export const mcpPolicyPath = (root = ".") => repoFilePath(root, MCP_POLICY_FILE);

/** Reads the repo layer from the default branch, never the checkout: a turn can run on any branch. */
const fetchRepoPolicy = ({ repository, root, github }: McpPolicyDeps) =>
  fetchDefaultBranchFile(github, repository, root ?? ".", MCP_POLICY_FILE);

/** The global layer is bundled with the poster Lambda; `null` means none is deployed. */
async function fetchGlobalPolicy({ poster }: McpPolicyDeps, bot: string) {
  const { policy } = await poster.call({ operation: "get-mcp-policy", bot });
  return policy ?? undefined;
}

const unreadable = (layer: PolicyLayer) => (error: unknown) => {
  throw new Error(`cannot read the ${layer} operator policy: ${(error as Error).message}`);
};

/** The built-in servers the config turns on, by the config key that enables each. */
const builtInServers = (config: CentaurConfig) => [
  ...(config.chat_tools.scope === "chat" ? [{ name: CHAT_SERVER_NAME, path: "chat_tools" }] : []),
  ...(config.image_generation.enabled
    ? [{ name: IMAGE_SERVER_NAME, path: "image_generation" }]
    : []),
];

/**
 * Whether any MCP tool can be allowed for a turn: a configured server or a built-in one. This
 * decides whether the operator policy is read and the per-call tool gate is installed.
 */
export const hasMcpTools = (config: CentaurConfig) =>
  Object.keys(config.mcp_servers).length > 0 || builtInServers(config).length > 0;

/** The server and tool names a policy's literals are checked against, the built-in servers included. */
export function policyLintContext(config: CentaurConfig): PolicyLintContext {
  const builtIn = builtInServers(config).map(({ name }) => name);
  return {
    servers: [...Object.keys(config.mcp_servers), ...builtIn],
    allowedTools: [...config.allowed_tools, ...builtIn.map((name) => `mcp__${name}__*`)],
  };
}

/** Blocks every server, or the built-in feature switches when the config has no `mcp_servers`. */
const denyAll = (config: CentaurConfig, message: string): McpPolicyResult => {
  const names = Object.keys(config.mcp_servers);
  const paths =
    names.length > 0
      ? names.map((name) => `mcp_servers.${name}`)
      : builtInServers(config).map(({ path }) => path);
  return { issues: paths.map((path) => ({ path, message })), approvals: [] };
};

export async function checkRepositoryMcpPolicy(
  config: CentaurConfig,
  deps: McpPolicyDeps | undefined,
): Promise<McpPolicyResult & { layers?: PolicyLayers; warnings?: string[] }> {
  const servers = config.mcp_servers;
  const builtInOnly = Object.keys(servers).length === 0;
  if (!hasMcpTools(config)) return { issues: [], approvals: [] };
  if (!deps) {
    return builtInOnly
      ? { issues: [], approvals: [] }
      : denyAll(config, "cannot read the operator policy without a GitHub token");
  }
  let layers: PolicyLayers;
  try {
    layers = {
      global: await fetchGlobalPolicy(deps, config.bot).catch(unreadable("global")),
      repo: await fetchRepoPolicy(deps).catch(unreadable("repo")),
    };
  } catch (error) {
    return denyAll(config, (error as Error).message);
  }
  if (layers.global === undefined && layers.repo === undefined) {
    if (builtInOnly) return { issues: [], approvals: [] };
    return denyAll(
      config,
      `no global operator policy and no ${MCP_POLICY_FILE} on the default branch`,
    );
  }
  const { errors, warnings } = policyProblems(layers, policyLintContext(config));
  if (errors.length > 0) {
    return denyAll(
      config,
      `operator policy is invalid: ${errors.map(({ layer, message }) => `${layer}: ${message}`).join("; ")}`,
    );
  }
  return {
    ...evaluateMcpPolicy(config.bot, servers, layers, config.allowed_tools),
    layers,
    warnings: warnings.map(({ layer, message }) => `${layer}: ${message}`),
  };
}

/**
 * Throws unless every server is permitted and both layers validate without warnings. Returns the
 * approvals and the layers read, which are undefined for a config without MCP tools and for one
 * with only built-in servers when no policy layer exists or none can be read without a GitHub token.
 */
export async function enforceMcpPolicy(config: CentaurConfig, deps: McpPolicyDeps | undefined) {
  const { issues, approvals, layers, warnings = [] } = await checkRepositoryMcpPolicy(config, deps);
  if (issues.length > 0) {
    throw new Error(`the config violates the operator policy:\n${formatIssues(issues)}`);
  }
  for (const warning of warnings) console.log(`::warning::operator policy: ${warning}`);
  if (approvals.length > 0) console.log(`::notice::${formatApprovals(approvals)}`);
  return { approvals, layers };
}

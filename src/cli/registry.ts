import { PLATFORMS, type Platform, SLUG_PATTERN } from "../config/index.js";
import { BOTS_ROOT, botPath, parseBotParameter } from "../lambda/connection-paths.js";
import { GITHUB_TOKEN_PARAMETER } from "../lambda/parameters.js";
import type { ParameterStore } from "./parameter-store.js";

export { GITHUB_TOKEN_PARAMETER, type Platform };

export class CliError extends Error {}

export const PLATFORM_NAMES: readonly Platform[] = PLATFORMS;

/** Which secrets `bot add` reads and which it generates, per platform; names are the parameter keys. */
export const PLATFORM_SECRETS = {
  telegram: { prompted: ["token"], generated: ["webhook-secret"] },
  slack: { prompted: ["token", "signing-secret"], generated: [] },
} as const satisfies Record<
  Platform,
  { prompted: readonly string[]; generated: readonly string[] }
>;

export function parseName(kind: string, value: string): string {
  if (!SLUG_PATTERN.test(value)) {
    throw new CliError(
      `Invalid ${kind} name "${value}": use lowercase letters, digits, "-" and "_".`,
    );
  }
  return value;
}

export function parsePlatform(value: string): Platform {
  const platform = PLATFORM_NAMES.find((candidate) => candidate === value);
  if (!platform) {
    throw new CliError(
      `Unknown platform "${value}": expected one of ${PLATFORM_NAMES.join(", ")}.`,
    );
  }
  return platform;
}

export function selectedPlatformIds(options: Record<string, string | boolean | undefined>) {
  const ids = PLATFORM_NAMES.flatMap((platform) => {
    const id = options[platform];
    return id ? [{ platform, id: String(id) }] : [];
  });
  if (ids.length === 0) {
    throw new CliError(`Pass at least one of ${PLATFORM_NAMES.map((p) => `--${p}`).join(", ")}.`);
  }
  return ids;
}

/** The keys stored directly under each connection, per bot; a bot with no connection maps to an empty map. */
export type BotConnections = Map<string, Map<Platform, Set<string>>>;

export async function listBotConnections(
  store: ParameterStore,
  bot?: string,
): Promise<BotConnections> {
  const prefix = bot === undefined ? BOTS_ROOT : botPath(bot);
  const byBot: BotConnections = new Map();
  for (const name of await store.listNames(`${prefix}/`)) {
    const parsed = parseBotParameter(name);
    if (!parsed) continue;
    const connections = byBot.get(parsed.bot) ?? new Map<Platform, Set<string>>();
    byBot.set(parsed.bot, connections);
    if (parsed.platform && parsed.key) {
      connections.set(
        parsed.platform,
        (connections.get(parsed.platform) ?? new Set()).add(parsed.key),
      );
    }
  }
  return byBot;
}

export function selectConnection(
  bot: string,
  connections: Iterable<Platform>,
  requested?: string,
): Platform {
  const platforms = [...connections];
  if (requested !== undefined) {
    const platform = parsePlatform(requested);
    if (!platforms.includes(platform)) {
      throw new CliError(`Bot "${bot}" has no ${platform} connection.`);
    }
    return platform;
  }
  const [only] = platforms;
  if (only === undefined) throw new CliError(`Bot "${bot}" has no connections.`);
  if (platforms.length > 1) {
    throw new CliError(
      `Bot "${bot}" has several connections (${platforms.join(", ")}); pass --platform.`,
    );
  }
  return only;
}

/** The `--platform` value that selects every platform a list command can cover; the default for them. */
export const ALL_PLATFORMS = "all";

async function connectedPlatforms(store: ParameterStore, bot?: string): Promise<Platform[]> {
  const byBot = await listBotConnections(store, bot);
  if (bot !== undefined && !byBot.has(bot)) throw new CliError(`Unknown bot "${bot}".`);
  const connected = [...byBot.values()].flatMap((connections) => [...connections.keys()]);
  return PLATFORM_NAMES.filter((platform) => connected.includes(platform));
}

/**
 * The platforms a list command covers: every one the bot (or, with no bot, any bot) connects on
 * unless `--platform` names a single platform.
 */
export async function requirePlatforms(
  store: ParameterStore,
  bot: string | undefined,
  requested?: string,
): Promise<Platform[]> {
  if (requested !== undefined && requested !== ALL_PLATFORMS) {
    return [parsePlatform(requested)];
  }
  const platforms = await connectedPlatforms(store, bot);
  if (platforms.length === 0) {
    throw new CliError(
      bot === undefined ? "No bot has a connection." : `Bot "${bot}" has no connections.`,
    );
  }
  return platforms;
}

/** The lines each platform renders, led by the platform name when more than one platform is listed. */
export async function linesByPlatform(
  platforms: Platform[],
  render: (platform: Platform) => Promise<string[]>,
): Promise<string[]> {
  const lines: string[] = [];
  for (const platform of platforms) {
    for (const line of await render(platform)) {
      lines.push(platforms.length > 1 ? `${platform}  ${line}` : line);
    }
  }
  return lines;
}

/** Resolves the connection a command acts on: `--platform`, or the bot's only connection. */
export async function requireConnection(
  store: ParameterStore,
  bot: string,
  requested?: string,
): Promise<Platform> {
  const connections = (await listBotConnections(store, bot)).get(bot);
  if (!connections) throw new CliError(`Unknown bot "${bot}".`);
  return selectConnection(bot, connections.keys(), requested);
}

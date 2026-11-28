import { parse } from "yaml";
import type { ZodError, ZodType } from "zod";
import {
  type CentaurConfig,
  centaurConfigSchema,
  type RegisterConfig,
  registerConfigSchema,
} from "./schema.js";

export { PROVIDER_SETTINGS, PROVIDERS, type Provider } from "./providers.js";
export {
  type BotMessages,
  buildThreadId,
  type CentaurConfig,
  CHAT_TOOLS_MAX_MESSAGES,
  CHAT_TOOLS_MAX_THREADS,
  CHAT_TOOLS_SCOPES,
  type ChatToolsConfig,
  type ChatToolsScope,
  CONTEXT_POLICIES,
  type ContextPolicy,
  centaurConfigSchema,
  channelIdOf,
  chatIdOf,
  declaredPlatforms,
  type ExecutionMode,
  type ImageGenerationConfig,
  isRepoRelativePath,
  type McpServer,
  PLATFORMS,
  type Platform,
  type PlatformSettings,
  type PromptTarget,
  platformSettings,
  type RespondTo,
  type SecretRef,
  SLUG_PATTERN,
  slug,
  THREAD_MODES,
  type ThreadMode,
  threadPlatform,
} from "./schema.js";

export interface ConfigIssue {
  path: string;
  message: string;
}

export type ParseResult<T = CentaurConfig> =
  | { ok: true; config: T }
  | { ok: false; issues: ConfigIssue[] };

const formatPath = (path: PropertyKey[]): string =>
  path.reduce<string>(
    (acc, key) =>
      typeof key === "number" ? `${acc}[${key}]` : acc ? `${acc}.${String(key)}` : String(key),
    "",
  ) || "(root)";

const fromZodError = (error: ZodError): ConfigIssue[] =>
  error.issues.map((issue) => ({ path: formatPath(issue.path), message: issue.message }));

function parseWith<T>(schema: ZodType<T>, text: string): ParseResult<T> {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    return {
      ok: false,
      issues: [{ path: "(root)", message: `invalid YAML: ${(error as Error).message}` }],
    };
  }
  const result = schema.safeParse(raw);
  return result.success
    ? { ok: true, config: result.data }
    : { ok: false, issues: fromZodError(result.error) };
}

export const parseCentaurConfig = (text: string) => parseWith(centaurConfigSchema, text);

/** Parses only what the Lambda's `register` needs; see `registerConfigSchema`. */
export const parseRegisterConfig = (text: string): ParseResult<RegisterConfig> =>
  parseWith(registerConfigSchema, text);

export const formatIssues = (issues: ConfigIssue[]): string =>
  issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n");

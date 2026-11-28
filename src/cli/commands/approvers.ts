import type { Command } from "commander";
import {
  adminParameter,
  decodeEntry,
  encodeEntry,
  subjectIdOf,
} from "../../lambda/access-entries.js";
import { isUserId, MAX_APPROVERS } from "../../lambda/approvers.js";
import { approverParameter, approversPrefix } from "../../lambda/connection-paths.js";
import type { CliContext } from "../context.js";
import {
  type PlatformOptions,
  withListPlatformOption,
  withPlatformOption,
} from "../platform-option.js";
import {
  CliError,
  linesByPlatform,
  type Platform,
  requireConnection,
  requirePlatforms,
} from "../registry.js";

export function registerApproversCommands(program: Command, context: CliContext): void {
  const approvers = program
    .command("approvers")
    .description("Manage the users who may decide MCP approvals besides the admin");

  const approversOf = async (bot: string, platform: Platform) => ({
    admin: await context.store.get(adminParameter(platform)),
    names: (await context.store.listNames(approversPrefix(bot, platform))).sort(),
  });

  const connection = async (bot: string, { platform }: PlatformOptions, userId?: string) => {
    const resolved = await requireConnection(context.store, bot, platform);
    if (userId !== undefined && !isUserId(resolved, userId)) {
      throw new CliError(`"${userId}" is not a valid ${resolved} user ID.`);
    }
    return { platform: resolved, ...(await approversOf(bot, resolved)) };
  };

  withListPlatformOption(approvers.command("list <bot>"))
    .description("List the approvers of a bot's connection")
    .action(async (bot: string, options: PlatformOptions) => {
      const platforms = await requirePlatforms(context.store, bot, options.platform);
      const lines = await linesByPlatform(platforms, async (platform) => {
        const { admin, names } = await approversOf(bot, platform);
        const approvals = await Promise.all(
          names.map(async (name) => {
            const { at, approver } = decodeEntry((await context.store.get(name)) ?? "");
            return `${subjectIdOf(name)}  ${at}  added by ${approver ?? "the CLI"}`;
          }),
        );
        return [
          ...(approvals.length > 0 ? approvals : [`No approvers for "${bot}" on ${platform}.`]),
          `The admin (${admin ?? "none"}) is always an approver.`,
        ];
      });
      context.log(lines.join("\n"));
    });

  withPlatformOption(approvers.command("add <bot> <userId>"))
    .description("Authorize a user to decide MCP approvals")
    .action(async (bot: string, userId: string, options: PlatformOptions) => {
      const { platform, admin, names } = await connection(bot, options, userId);
      if (!admin) {
        throw new CliError(
          `No admin is set for ${platform}: approvers have no effect without one. Run "centaur admin set" first.`,
        );
      }
      if (userId === admin) {
        throw new CliError(`${userId} is the admin for ${platform}, who is always an approver.`);
      }
      const parameter = approverParameter(bot, platform, userId);
      if (names.includes(parameter)) {
        context.log(`${userId} is already an approver for bot "${bot}".`);
        return;
      }
      if (names.length >= MAX_APPROVERS) {
        throw new CliError(
          `Bot "${bot}" already has ${MAX_APPROVERS} approvers on ${platform}; remove one first.`,
        );
      }
      await context.store.put(parameter, encodeEntry(), { secure: false });
      context.log(`Added approver ${userId} for bot "${bot}".`);
    });

  withPlatformOption(approvers.command("remove <bot> <userId>"))
    .description("Remove an approver")
    .action(async (bot: string, userId: string, options: PlatformOptions) => {
      const { platform, names } = await connection(bot, options, userId);
      const parameter = approverParameter(bot, platform, userId);
      if (!names.includes(parameter)) throw new CliError(`Approver ${userId} not found.`);
      await context.store.delete([parameter]);
      context.log(`Removed approver ${userId} for bot "${bot}".`);
    });
}

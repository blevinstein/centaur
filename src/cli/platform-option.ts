import type { Command } from "commander";

export interface PlatformOptions {
  platform?: string;
}

/** `--platform` picks one of a bot's connections; it may be omitted when the bot has exactly one. */
export const withPlatformOption = (command: Command): Command =>
  command.option("--platform <platform>", "the connection to act on (required with several)");

/** A list command's `--platform`; without it, or with `all`, the command covers every platform it can. */
export const withListPlatformOption = (command: Command): Command =>
  command.option("--platform <platform>", "the platform to list, or all (the default)");

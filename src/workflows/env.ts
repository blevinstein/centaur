import { SafeError } from "./safe-error.js";

type Env = Record<string, string | undefined>;

export const requireEnv = (name: string, env: Env = process.env) => {
  const value = env[name];
  if (!value) throw new SafeError(`${name} is not set`);
  return value;
};

/** The variable as a positive integer, or `undefined` when it is unset, empty or anything else. */
export const positiveIntEnv = (name: string, env: Env = process.env) => {
  const number = Number(env[name]);
  return Number.isInteger(number) && number > 0 ? number : undefined;
};

/** The variable as a positive number; `undefined` when unset, an error when set to anything else. */
export const optionalPositiveNumberEnv = (name: string, env: Env = process.env) => {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  const number = Number(raw);
  if (!Number.isFinite(number) || number <= 0) {
    throw new SafeError(`${name} is not a positive number`);
  }
  return number;
};

export const requirePositiveIntEnv = (name: string, env: Env = process.env) => {
  const number = positiveIntEnv(name, env);
  if (number === undefined) throw new SafeError(`${name} is not a positive integer`);
  return number;
};

export const githubServerUrl = (env: Env = process.env) =>
  env.GITHUB_SERVER_URL ?? "https://github.com";

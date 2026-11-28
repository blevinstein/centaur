import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfigOrThrow } from "../src/workflows/config-file.js";
import { checkRepositoryMcpPolicy, MCP_POLICY_FILE } from "../src/workflows/mcp-policy-check.js";
import { registerRepo } from "../src/workflows/register.js";
import {
  FORBID_UNLESS_GITHUB,
  fakePolicyGitHub,
  PERMIT_ANY_REMOTE,
  PERMIT_GITHUB,
  PERMIT_WHEN_APPROVED,
  policyPath,
  WORKSPACE_PERMIT_FILES,
} from "./helpers/mcp-policy-fixtures.js";
import {
  configText,
  createFakeAws,
  createWorkspace,
  mcpConfigText,
} from "./helpers/workflow-fixtures.js";

const mcpConfig = () => parseConfigOrThrow(mcpConfigText());
const messages = async (options?: Parameters<typeof fakePolicyGitHub>[0]) =>
  (await checkRepositoryMcpPolicy(mcpConfig(), fakePolicyGitHub(options).deps)).issues.map(
    (issue) => `${issue.path}: ${issue.message}`,
  );

describe("checkRepositoryMcpPolicy", () => {
  it("reads the file at the repository's default branch", async () => {
    const { deps, paths } = fakePolicyGitHub({ policy: PERMIT_ANY_REMOTE, defaultBranch: "trunk" });

    expect((await checkRepositoryMcpPolicy(mcpConfig(), deps)).issues).toEqual([]);
    expect(paths).toEqual(["/repos/octo/sprout", policyPath("trunk")]);
  });

  it.each([
    [".", ""],
    ["apps/garden", "apps/garden/"],
  ])("reads the policy under the root %s", async (root, prefix) => {
    const { deps, paths } = fakePolicyGitHub({ policy: PERMIT_ANY_REMOTE, root });

    await checkRepositoryMcpPolicy(mcpConfig(), deps);

    expect(paths[1]).toBe(policyPath("main", prefix));
  });

  it.each(["../x", "/abs", "a//b", "a\\b"])("rejects the root %s", async (root) => {
    expect(await messages({ policy: PERMIT_ANY_REMOTE, root })).toEqual([
      expect.stringMatching(/Invalid Centaur root/),
    ]);
  });

  it("percent-encodes the default branch name", async () => {
    const { deps, paths } = fakePolicyGitHub({ policy: PERMIT_ANY_REMOTE, defaultBranch: "a/b" });

    await checkRepositoryMcpPolicy(mcpConfig(), deps);

    expect(paths[1]).toBe(policyPath("a%2Fb"));
  });

  it("denies every server when the default branch has no policy file", async () => {
    expect(await messages()).toEqual([
      `mcp_servers.linear: no global operator policy and no ${MCP_POLICY_FILE} on the default branch`,
    ]);
  });

  it.each([500, 503, 403])("fails closed on a %i fetching the file", async (contentsStatus) => {
    expect(await messages({ contentsStatus })).toEqual([
      `mcp_servers.linear: cannot read the repo operator policy: GitHub request failed (${contentsStatus})`,
    ]);
  });

  it("fails closed when the repository lookup fails", async () => {
    expect(await messages({ repositoryStatus: 404 })).toEqual([
      "mcp_servers.linear: cannot read the repo operator policy: GitHub request failed (404)",
    ]);
  });

  it("denies every server when the policy is invalid", async () => {
    expect((await messages({ policy: "permit(" }))[0]).toMatch(
      /^mcp_servers\.linear: operator policy is invalid/,
    );
  });

  it("denies a server the policy does not permit", async () => {
    expect(await messages({ policy: PERMIT_GITHUB })).toEqual([
      "mcp_servers.linear: not permitted by any policy",
    ]);
  });

  it("fetches the global policy through the poster, before reading the repository", async () => {
    const { deps, posterRequests, paths } = fakePolicyGitHub({ globalPolicy: PERMIT_ANY_REMOTE });

    expect((await checkRepositoryMcpPolicy(mcpConfig(), deps)).issues).toEqual([]);
    expect(posterRequests).toEqual([{ operation: "get-mcp-policy", bot: mcpConfig().bot }]);
    expect(paths).toHaveLength(2);
  });

  it("lets the global ceiling forbid what the repo policy permits", async () => {
    expect(
      await messages({ globalPolicy: FORBID_UNLESS_GITHUB, policy: PERMIT_ANY_REMOTE }),
    ).toEqual(["mcp_servers.linear: forbidden by policy global.0"]);
  });

  it("lets a global permit authorize without a repo policy", async () => {
    expect(await messages({ globalPolicy: PERMIT_ANY_REMOTE })).toEqual([]);
  });

  it("fails closed when the poster fails, without reading the repository", async () => {
    const { deps, paths } = fakePolicyGitHub({ posterFails: true, policy: PERMIT_ANY_REMOTE });

    const { issues } = await checkRepositoryMcpPolicy(mcpConfig(), deps);

    expect(issues.map((issue) => issue.message)).toEqual([
      "cannot read the global operator policy: poster get-mcp-policy failed (Error)",
    ]);
    expect(paths).toEqual([]);
  });

  it("fails closed on an invalid global policy", async () => {
    expect(await messages({ globalPolicy: "permit(", policy: PERMIT_ANY_REMOTE })).toEqual([
      expect.stringMatching(/^mcp_servers\.linear: operator policy is invalid: global: /),
    ]);
  });

  it("passes a server that needs approval and names it in approvals", async () => {
    const { deps } = fakePolicyGitHub({ policy: PERMIT_WHEN_APPROVED });

    const { issues, approvals } = await checkRepositoryMcpPolicy(mcpConfig(), deps);

    expect(issues).toEqual([]);
    expect(approvals).toEqual([
      { name: "linear", key: expect.stringMatching(/^linear:[0-9a-f]{16}$/) },
    ]);
  });

  it("denies without GitHub access", async () => {
    expect((await checkRepositoryMcpPolicy(mcpConfig(), undefined)).issues).toHaveLength(1);
  });

  it("never fetches for a config without servers", async () => {
    const { deps, paths, posterRequests } = fakePolicyGitHub();

    expect((await checkRepositoryMcpPolicy(parseConfigOrThrow(configText()), deps)).issues).toEqual(
      [],
    );
    expect(paths).toEqual([]);
    expect(posterRequests).toEqual([]);
  });
});

describe("registerRepo with servers", () => {
  afterEach(() => vi.restoreAllMocks());

  const setup = async (policy: ReturnType<typeof fakePolicyGitHub>["deps"]) => {
    const aws = createFakeAws(() => ({ bot: "sprout", repo: "octo/sprout" }));
    const { root } = await createWorkspace({
      ".centaur.yml": mcpConfigText(),
      ...WORKSPACE_PERMIT_FILES,
    });
    const run = () =>
      registerRepo({
        workspace: root,
        mcpPolicy: policy,
        poster: aws.poster,
        fetchToken: async () => "jwt",
        mask: () => {},
      });
    return { aws, run };
  };

  it("fails after registering when no policy permits the servers", async () => {
    const { aws, run } = await setup(fakePolicyGitHub().deps);

    await expect(run()).rejects.toThrow(
      /mcp_servers\.linear: no global operator policy and no \.centaur\/mcp-policy\.cedar/,
    );
    expect(aws.requests.map((request) => request.operation)).toEqual(["register"]);
  });

  it("reads the global policy only after register has bound the bot", async () => {
    const policy = fakePolicyGitHub({ policy: PERMIT_ANY_REMOTE });
    const { aws, run } = await setup(policy.deps);
    const registeredBeforeRead: string[] = [];
    vi.mocked(policy.deps.poster.call).mockImplementationOnce(async () => {
      registeredBeforeRead.push(...aws.requests.map((request) => request.operation));
      return { policy: null } as never;
    });

    await run();

    expect(registeredBeforeRead).toEqual(["register"]);
    expect(aws.requests.map((request) => request.operation)).toEqual(["register"]);
  });

  it("registers with a notice when a server needs approval", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { aws, run } = await setup(fakePolicyGitHub({ policy: PERMIT_WHEN_APPROVED }).deps);

    await run();

    expect(aws.requests.map((request) => request.operation)).toEqual(["register"]);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/^::notice::.*need admin approval.*linear:[0-9a-f]{16}/),
    );
  });
});

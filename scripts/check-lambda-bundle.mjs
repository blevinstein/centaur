import { readFileSync } from "node:fs";

const runnerOnly = [
  "node_modules/@modelcontextprotocol/",
  "node_modules/@cedar-policy/",
  "src/mcp/",
  "src/config/mcp-policy.ts",
];

const { inputs } = JSON.parse(readFileSync("dist/lambda/meta.json", "utf8"));
const leaked = Object.keys(inputs).filter((input) =>
  runnerOnly.some((prefix) => input.startsWith(prefix)),
);
if (leaked.length > 0) {
  console.error(`Runner-only modules are in the Lambda bundle:\n${leaked.join("\n")}`);
  process.exit(1);
}

#!/usr/bin/env bash
# Bundles the Lambda and zips it, with infra/mcp-policy.cedar when present, to the given path.
set -euo pipefail

out="${1:?usage: $0 OUT.zip}"
out="$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

yarn bundle:lambda
build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT
cp dist/lambda/index.mjs "$build/index.mjs"
lambda_files=(index.mjs)
if [ -f infra/mcp-policy.cedar ]; then
  cp infra/mcp-policy.cedar "$build/mcp-policy.cedar"
  lambda_files+=(mcp-policy.cedar)
fi
rm -f "$out"
(cd "$build" && zip -q -X "$out" "${lambda_files[@]}")

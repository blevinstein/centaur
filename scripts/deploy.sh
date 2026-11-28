#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: $0 --stack NAME [--params-file FILE.json] [--zip LAMBDA.zip] [Name=Value ...]" >&2
  exit 64
}

business_tag="${BUSINESS_TAG:-Centaur}"
stack="" params_file="" zip=""
overrides=()
while [ $# -gt 0 ]; do
  case "$1" in
    --stack) stack="${2:?}"; shift 2 ;;
    --params-file) params_file="${2:?}"; shift 2 ;;
    --zip) zip="${2:?}"; shift 2 ;;
    -h | --help) usage ;;
    *=*) overrides+=("$1"); shift ;;
    *) usage ;;
  esac
done
[ -n "$stack" ] || usage
[ -z "$zip" ] || zip="$(cd "$(dirname "$zip")" && pwd)/$(basename "$zip")"

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

git diff --quiet HEAD -- || { echo "refusing to deploy: tracked files differ from HEAD; commit or stash first" >&2; exit 1; }
commit="$(git rev-parse HEAD)"

file_overrides=()
if [ -n "$params_file" ]; then
  converted="$(jq -r '.[] | "\(.ParameterKey)=\(.ParameterValue)"' "$params_file")"
  while IFS= read -r line; do
    [ -z "$line" ] || file_overrides+=("$line")
  done <<<"$converted"
fi

deploy() {
  aws cloudformation deploy \
    --stack-name "$stack" \
    --template-file infra/centaur.yml \
    --capabilities CAPABILITY_IAM \
    --no-fail-on-empty-changeset \
    --tags "Business=$business_tag" "GitCommit=$commit" \
    --parameter-overrides \
    ${file_overrides[@]+"${file_overrides[@]}"} ${overrides[@]+"${overrides[@]}"} "$@"
}

code_bucket() {
  aws cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Outputs[?OutputKey=='CodeBucketName'].OutputValue" \
    --output text 2>/dev/null || true
}

if [ -z "$zip" ]; then
  zip="$(mktemp -d)/lambda.zip"
  scripts/package-lambda.sh "$zip"
fi
code_key="centaur/lambda-$(shasum -a 256 "$zip" | cut -c1-16).zip"

bucket="$(code_bucket)"
if [ -z "$bucket" ] || [ "$bucket" = "None" ]; then
  deploy DeployLambda=FALSE
  bucket="$(code_bucket)"
fi

aws s3 cp --only-show-errors "$zip" "s3://$bucket/$code_key"
deploy DeployLambda=TRUE "CodeKey=$code_key"

aws cloudformation describe-stacks --stack-name "$stack" \
  --query 'Stacks[0].Outputs[].[OutputKey,OutputValue]' --output text

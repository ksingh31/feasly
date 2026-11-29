#!/usr/bin/env bash
# Local mirror of CI's required `build` job (.github/workflows/ci.yml) plus
# the dependency-audit gate. Every agent and human runs this before pushing
# or opening a PR; a push is only allowed when it ends with "VERIFY: PASS".
#
#   bash tools/verify-local.sh            # full run (~6-10 min)
#   bash tools/verify-local.sh --no-ci    # skip `npm ci` (reuse node_modules)
#
# Runs EVERY step even after a failure so one run shows all problems, then
# exits non-zero if anything failed. Keep this list in sync with ci.yml.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"

if [ -d /opt/homebrew/opt/node@22/bin ]; then export PATH="/opt/homebrew/opt/node@22/bin:$PATH"; fi
# macOS: CI runs on Linux; the infra shell tests use GNU date/sed. Use GNU
# coreutils when available (brew install coreutils) so results match CI.
if [ "$(uname)" = "Darwin" ] && [ -d /opt/homebrew/opt/coreutils/libexec/gnubin ]; then
  export PATH="/opt/homebrew/opt/coreutils/libexec/gnubin:$PATH"
fi
# Use a dedicated npm cache (a global ~/.npm with root-owned dirs breaks
# `npm ci`). Override by exporting npm_config_cache yourself.
export npm_config_cache="${npm_config_cache:-${TMPDIR:-/tmp}/feasly-npm-cache}"
node_major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$node_major" != "22" ]; then echo "verify-local: Node 22 required (found $(node -v))" >&2; exit 2; fi

failed=()
step() {
  local name="$1"; shift
  printf '\n=== %s\n' "$name"
  if "$@"; then echo "--- ok: $name"; else echo "--- FAIL: $name"; failed+=("$name"); fi
}

# CI starts from a clean checkout: no stale build output (some lint checks
# inspect apps/web/dist when it exists).
rm -rf apps/web/dist
[ "${1:-}" = "--no-ci" ] || step "npm ci" npm ci
step "dependency audit (high)" npm audit --audit-level=high
step "build:configs" npm run build:configs --workspace @feasly/api
# #900: after merging main, two branches' migrations can share a number and
# conflict in _journal.json. Renumber this branch's colliding migrations to
# the next free numbers and rebuild the journal (no-op when nothing collides;
# fails if a migration it would rename was already applied). Commit what it stages.
step "renumber colliding migrations" node tools/renumber-migrations.mjs
step "tsc -b (root)" npx tsc -b
# #816/#848: the TECH_PLAN §16, rate-limits.md and route-audit.md tables are generated from the
# route registry. Regenerate them before the tests so a stale table (e.g.
# after merging main with another route-adding PR) is fixed locally instead
# of failing. CI does NOT run this: the conformance test still fails on a
# stale committed table, so commit what this writes.
step "regenerate route tables" npm run -s gen:route-docs
step "tests (all workspaces)" npm run test --workspaces --if-present
step "lint (all workspaces)" npm run lint --workspaces --if-present
step "secrets-gate self-test" node --test tools/check-secrets.test.mjs
# #1013: mirror CI's `secrets-scan` job (diff scan). `--diff origin/main`
# compares the working tree, so uncommitted fixtures are caught before commit.
if git rev-parse --verify -q origin/main >/dev/null; then
  step "diff secrets scan" node tools/check-secrets.mjs --diff origin/main
else
  echo "note: origin/main not fetched; skipping diff secrets scan (run: git fetch origin main)"
fi
step "openapi breaking-change guard self-test" node --test tools/check-openapi-breaking.test.mjs
if compgen -G "tools/agents/*.test.mjs" >/dev/null; then
  step "agent pipeline tests" node --test tools/agents/*.test.mjs
fi
step "web production build" npm run build --workspace=@feasly/web -- --configuration=production
step "prerender SEO check" bash -c 'cd apps/web && node tools/check-prerender-seo.mjs'
step "bundle secrets scan" node tools/check-secrets.mjs --bundle apps/web/dist/web/browser
step "health-check tests" bash infra/health/test/test-checks.sh
step "PITR drill tests" bash infra/health/test/test-pitr-drill.sh
step "backup bicep check" bash tools/check-backup-bicep.sh
step "CASL copy" node apps/web/tools/check-casl-copy.mjs
step "banned phrases" node apps/web/tools/check-banned-phrases.mjs
step "placeholders" node tools/check-placeholders.mjs

if ! git diff --quiet -- docs/plan/TECH_PLAN.md docs/security/rate-limits.md; then
  echo "note: the route tables were regenerated from the registry (uncommitted). Commit docs/plan/TECH_PLAN.md and docs/security/rate-limits.md with your change."
fi

# Generated community data must not be committed by accident.
if ! git diff --quiet -- apps/web/src/content/data apps/web/prerender-routes.txt; then
  echo "note: the build regenerated community data (uncommitted). Commit it only in a deliberate data-refresh change."
fi

echo
if [ ${#failed[@]} -eq 0 ]; then
  echo "VERIFY: PASS"
else
  printf 'VERIFY: FAIL (%d)\n' "${#failed[@]}"; printf '  - %s\n' "${failed[@]}"
  exit 1
fi

#!/usr/bin/env bash
# SessionStart hook for Claude Code cloud VMs (see .claude/settings.json).
# Installs pinned dev/test tooling (package.json devDependencies, currently
# just Playwright's Node package) so `npm test` works without touching the
# owner's laptop or downloading anything the laptop already has cached.
#
# Never downloads browser binaries (no `npx playwright install`), and never
# fails the session: every step here is optional, so problems are reported
# and swallowed rather than propagated as a non-zero exit.

set -u

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

project_dir="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$project_dir" || exit 0

if ! command -v npm >/dev/null 2>&1; then
  echo "cloud-setup: npm not found on PATH, skipping dev-dependency install" >&2
  exit 0
fi

lock="package-lock.json"
modules="node_modules"

needs_install=0
if [ ! -d "$modules" ]; then
  needs_install=1
elif [ -f "$lock" ] && [ "$lock" -nt "$modules" ]; then
  needs_install=1
fi

if [ "$needs_install" -eq 1 ]; then
  echo "cloud-setup: installing dev dependencies (npm ci)" >&2
  npm ci || echo "cloud-setup: npm ci failed; continuing without it" >&2
fi

exit 0

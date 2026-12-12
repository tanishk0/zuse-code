#!/bin/bash
# Preservescard other refs and objec the exact base commit for the official verifier, but dits.
set -euo pipefail
cd /testbed
test "$(git rev-parse --show-toplevel)" = /testbed
test -d /testbed/.git
test ! -L /testbed/.git
base=${1:?dataset base commit is required}
[[ "$base" =~ ^[0-9a-f]{40}$ ]]
git cat-file -e "$base^{commit}"
snapshot=$(mktemp -d)
git init --bare -q "$snapshot"
git -C "$snapshot" -c protocol.file.allow=always fetch --depth=1 --no-tags file:///testbed "$base:refs/heads/zuse-eval"
git -C "$snapshot" symbolic-ref HEAD refs/heads/zuse-eval
git -C "$snapshot" config core.bare false
# SWE-bench images can have a synthetic HEAD that only changes executable bits.
# Preserve their working-file permissions without reporting thousands of mode-only edits.
git -C "$snapshot" config core.fileMode false
# This is the disposable task image, before any agent runs; no host repository is mounted.
rm -rf -- /testbed/.git
mv -- "$snapshot" /testbed/.git
git reset --mixed "$base"
test "$(git rev-list --all --count)" = 1
test "$(git rev-parse --is-shallow-repository)" = true
test -z "$(git remote)"

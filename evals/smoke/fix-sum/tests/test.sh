#!/bin/bash
set -uo pipefail
mkdir -p /logs/verifier
if node /tests/hidden.mjs; then echo 1 > /logs/verifier/reward.txt; else echo 0 > /logs/verifier/reward.txt; fi

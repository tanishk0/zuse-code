#!/bin/bash
set -euo pipefail
printf 'export const sum = (a, b) => a + b;\n' > /workspace/sum.mjs
printf 'Fixed addition.\n' > /workspace/notes.txt

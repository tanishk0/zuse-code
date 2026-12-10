# Zuse Eval v1

`zuse-v1.json` is the frozen task manifest, written only after reference/no-op qualification completes.

See [the readable task list and validation receipt](zuse-v1.md).

The suite has 60 Python repair tasks, 30 from [HumanEvalFix](https://huggingface.co/datasets/bigcode/humanevalpack)
and 30 from [QuixBugs](https://github.com/jkoppel/QuixBugs). Candidate order is
SHA-256(`zuse-eval-v1-2026-12` + upstream task ID). Take the first 30 qualifying tasks per source.
Selection never uses Zuse/model scores. Excluded candidates and control evidence are recorded.

Each source contributes 25 development tasks and 5 held-out tasks. The default six-task smoke
uses only development tasks; reserve the full set for release comparisons. All tasks are public,
so these scores are regression measurements, not evidence of unseen-task generalization.

Preparation pins base image digests and test dependencies and disables execution-time networking.
The upstream buggy code, reference solutions and Python test assertions/helpers remain byte-identical.
Only environment setup, offline test bootstrap, bounded execution and JUnit logging change.
The set is a locally qualified adaptation, not an official benchmark leaderboard score.

Native Harbor oracle/no-op trial results remain in `evals/.cache/zuse-v1/validation/`.
Qualification requires a valid reference reward of 1 and a valid no-op reward of 0, without trial errors.
The manifest records both result paths and package hashes. Normal agent runs still cannot access
reference solutions or controller-side tests. Reserved test/solution paths, including links, are rejected before execution.

Run `npm run eval -- validate-curated` to collect/qualify the set. This uses Docker and upstream
packages, with no model API requests. On interruption, the same command reuses completed Harbor controls.

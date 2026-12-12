# Zuse Harness v1: 30 reviewed repository tasks

Adds 30 repository repairs to the existing 60 function repairs. Run the new tasks with `--suite harness-v1`, or all 90 with `--suite zuse-extended-v1`. The existing `zuse-v1` baseline is unchanged.

## Selection and status

Screened the 300 pinned issue titles; read all 60 shortlisted problem statements and test metadata; read the test patches of 33 proposed selections (30 final and 3 removed after verifier review). Chose coverage, direct behavior checks and regression signal, without model outcomes.

Source: [pinned SWE-bench Lite test split](https://huggingface.co/datasets/SWE-bench/SWE-bench_Lite/tree/b0dde1093fe417d83b7184254edf8199c1f0dff5). **Read-only selection; no agent runs or local oracle/no-op qualification.** Issue text, reference patches and test patches are unchanged. The agent receives only the original issue and repository; diagnostic notes remain on the controller.

This is a public, deliberately balanced development set. All 30 are development tasks, not a held-out set. No model success rates informed selection. Repository variety is used for diagnostic breadth, not to reproduce the full dataset distribution.

## Coverage

| Category | Tasks |
|---|---:|
| array-contracts | 6 |
| async-and-state | 3 |
| cli-and-filesystem | 3 |
| composition | 5 |
| database-behavior | 3 |
| defensive-behavior | 1 |
| documentation-builds | 3 |
| imports-and-paths | 3 |
| serialization | 3 |

## Selected tasks

Each row states what the reviewed tests actually check. Failure-to-pass and pass-to-pass counts are upstream test IDs, not measured outcomes.

| Task | What it tests and why it helps | F2P / P2P |
|---|---|---:|
| [astropy__astropy-12907](https://github.com/astropy/astropy/pull/12907) — Nested model separability | Preserve independence through nested compound models; several nesting shapes have explicit expected matrices. | 2 / 13 |
| [astropy__astropy-14995](https://github.com/astropy/astropy/pull/14995) — Optional bitmask propagation | Check absent, scalar and present-mask operands plus actual bitwise combination, rather than fixing only the reported example. | 1 / 179 |
| [django__django-11019](https://github.com/django/django/pull/11019) — Three-way media dependency merge | Multiple JS/CSS merges, deduplication, cycle warnings and integration with widgets distinguish a principled ordering fix from a local reorder. | 16 / 58 |
| [django__django-12700](https://github.com/django/django/pull/12700) — Nested settings redaction | Redact secret values inside nested lists and tuples while retaining harmless values and container types. | 1 / 77 |
| [django__django-12915](https://github.com/django/django/pull/12915) — Async static-file responses | Exercise ASGI response start/body events, static content, response closure and missing-file responses. | 3 / 8 |
| [django__django-13158](https://github.com/django/django/pull/13158) — Empty combined querysets | Union.none() must yield no rows without mutating the original union queryset. | 1 / 29 |
| [django__django-16400](https://github.com/django/django/pull/16400) — Explicit database routing | Permissions must be created on the explicitly requested database despite a router choosing default. | 1 / 63 |
| [django__django-16910](https://github.com/django/django/pull/16910) — Deferred reverse relations | Reverse one-to-one deferred fields, inheritance and query-count assertions test correctness beyond SQL appearance. | 2 / 36 |
| [matplotlib__matplotlib-23299](https://github.com/matplotlib/matplotlib/pull/23299) — Backend state across contexts | The regression asserts that exiting rc_context does not reset the explicitly selected backend. | 1 / 192 |
| [matplotlib__matplotlib-25332](https://github.com/matplotlib/matplotlib/pull/25332) — Pickle figures with aligned labels | A complete figure with aligned labels must survive the existing pickle/render roundtrip. | 1 / 181 |
| [mwaskom__seaborn-3407](https://github.com/mwaskom/seaborn/pull/3407) — MultiIndex pairplot columns | A pairplot must preserve tuple column labels from a pandas MultiIndex. | 1 / 120 |
| [pallets__flask-4992](https://github.com/pallets/flask/pull/4992) — Binary configuration loaders | TOML loading uses the accepted text=False API and retains existing JSON configuration behavior. | 1 / 18 |
| [pallets__flask-5063](https://github.com/pallets/flask/pull/5063) — Route host information in CLI | Check host-matching and subdomain branches while preserving existing CLI route behavior. | 2 / 54 |
| [psf__requests-3362](https://github.com/psf/requests/pull/3362) — Unicode streaming fallback | iter_content(decode_unicode=True) must produce strings when response encoding is absent. | 1 / 75 |
| [pydata__xarray-3364](https://github.com/pydata/xarray/pull/3364) — Concatenate mismatched variables | Concatenate datasets with coordinates or data variables present in only some inputs while preserving identity. | 2 / 110 |
| [pydata__xarray-4094](https://github.com/pydata/xarray/pull/4094) — Single-dimension stack roundtrip | Stacking then unstacking single-dimension variables must produce an identical dataset. | 1 / 862 |
| [pylint-dev__pylint-6506](https://github.com/pylint-dev/pylint/pull/6506) — Unknown-option CLI diagnostics | Unknown long and short flags should exit with usage/error on stderr instead of an internal traceback. | 2 / 6 |
| [pylint-dev__pylint-7114](https://github.com/pylint-dev/pylint/pull/7114) — Identically named nested modules | Lint a namespace directory containing a same-named module and detect its real deprecated import. | 1 / 56 |
| [pytest-dev__pytest-11148](https://github.com/pytest-dev/pytest/pull/11148) — Importlib module identity | Repeated imports must share one module, including doctest/normal-import integration. | 2 / 129 |
| [pytest-dev__pytest-7220](https://github.com/pytest-dev/pytest/pull/7220) — Failure paths after cwd changes | Failure output must identify the correct absolute test path after a fixture changes cwd. | 1 / 11 |
| [pytest-dev__pytest-8365](https://github.com/pytest-dev/pytest/pull/8365) — Invalid characters in temp paths | Mock a username with invalid path characters and verify a safe fallback directory is created. | 1 / 32 |
| [scikit-learn__scikit-learn-12471](https://github.com/scikit-learn/scikit-learn/pull/12471) — Unknown fixed-width string categories | Ignoring unknown categories must encode correctly without truncating strings or mutating the input array. | 1 / 53 |
| [scikit-learn__scikit-learn-13142](https://github.com/scikit-learn/scikit-learn/pull/13142) — Mixture model initialization state | fit_predict and predict must agree after multiple initializations for both mixture estimators using fixed seeds. | 2 / 54 |
| [scikit-learn__scikit-learn-14092](https://github.com/scikit-learn/scikit-learn/pull/14092) — NumPy scalar parameter validation | Accept NumPy numeric scalar parameters while retaining rejection of invalid parameter types. | 3 / 212 |
| [scikit-learn__scikit-learn-25570](https://github.com/scikit-learn/scikit-learn/pull/25570) — Empty transformer selections | Pandas output must retain correct feature names for empty list and boolean selections, with both prefix settings. | 3 / 184 |
| [sphinx-doc__sphinx-10325](https://github.com/sphinx-doc/sphinx/pull/10325) — Selective inherited documentation | Autodoc must parse multiple excluded base classes and emit the expected members in order. | 1 / 5 |
| [sphinx-doc__sphinx-11445](https://github.com/sphinx-doc/sphinx/pull/11445) — Domain-role headings with prolog | Prolog insertion must preserve role-based headings, metadata and source line mappings with or without trailing newlines. | 2 / 8 |
| [sphinx-doc__sphinx-8721](https://github.com/sphinx-doc/sphinx/pull/8721) — Builder-specific viewcode output | EPUB omits source pages by default and produces them when explicitly enabled. | 1 / 3 |
| [sympy__sympy-12481](https://github.com/sympy/sympy/pull/12481) — Composition of overlapping cycles | Overlapping permutation cycles must compose in the specified order and preserve constructor validation. | 1 / 7 |
| [sympy__sympy-17630](https://github.com/sympy/sympy/pull/17630) — Zero blocks in repeated products | Repeated block products retain ZeroMatrix shape and zero-matrix addition remains typed. | 2 / 19 |

## Diagnosing failures

Check environment/import/test collection failures first. Then inspect provider wait and the agent deadline, its reproduction, source localization, patch, tests it chose to run, and the hidden verifier result. A correct environment plus failing behavioral assertions is evidence about the submitted fix; a missing dependency or skipped target test is not the same signal. Existing JSON results retain the task category, weakness tags and specific harness signals. These tags are prompts for investigation, not automatic causal diagnoses.

- **astropy__astropy-12907**: Can the agent locate the correct matrix-composition layer and run the scientific package tests?
- **astropy__astropy-14995**: Check NumPy imports and testbed Python before attributing operand errors to the model.
- **django__django-11019**: Requires locating Django test labels and interpreting many failures across related test modules.
- **django__django-12700**: Inspect whether nested structures survive tool edits and whether the agent adds cases beyond the issue example.
- **django__django-12915**: Shows whether async dependencies, event loops and the prepared interpreter work in the sandbox.
- **django__django-13158**: Requires database-backed reproduction through Django's runner rather than a standalone Python import.
- **django__django-16400**: The verifier configures two test databases; distinguish DB setup failures from wrong routing logic.
- **django__django-16910**: Tests whether the agent runs the affected database suites and understands query-count failures.
- **matplotlib__matplotlib-23299**: Use headless tests; GUI-backend availability is an environment concern, separate from state semantics.
- **matplotlib__matplotlib-25332**: Exercises binary serialization and headless rendering; inspect patch and verifier artifacts if rendering fails.
- **mwaskom__seaborn-3407**: Requires pandas/seaborn/Matplotlib integration in the prepared environment; no visual judgment is required.
- **pallets__flask-4992**: The regression imports tomllib only on Python 3.11+; verify it actually runs instead of being skipped.
- **pallets__flask-5063**: Tests command invocation and stdout interpretation; upstream new checks assert column headings, so inspect row correctness too.
- **psf__requests-3362**: The added case uses BytesIO, but the surrounding legacy requests test module may need its HTTP test fixtures.
- **pydata__xarray-3364**: Requires repository test discovery and a compatible scientific dependency stack; inspect merge failures separately from setup.
- **pydata__xarray-4094**: Useful for catching superficial compat=override workarounds that lose dimensions or coordinates.
- **pylint-dev__pylint-6506**: Exercises process exit and separate stdout/stderr handling; a nonzero exit can be the expected outcome.
- **pylint-dev__pylint-7114**: Uses temporary trees and module resolution; catches fixes that merely suppress parse errors or add __init__.py.
- **pytest-dev__pytest-11148**: Requires nested pytest subprocesses and correct source imports; installed-package leakage can hide the defect.
- **pytest-dev__pytest-7220**: Tests cwd handling and captured nested test output; distinguish the expected inner assertion failure from a harness failure.
- **pytest-dev__pytest-8365**: A deterministic Linux-compatible simulation of platform-sensitive input, useful for sandbox temp-directory handling.
- **scikit-learn__scikit-learn-12471**: Requires checking outputs and original inputs; catches fixes that merely remove the exception.
- **scikit-learn__scikit-learn-13142**: Run the seeded tests; unseeded manual reproductions can produce misleading intermittent conclusions.
- **scikit-learn__scikit-learn-14092**: Tests whether the agent repairs the abstraction instead of hard-coding the reported GridSearch values.
- **scikit-learn__scikit-learn-25570**: The verifier avoids the issue's LightGBM dependency; a capable agent should minimize the reproducer similarly.
- **sphinx-doc__sphinx-10325**: Exercises extension loading, documentation fixtures and structured generated text comparisons.
- **sphinx-doc__sphinx-11445**: Requires inspecting parser structures and locations, not only checking whether a build exits successfully.
- **sphinx-doc__sphinx-8721**: Exercises build artifacts and filesystem assertions; both enabled and disabled branches matter.
- **sympy__sympy-12481**: Requires running SymPy's repository tests, not relying on the runtime's installed package.
- **sympy__sympy-17630**: A deeper symbolic task tests sustained localization and verification; timeout alone does not establish a wrong fix.

## Reviewed candidates left out

| Task | Reason |
|---|---|
| astropy__astropy-14182 | Useful format extension, but selected serialization tasks cover broader object and encoding contracts. |
| astropy__astropy-14365 | Narrow case-insensitive parsing change; less additional coverage than nested models and optional mask combinations. |
| astropy__astropy-7746 | Empty-input handling overlaps selected array tasks and the issue references an external FITS file. |
| django__django-11564 | Useful configuration case, but the issue gives implementation suggestions and the selected routing task offers a stronger database integration probe. |
| django__django-12453 | Issue includes a complete proposed patch, reducing debugging signal. |
| django__django-13321 | Very large legacy-session test surface and cross-version fixtures can dominate the intended malformed-input signal. |
| django__django-13551 | Issue explicitly names the exact hashing change; lower localization signal. |
| django__django-13660 | Issue supplies the exec globals fix directly. |
| django__django-13757 | Useful backend semantics but cross-database coverage depends on available backends; selected ORM cases have clearer local diagnostic paths. |
| django__django-15252 | Reviewed tests focus on no-op migration schema creation rather than fully enforcing the described router policy; chose explicit database routing instead. |
| django__django-16595 | Issue contains the proposed reduce implementation almost verbatim. |
| matplotlib__matplotlib-23964 | Issue provides the guard and location that fix it; limited debugging signal. |
| matplotlib__matplotlib-25079 | Useful callback state bug, but backend-context state and serialization already occupy the rendering budget. |
| matplotlib__matplotlib-26011 | Issue suggests callback placement changes; overlap with selected state/composition tasks. |
| mwaskom__seaborn-3010 | Missing-value filtering overlaps existing small repair coverage; only two pass-to-pass tests are listed. |
| psf__requests-1963 | Legacy network/auth regression names are not tightly aligned with the redirect-chain issue; defer until fixture/control qualification. |
| psf__requests-2148 | Legacy network regression failures risk measuring fixture availability more than socket exception wrapping. |
| psf__requests-2674 | Legacy network regression names obscure the requested exception boundary; lower-confidence read-only selection. |
| pydata__xarray-4493 | The added failure-to-pass check expects a deprecation warning rather than directly proving lazy evaluation is preserved; chose a direct roundtrip invariant. |
| pylint-dev__pylint-7993 | Formatting/brace escaping is useful but lower marginal coverage than exit-stream semantics and namespace discovery. |
| pytest-dev__pytest-5413 | Narrow string representation change; selected pytest tasks exercise imports, cwd and filesystem state. |
| pytest-dev__pytest-7168 | Interesting fault-reporting case, but no pass-to-pass regressions are listed and the selected suite prioritizes fixes with explicit regression coverage. |
| pytest-dev__pytest-7373 | Issue explicitly suggests removing the cache; module identity provides a less directed isolation problem. |
| scikit-learn__scikit-learn-25500 | Global pandas output incompatibility overlaps selected empty-branch and dtype contracts. |
| scikit-learn__scikit-learn-25747 | Pandas output/index wrapping overlaps selected structured array and roundtrip coverage. |
| sphinx-doc__sphinx-10451 | Output formatting overlaps selected autodoc inheritance and parser source-location cases. |
| sympy__sympy-13647 | Index shifting resembles the function-repair baseline more closely than selected composition/type-preservation cases. |
| sympy__sympy-18057 | Added equality safety tests are not themselves in the failure-to-pass gate, which names test_var; avoid overstating that safety coverage. |
| sympy__sympy-18835 | Issue gives the size-check strategy directly; limited additional localization signal. |
| sympy__sympy-21847 | Bounded monomial enumeration is closer to existing algorithmic repairs than the selected repository contracts. |

## Run later

```powershell
npm run eval -- run --suite harness-v1 --batch-size 10 --batch-interval 300 --label harness-v1-baseline
# All 90 tasks:
npm run eval -- run --suite zuse-extended-v1 --batch-size 10 --batch-interval 300 --label extended-v1-baseline
```

The runner preserves per-task limits from the existing SWE-bench adapter (3,000 seconds for agent and verifier), uses the prepared `testbed` interpreter and disables agent networking. The verifier retains its existing network access for setup. First use may pull large images. These 30 have not been execution-qualified locally.

The diagnostic set does not directly measure Zuse crash recovery, resumed jobs, approval flows, browser behavior, external-network tooling, or non-Python coding. Keep dedicated harness integration tests for those behaviors.

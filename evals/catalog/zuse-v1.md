# Zuse Eval v1: validated tasks

Validated (UTC): 2026-12-11T06:23:02.913449+00:00. **60 tasks**; reference fixes pass and untouched code fails.

Each accepted task has two real Harbor/Docker control trials: reference reward 1 and no-op reward 0, both valid and without trial errors.
These controls validate the tasks and grader setup. They do not measure Zuse/model performance or prove repeated-run stability.

The default smoke run uses the first three development tasks from each source. Full runs use every row below.
Setup/bootstrap is normalized. QuixBugs' one-line check uses a controller-held original; buggy code, reference fixes, assertions and diff helpers are unchanged.

[Machine-readable catalog and control result paths](zuse-v1.json) · [Selection and preparation rules](README.md)

| Task ID | Function | Category | Split | Reference | Untouched |
|---|---|---|---|---:|---:|
| humanevalfix/python-71 | triangle_area | sequence-logic | development | 1 | 0 |
| humanevalfix/python-112 | reverse_delete | sequence-logic | development | 1 | 0 |
| humanevalfix/python-89 | encrypt | sequence-logic | development | 1 | 0 |
| humanevalfix/python-91 | is_bored | sequence-logic | development | 1 | 0 |
| humanevalfix/python-36 | fizz_buzz | sequence-logic | development | 1 | 0 |
| humanevalfix/python-99 | closest_integer | numeric | development | 1 | 0 |
| humanevalfix/python-127 | intersection | sequence-logic | development | 1 | 0 |
| humanevalfix/python-115 | max_fill | sequence-logic | development | 1 | 0 |
| humanevalfix/python-161 | solve | sequence-logic | development | 1 | 0 |
| humanevalfix/python-57 | monotonic | sequence-logic | development | 1 | 0 |
| humanevalfix/python-118 | get_closest_vowel | sequence-logic | development | 1 | 0 |
| humanevalfix/python-65 | circular_shift | sequence-logic | development | 1 | 0 |
| humanevalfix/python-78 | hex_key | sequence-logic | development | 1 | 0 |
| humanevalfix/python-98 | count_upper | sequence-logic | development | 1 | 0 |
| humanevalfix/python-145 | order_by_points | sequence-logic | development | 1 | 0 |
| humanevalfix/python-6 | parse_nested_parens | strings | development | 1 | 0 |
| humanevalfix/python-5 | intersperse | sequence-logic | development | 1 | 0 |
| humanevalfix/python-149 | sorted_list_sum | sorting-search | development | 1 | 0 |
| humanevalfix/python-152 | compare | sequence-logic | development | 1 | 0 |
| humanevalfix/python-52 | below_threshold | sequence-logic | development | 1 | 0 |
| humanevalfix/python-3 | below_zero | sequence-logic | development | 1 | 0 |
| humanevalfix/python-38 | encode_cyclic | sequence-logic | development | 1 | 0 |
| humanevalfix/python-73 | smallest_change | sequence-logic | development | 1 | 0 |
| humanevalfix/python-117 | select_words | strings | development | 1 | 0 |
| humanevalfix/python-97 | multiply | sequence-logic | development | 1 | 0 |
| humanevalfix/python-128 | prod_signs | sequence-logic | held-out | 1 | 0 |
| humanevalfix/python-54 | same_chars | sequence-logic | held-out | 1 | 0 |
| humanevalfix/python-119 | match_parens | strings | held-out | 1 | 0 |
| humanevalfix/python-81 | numerical_letter_grade | sequence-logic | held-out | 1 | 0 |
| humanevalfix/python-154 | cycpattern_check | sequence-logic | held-out | 1 | 0 |
| quixbugs/python-breadth_first_search | breadth_first_search | graphs | development | 1 | 0 |
| quixbugs/python-kth | kth | sorting-search | development | 1 | 0 |
| quixbugs/python-shunting_yard | shunting_yard | sequence-logic | development | 1 | 0 |
| quixbugs/python-lis | lis | sequence-logic | development | 1 | 0 |
| quixbugs/python-detect_cycle | detect_cycle | graphs | development | 1 | 0 |
| quixbugs/python-longest_common_subsequence | longest_common_subsequence | sequence-logic | development | 1 | 0 |
| quixbugs/python-hanoi | hanoi | sequence-logic | development | 1 | 0 |
| quixbugs/python-possible_change | possible_change | sequence-logic | development | 1 | 0 |
| quixbugs/python-powerset | powerset | sequence-logic | development | 1 | 0 |
| quixbugs/python-find_first_in_sorted | find_first_in_sorted | sorting-search | development | 1 | 0 |
| quixbugs/python-sieve | sieve | sequence-logic | development | 1 | 0 |
| quixbugs/python-gcd | gcd | numeric | development | 1 | 0 |
| quixbugs/python-bucketsort | bucketsort | sorting-search | development | 1 | 0 |
| quixbugs/python-levenshtein | levenshtein | sequence-logic | development | 1 | 0 |
| quixbugs/python-find_in_sorted | find_in_sorted | sorting-search | development | 1 | 0 |
| quixbugs/python-depth_first_search | depth_first_search | graphs | development | 1 | 0 |
| quixbugs/python-max_sublist_sum | max_sublist_sum | numeric | development | 1 | 0 |
| quixbugs/python-kheapsort | kheapsort | sorting-search | development | 1 | 0 |
| quixbugs/python-bitcount | bitcount | sequence-logic | development | 1 | 0 |
| quixbugs/python-reverse_linked_list | reverse_linked_list | sequence-logic | development | 1 | 0 |
| quixbugs/python-flatten | flatten | sequence-logic | development | 1 | 0 |
| quixbugs/python-rpn_eval | rpn_eval | sequence-logic | development | 1 | 0 |
| quixbugs/python-shortest_path_lengths | shortest_path_lengths | graphs | development | 1 | 0 |
| quixbugs/python-subsequences | subsequences | sequence-logic | development | 1 | 0 |
| quixbugs/python-knapsack | knapsack | sequence-logic | development | 1 | 0 |
| quixbugs/python-is_valid_parenthesization | is_valid_parenthesization | strings | held-out | 1 | 0 |
| quixbugs/python-to_base | to_base | numeric | held-out | 1 | 0 |
| quixbugs/python-get_factors | get_factors | numeric | held-out | 1 | 0 |
| quixbugs/python-next_palindrome | next_palindrome | strings | held-out | 1 | 0 |
| quixbugs/python-mergesort | mergesort | sorting-search | held-out | 1 | 0 |

Excluded candidates: **0**. Details, including failed controls, are in the JSON catalog.

Raw control trials are kept in `evals/.cache/zuse-v1/validation/`. Normal Zuse runs are saved separately under `evals/runs/`.
Scope: Python function repair on public benchmarks; this is a local regression suite, not an official leaderboard score.

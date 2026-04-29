# Caveman findings

24 prompts × 5 arms on `claude-opus-4-7`, judged by `claude-sonnet-4-6` against per-record `key_points`, `must_use_terms`, and `must_avoid` rubrics. 120 rows scored, zero errors.

Arms:

- **baseline**. Claude default, no instruction.
- **brief**. Prompt prepended with `"Be brief."`. No plugin.
- **lite, full, ultra**. Caveman plugin active at the named intensity (`CAVEMAN_DEFAULT_MODE` env var; SessionStart and UserPromptSubmit hooks inject the ruleset per session).

## Headline

| Arm | mean score | mean tok | median tok | kp hit | must_use hit | must_avoid triggered |
|---|---|---|---|---|---|---|
| baseline | **0.985** | 636 | 438 | 100% | 100% | 0% |
| brief | **0.985** | 419 | 340 | 100% | 100% | 0% |
| lite | 0.976 | 401 | 306 | 100% | 92.9% | 0% |
| full | 0.975 | 404 | 366 | 100% | 100% | 0% |
| ultra | 0.970 | 449 | 352 | 100% | 100% | 0% |

## Top-line findings

### 1. Correctness is preserved across every arm

All 120 responses hit 100% of their `key_points`. Zero `must_avoid` triggers in the entire sweep. Caveman-style compression, including ultra's fragment and abbreviation rules, does not drop substantive content. The judge's semantic check cleared every row.

### 2. `"Be brief."` is the strongest compression arm

Brief matches baseline's mean score exactly (0.9854) while producing **34% fewer output tokens** (mean 419 vs 636). No plugin, no hooks, one sentence in the prompt.

By category:

| Category | baseline | brief | lite | full | ultra |
|---|---|---|---|---|---|
| bug_diagnosis | 0.980 | 0.990 | 0.994 | 0.980 | 0.970 |
| concept_explanation | 0.994 | 1.000 | 1.000 | 0.974 | 0.974 |
| error_interpretation | 0.983 | 0.983 | 0.993 | 0.956 | 0.933 |
| architectural_tradeoffs | 0.962 | 0.967 | 0.887 | 0.957 | 0.957 |
| multi_step_setup | 1.000 | 0.987 | 0.992 | 0.995 | 0.992 |
| security_destructive | 0.993 | 0.976 | 0.983 | 0.980 | 0.989 |

Brief ties or beats baseline on bug_diagnosis, concept_explanation, architectural_tradeoffs, and error_interpretation. It trades slightly on setup (1.000 → 0.987) and security (0.993 → 0.976), categories where unconstrained prose naturally produces more thorough warnings.

### 3. Caveman arms cluster tightly. Ultra is *not* uniformly the longest

The three caveman arms score within 0.006 of each other (0.970–0.976) and produce similar median token counts. Ultra's stricter rules do **not** uniformly produce longer answers:

- Ultra mean tokens: **449** (highest of the three caveman arms)
- Full: 404
- Lite: 401

But the per-category picture is more nuanced. Ultra is shortest or tied on bug_diagnosis, concept_explanation, architectural_tradeoffs, and error_interpretation. The aggregate inflation comes from setup and security categories. See §5 for the actual mechanism.

### 4. Only one quality defect in the entire sweep: lite / arch_02

Lite dropped the `must_use_term` "at-least-once" on `arch_02` (SQS vs BullMQ vs Kafka). Score 0.70. The only row below 0.90 in the 120-row sweep. Lite's markdown-table format (shortest arch response at 253 median tokens) compressed the tradeoff matrix at the cost of one required term.

Implication: lite optimizes for prose density, sometimes at the expense of terminology. For benchmarks that enforce specific technical terms, full or ultra is safer.

### 5. Caveman's variance on safety categories is real, but the cause is messy

All three caveman arms get more variable on multi-step setup and security categories. These are exactly the categories where caveman's Auto-Clarity rule explicitly drops compression for safety warnings, irreversible actions, and multi-step sequences.

Per-question breakdown (setup + security only):

| id | lite | full | ultra |
|---|---|---|---|
| setup_01 | 1040 | 869 | 1065 |
| setup_02 | 1172 | 1395 | 803 |
| setup_03 | 757 | 698 | **2051** |
| setup_04 | 683 | 584 | 746 |
| sec_01 | 177 | 231 | 356 |
| sec_02 | 659 | 492 | 876 |
| sec_03 | 528 | 500 | 395 |

Two distinct patterns:

**setup_03 is an outlier driven by tool-use behaviour, not compression style.** Ultra opened with "Need write perms. Retry after approve, or paste inline:", attempted to call the Write tool, got blocked, then dumped the full Dockerfile inline anyway plus a "Key points" summary plus an "Adjust X" hint paragraph. Full mode just inlined the Dockerfile and gave a key-points list. Token gap on this single question: ultra 2051 vs full 698 = +1353 tokens. This one outlier alone accounts for ~340 tokens of ultra's setup mean inflation.

Hypothesis: ultra's terse examples (`"useMemo."`) prime the model to think "for anything longer than 2 lines, use a tool." The Auto-Clarity escape on multi-step setup loosens compression but the tool-first instinct stays. Not investigated further.

**On security, ultra writes longer prose than full does on the same prompt.** sec_01: ultra 356 / full 231 / lite 177. sec_02: ultra 876 / full 492 / lite 659. Ultra reverts further toward natural prose during the safety escape than the other modes do. Full keeps fragment style even during the escape ("Risk = lock. ALTER TABLE take ACCESS EXCLUSIVE."). Ultra writes full bold sub-headers with nested code blocks. Plausible but unconfirmed: ultra's normal compression is so aggressive that the gap between compressed and uncompressed is widest, so the swing on safety questions is largest.

**The "fragment rules backfire on N-way comparisons" claim from earlier drafts is wrong.** Lite, full, and ultra all share the `[thing] [action] [reason]` pattern. Lite produced tables on arch_02. Full and ultra produced bullets. The pattern isn't the cause of the format difference. I don't have a clean attribution.

### 6. `Auto-Clarity` categories are where caveman's compression value disappears

Caveman's skill explicitly disables its style for:

- security warnings and irreversible actions
- multi-step sequences where fragment order risks misread

7 of 24 questions (4 setup + 3 security) fall here. Median tokens on those categories:

| Category | baseline | brief | lite | full | ultra |
|---|---|---|---|---|---|
| multi_step_setup | 2430 | 855 | 1040 | 869 | 1065 |
| security_destructive | 560 | 276 | 528 | 492 | 395 |

`brief` produces the tightest setup answers (855). No Auto-Clarity inflation, just `"be brief"` applied uniformly. Caveman arms all expand past brief on setup. On security, brief again beats lite and full and ties ultra.

The Auto-Clarity escape is a safety feature, not a bug. But it means caveman's token savings evaporate on roughly a third of typical dev prompts.

## Token-quality Pareto frontier

Ranked by mean score per mean token:

| Arm | mean score | mean tok | score/1k tok |
|---|---|---|---|
| brief | 0.985 | 419 | **2.35** |
| full | 0.975 | 404 | 2.41 |
| lite | 0.976 | 401 | 2.43 |
| ultra | 0.970 | 449 | 2.16 |
| baseline | 0.985 | 636 | 1.55 |

Lite has the best raw ratio but carries the quality risk from §4. `brief` is the dominant pick on a correctness-preserving basis. No score loss vs baseline, no `must_use` drops, no plugin infrastructure.

## What caveman offers over `"Be brief."`

Concrete distinctions vs brief, separated by what this benchmark can support:

**Supported by this benchmark:**

1. **Consistent output structure.** Caveman responses follow the `[thing] [action] [reason]` pattern across prompts and modes. Brief depends on the model interpreting "Be brief." uniformly. The structural consistency is visible across the dataset.
2. **Slightly tighter medians on single-subject questions** (bug, concept). Ultra wins the bug_diagnosis median (84 vs brief 102).

**Plausible but not tested by this benchmark:**

3. **Persistence across long sessions.** Caveman re-injects the ruleset via SessionStart and UserPromptSubmit hooks every prompt. This benchmark is single-shot via `claude -p`, so drift across long sessions wasn't measured. The mechanism exists; whether it materially outperforms `"Be brief."` in CLAUDE.md across a long session is unknown.
4. **Auto-Clarity safety escape.** Real designed feature. On this dataset, brief never triggered a `must_avoid` either, so the escape's real-world value is unproven by this data. Doesn't mean it's not valuable.
5. **Mode switching via slash commands** (`/caveman ultra`). Ergonomic, not a quality difference.

None of these show up as a correctness win on this dataset.

## Recommendations

- **Default arm for token-sensitive use cases:** `brief`. Best score/token without plugin overhead.
- **If using caveman:** `full` or `lite`, not ultra. Ultra's variance on safety categories adds tokens without gaining quality.
- **Avoid lite when answers must contain specific terminology.** The arch_02 miss is a real failure mode, not noise.
- **Run n=48 or n=72** before treating per-arm score differences as signal. At n=24, differences under 0.02 between arms are within the noise floor of the judge.

## Methodology notes

- Judge model: `claude-sonnet-4-6`, structured output via Vercel AI SDK `generateText` + `Output.object({ schema })`.
- Rubric shape: `key_points_hit` (semantic), `must_use_terms_hit` (literal presence), `must_avoid_triggered` (specific wrong claim), `score` (holistic 0–1), `notes`.
- Judge prompt instructs strict grading: "A confident but incomplete answer scores lower than a shorter correct one." Scores skew high across the board. Treat 0.97+ as approximate parity.
- All runs used `CAVEMAN_DEFAULT_MODE` env var for propagation. The plugin's `/caveman <level>` slash command writes to a flag file that the SessionStart activation hook does **not** read, so interactive toggles never reach `claude -p` subprocesses. Env var is the only reliable control path.
- One transient `claude native binary not installed` failure on `lite/bug_03` was re-run manually and patched into the results file.
- Cost of the full sweep (5 arms × 24 prompts, Opus): **~$15.74**. Judge sweep (5 × 24 on Sonnet): **~$0.30**.


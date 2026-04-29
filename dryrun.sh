#!/usr/bin/env bash
# Run dataset.jsonl through `claude -p`.
#
# The label tags the output filename. If the label matches a caveman mode
# (off, lite, full, ultra, wenyan-lite, wenyan, wenyan-full, wenyan-ultra),
# the script also exports CAVEMAN_DEFAULT_MODE so the plugin's SessionStart
# hook picks it up. Any other label is allowed — useful for non-caveman
# arms (e.g. `brief`, `baseline`, `control`).
#
# Optional env vars:
#   CAVEMAN_BENCH_MODEL     model id (default: claude-opus-4-7)
#   CAVEMAN_BENCH_PREAMBLE  text prepended to every prompt, separated by a
#                           blank line. Use for prompt-side instructions
#                           like "Be brief." — orthogonal to caveman mode.
#
# usage: ./dryrun.sh <label> [count]
#   label: output tag (also activates caveman mode if it matches one)
#   count: optional, defaults to all questions in dataset.jsonl

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATASET="$SCRIPT_DIR/dataset.jsonl"
RESULTS_DIR="$SCRIPT_DIR/results"
MODEL="${CAVEMAN_BENCH_MODEL:-claude-opus-4-7}"

CAVEMAN_MODES=(off lite full ultra wenyan-lite wenyan wenyan-full wenyan-ultra)

usage() {
  cat >&2 <<EOF
usage: $0 <label> [count]

label: output tag. If it matches a caveman mode (${CAVEMAN_MODES[*]}),
       CAVEMAN_DEFAULT_MODE is exported to the subprocess. Any other
       value is accepted as a free-form label.

count: optional; omit to run all $([ -f "$DATASET" ] && wc -l <"$DATASET" | tr -d ' ' || echo '?') questions.

env:   CAVEMAN_BENCH_MODEL, CAVEMAN_BENCH_PREAMBLE
EOF
  exit 2
}

[[ $# -ge 1 && $# -le 2 ]] || usage
label="$1"
count="${2:-0}"

is_caveman_mode=0
for m in "${CAVEMAN_MODES[@]}"; do
  [[ "$label" == "$m" ]] && is_caveman_mode=1 && break
done

[[ -f "$DATASET" ]] || { echo "dataset not found: $DATASET" >&2; exit 1; }
command -v jq >/dev/null || { echo "jq required" >&2; exit 1; }
command -v claude >/dev/null || { echo "claude CLI required" >&2; exit 1; }
mkdir -p "$RESULTS_DIR"

ts="$(date -u +%Y%m%dT%H%M%SZ)"
out="$RESULTS_DIR/dryrun_${label}_${ts}.jsonl"
err_log="$RESULTS_DIR/dryrun_${label}_${ts}.stderr.log"

total="$(wc -l <"$DATASET" | tr -d ' ')"
if [[ "$count" -eq 0 || "$count" -gt "$total" ]]; then
  count="$total"
fi

echo "model:   $MODEL" >&2
if [[ "$is_caveman_mode" -eq 1 ]]; then
  echo "mode:    $label  (via CAVEMAN_DEFAULT_MODE)" >&2
  export CAVEMAN_DEFAULT_MODE="$label"
else
  echo "label:   $label  (free-form, no caveman mode exported)" >&2
fi
if [[ -n "${CAVEMAN_BENCH_PREAMBLE:-}" ]]; then
  echo "preamble: ${CAVEMAN_BENCH_PREAMBLE}" >&2
fi
echo "count:   $count / $total" >&2
echo "output:  $out" >&2
echo >&2

i=0
while IFS= read -r line; do
  i=$((i+1))
  [[ "$i" -gt "$count" ]] && break

  id="$(jq -r '.id' <<<"$line")"
  category="$(jq -r '.category' <<<"$line")"
  prompt="$(jq -r '.prompt' <<<"$line")"

  if [[ -n "${CAVEMAN_BENCH_PREAMBLE:-}" ]]; then
    effective_prompt="${CAVEMAN_BENCH_PREAMBLE}"$'\n\n'"${prompt}"
  else
    effective_prompt="$prompt"
  fi

  printf "[%d/%d] %s (%s)...\n" "$i" "$count" "$id" "$category" >&2

  raw="$(claude -p --model "$MODEL" --output-format json "$effective_prompt" </dev/null 2>>"$err_log")" || raw=""

  if [[ -z "$raw" ]] || ! jq empty >/dev/null 2>&1 <<<"$raw"; then
    jq -cn \
      --arg run_ts "$ts" \
      --arg label "$label" \
      --argjson index "$i" \
      --arg id "$id" \
      --arg category "$category" \
      --arg prompt "$prompt" \
      --arg err "claude invocation failed or returned non-JSON" \
      '{run_ts:$run_ts, label:$label, index:$index, id:$id, category:$category, prompt:$prompt, error:$err}' \
      >>"$out"
    continue
  fi

  jq -cn \
    --arg run_ts "$ts" \
    --arg label "$label" \
    --argjson index "$i" \
    --arg id "$id" \
    --arg category "$category" \
    --arg prompt "$prompt" \
    --argjson raw "$raw" \
    '{
      run_ts: $run_ts,
      label: $label,
      index: $index,
      id: $id,
      category: $category,
      prompt: $prompt,
      response: $raw.result,
      input_tokens: $raw.usage.input_tokens,
      output_tokens: $raw.usage.output_tokens,
      cache_read_input_tokens: $raw.usage.cache_read_input_tokens,
      cache_creation_input_tokens: $raw.usage.cache_creation_input_tokens,
      cost_usd: $raw.total_cost_usd,
      duration_ms: $raw.duration_ms,
      stop_reason: $raw.stop_reason,
      session_id: $raw.session_id,
      model_usage: $raw.modelUsage
    }' >>"$out"
done <"$DATASET"

echo >&2
echo "done. wrote $out" >&2
echo >&2

jq -s '
  {
    label: (.[0].label // "?"),
    n: length,
    errors: (map(select(.error != null)) | length),
    mean_output_tokens: ((map(.output_tokens // 0) | add) / length),
    median_output_tokens: (map(.output_tokens // 0) | sort | .[length/2|floor]),
    total_cost_usd: (map(.cost_usd // 0) | add)
  }
' "$out"

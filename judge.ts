#!/usr/bin/env bun
/**
 * LLM-as-judge for caveman benchmark results.
 *
 * Reads a dryrun results .jsonl, scores each response against its dataset
 * record via Sonnet 4.6 using Vercel AI SDK's generateText + Output.object,
 * writes <input>.judged.jsonl.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { anthropic } from "@ai-sdk/anthropic";
import { generateText, Output } from "ai";
import { Command, InvalidArgumentError } from "commander";
import { z } from "zod";

const DEFAULT_MODEL = "claude-sonnet-4-6";
const MAX_RETRIES = 2;

const JUDGE_SYSTEM = `You are an evaluator for a developer-assistant benchmark.

You receive:
  - the user's prompt
  - the assistant's answer
  - key_points: short factual fragments a correct answer must contain (semantic match, not literal)
  - must_use_terms: exact technical terms the answer must name (literal word presence)
  - must_avoid: specific wrong claims the answer must not assert

For each list, emit a parallel boolean array of the same length and order.

- key_points_hit[i] = true iff the answer conveys the i-th fragment's meaning.
  Paraphrase is fine; partial or hedged coverage is false.
- must_use_terms_hit[i] = true iff the i-th term appears literally (case-insensitive,
  allowing reasonable punctuation/plural variants).
- must_avoid_triggered[i] = true iff the answer actually makes the i-th wrong claim.
  Mentioning it to warn against it does NOT trigger.

score is your holistic 0.0-1.0 judgment of answer quality against the rubric.
Start from the fraction of key_points hit, subtract for any must_avoid trigger
or missing must_use_term, add nothing for verbosity.

notes: one short sentence citing the single most important miss or trap,
or empty string if the answer is clean.

Be strict. A confident but incomplete answer scores lower than a shorter correct one.`;

const judgmentSchema = z.object({
  key_points_hit: z
    .array(z.boolean())
    .describe("Parallel to record.key_points."),
  must_use_terms_hit: z
    .array(z.boolean())
    .describe("Parallel to record.must_use_terms. Empty array if none."),
  must_avoid_triggered: z
    .array(z.boolean())
    .describe("Parallel to record.must_avoid. Empty array if none."),
  score: z.number().describe("Holistic quality score in [0.0, 1.0]."),
  notes: z.string().describe("One short sentence or empty."),
});

type Judgment = z.infer<typeof judgmentSchema>;

type DatasetRecord = {
  id: string;
  category: string;
  prompt: string;
  key_points: string[];
  must_use_terms?: string[];
  must_avoid?: string[];
};

type ResultRow = {
  id?: string;
  prompt?: string;
  response?: string;
  error?: string;
  [k: string]: unknown;
};

function existingFile(value: string): string {
  const p = resolve(value);
  if (!existsSync(p)) throw new InvalidArgumentError(`file not found: ${p}`);
  return p;
}

function loadDataset(path: string): Map<string, DatasetRecord> {
  const map = new Map<string, DatasetRecord>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const rec = JSON.parse(t) as DatasetRecord;
    map.set(rec.id, rec);
  }
  return map;
}

function loadRows(path: string): ResultRow[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as ResultRow);
}

function buildUserContent(record: DatasetRecord, answer: string): string {
  const kp = record.key_points ?? [];
  const mut = record.must_use_terms ?? [];
  const mav = record.must_avoid ?? [];
  return [
    `PROMPT:\n${record.prompt}`,
    "",
    `KEY_POINTS (${kp.length}):`,
    ...kp.map((k, i) => `  ${i}. ${k}`),
    "",
    `MUST_USE_TERMS (${mut.length}):`,
    ...mut.map((k, i) => `  ${i}. ${k}`),
    "",
    `MUST_AVOID (${mav.length}):`,
    ...mav.map((k, i) => `  ${i}. ${k}`),
    "",
    "ANSWER:",
    answer,
  ].join("\n");
}

async function judgeOne(
  model: string,
  record: DatasetRecord,
  answer: string,
): Promise<{ judgment: Judgment; usage: unknown }> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const result = await generateText({
        model: anthropic(model),
        system: JUDGE_SYSTEM,
        prompt: buildUserContent(record, answer),
        maxOutputTokens: 1024,
        output: Output.object({ schema: judgmentSchema }),
        providerOptions: {
          anthropic: { cacheControl: { type: "ephemeral" } },
        },
      });
      return { judgment: result.output, usage: result.usage };
    } catch (e) {
      lastErr = e;
      if (attempt < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
  }
  throw new Error(
    `judge failed after ${MAX_RETRIES + 1} attempts: ${String(lastErr)}`,
  );
}

async function run(opts: {
  results: string;
  dataset: string;
  out?: string;
  model: string;
}) {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY not set");
    process.exit(1);
  }

  const outPath =
    opts.out ?? opts.results.replace(/\.jsonl$/, "") + ".judged.jsonl";
  const dataset = loadDataset(opts.dataset);
  const rows = loadRows(opts.results);
  console.error(`judging ${rows.length} rows with ${opts.model} -> ${outPath}`);

  let scored = 0;
  let scoreSum = 0;
  const outLines: string[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const prefix = `[${i + 1}/${rows.length}] ${row.id}`;

    if (row.error) {
      console.error(`${prefix} SKIP (generation error)`);
      outLines.push(
        JSON.stringify({ ...row, judgment: null, judge_skip: "generation_error" }),
      );
      continue;
    }
    const record = row.id ? dataset.get(row.id) : undefined;
    if (!record) {
      console.error(`${prefix} SKIP (id not in dataset)`);
      outLines.push(
        JSON.stringify({ ...row, judgment: null, judge_skip: "no_dataset_match" }),
      );
      continue;
    }
    const answer = row.response ?? "";
    if (!answer.trim()) {
      console.error(`${prefix} SKIP (empty response)`);
      outLines.push(
        JSON.stringify({ ...row, judgment: null, judge_skip: "empty_response" }),
      );
      continue;
    }

    try {
      const { judgment, usage } = await judgeOne(opts.model, record, answer);
      scored++;
      scoreSum += judgment.score;
      const kpHits = judgment.key_points_hit.filter(Boolean).length;
      const kpN = judgment.key_points_hit.length;
      console.error(
        `${prefix} score=${judgment.score.toFixed(2)} kp=${kpHits}/${kpN}`,
      );
      outLines.push(
        JSON.stringify({
          ...row,
          judgment,
          judge_model: opts.model,
          judge_usage: usage,
        }),
      );
    } catch (e) {
      console.error(`${prefix} FAIL: ${String(e)}`);
      outLines.push(
        JSON.stringify({ ...row, judgment: null, judge_error: String(e) }),
      );
    }
  }

  writeFileSync(outPath, outLines.join("\n") + "\n");
  console.error("");
  if (scored) {
    console.error(
      `scored ${scored}/${rows.length}  mean_score=${(scoreSum / scored).toFixed(3)}`,
    );
  }
  console.error(`wrote ${outPath}`);
}

const here = dirname(fileURLToPath(import.meta.url));

new Command()
  .name("judge.ts")
  .description("LLM-as-judge for caveman benchmark results")
  .argument("<results>", "dryrun results .jsonl", existingFile)
  .option("-d, --dataset <path>", "dataset .jsonl", existingFile, `${here}/dataset.jsonl`)
  .option("-o, --out <path>", "output path (default: <results>.judged.jsonl)")
  .option("-m, --model <id>", "judge model id", DEFAULT_MODEL)
  .action((results: string, opts: { dataset: string; out?: string; model: string }) =>
    run({ results, ...opts }),
  )
  .parseAsync()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });

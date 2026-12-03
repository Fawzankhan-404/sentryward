import { resolveConfig } from "../src/review/config/resolve.ts";
import type { CONTEXT_MODES, Config, DEEP_PASS_MODES } from "../src/review/config/schema.ts";
import type { LlmUsage, ReviewStatus } from "../src/review/core/models.ts";
import { mapLimit } from "../src/review/core/mapLimit.ts";
import type { GenerateAgentic } from "../src/review/llm/agentic.ts";
import type { Generate } from "../src/review/llm/providers.ts";
import type { ThinkingLevel } from "../src/review/llm/thinking.ts";
import { runReview } from "../src/review/pipeline.ts";
import { caseContext } from "./context.ts";
import type { EvalCase, Expected } from "./corpus.ts";
import { scoreCase, summarize, type CaseScore, type MatchOptions, type Totals } from "./match.ts";
import { costOf, type Price } from "./pricing.ts";

export interface EvalOptions {
  model: string;
  match: MatchOptions;
  // Cases reviewed at once; each review also runs its passes concurrently.
  concurrency: number;
  price?: Price;
  // What is being compared; absent keeps the case's own (or the default) setting.
  thinking?: ThinkingLevel;
  context?: (typeof CONTEXT_MODES)[number];
  // Deep review (review.deep) on or off for every case.
  deep?: boolean;
  // How the specialists share passes (review.deep.passes) when deep review runs.
  deepPasses?: (typeof DEEP_PASS_MODES)[number];
}

// The model calls a run makes: agentic passes need their own.
export interface EvalModels {
  generate: Generate;
  generateAgentic?: GenerateAgentic;
}

export interface CaseReport {
  id: string;
  title: string;
  language: string;
  status: ReviewStatus | "error";
  // Set when the review failed or threw; the case is then left out of the rates.
  error?: string;
  warnings: string[];
  expected: Expected[];
  score?: CaseScore;
  // Committable suggestions the validator removed for changing nothing; a
  // prompt that lowers this wastes fewer "apply" buttons.
  noopSuggestions: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    latencyMs: number;
    reasoningTokens: number;
    // Agentic passes only: model calls and tool calls by name.
    steps: number;
    toolCalls: Record<string, number>;
    byPurpose: Partial<Record<LlmUsage["purpose"], { calls: number; inputTokens: number; outputTokens: number }>>;
  };
  costUsd: number | null;
  // Deep review specialists' calls and their cost, by specialist.
  byLens: Record<string, { calls: number; costUsd: number | null }>;
}

export interface EvalRun {
  cases: CaseReport[];
  totals: Totals & { inputTokens: number; outputTokens: number; noopSuggestions: number; costUsd: number | null };
}

// The config a case is reviewed with: production defaults, the case's own
// override, then the model under test with no fallbacks, so a run measures one
// model only.
export function caseConfig(
  evalCase: EvalCase,
  model: string,
  settings: Pick<EvalOptions, "thinking" | "context" | "deep" | "deepPasses"> = {},
): Config {
  return resolveConfig({
    trigger: {
      ...evalCase.config,
      llm: {
        ...evalCase.config.llm,
        model,
        fallbackModels: [],
        ...(settings.thinking ? { thinking: settings.thinking } : {}),
      },
      review: {
        ...evalCase.config.review,
        ...(settings.context ? { context: settings.context } : {}),
        ...(settings.deep !== undefined || settings.deepPasses
          ? {
              deep: {
                ...evalCase.config.review?.deep,
                ...(settings.deep !== undefined ? { enabled: settings.deep } : {}),
                ...(settings.deepPasses ? { passes: settings.deepPasses } : {}),
              },
            }
          : {}),
      },
    },
  }).config;
}

function summarizeUsage(usage: LlmUsage[]): CaseReport["usage"] {
  const byPurpose: CaseReport["usage"]["byPurpose"] = {};
  for (const call of usage) {
    const entry = (byPurpose[call.purpose] ??= { calls: 0, inputTokens: 0, outputTokens: 0 });
    entry.calls += 1;
    entry.inputTokens += call.inputTokens;
    entry.outputTokens += call.outputTokens;
  }
  const toolCalls: Record<string, number> = {};
  for (const call of usage) {
    for (const [name, count] of Object.entries(call.toolCalls ?? {})) toolCalls[name] = (toolCalls[name] ?? 0) + count;
  }
  return {
    inputTokens: usage.reduce((total, call) => total + call.inputTokens, 0),
    outputTokens: usage.reduce((total, call) => total + call.outputTokens, 0),
    latencyMs: usage.reduce((total, call) => total + call.latencyMs, 0),
    reasoningTokens: usage.reduce((total, call) => total + (call.reasoningTokens ?? 0), 0),
    steps: usage.reduce((total, call) => total + (call.steps ?? 0), 0),
    toolCalls,
    byPurpose,
  };
}

function byLens(usage: LlmUsage[], price: Price | undefined): CaseReport["byLens"] {
  const groups = new Map<string, LlmUsage[]>();
  for (const call of usage) if (call.lens) groups.set(call.lens, [...(groups.get(call.lens) ?? []), call]);
  return Object.fromEntries([...groups].map(([lens, calls]) => [lens, { calls: calls.length, costUsd: costOf(calls, price) }]));
}

// One row per reviewer for the eval's table: the findings it filed that met
// an expectation (hits) or did not, and what its calls cost. A grouped deep
// review pass (review.deep.passes: grouped) is tagged with its members joined
// by "+" and its cost cannot be split between them, so its row adds up its
// members' hits and false positives to set against that cost; a member's own
// row keeps its findings, with no calls unless it also ran a pass alone (a
// group narrowed by review.deep.scope: relevant). calls is null for a row
// with no calls of its own.
export interface LensRow {
  hits: number;
  falsePositives: number;
  calls: number | null;
  costUsd: number | null;
}

export function lensTable(cases: CaseReport[]): Map<string, LensRow> {
  const rows = new Map<string, LensRow>();
  const entry = (lens: string) => {
    let found = rows.get(lens);
    if (!found) rows.set(lens, (found = { hits: 0, falsePositives: 0, calls: null, costUsd: 0 }));
    return found;
  };
  for (const report of cases) {
    for (const finding of report.score?.findings ?? []) {
      if (!finding.reviewer) continue;
      if (finding.outcome === "match") entry(finding.reviewer).hits += 1;
      else entry(finding.reviewer).falsePositives += 1;
    }
    for (const [lens, spent] of Object.entries(report.byLens)) {
      const found = entry(lens);
      found.calls = (found.calls ?? 0) + spent.calls;
      found.costUsd = found.costUsd === null || spent.costUsd === null ? null : found.costUsd + spent.costUsd;
    }
  }
  for (const [lens, group] of rows) {
    if (!lens.includes("+")) continue;
    for (const member of lens.split("+")) {
      group.hits += rows.get(member)?.hits ?? 0;
      group.falsePositives += rows.get(member)?.falsePositives ?? 0;
    }
  }
  for (const row of rows.values()) if (row.calls === null) row.costUsd = null;
  return rows;
}

export async function evaluateCase(evalCase: EvalCase, models: EvalModels, options: EvalOptions): Promise<CaseReport> {
  const base = { id: evalCase.id, title: evalCase.title, language: evalCase.language, expected: evalCase.expected };
  try {
    const result = await runReview(
      { changeSet: evalCase.changeSet, config: caseConfig(evalCase, options.model, options) },
      {
        generate: models.generate,
        context: caseContext(evalCase.dir),
        ...(models.generateAgentic ? { generateAgentic: models.generateAgentic } : {}),
      },
    );
    const usage = summarizeUsage(result.usage);
    if (result.status === "failed") {
      // A call that threw (e.g. on a malformed response) may still have been
      // billed, and its usage is not in the result, so the cost is unknown.
      return {
        ...base,
        status: "failed",
        error: result.errors.join("; "),
        warnings: result.warnings,
        noopSuggestions: result.validation.noopSuggestions ?? 0,
        usage,
        costUsd: null,
        byLens: byLens(result.usage, options.price),
      };
    }
    const costUsd = costOf(result.usage, options.price);
    return {
      ...base,
      status: result.status,
      warnings: result.warnings,
      score: scoreCase(result.findings, evalCase.expected, evalCase.traps, options.match),
      noopSuggestions: result.validation.noopSuggestions ?? 0,
      usage,
      costUsd,
      byLens: byLens(result.usage, options.price),
    };
  } catch (err) {
    // The throw may have come after billable calls, whose usage is lost with
    // the result, so the cost is unknown rather than zero.
    return {
      ...base,
      status: "error",
      error: err instanceof Error ? err.message : String(err),
      warnings: [],
      noopSuggestions: 0,
      usage: summarizeUsage([]),
      costUsd: null,
      byLens: {},
    };
  }
}

export async function evaluate(cases: EvalCase[], models: EvalModels, options: EvalOptions): Promise<EvalRun> {
  const reports = await mapLimit(cases, options.concurrency, (evalCase) => evaluateCase(evalCase, models, options));
  const costs = reports.map((report) => report.costUsd);
  return {
    cases: reports,
    totals: {
      ...summarize(reports.map((report) => ({ expectedCount: report.expected.length, score: report.score }))),
      inputTokens: reports.reduce((total, report) => total + report.usage.inputTokens, 0),
      outputTokens: reports.reduce((total, report) => total + report.usage.outputTokens, 0),
      noopSuggestions: reports.reduce((total, report) => total + report.noopSuggestions, 0),
      costUsd: costs.includes(null) ? null : costs.reduce<number>((total, cost) => total + (cost ?? 0), 0),
    },
  };
}

import type { Config } from "../config/schema.ts";
import type { Finding, LlmUsage } from "../core/models.ts";
import { DUPLICATES_SYSTEM_PROMPT, duplicatesUserPrompt } from "./prompt.ts";
import { callUsage, failedUsage, type Generate, generateWithFallback, modelChain } from "./providers.ts";
import { duplicatesOutputSchema, repairDuplicatesOutput } from "./schemas.ts";

// A few short lists of indices.
export const DUPLICATES_OUTPUT_TOKENS = 500;

export interface DuplicatesJudgement {
  groups: number[][];
  usage: LlmUsage;
  failedUsage: LlmUsage[];
  warnings: string[];
}

// Runs on the model chain `models` names (the caller picks the one the job
// checked before it started). Its usage is filed under "verify" either way: it
// is the step that checks findings, so the dashboard's cost split needs no new
// purpose.
export async function judgeDuplicates(
  generate: Generate,
  findings: Finding[],
  config: Config,
  models: "verify" | "review",
): Promise<DuplicatesJudgement> {
  const response = await generateWithFallback(generate, modelChain(config.llm, models), {
    system: DUPLICATES_SYSTEM_PROMPT,
    prompt: duplicatesUserPrompt(findings),
    schema: duplicatesOutputSchema,
    schemaName: "finding_duplicates",
    repair: repairDuplicatesOutput,
    temperature: config.llm.temperature,
    maxOutputTokens: Math.min(config.llm.maxTokens, DUPLICATES_OUTPUT_TOKENS),
    thinking: models === "verify" ? (config.llm.verifyThinking ?? config.llm.thinking) : config.llm.thinking,
  });
  return {
    groups: response.object.groups,
    usage: { purpose: "verify", model: response.model, ...callUsage(response), latencyMs: response.latencyMs },
    failedUsage: failedUsage(response.failedAttempts ?? [], "verify"),
    warnings: response.warnings ?? [],
  };
}

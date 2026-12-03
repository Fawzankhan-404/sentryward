import { describe, expect, it } from "vitest";
import { parseRepoFile } from "../src/review/config/repoFile.ts";
import { resolveConfig } from "../src/review/config/resolve.ts";
import { SPECIALISTS, configOverrideSchema, type Config, type ConfigOverride } from "../src/review/config/schema.ts";
import { estimateTokens } from "../src/review/context/budget.ts";
import { planChunks } from "../src/review/context/chunk.ts";
import type { ContextSource } from "../src/review/context/gather.ts";
import type { Finding, RiskyArea } from "../src/review/core/models.ts";
import type { AgenticRequest, AgenticResponse, GenerateAgentic } from "../src/review/llm/agentic.ts";
import {
  SPECIALIST_GROUPS,
  SPECIALIST_INSTRUCTIONS,
  chunkCacheKey,
  deepDecision,
  lensesFor,
  passKey,
  scopedSpecialistPass,
  specialistApplies,
  specialistLenses,
} from "../src/review/llm/lenses.ts";
import { reviewLensPrompt, reviewSystemPrompt } from "../src/review/llm/prompt.ts";
import { repairReviewOutput, reviewOutputSchemaFor } from "../src/review/llm/schemas.ts";
import { formatInstruction, parseLenient } from "../src/review/llm/format.ts";
import type { Generate, GenerateRequest } from "../src/review/llm/providers.ts";
import { ModelCallError } from "../src/review/llm/providers.ts";
import { USER_PROMPT_ALLOWANCE, runReview } from "../src/review/pipeline.ts";
import { candidateGroups } from "../src/review/validate/dedupeAcrossLenses.ts";
import { mergeAcrossLenses, titleOverlap } from "../src/review/validate/lensDedupe.ts";
import { validateFindings } from "../src/review/validate/validator.ts";
import { APP_PATCH, makeChangeSet } from "./helpers/changeSet.ts";
import { fakeModel, modelFinding } from "./helpers/model.ts";

// Walkthrough off so every model call in these tests is a review pass.
const config = (override: ConfigOverride = {}): Config =>
  resolveConfig({ trigger: { ...override, output: { walkthrough: false, ...override.output } } }).config;

const deep = (specialists: Config["review"]["deep"]["specialists"], override: ConfigOverride = {}) =>
  config({ ...override, review: { ...override.review, deep: { enabled: true, specialists } } });

// The specialist a review request was made for, read off its system prompt.
function specialistOf(request: GenerateRequest<unknown>): string | undefined {
  return SPECIALISTS.find((id) => request.promptSuffix?.includes(SPECIALIST_INSTRUCTIONS[id]));
}

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    file: "src/app.ts",
    startLine: 11,
    endLine: 11,
    severity: "major",
    category: "bug",
    kind: "potential_issue",
    effort: "quick_win",
    title: "b overflows for large a",
    body: "b",
    confidence: 0.9,
    evidence: "execution_path",
    evidenceNote: "n",
    evidenceFiles: [],
    source: "llm",
    fingerprint: "fp",
    bucket: "actionable",
    ...overrides,
  };
}

describe("deep review config", () => {
  it("is off by default, with every specialist selected", () => {
    expect(config().review.deep).toEqual({
      enabled: false,
      autoOn: ["auth", "database", "api"],
      specialists: ["naming", "invariants", "boundaries", "contracts", "tests", "leaks", "consistency"],
      passes: "separate",
      scope: "all",
    });
    expect(lensesFor(config()).map((lens) => lens.id)).toEqual(["general"]);
  });

  it("can be turned on alone, keeping the specialists from below", () => {
    const resolved = resolveConfig({
      repoSettings: { review: { deep: { specialists: ["tests"] } } },
      trigger: { review: { deep: { enabled: true } } },
    });
    expect(resolved.config.review.deep).toEqual({
      enabled: true,
      autoOn: ["auth", "database", "api"],
      specialists: ["tests"],
      passes: "separate",
      scope: "all",
    });
    expect(resolved.sources["review.deep.enabled"]).toBe("trigger");
    expect(resolved.sources["review.deep.specialists"]).toBe("repoSettings");
    expect(lensesFor(resolved.config).map((lens) => lens.id)).toEqual(["general", "tests"]);
  });

  it("reads snake_case from the repository file and refuses an empty or repeated list", () => {
    const parsed = parseRepoFile(".sentryward.yaml", "review:\n  deep:\n    enabled: true\n    specialists: [leaks]\n");
    expect(parsed).toEqual({ override: { review: { deep: { enabled: true, specialists: ["leaks"] } } }, warnings: [] });
    expect(configOverrideSchema.safeParse({ review: { deep: { specialists: [] } } }).success).toBe(false);
    expect(configOverrideSchema.safeParse({ review: { deep: { specialists: ["tests", "tests"] } } }).success).toBe(false);
    expect(configOverrideSchema.safeParse({ review: { deep: { specialists: ["vibes"] } } }).success).toBe(false);
  });
});

describe("auto deep review", () => {
  const auto = (autoOn?: RiskyArea["kind"][]) =>
    config({ review: { deep: { enabled: "auto", ...(autoOn ? { autoOn } : {}), specialists: ["tests"] } } });
  const route: RiskyArea = { kind: "api", path: "src/routes.ts", reason: "changes an API route" };
  const write: RiskyArea = { kind: "database", path: "src/store.ts", reason: "changes a database write" };
  // Changes a route, which context/risk.ts flags as an api risky area.
  const ROUTE_PATCH = '@@ -1,2 +1,3 @@\n import { app } from "./app";\n+app.post("/users", createUser);\n export {};';
  const routeChange = () => makeChangeSet([{ path: "src/routes.ts", changeType: "modified", patch: ROUTE_PATCH }]);

  it("reads auto and auto_on from the repository file and refuses a bad list", () => {
    const parsed = parseRepoFile(".sentryward.yaml", "review:\n  deep:\n    enabled: auto\n    auto_on: [auth]\n");
    expect(parsed).toEqual({ override: { review: { deep: { enabled: "auto", autoOn: ["auth"] } } }, warnings: [] });
    expect(configOverrideSchema.safeParse({ review: { deep: { autoOn: [] } } }).success).toBe(false);
    expect(configOverrideSchema.safeParse({ review: { deep: { autoOn: ["api", "api"] } } }).success).toBe(false);
    expect(configOverrideSchema.safeParse({ review: { deep: { autoOn: ["css"] } } }).success).toBe(false);
    expect(configOverrideSchema.safeParse({ review: { deep: { enabled: "sometimes" } } }).success).toBe(false);
  });

  it("is overridden by a run that asked for a deep review", () => {
    const resolved = resolveConfig({
      repoSettings: { review: { deep: { enabled: "auto" } } },
      trigger: { review: { deep: { enabled: true } } },
    });
    expect(resolved.config.review.deep.enabled).toBe(true);
    expect(resolved.sources["review.deep.enabled"]).toBe("trigger");
  });

  it("decides from the risky areas of the kinds it runs for", () => {
    expect(deepDecision(deep(["tests"]), [])).toEqual({ run: true });
    expect(deepDecision(config(), [route])).toEqual({ run: false });
    expect(deepDecision(auto(), [route, write])).toEqual({ run: true, auto: { matched: [route, write] } });
    expect(deepDecision(auto(["database"]), [route, write])).toEqual({ run: true, auto: { matched: [write] } });
    expect(deepDecision(auto(["auth"]), [route, write])).toEqual({ run: false, auto: { matched: [] } });
    expect(deepDecision(auto(), [])).toEqual({ run: false, auto: { matched: [] } });
    // "auto" is a string, so it must never read as on.
    expect(lensesFor(auto()).map((lens) => lens.id)).toEqual(["general"]);
  });

  it("runs the specialists on a change touching a chosen kind, and says why", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    const result = await runReview({ changeSet: routeChange(), config: auto() }, { generate });
    expect(requests.map(specialistOf)).toEqual([undefined, "tests"]);
    expect(result.deepAuto).toEqual({ ran: true, matched: [expect.objectContaining({ kind: "api", path: "src/routes.ts" })] });
  });

  it("runs only the general pass on a change touching none, or only kinds not chosen", async () => {
    const plain = fakeModel({ code_review: { findings: [] } });
    const quiet = await runReview({ changeSet: makeChangeSet(), config: auto() }, { generate: plain.generate });
    expect(plain.requests.map(specialistOf)).toEqual([undefined]);
    expect(quiet.deepAuto).toEqual({ ran: false, matched: [] });

    const other = fakeModel({ code_review: { findings: [] } });
    const result = await runReview({ changeSet: routeChange(), config: auto(["auth", "database"]) }, { generate: other.generate });
    expect(other.requests.map(specialistOf)).toEqual([undefined]);
    expect(result.deepAuto).toEqual({ ran: false, matched: [] });
  });

  it("decides an incremental review on the files it reviews again", async () => {
    const changeSet = makeChangeSet([
      { path: "src/routes.ts", changeType: "modified", patch: ROUTE_PATCH },
      { path: "src/app.ts", changeType: "modified", patch: APP_PATCH },
    ]);
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    const increment = { fromSha: "a", toSha: "head", paths: new Set(["src/app.ts"]), carried: [] };
    const result = await runReview({ changeSet, config: auto(), increment }, { generate });
    expect(requests.map(specialistOf)).toEqual([undefined]);
    expect(result.deepAuto).toEqual({ ran: false, matched: [] });
  });

  it("decides on every risky area, not only the first ten it lists", async () => {
    const routes = Array.from({ length: 12 }, (_, index) => ({
      path: `src/routes/r${index}.ts`,
      changeType: "modified" as const,
      patch: ROUTE_PATCH,
    }));
    const auth = { path: "src/auth/session.ts", changeType: "modified" as const, patch: "@@ -1,1 +1,2 @@\n export {};\n+export const ttl = 60;" };
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    const result = await runReview({ changeSet: makeChangeSet([...routes, auth]), config: auto(["auth"]) }, { generate });
    expect(requests.map(specialistOf)).toEqual([undefined, "tests"]);
    expect(result.deepAuto).toEqual({ ran: true, matched: [expect.objectContaining({ kind: "auth", path: "src/auth/session.ts" })] });

    // What the result stores is capped like the walkthrough's list.
    const all = await runReview({ changeSet: makeChangeSet(routes), config: auto() }, { generate });
    expect(all.deepAuto?.ran).toBe(true);
    expect(all.deepAuto?.matched).toHaveLength(10);
  });

  it("does not count a risky file the plan leaves out", async () => {
    // One hunk larger than a whole pass, so the migration is never reviewed.
    const body = Array.from({ length: 30_000 }, (_, index) => `+CREATE INDEX idx_${index} ON t (c${index});`).join("\n");
    const migration = { path: "prisma/migrations/1/migration.sql", changeType: "added" as const, patch: `@@ -0,0 +1,30000 @@\n${body}` };
    const docs = { path: "README.md", changeType: "modified" as const, patch: "@@ -1,1 +1,2 @@\n # Web\n+More docs." };
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    const result = await runReview({ changeSet: makeChangeSet([migration, docs]), config: auto() }, { generate });
    expect(requests.map(specialistOf)).toEqual([undefined]);
    expect(result.deepAuto).toEqual({ ran: false, matched: [] });
    expect(result.coverage.omissions).toContainEqual(expect.objectContaining({ path: migration.path, reason: "too_large" }));
  });

  it("counts a risky hunk of a split file only when its part is planned", async () => {
    // Three added hunks of ~37k tokens each as rendered: no two fit one 60k
    // pass, so the file is split into three parts. The route sits in the
    // middle hunk, so the planned case fails unless the parts' hunks are
    // merged (the last part alone would hide it), and one pass leaves exactly
    // that hunk out.
    const LINES = 5_000;
    const hunk = (index: number, extra: string[] = []) => {
      const lines = [...extra, ...Array.from({ length: LINES - extra.length }, (_, line) => `+const v${index}_${line} = 0;`)];
      const start = index * LINES + 1;
      return `@@ -${start - 1},0 +${start},${LINES} @@\n${lines.join("\n")}`;
    };
    const server = {
      path: "src/server.ts",
      changeType: "modified" as const,
      patch: [hunk(0), hunk(1, ['+app.post("/users", createUser);']), hunk(2)].join("\n"),
    };

    const planned = fakeModel({ code_review: { findings: [] } });
    const result = await runReview({ changeSet: makeChangeSet([server]), config: auto() }, { generate: planned.generate });
    expect(planned.requests.map(specialistOf).sort()).toEqual(["tests", "tests", "tests", undefined, undefined, undefined]);
    expect(result.deepAuto).toEqual({ ran: true, matched: [expect.objectContaining({ kind: "api", path: server.path })] });

    const cut = fakeModel({ code_review: { findings: [] } });
    const config = auto();
    const onePass = { ...config, review: { ...config.review, maxChunks: 1 } };
    const omitted = await runReview({ changeSet: makeChangeSet([server]), config: onePass }, { generate: cut.generate });
    expect(cut.requests.map(specialistOf)).toEqual([undefined]);
    expect(omitted.deepAuto).toEqual({ ran: false, matched: [] });
    expect(omitted.coverage.omissions).toContainEqual(expect.objectContaining({ path: server.path, reason: "budget" }));
  });

  it("plans a review it decided not to deepen for the general lens alone", async () => {
    // One plain hunk, sized one token over what a pass fits beside the longest
    // specialist prompt but within what the general prompt leaves.
    const body = Array.from({ length: 2_000 }, (_, line) => `+const v${line} = 0;`).join("\n");
    const file = { path: "src/app.ts", changeType: "modified" as const, patch: `@@ -0,0 +1,2000 @@\n${body}` };
    const changeSet = makeChangeSet([file]);
    const fits = (budget: number) => {
      const plan = planChunks(changeSet.files, budget, 10);
      return plan.omissions.length === 0 && plan.chunks.length === 1;
    };
    let low = 1;
    let high = 60_000;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (fits(mid)) high = mid;
      else low = mid + 1;
    }
    const needed = low;

    const base = auto();
    const promptTokens = (runDeep: boolean) =>
      estimateTokens(reviewSystemPrompt(base)) +
      Math.max(...lensesFor(base, runDeep).map((lens) => estimateTokens(reviewLensPrompt(base, lens))));
    expect(promptTokens(true)).toBeGreaterThan(promptTokens(false));
    // diffTokenBudget: the ceiling less the overhead and its 2,000 safety tokens.
    const contextBudget = needed - 1 + promptTokens(true) + USER_PROMPT_ALLOWANCE + 2_000;
    const tight = { ...base, llm: { ...base.llm, contextBudget } };

    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    const result = await runReview({ changeSet, config: tight }, { generate });
    expect(requests.map(specialistOf)).toEqual([undefined]);
    expect(result.deepAuto).toEqual({ ran: false, matched: [] });
    expect(result.coverage.omissions).toEqual([]);

    // The same budget does leave it out of a deep review.
    const forced = await runReview({ changeSet, config: { ...tight, review: { ...tight.review, deep: { ...tight.review.deep, enabled: true } } } }, { generate });
    expect(forced.coverage.omissions).toContainEqual(expect.objectContaining({ path: file.path, reason: "too_large" }));
  });

  it("reports risky code that fits only the general-lens plan, without deepening", async () => {
    // As above, but one line of the hunk changes an API route: the deep-budget
    // plan leaves it out and finds nothing, the general plan reviews it.
    const lines = Array.from({ length: 2_000 }, (_, line) => `+const v${line} = 0;`);
    lines[1_000] = '+app.post("/users", createUser);';
    const file = { path: "src/app.ts", changeType: "modified" as const, patch: `@@ -0,0 +1,2000 @@\n${lines.join("\n")}` };
    const changeSet = makeChangeSet([file]);
    const fits = (budget: number) => {
      const plan = planChunks(changeSet.files, budget, 10);
      return plan.omissions.length === 0 && plan.chunks.length === 1;
    };
    let low = 1;
    let high = 60_000;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (fits(mid)) high = mid;
      else low = mid + 1;
    }

    const base = auto();
    const promptTokens = (runDeep: boolean) =>
      estimateTokens(reviewSystemPrompt(base)) +
      Math.max(...lensesFor(base, runDeep).map((lens) => estimateTokens(reviewLensPrompt(base, lens))));
    const contextBudget = low - 1 + promptTokens(true) + USER_PROMPT_ALLOWANCE + 2_000;
    const tight = { ...base, llm: { ...base.llm, contextBudget } };

    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    const result = await runReview({ changeSet, config: tight }, { generate });
    expect(requests.map(specialistOf)).toEqual([undefined]);
    expect(result.deepAuto).toEqual({ ran: false, matched: [expect.objectContaining({ kind: "api", path: file.path })] });
    expect(result.coverage.omissions).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining("Deep review was skipped"));
  });

  it("records nothing when deep review is simply on or off", async () => {
    const { generate } = fakeModel({ code_review: { findings: [] } });
    expect((await runReview({ changeSet: routeChange(), config: deep(["tests"]) }, { generate })).deepAuto).toBeUndefined();
    expect((await runReview({ changeSet: routeChange(), config: config() }, { generate })).deepAuto).toBeUndefined();
  });
});

describe("specialist prompts", () => {
  const withRule = (override: ConfigOverride = {}) =>
    config({ ...override, rules: [{ id: "no-console", description: "Do not log with console.", severity: "minor" }] });

  it("give a specialist its own instructions instead of the team rules", () => {
    const [general, tests] = lensesFor(deep(["tests"], {}));
    const cfg = withRule({ review: { deep: { enabled: true, specialists: ["tests"] } } });
    const generalPrompt = reviewLensPrompt(cfg, general);
    const testsPrompt = reviewLensPrompt(cfg, tests);

    expect(generalPrompt).toContain("no-console");
    expect(generalPrompt).not.toContain("Deep review pass");
    expect(testsPrompt).toContain(SPECIALIST_INSTRUCTIONS.tests);
    expect(testsPrompt).not.toContain("no-console");
    // Neither is in the system prompt, which every lens shares, so all
    // passes over a chunk stay cacheable from one prefix.
    expect(reviewSystemPrompt(cfg)).not.toContain("no-console");
    expect(reviewSystemPrompt(cfg)).not.toContain(SPECIALIST_INSTRUCTIONS.tests);
  });
});

describe("runReview with deep review", () => {
  it("runs one general pass per chunk without deep review", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    await runReview({ changeSet: makeChangeSet(), config: config() }, { generate });
    expect(requests).toHaveLength(1);
    expect(specialistOf(requests[0]!)).toBeUndefined();
  });

  it("runs a chunk's general pass first, then its specialists over the same cached prefix", async () => {
    const events: string[] = [];
    const requests: GenerateRequest<unknown>[] = [];
    const generate = (async (request: GenerateRequest<unknown>) => {
      if (request.schemaName !== "code_review") throw new Error(`unexpected ${request.schemaName}`);
      requests.push(request);
      const lens = specialistOf(request) ?? "general";
      events.push(`start ${lens}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end ${lens}`);
      return { object: { findings: [] }, model: request.model, inputTokens: 100, outputTokens: 20, latencyMs: 5 };
    }) as Generate;

    await runReview({ changeSet: makeChangeSet(), config: deep(["naming", "tests"]) }, { generate, concurrency: 3 });

    expect(events.slice(0, 2)).toEqual(["start general", "end general"]);
    expect(events.slice(2, 4).sort()).toEqual(["start naming", "start tests"]);
    // Only the lens part differs, and it comes last.
    expect(new Set(requests.map((request) => request.system)).size).toBe(1);
    expect(new Set(requests.map((request) => request.prompt)).size).toBe(1);
    expect(new Set(requests.map((request) => request.promptSuffix)).size).toBe(3);
    expect(requests.every((request) => request.cachePrefix)).toBe(true);
  });

  it("does not mark the prefix for the cache when only the general pass runs", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    await runReview({ changeSet: makeChangeSet(), config: config() }, { generate });
    expect(requests[0]!.cachePrefix).toBe(false);
  });

  it("adds a pass per specialist and tags what each one found", async () => {
    const progress: number[] = [];
    const { generate, requests } = fakeModel({
      code_review: (request: GenerateRequest<unknown>) => {
        const specialist = specialistOf(request);
        if (specialist === "tests") {
          // Filed under testing, which the default categories leave out, and
          // naming a rule it was never given.
          return {
            findings: [
              modelFinding({ title: "The new branch has no test", category: "testing", severity: "minor", ruleId: "no-console" }),
            ],
          };
        }
        if (specialist === "naming") return { findings: [] };
        return { findings: [modelFinding()] };
      },
      // Both reports sit on line 11, but a missing-test report is never
      // compared with the bug it is about, so no duplicate check runs.
      finding_duplicates: { groups: [] },
    });

    const result = await runReview(
      { changeSet: makeChangeSet(), config: deep(["naming", "tests"]) },
      {
        generate,
        onProgress: (p) => {
          if (p.stage === "reviewing") progress.push(p.passes!.total);
        },
      },
    );

    const passes = requests.filter((request) => request.schemaName === "code_review");
    expect(passes.map(specialistOf)).toEqual([undefined, "naming", "tests"]);
    expect(requests.filter((request) => request.schemaName === "finding_duplicates")).toHaveLength(0);
    // The first report comes before any pass finishes, then one per pass.
    expect(progress).toEqual([3, 3, 3, 3]);
    expect(result.status).toBe("completed");
    expect(result.coverage.passes).toBe(1);
    expect(result.findings.map((f) => [f.title, f.reviewer, f.category, f.source])).toEqual([
      ["b overflows for large a", undefined, "bug", "llm"],
      ["The new branch has no test", "tests", "testing", "llm"],
    ]);
    expect(result.findings[1]!.ruleId).toBeUndefined();
    expect(result.usage.filter((call) => call.purpose === "review").map((call) => call.lens)).toEqual([undefined, "naming", "tests"]);
  });

  it("keeps the review complete when a specialist pass fails", async () => {
    const { generate } = fakeModel({
      code_review: (request: GenerateRequest<unknown>) =>
        specialistOf(request) === "leaks"
          ? new ModelCallError("unparseable", [{ model: "anthropic/x", inputTokens: 900, outputTokens: 80, latencyMs: 4 }])
          : { findings: [modelFinding()] },
    });

    const result = await runReview({ changeSet: makeChangeSet(), config: deep(["leaks"]) }, { generate });

    expect(result.status).toBe("completed");
    expect(result.errors).toEqual([]);
    expect(result.coverage).toMatchObject({ reviewedFiles: ["src/app.ts"], omissions: [] });
    expect(result.warnings).toEqual(["Deep review pass leaks on pass 1 failed: unparseable"]);
    expect(result.usage.filter((call) => call.failed)).toEqual([
      expect.objectContaining({ purpose: "review", lens: "leaks", inputTokens: 900, failed: true }),
    ]);
    expect(result.findings).toHaveLength(1);
  });

  it("still fails the review when the general pass fails", async () => {
    const { generate } = fakeModel({
      code_review: (request: GenerateRequest<unknown>) =>
        specialistOf(request) ? { findings: [modelFinding({ title: "Something else" })] } : new Error("down"),
    });

    const result = await runReview({ changeSet: makeChangeSet(), config: deep(["boundaries"]) }, { generate });

    expect(result.status).toBe("failed");
    expect(result.errors).toEqual(["Review pass 1 failed: down"]);
    // The specialist's findings need a file the general pass reviewed, and
    // their loss is said, since the specialist's call was paid for.
    expect(result.findings).toEqual([]);
    expect(result.warnings).toContain("1 deep review finding was dropped with files whose review pass failed");
  });

  it("drops only what a specialist found in the part of a split file whose general pass failed", async () => {
    // Each hunk nearly fills the 2,000-token minimum pass, so the file is
    // split across two passes.
    const patch = [
      `@@ -1,2 +1,3 @@\n a\n+${"x".repeat(7000)}\n b`,
      `@@ -100,2 +100,3 @@\n a\n+${"y".repeat(7000)}\n b`,
    ].join("\n");
    const changeSet = makeChangeSet([{ path: "src/big.ts", changeType: "modified", patch }]);
    const { generate } = fakeModel({
      code_review: (request: GenerateRequest<unknown>) => {
        const second = request.prompt.includes("yyyy");
        if (!specialistOf(request)) return second ? new Error("down") : { findings: [] };
        const line = second ? 101 : 2;
        return {
          findings: [modelFinding({ file: "src/big.ts", startLine: line, endLine: line, title: `Problem on line ${line}` })],
        };
      },
    });

    const result = await runReview(
      { changeSet, config: deep(["boundaries"], { llm: { contextBudget: 4000 }, review: { requireEvidence: false } }) },
      { generate },
    );

    expect(result.coverage.passes).toBe(2);
    expect(result.errors).toEqual(["Review pass 2 failed: down"]);
    expect(result.findings.map((f) => [f.title, f.reviewer])).toEqual([["Problem on line 2", "boundaries"]]);
    expect(result.warnings).toContain("1 deep review finding was dropped with files whose review pass failed");
  });

  it("says nothing about dropped findings when the general pass succeeds", async () => {
    const { generate } = fakeModel({ code_review: { findings: [modelFinding()] } });

    const result = await runReview({ changeSet: makeChangeSet(), config: deep(["boundaries"]) }, { generate });

    expect(result.warnings.filter((warning) => warning.includes("dropped"))).toEqual([]);
  });

  it("leaves half the agentic searches to the general passes and tags the specialist's findings", async () => {
    const searched: string[] = [];
    const context: ContextSource = {
      readFile: async () => null,
      searchCode: async (term) => {
        searched.push(term);
        return [];
      },
    };
    // Calls the pass's search tool the way the SDK would, without a model.
    const search = (request: AgenticRequest<unknown>, term: string) =>
      (request.tools.search_code as unknown as { execute: (input: unknown, options: unknown) => Promise<string> }).execute(
        { term },
        { toolCallId: "t", messages: [], context: {} },
      );
    // Two passes, as in the split-file test above. A chunk's specialist only
    // starts once its own general pass is done, so the second chunk's general
    // pass waits for the first chunk's specialist to spend what it can: the
    // test shows the specialist stopping at the reserve rather than the general
    // pass simply getting there first.
    const patch = [
      `@@ -1,2 +1,3 @@\n a\n+${"x".repeat(7000)}\n b`,
      `@@ -100,2 +100,3 @@\n a\n+${"y".repeat(7000)}\n b`,
    ].join("\n");
    const changeSet = makeChangeSet([{ path: "src/big.ts", changeType: "modified", patch }]);
    let specialistDone!: () => void;
    const specialistFinished = new Promise<void>((resolve) => (specialistDone = resolve));
    const generateAgentic: GenerateAgentic = async <T>(request: AgenticRequest<T>): Promise<AgenticResponse<T>> => {
      const req = request as AgenticRequest<unknown>;
      const specialist = !!req.promptSuffix?.includes(SPECIALIST_INSTRUCTIONS.tests);
      const second = req.prompt.includes("yyyy");
      if (specialist && !second) {
        for (const term of ["s1", "s2", "s3", "s4"]) await search(req, term);
        specialistDone();
      } else if (!specialist && second) {
        await specialistFinished;
        for (const term of ["g1", "g2", "g3"]) await search(req, term);
      }
      const line = second ? 101 : 2;
      const findings = specialist
        ? [modelFinding({ file: "src/big.ts", startLine: line, endLine: line, title: `No test for line ${line}`, category: "testing", severity: "minor" })]
        : [];
      return { object: { findings } as T, model: request.model, inputTokens: 900, outputTokens: 60, latencyMs: 9, steps: 2, toolCalls: {} };
    };

    const result = await runReview(
      {
        changeSet,
        config: deep(["tests"], {
          llm: { contextBudget: 4000 },
          review: { context: "agentic", agent: { maxSearches: 4 }, requireEvidence: false },
        }),
      },
      { generate: fakeModel({}).generate, generateAgentic, context, concurrency: 2 },
    );

    expect(result.coverage.passes).toBe(2);
    // 4 searches in all: the specialist stops at 2, leaving 2 for the general
    // pass. Context gathering searches too, outside the passes' budget.
    expect(searched.filter((term) => /^[sg]\d$/.test(term))).toEqual(["s1", "s2", "g1", "g2"]);
    expect(result.status).toBe("completed");
    expect(result.findings.map((f) => [f.title, f.reviewer])).toEqual([
      ["No test for line 2", "tests"],
      ["No test for line 101", "tests"],
    ]);
    expect(result.usage.filter((call) => call.purpose === "review").map((call) => call.lens)).toEqual([
      undefined,
      undefined,
      "tests",
      "tests",
    ]);
  });

  it("merges a specialist's rewording of a general finding, but not a different problem", async () => {
    const { generate } = fakeModel({
      code_review: (request: GenerateRequest<unknown>) =>
        specialistOf(request)
          ? {
              findings: [
                modelFinding({ title: "b overflows for very large a", confidence: 0.95 }),
                modelFinding({ title: "c is computed from a stale value", confidence: 0.8 }),
              ],
            }
          : { findings: [modelFinding()] },
    });

    const result = await runReview({ changeSet: makeChangeSet(), config: deep(["boundaries"]) }, { generate });

    expect(result.findings.map((f) => [f.title, f.reviewer])).toEqual([
      ["b overflows for very large a", "boundaries"],
      ["c is computed from a stale value", "boundaries"],
    ]);
    expect(result.validation.dropped.duplicate).toBe(1);
  });

  it("asks the model about rewordings titles cannot match, and merges what it groups", async () => {
    const { generate, requests } = fakeModel({
      code_review: (request: GenerateRequest<unknown>) =>
        specialistOf(request)
          ? { findings: [modelFinding({ title: "Integer addition loses precision past 2^53", category: "logic" })] }
          : { findings: [modelFinding()] },
      finding_duplicates: { groups: [[0, 1]] },
      verification: { verdict: "confirmed", reason: "It overflows." },
    });

    const result = await runReview(
      { changeSet: makeChangeSet(), config: deep(["boundaries"], { review: { verify: "all" } }) },
      { generate },
    );

    expect(result.findings.map((f) => f.title)).toEqual(["b overflows for large a"]);
    expect(result.validation.dropped.duplicate).toBe(1);
    expect(requests.filter((request) => request.schemaName === "finding_duplicates")).toHaveLength(1);
    // The duplicate check comes before the verifier, so it verifies one report.
    expect(requests.filter((request) => request.schemaName === "verification")).toHaveLength(1);
  });

  it("still merges what the model groups when verification is off", async () => {
    const { generate, requests } = fakeModel({
      code_review: (request: GenerateRequest<unknown>) =>
        specialistOf(request)
          ? { findings: [modelFinding({ title: "Integer addition loses precision past 2^53", category: "logic" })] }
          : { findings: [modelFinding()] },
      finding_duplicates: { groups: [[0, 1]] },
    });

    const result = await runReview(
      { changeSet: makeChangeSet(), config: deep(["boundaries"], { review: { verify: "off", checkClaims: false } }) },
      { generate },
    );

    expect(result.findings).toHaveLength(1);
    expect(result.validation.dropped.duplicate).toBe(1);
    expect(requests.filter((request) => request.schemaName === "finding_duplicates")).toHaveLength(1);
    expect(requests.filter((request) => request.schemaName === "verification")).toHaveLength(0);
    expect(result.usage.filter((call) => call.purpose === "verify")).toHaveLength(1);
  });
});

describe("mergeAcrossLenses", () => {
  it("compares titles by their words", () => {
    expect(titleOverlap("b overflows for large a", "B overflows for very large a")).toBeGreaterThanOrEqual(0.5);
    expect(titleOverlap("b overflows for large a", "c is computed from a stale value")).toBe(0);
    expect(titleOverlap("", "anything")).toBe(0);
  });

  it("never merges reports from the same pass, or on lines that do not overlap", () => {
    const same = mergeAcrossLenses([
      finding({ reviewer: "tests", fingerprint: "1" }),
      finding({ reviewer: "tests", title: "b overflows for very large a", fingerprint: "2" }),
    ], config());
    expect(same).toMatchObject({ merged: 0 });
    expect(same.findings).toHaveLength(2);

    const apart = mergeAcrossLenses([finding({ fingerprint: "1" }), finding({ reviewer: "tests", startLine: 30, endLine: 30, fingerprint: "2" })], config());
    expect(apart.merged).toBe(0);
  });

  it("treats the members of a grouped pass as one pass, and separate specialists as their own", () => {
    const twins = [
      finding({ reviewer: "naming", fingerprint: "1" }),
      finding({ reviewer: "leaks", title: "b overflows for very large a", fingerprint: "2" }),
    ];
    // naming and leaks share a call when grouped (the default): two reports.
    const groupedConfig = config({ review: { deep: { passes: "grouped" } } });
    const grouped = mergeAcrossLenses(twins, groupedConfig);
    expect(grouped.merged).toBe(0);
    expect(grouped.findings).toHaveLength(2);
    expect(candidateGroups(twins, (f) => new Set([f.reviewer]), passKey(groupedConfig))).toEqual([]);

    // The default.
    const separate = config();
    expect(mergeAcrossLenses(twins, separate).merged).toBe(1);
    expect(candidateGroups(twins, (f) => new Set([f.reviewer]), passKey(separate))).toHaveLength(1);

    // Different groups, or a group and the general pass, still merge.
    expect(mergeAcrossLenses([twins[0]!, finding({ reviewer: "tests", title: "b overflows for very large a", fingerprint: "3" })], config()).merged).toBe(1);
    expect(mergeAcrossLenses([finding({ fingerprint: "g" }), twins[1]!], config()).merged).toBe(1);
  });

  it("merges matching titles in one category, but not across categories or different titles on the same lines", () => {
    const same = mergeAcrossLenses([finding({ fingerprint: "g" }), finding({ reviewer: "tests", title: "b overflows for very large a", fingerprint: "s" })], config());
    expect(same.merged).toBe(1);
    expect([...same.contributors.get(same.findings[0]!.fingerprint)!]).toEqual([undefined, "tests"]);

    // Two defects can share most of their words; across categories only the
    // model step (dedupeAcrossLenses) may merge them.
    const filed = mergeAcrossLenses([finding({ fingerprint: "g" }), finding({ reviewer: "tests", category: "logic", title: "b overflows for very large a", fingerprint: "s" })], config());
    expect(filed.merged).toBe(0);
    expect(candidateGroups(filed.findings, (f) => filed.contributors.get(f.fingerprint)!)).toHaveLength(1);

    const different = mergeAcrossLenses([finding({ fingerprint: "g" }), finding({ reviewer: "tests", title: "c is computed from a stale value", fingerprint: "s" })], config());
    expect(different.merged).toBe(0);
    expect([...different.contributors.get("s")!]).toEqual(["tests"]);
  });

  it("never merges a missing-test report into the bug it is about, however alike the titles", () => {
    const gap = mergeAcrossLenses([
      finding({ category: "logic", fingerprint: "g" }),
      finding({ reviewer: "tests", category: "testing", title: "b overflows for large a has no test", fingerprint: "s" }),
    ], config());
    expect(gap.merged).toBe(0);
    expect(gap.findings.map((f) => f.fingerprint).sort()).toEqual(["g", "s"]);
  });

  it("keeps the general report on a tie and the stronger one otherwise", () => {
    const tie = mergeAcrossLenses([finding({ reviewer: "tests", fingerprint: "s" }), finding({ fingerprint: "g" })], config());
    expect(tie.findings.map((f) => f.fingerprint)).toEqual(["g"]);

    const stronger = mergeAcrossLenses([finding({ fingerprint: "g" }), finding({ reviewer: "tests", severity: "critical", fingerprint: "s" })], config());
    // The stronger report, under the general pass's fingerprint.
    expect(stronger.findings.map((f) => [f.reviewer, f.severity, f.fingerprint])).toEqual([["tests", "critical", "g"]]);
  });

  it("never merges two reports from one pass, even after another pass's report replaced the first", () => {
    const result = mergeAcrossLenses([
      finding({ severity: "minor", fingerprint: "g" }),
      finding({ reviewer: "naming", severity: "major", fingerprint: "a1" }),
      finding({ reviewer: "tests", severity: "critical", fingerprint: "b1" }),
      finding({ reviewer: "naming", title: "b overflows for very large a", fingerprint: "a2" }),
    ], config());
    expect(result.merged).toBe(2);
    expect(result.findings.map((f) => [f.reviewer, f.fingerprint])).toEqual([
      ["tests", "g"],
      ["naming", "a2"],
    ]);
  });

  it("records every pass behind a finding merged by fingerprint", () => {
    const changeSet = makeChangeSet();
    const { findings, passes } = validateFindings([modelFinding(), { ...modelFinding(), reviewer: "tests" }], changeSet, changeSet.files, config());
    expect(findings).toHaveLength(1);
    expect([...passes.get(findings[0]!.fingerprint)!]).toEqual([undefined, "tests"]);
  });

  it("never merges a pass's second report into a finding that pass is already behind", () => {
    // The general and tests reports were one fingerprint, kept as the general
    // one; the tests pass's other report must not fold into it.
    const reported = new Map([["g", new Set([undefined, "tests"])]]);
    const result = mergeAcrossLenses(
      [finding({ fingerprint: "g" }), finding({ reviewer: "tests", title: "b overflows for very large a", fingerprint: "s" })],
      config(),
      reported,
    );
    expect(result.merged).toBe(0);
    // A specialist report the general pass also made stands for both passes.
    const kept = mergeAcrossLenses([finding({ reviewer: "tests", fingerprint: "s" })], config(), new Map([["s", new Set([undefined, "tests"])]]));
    expect([...kept.contributors.get("s")!]).toEqual([undefined, "tests"]);
  });

  it("keeps a claim only when both merged reports made one", () => {
    const claim = { kind: "unused_symbol" as const, subject: "b" };
    // Merged before the claim checks: a refuted claim must not drop the
    // problem the specialist reported without one.
    const one = mergeAcrossLenses([
      finding({ claim, fingerprint: "g" }),
      finding({ reviewer: "tests", title: "b overflows for very large a", fingerprint: "s" }),
    ], config());
    expect(one.merged).toBe(1);
    expect(one.findings[0]!.fingerprint).toBe("g");
    expect(one.findings[0]!.claim).toBeUndefined();

    const both = mergeAcrossLenses([
      finding({ claim, fingerprint: "g" }),
      finding({ reviewer: "tests", claim, title: "b overflows for very large a", fingerprint: "s" }),
    ], config());
    expect(both.findings[0]!.claim).toEqual(claim);
  });

  it("takes the twin's suggestion on the same lines when the kept report has none", () => {
    const result = mergeAcrossLenses([
      finding({ fingerprint: "g" }),
      finding({ reviewer: "tests", severity: "minor", title: "b overflows for very large a", suggestion: "const b = BigInt(a);", fingerprint: "s" }),
    ], config());
    expect(result.findings.map((f) => [f.fingerprint, f.suggestion])).toEqual([["g", "const b = BigInt(a);"]]);
  });
});

describe("grouped specialist passes", () => {
  const all = [...SPECIALISTS];
  const grouped = (specialists: Config["review"]["deep"]["specialists"], override: ConfigOverride = {}) =>
    config({ ...override, review: { ...override.review, deep: { enabled: true, specialists, passes: "grouped", ...override.review?.deep } } });

  it("puts every specialist in exactly one group", () => {
    expect(SPECIALIST_GROUPS.flat().sort()).toEqual([...SPECIALISTS].sort());
  });

  it("runs three shared passes for every specialist, and one each when separate", () => {
    expect(specialistLenses(grouped(all)).map((lens) => lens.id)).toEqual([
      "naming+leaks",
      "invariants+boundaries",
      "contracts+consistency+tests",
    ]);
    expect(specialistLenses(grouped(all, { review: { deep: { passes: "separate" } } })).map((lens) => lens.id)).toEqual(all);
  });

  it("keeps only the selected members, and a group of one is a plain specialist pass", () => {
    const lenses = specialistLenses(grouped(["naming", "invariants", "boundaries"]));
    expect(lenses.map((lens) => [lens.id, lens.members])).toEqual([
      ["naming", undefined],
      ["invariants+boundaries", ["invariants", "boundaries"]],
    ]);
    expect(lenses[0]!.instructions).toBe(SPECIALIST_INSTRUCTIONS.naming);
  });

  it("asks a group for each member's own instructions and a lens on every finding", () => {
    const [group] = specialistLenses(grouped(["contracts", "tests"]));
    const prompt = reviewLensPrompt(grouped(["contracts", "tests"]), group);
    expect(prompt).toContain(`[contracts]\n${SPECIALIST_INSTRUCTIONS.contracts}`);
    expect(prompt).toContain(`[tests]\n${SPECIALIST_INSTRUCTIONS.tests}`);
    expect(prompt).toContain("Set lens on each finding");
    const schema = reviewOutputSchemaFor(grouped(["contracts", "tests"]), true);
    expect(schema.safeParse({ findings: [{ ...modelFinding(), lens: "tests" }] }).success).toBe(true);
    expect(schema.safeParse({ findings: [{ ...modelFinding(), lens: null }] }).success).toBe(true);
    expect(schema.safeParse({ findings: [{ ...modelFinding(), lens: "vibes" }] }).success).toBe(false);
  });

  it("keeps a review without grouped passes on the plain schema", () => {
    for (const checkClaims of [true, false]) {
      const settings = config({ review: { checkClaims } });
      expect(formatInstruction(reviewOutputSchemaFor(settings), "code_review")).not.toContain('"lens"');
      expect(formatInstruction(reviewOutputSchemaFor(settings, true), "code_review")).toContain('"lens"');
    }
  });

  it("repairs a lens to a specialist or null, a missing one included", () => {
    const repaired = repairReviewOutput({
      findings: [modelFinding(), { ...modelFinding(), lens: "vibes" }, { ...modelFinding(), lens: "tests" }],
    }) as { findings: { lens?: string | null }[] };
    expect(repaired.findings.map((entry) => entry.lens)).toEqual([null, null, "tests"]);
  });

  // A reply that only states the format (behind a gateway, or with Anthropic
  // thinking) is parsed leniently; one finding without the key must not fail it.
  it("parses a reply that leaves the lens out, and keeps the plain schema free of it", () => {
    for (const checkClaims of [true, false]) {
      const settings = config({ review: { checkClaims } });
      const reply = JSON.stringify({ findings: [modelFinding()] });
      const withLens = parseLenient(reply, reviewOutputSchemaFor(settings, true), repairReviewOutput);
      expect(withLens.findings).toHaveLength(1);
      expect(withLens.findings[0]!.lens).toBeNull();
      const plain = parseLenient(reply, reviewOutputSchemaFor(settings), repairReviewOutput);
      expect(plain.findings).toHaveLength(1);
      expect(plain.findings[0]).not.toHaveProperty("lens");
    }
  });

  it("keeps a general pass that leaves the lens out, and the specialist findings over its chunk", async () => {
    const answers = (request: GenerateRequest<unknown>) =>
      request.promptSuffix?.includes("[tests]")
        ? { findings: [{ ...modelFinding({ title: "The new branch has no test", category: "testing", severity: "minor" }), lens: "tests" }] }
        : { findings: [modelFinding({ title: "Null dereference on an empty list" })] };
    // Parses like createGenerate's lenient path, so the schema and repair run.
    const generate = (async (request: GenerateRequest<unknown>) => {
      if (request.schemaName !== "code_review") return { object: { groups: [] }, model: request.model, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
      const object = parseLenient(JSON.stringify(answers(request)), request.schema, request.repair);
      return { object, model: request.model, inputTokens: 100, outputTokens: 20, latencyMs: 5 };
    }) as Generate;

    const result = await runReview({ changeSet: makeChangeSet(), config: grouped(["contracts", "tests"]) }, { generate });

    expect(result.status).toBe("completed");
    expect(result.findings.map((f) => [f.title, f.reviewer]).sort()).toEqual([
      ["Null dereference on an empty list", undefined],
      ["The new branch has no test", "tests"],
    ]);
  });

  it("files a finding naming no member, or another specialist, under the pass's first member", async () => {
    const { generate } = fakeModel({
      code_review: (request: GenerateRequest<unknown>) =>
        request.promptSuffix?.includes("[tests]")
          ? {
              findings: [
                { ...modelFinding({ title: "Response field renamed" }), lens: "naming" },
                { ...modelFinding({ title: "Old callers still read the field" }), lens: null },
              ],
            }
          : { findings: [] },
      finding_duplicates: { groups: [] },
    });
    const result = await runReview({ changeSet: makeChangeSet(), config: grouped(["contracts", "tests"]) }, { generate });
    expect(result.findings.map((f) => f.reviewer)).toEqual(["contracts", "contracts"]);
  });

  it("sends every pass of a grouped review the same system prompt and schema, so they share the cached prefix", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    await runReview({ changeSet: makeChangeSet(), config: grouped(all) }, { generate });
    expect(requests).toHaveLength(4);
    expect(requests.some((request) => request.promptSuffix?.includes("[leaks]"))).toBe(true);
    // What createGenerate puts in the system message ahead of the diff.
    const heads = requests.map((request) => `${request.system}\n\n${formatInstruction(request.schema, request.schemaName)}`);
    expect(new Set(heads).size).toBe(1);
    expect(heads[0]).toContain('"lens"');
    expect(new Set(requests.map((request) => request.prompt)).size).toBe(1);
    expect(requests.every((request) => request.cachePrefix)).toBe(true);
  });

  it("sends every agentic pass of a grouped review the same system prompt", async () => {
    const systems: string[] = [];
    const generateAgentic: GenerateAgentic = async <T>(request: AgenticRequest<T>): Promise<AgenticResponse<T>> => {
      systems.push(request.system);
      return { object: { findings: [] } as T, model: request.model, inputTokens: 100, outputTokens: 20, latencyMs: 5, steps: 1, toolCalls: {} };
    };
    const context: ContextSource = { readFile: async () => null, searchCode: async () => [] };
    await runReview(
      { changeSet: makeChangeSet(), config: grouped(all, { review: { context: "agentic" } }) },
      { generate: fakeModel({}).generate, generateAgentic, context },
    );
    expect(systems).toHaveLength(4);
    expect(new Set(systems).size).toBe(1);
    expect(systems[0]).toContain('"lens"');
  });

  it("tags each grouped finding with the member that found it, and the pass's usage with the group", async () => {
    const { generate, requests } = fakeModel({
      code_review: (request: GenerateRequest<unknown>) =>
        request.promptSuffix?.includes("[tests]")
          ? { findings: [{ ...modelFinding({ title: "The new branch has no test", category: "testing", severity: "minor" }), lens: "tests" }] }
          : { findings: [] },
      finding_duplicates: { groups: [] },
    });

    const result = await runReview({ changeSet: makeChangeSet(), config: grouped(["contracts", "tests"]) }, { generate });

    expect(requests.filter((request) => request.schemaName === "code_review")).toHaveLength(2);
    expect(result.findings.map((f) => [f.title, f.reviewer])).toEqual([["The new branch has no test", "tests"]]);
    expect(result.findings[0]).not.toHaveProperty("lens");
    expect(result.usage.filter((call) => call.purpose === "review").map((call) => call.lens)).toEqual([
      undefined,
      "contracts+tests",
    ]);
  });

  it("sends one OpenAI cache key for every pass over a chunk, hashed", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    await runReview({ changeSet: makeChangeSet(), config: grouped(all) }, { generate });
    const keys = new Set(requests.map((request) => request.cacheKey));
    expect(keys).toEqual(new Set([chunkCacheKey(makeChangeSet(), 1)]));
    expect([...keys][0]).toMatch(/^sw-[0-9a-f]{32}$/);
    expect([...keys][0]).not.toContain("acme");
  });
});

describe("specialist scope", () => {
  it("rules out only chunks that cannot hold the defect", () => {
    const docs = ["README.md", "docs/setup.md"];
    const tests = ["src/app.test.ts"];
    const code = ["src/app.ts"];
    for (const id of SPECIALISTS) {
      expect(specialistApplies(id, code, 2)).toBe(true);
      // A secret can be committed in any file, so leaks reads docs too.
      expect(specialistApplies(id, docs, 1)).toBe(id === "leaks");
    }
    expect(specialistApplies("consistency", docs, 2)).toBe(true);
    expect(specialistApplies("tests", tests, 1)).toBe(true);
    expect(specialistApplies("naming", tests, 1)).toBe(true);
    expect(specialistApplies("leaks", tests, 1)).toBe(true);
    expect(specialistApplies("invariants", tests, 1)).toBe(false);
    expect(specialistApplies("contracts", tests, 1)).toBe(false);
  });

  it("keeps contracts, leaks and naming on configuration", () => {
    const configuration = ["config/app.yml"];
    for (const id of ["contracts", "leaks", "naming"] as const) {
      expect(specialistApplies(id, configuration, 1)).toBe(true);
    }
    for (const id of ["tests", "invariants", "boundaries", "consistency"] as const) {
      expect(specialistApplies(id, configuration, 1)).toBe(false);
    }
    // A JSON file under docs/ is docs, not configuration.
    expect(specialistApplies("contracts", ["docs/example.json"], 1)).toBe(false);
  });

  it("narrows a group to its applying members", () => {
    const [, , crossFile] = specialistLenses(config({ review: { deep: { enabled: true, passes: "grouped" } } }));
    expect(scopedSpecialistPass(crossFile!, ["src/app.ts"], 2)).toBe(crossFile);
    expect(scopedSpecialistPass(crossFile!, ["src/app.test.ts"], 1)?.id).toBe("tests");
    expect(scopedSpecialistPass(crossFile!, ["README.md"], 1)).toBeUndefined();
    const [namingLeaks] = specialistLenses(config({ review: { deep: { enabled: true, passes: "grouped" } } }));
    expect(scopedSpecialistPass(namingLeaks!, ["README.md"], 1)?.id).toBe("leaks");
    expect(scopedSpecialistPass(namingLeaks!, ["config/app.yml"], 1)).toBe(namingLeaks);
  });

  const docsChange = () =>
    makeChangeSet([{ path: "README.md", changeType: "modified", patch: "@@ -1,1 +1,2 @@\n # App\n+Run it with npm start.\n" }]);

  it("skips specialists on a docs-only change and lists them, when relevant", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    const result = await runReview(
      { changeSet: docsChange(), config: config({ review: { deep: { enabled: true, scope: "relevant" } } }) },
      { generate },
    );
    // Only leaks reads docs, as a plain pass once its group is narrowed.
    expect(requests.map(specialistOf)).toEqual([undefined, "leaks"]);
    expect(requests.map((request) => request.promptSuffix?.includes("Set lens on each finding") ?? false)).toEqual([false, false]);
    expect(result.skippedPasses?.map((skip) => skip.lens).sort()).toEqual(SPECIALISTS.filter((id) => id !== "leaks").sort());
  });

  it("runs every specialist everywhere by default", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    const result = await runReview(
      { changeSet: docsChange(), config: config({ review: { deep: { enabled: true, passes: "grouped" } } }) },
      { generate },
    );
    expect(requests).toHaveLength(4);
    expect(result.skippedPasses).toBeUndefined();
  });
});

describe("specialist model", () => {
  it("runs specialists on their own model, warmed by one pass before the rest", async () => {
    const events: string[] = [];
    const generate = (async (request: GenerateRequest<unknown>) => {
      const lens = request.promptSuffix?.includes("Deep review pass") ? "specialist" : "general";
      events.push(`start ${lens} ${request.model}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end ${lens}`);
      return { object: { findings: [] }, model: request.model, inputTokens: 100, outputTokens: 20, latencyMs: 5 };
    }) as Generate;
    const requests: GenerateRequest<unknown>[] = [];
    const recording = (async (request: GenerateRequest<unknown>) => {
      requests.push(request);
      return generate(request);
    }) as Generate;

    await runReview(
      {
        changeSet: makeChangeSet(),
        config: config({
          llm: { model: "anthropic/claude-sonnet-5-5", specialistModel: "anthropic/claude-haiku-5-5" },
          review: { deep: { enabled: true, passes: "grouped" } },
        }),
      },
      { generate: recording, concurrency: 3 },
    );

    expect(events.slice(0, 4)).toEqual([
      "start general anthropic/claude-sonnet-5-5",
      "end general",
      "start specialist anthropic/claude-haiku-5-5",
      "end specialist",
    ]);
    expect(events.filter((event) => event.startsWith("start specialist")).every((event) => event.endsWith("haiku-5-5"))).toBe(true);
    // The general pass is alone on its model, so its prefix is not marked.
    expect(requests.map((request) => request.cachePrefix)).toEqual([false, true, true, true]);
  });
});

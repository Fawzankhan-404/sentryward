import RE2 from "re2";
import { z } from "zod";
import { RISK_KINDS } from "../core/models.ts";
import { categorySchema, severitySchema } from "../core/severity.ts";

export const PROFILE_NAMES = ["balanced", "fast", "strict", "security"] as const;
export const profileNameSchema = z.enum(PROFILE_NAMES);
export type ProfileName = z.infer<typeof profileNameSchema>;

// Field shapes are declared once, without defaults: the full schema validates a
// merged config, and the override schema validates one layer of it. Defaults
// live in DEFAULT_CONFIG so a layer never fills in fields it did not set.
// There is deliberately no API key or token here. Endpoints exist only in the
// dashboard layers (see dashboardOverrideSchema): a repository file must never
// be able to point Sentryward's credentials somewhere else.
// The model id may itself contain slashes and parentheses, as router ids such
// as "openai/cx/gpt-5.6-sol(medium)" do; the provider is what precedes the first slash.
const modelString = z
  .string()
  .regex(/^(anthropic|openai|google|ollama)\/[\w.:()/-]+$/, 'Use "provider/model", e.g. anthropic/claude-sonnet-5-5');

// Extended thinking per call. Each level maps onto the provider's own option
// (llm/thinking.ts); whether it is sent depends on what the endpoint supports.
export const THINKING_LEVELS = ["off", "low", "medium", "high"] as const;
const thinkingLevel = z.enum(THINKING_LEVELS);

const llmShape = {
  model: modelString,
  fallbackModels: z.array(modelString).max(3),
  // Per-purpose models; null uses `model`. The fallbacks are shared, so a
  // cheaper walkthrough or stronger verifier still has somewhere to go.
  walkthroughModel: modelString.nullable(),
  verifyModel: modelString.nullable(),
  // For deep review specialist passes. They ask narrow questions, so a
  // cheaper model can answer them while the general pass and verification
  // keep the stronger one.
  specialistModel: modelString.nullable(),
  temperature: z.number().min(0).max(1),
  maxTokens: z.number().int().min(1000).max(64000),
  // Prompt token ceiling; null derives it from the model's context window.
  contextBudget: z.number().int().min(4000).nullable(),
  // For review passes; the walkthrough always runs without it.
  thinking: thinkingLevel,
  // For verification; null uses `thinking`.
  verifyThinking: thinkingLevel.nullable(),
};

// What the selected connection's models support, when the user knows better
// than detection does. "auto" uses what probes and earlier calls recorded
// (llm/capabilities.ts). Dashboard only: a repository file must not change how
// credentials and endpoints are used.
export const THINKING_SUPPORT_SETTINGS = ["auto", "options", "model", "none"] as const;
const capabilitiesShape = {
  // options: send the provider's thinking options; model: the model id itself
  // thinks (only the output budget changes); none: never think.
  thinking: z.enum(THINKING_SUPPORT_SETTINGS),
  tools: z.union([z.literal("auto"), z.boolean()]),
};

// Settable only from the dashboard, never from a repository file or a trigger.
const dashboardLlmShape = {
  ...llmShape,
  // A live reference to one of the owner's saved provider connections. The
  // worker resolves its current key and host when the review runs.
  connection: z.enum(["anthropic", "openai", "google", "ollama"]).nullable(),
  // Legacy endpoint fields remain readable so settings saved by an older
  // release keep working until the dashboard writes the new connection field.
  // One endpoint, such as a 9router proxy, for every model call; null means
  // each provider's official API. The model's provider prefix still picks the
  // wire format.
  baseUrl: z.url({ protocol: /^https?$/, error: "Enter an http or https URL" }).max(500).nullable(),
  // Which stored provider key is sent to baseUrl; null sends each model's own
  // provider key. Names a key slot, never holds the key.
  endpointKey: z.enum(["anthropic", "openai", "google", "ollama"]).nullable(),
  capabilities: z.strictObject(capabilitiesShape),
};

export const VERIFY_MODES = ["off", "blocking", "all"] as const;
// Deep review: extra passes over the same chunks, each looking for one kind of
// defect only (llm/lenses.ts). Every one selected costs a model call per pass.
export const SPECIALISTS = ["naming", "invariants", "boundaries", "contracts", "tests", "leaks", "consistency"] as const;
export const specialistSchema = z.enum(SPECIALISTS);
export type Specialist = z.infer<typeof specialistSchema>;
export const CONTEXT_MODES = ["static", "agentic"] as const;
// grouped: the specialists share a few passes (llm/lenses.ts SPECIALIST_GROUPS),
// each finding naming its specialist; separate: one pass per specialist.
// Separate is the default: grouping is cheaper, but its recall against
// separate passes is not measured yet (npm run eval -- --compare --deep
// --deep-passes grouped), so it is opt-in.
export const DEEP_PASS_MODES = ["grouped", "separate"] as const;
// all: every specialist reviews every chunk; relevant: a specialist skips a
// chunk that cannot hold its kind of defect (llm/lenses.ts specialistApplies).
export const DEEP_SCOPES = ["all", "relevant"] as const;

const deepShape = {
  // "auto" runs the specialists only on a change whose reviewed files touch
  // one of the autoOn risk kinds (context/risk.ts), so a docs tweak does not
  // pay for seven extra passes. A run asked for a deep review still forces true.
  enabled: z.union([z.boolean(), z.literal("auto")]),
  // Which risk kinds switch an auto deep review on. A list, so it replaces
  // across layers; ignored unless enabled is "auto".
  autoOn: z
    .array(z.enum(RISK_KINDS))
    .min(1)
    .refine((list) => new Set(list).size === list.length, "List each risk kind once"),
  // Which specialists run when enabled. A list, so it replaces across layers
  // like any other list.
  specialists: z
    .array(specialistSchema)
    .min(1)
    .refine((list) => new Set(list).size === list.length, "List each specialist once"),
  // Every specialist pass resends the chunk's whole prefix, so grouping them
  // pays for it a few times instead of once per specialist.
  passes: z.enum(DEEP_PASS_MODES),
  scope: z.enum(DEEP_SCOPES),
};

// Caps on one agentic pass (review.context: agentic).
const agentShape = {
  // Model calls per pass, the forced final report included.
  maxSteps: z.number().int().min(2).max(20),
  // Tokens the tools may return in one pass before they ask for the report.
  maxToolTokens: z.number().int().min(1000).max(100_000),
  // Code searches across the whole review: GitHub rate-limits search hard.
  maxSearches: z.number().int().min(0).max(10),
};

// Instruction files written for coding agents (CLAUDE.md, AGENTS.md, Cursor
// and Copilot rules), read from the base revision and shown to every review
// pass as low-priority, untrusted hints (context/agentFiles.ts). Never rules:
// they cannot block or fail a review. maxChars caps their total per pass.
const agentFilesShape = {
  enabled: z.boolean(),
  maxChars: z.number().int().min(1000).max(32_000),
};

const reviewShape = {
  categories: z.array(categorySchema).min(1),
  // What is reported at all.
  severityFloor: severitySchema,
  // What fails the verdict and the commit status. Not the same as the floor.
  blockOn: severitySchema,
  maxFindings: z.number().int().min(1).max(100),
  maxChunks: z.number().int().min(1).max(50),
  minConfidence: z.number().min(0).max(1),
  // A critical or major model finding without evidence is demoted, not blocking.
  requireEvidence: z.boolean(),
  // Feed back findings this team dismissed as false positives or intentional:
  // an ignored finding is never reposted on the same change, and recent repo
  // ignores are listed in the prompt so the model does not raise them again.
  suppressIgnored: z.boolean(),
  // Allow findings on lines the change did not touch.
  fullFile: z.boolean(),
  committableSuggestions: z.boolean(),
  // Fetch the change and repository file fresh instead of reusing what an
  // earlier run in the same worker already fetched.
  disableCache: z.boolean(),
  // Show each pass the enclosing scope, imports, definitions and callers of
  // the changed code, read from the head revision, next to the diff.
  fileContext: z.boolean(),
  // How many hops of callers that context follows from a changed name: 1 is
  // its direct callers, 2 also the callers of those. Each hop costs code
  // searches, which share one cap per review.
  impactDepth: z.number().int().min(1).max(3),
  // Re-check findings with a second model call before they count: refuted
  // ones are dropped, uncertain ones demoted like an unproven blocker.
  // "blocking" checks only those at or above blockOn, "all" every finding.
  verify: z.enum(VERIFY_MODES),
  // Let a finding name a fact it rests on (a missing path, an unused symbol,
  // an unreferenced file) and drop it when the repository at the head shows
  // otherwise. No model call: a lookup or a capped code search. Only a
  // positive contradiction drops; a failed or inconclusive check keeps it.
  checkClaims: z.boolean(),
  // Report what static analyzers already found on the change (GitHub check
  // run annotations, GitLab Code Quality and SAST reports) as tool findings.
  toolFindings: z.boolean(),
  // Let those tool findings reach blockOn and fail the verdict.
  toolFindingsBlock: z.boolean(),
  // static: each pass sees the diff and the context gathered for it.
  // agentic: a pass may also read files and search code through tools
  // until it reports, within review.agent's caps.
  context: z.enum(CONTEXT_MODES),
  agent: z.strictObject(agentShape),
  deep: z.strictObject(deepShape),
  agentFiles: z.strictObject(agentFilesShape),
};

export const SUMMARY_LOCATIONS = ["dynamic", "description", "comment"] as const;
export const REVIEW_TRIGGERS = ["manual", "published", "all"] as const;
export const SUMMARY_TRIGGERS = ["manual", "published"] as const;
export const HIGH_LEVEL_SUMMARY_PLACEMENTS = ["description", "walkthrough"] as const;

export const APPROVAL_WHEN = ["pass", "no_findings"] as const;

// Turning a clean review into a forge approval (publish/approve.ts). Off by
// default, and it never merges. Among the dashboard layers lists replace like
// any other list; the repository file and the trigger can only tighten
// (resolve.ts holdApproval), so a repository cannot loosen the workspace's
// policy. Policies only ever hold an approval back: a change that matches one
// gets no approval, and an earlier one is withdrawn.
const approvalShape = {
  enabled: z.boolean(),
  // "pass" approves whenever the verdict passes (nothing at or above blockOn,
  // as the commit status says); "no_findings" only a review with no findings.
  when: z.enum(APPROVAL_WHEN),
  // Request changes on a blocked verdict instead of only withdrawing an
  // approval. GitHub only: GitLab has no such review state.
  requestChanges: z.boolean(),
  // Globs, matched like ignore_paths: a change touching any of them is left
  // for people to approve.
  blockPaths: z.array(z.string().trim().min(1).max(200)).max(50),
  // When not empty, only changes by these logins are approved.
  onlyAuthors: z.array(z.string().trim().min(1).max(200)).max(50),
  skipAuthors: z.array(z.string().trim().min(1).max(200)).max(50),
  blockLabels: z.array(z.string().trim().min(1).max(200)).max(50),
  // Risk kinds (context/risk.ts) read from the diff, without a model call.
  blockOnRisk: z
    .array(z.enum(RISK_KINDS))
    .refine((list) => new Set(list).size === list.length, "List each risk kind once"),
};

const outputShape = {
  walkthrough: z.boolean(),
  postInline: z.boolean(),
  // Inline threads only for actionable findings at or above this severity;
  // the rest are written out in the summary instead.
  inlineMinSeverity: severitySchema,
  // At most this many inline threads on the change, the most severe first,
  // threads from earlier runs included (core/buckets.ts inlineSelection); null
  // posts every one. The rest are written out in the summary.
  maxInlineComments: z.number().int().min(1).max(100).nullable(),
  postSummary: z.boolean(),
  // Never start a summary comment for a completed review with no findings
  // (the commit status still reports the verdict). One an earlier run posted
  // is still updated, so it does not keep showing findings that are gone.
  summaryOnlyWithFindings: z.boolean(),
  postCheck: z.boolean(),
  // Resolve an inline thread once a later run no longer reports its finding,
  // and reopen it if the finding comes back.
  resolveFixedThreads: z.boolean(),
  // The line under the verdict counting the findings by severity and bucket.
  findingCounts: z.boolean(),
  // The line under the summary naming the commit, models, passes and files
  // reviewed.
  reviewStats: z.boolean(),
  // The block comparing the findings with the change's earlier reviews: new,
  // still open, reopened, fixed and invalidated.
  findingLifecycle: z.boolean(),
  // Ready-to-paste instructions for a coding agent: one per actionable inline
  // comment, and one in the summary covering every finding.
  agentPrompts: z.boolean(),
  agentPromptAll: z.boolean(),
  // Legacy and ignored: the walkthrough always opens the review comment now.
  // Still accepted so older files and saved settings keep validating.
  summaryLocation: z.enum(SUMMARY_LOCATIONS),
  // Native labels from the walkthrough's estimates, e.g. "Large blast radius".
  blastRadiusLabel: z.boolean(),
  effortLabel: z.boolean(),
  // Optional walkthrough parts. Each one asks the model for more, so each can
  // be turned off on its own.
  sequenceDiagrams: z.boolean(),
  estimateEffort: z.boolean(),
  assessLinkedIssues: z.boolean(),
  relatedIssues: z.boolean(),
  // Release notes by default; the instructions replace that guidance.
  highLevelSummary: z.boolean(),
  highLevelSummaryPlacement: z.enum(HIGH_LEVEL_SUMMARY_PLACEMENTS),
  highLevelSummaryInstructions: z.string().max(2000),
  // The labels and blast radius segments of the walkthrough's meta line. Only
  // the comment text: the model still estimates both, for the native labels.
  walkthroughLabels: z.boolean(),
  walkthroughBlastRadius: z.boolean(),
  approval: z.strictObject(approvalShape),
};

// Phrases, logins, labels and branch names; matching rules are in filters.ts.
const skipList = z.array(z.string().trim().min(1).max(200)).max(50);

const triggersShape = {
  // Which changes are reviewed automatically when opened or marked ready:
  // none, published only, or drafts too.
  review: z.enum(REVIEW_TRIGGERS),
  // Review again when an open PR/MR receives new commits.
  reviewOnPush: z.boolean(),
  // Review the whole change on push, instead of only the files the new commits
  // touched since the last completed review (worker/incremental.ts).
  fullReviewOnPush: z.boolean(),
  // A burst of quick pushes (fix-ups, rebases) would otherwise start one
  // review each, and a running review is not superseded, so each still spends
  // a model call and churns the change's comments. Once a change receives
  // pauseAfterPushes pushes within pauseWindowMinutes, automatic push reviews
  // stop until someone asks for one (worker/burst.ts).
  pauseOnBurst: z.boolean(),
  pauseAfterPushes: z.number().int().min(2).max(50),
  pauseWindowMinutes: z.number().int().min(1).max(1440),
  // Legacy, from before `review` existed: onPush turned all automatic reviews
  // on or off and drafts included drafts. Still accepted so older files and
  // saved settings keep validating; resolve.ts maps them onto `review`.
  onPush: z.boolean(),
  drafts: z.boolean(),
  // Whether automatic reviews include the walkthrough. A requested review always may.
  summary: z.enum(SUMMARY_TRIGGERS),
  // Allow "/sentryward review" in a comment to request a review.
  command: z.boolean(),
  // Act on replies to Sentryward's inline comments: "/sentryward ignore"
  // commands, and an answer to anything else.
  replies: z.boolean(),
  // Stop a review in progress once its PR/MR is closed or merged.
  abortOnClose: z.boolean(),
  ignoreTitles: skipList,
  skipAuthors: skipList,
  skipLabels: skipList,
  skipSourceBranches: skipList,
  skipTargetBranches: skipList,
};

// A pattern runs against every added line of the files a rule covers, inside
// the worker, and those lines are written by the change author. JavaScript
// regexes can backtrack exponentially and Node has no regex timeout, so
// patterns are compiled with RE2, which matches in linear time; that, not this
// cap, is what bounds the cost. The cap only keeps the file readable.
export const MAX_RULE_PATTERN_CHARS = 300;
// Model-checked rules are listed in every pass's system prompt, so their text
// as a whole is capped, not just each field: everything the prompt prints of
// them (llm/prompt.ts), ids and paths included.
export const MAX_RULES_CHARS = 16_000;

// RE2 rejects what it cannot match in linear time (backreferences,
// lookarounds), so such a pattern fails here rather than mid-review. One
// review parses the same rules several times (each config layer, then the
// merged config), so answers are remembered; the cache is cleared, not grown,
// past a bound, since patterns come from repository files.
const compileResults = new Map<string, boolean>();
const MAX_COMPILE_RESULTS = 500;

export const RULE_PATTERN_ERROR = "Not a valid regular expression (backreferences and lookarounds are not supported)";

export function rulePatternCompiles(pattern: string): boolean {
  const known = compileResults.get(pattern);
  if (known !== undefined) return known;
  let ok: boolean;
  try {
    new RE2(pattern);
    ok = true;
  } catch {
    ok = false;
  }
  if (compileResults.size >= MAX_COMPILE_RESULTS) compileResults.clear();
  compileResults.set(pattern, ok);
  return ok;
}

export const ruleSchema = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/, "Use lowercase letters, digits, dots, dashes and underscores, e.g. no-db-in-controllers"),
  description: z.string().trim().min(1).max(1000),
  severity: severitySchema,
  // Rule findings are reported whatever review.categories says: the team asked
  // for them by writing the rule. The category only files them.
  category: categorySchema.optional(),
  // Globs over the file path; absent means every reviewed file.
  paths: z.array(z.string().min(1)).max(50).optional(),
  // Checked without a model, on added lines only, so the same diff always
  // gives the same findings. A rule with a pattern is never shown to the model.
  pattern: z
    .string()
    .min(1)
    .max(MAX_RULE_PATTERN_CHARS)
    .refine(rulePatternCompiles, RULE_PATTERN_ERROR)
    .optional(),
  good: z.string().max(2000).optional(),
  bad: z.string().max(2000).optional(),
});
export type Rule = z.infer<typeof ruleSchema>;

export const MAX_RULES = 50;

// What counts towards MAX_RULES_CHARS: everything the prompt prints of the
// rules without a pattern.
export function modelRuleChars(rules: Rule[]): number {
  return rules
    .filter((rule) => rule.pattern === undefined)
    .reduce(
      (sum, rule) =>
        sum +
        rule.id.length +
        (rule.paths?.join(", ").length ?? 0) +
        rule.description.length +
        (rule.good?.length ?? 0) +
        (rule.bad?.length ?? 0),
      0,
    );
}

// The limits on a list as a whole. Layers combine (config/resolve.ts), so a
// list of rules that are each valid can still break them; this checks only
// that, without parsing every rule again.
export function combinedRulesError(rules: Rule[]): string | undefined {
  if (rules.length > MAX_RULES) return `At most ${MAX_RULES} rules`;
  if (modelRuleChars(rules) > MAX_RULES_CHARS) {
    return `Rules without a pattern may hold at most ${MAX_RULES_CHARS} characters in total (ids, paths, descriptions and examples)`;
  }
  return undefined;
}

export const rulesSchema = z
  .array(ruleSchema)
  .max(MAX_RULES)
  .superRefine((rules, ctx) => {
    const seen = new Set<string>();
    for (const [index, rule] of rules.entries()) {
      if (seen.has(rule.id)) ctx.addIssue({ code: "custom", path: [index, "id"], message: `Duplicate rule id ${rule.id}` });
      seen.add(rule.id);
    }
    if (modelRuleChars(rules) > MAX_RULES_CHARS) {
      ctx.addIssue({ code: "custom", message: combinedRulesError(rules)! });
    }
  });

// Custom reviewers: team-defined extra passes, each with its own instructions
// (llm/lenses.ts). Like rules they come from the dashboard or the base
// revision's config file, never from the change, so their instructions are
// trusted like the repository guidance. Every enabled one costs a model call
// per pass whose files it covers, so the list and its text are capped.
export const MAX_REVIEWERS = 8;
export const MAX_REVIEWER_CHARS = 12_000;
// Ids a deep review already tags findings with: a custom reviewer named like
// one would be indistinguishable from it on the review page and in usage.
const RESERVED_REVIEWER_IDS = new Set<string>(["general", ...SPECIALISTS]);

export const customReviewerSchema = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/, "Use lowercase letters, digits, dots, dashes and underscores, e.g. api-contracts")
    .refine((id) => !RESERVED_REVIEWER_IDS.has(id), "This id is used by a built-in reviewer; choose another"),
  name: z.string().trim().min(1).max(60),
  instructions: z.string().trim().min(1).max(4000),
  // Globs over the file path; absent means every reviewed file. An empty
  // list is refused, since it would read as "every file" too.
  paths: z.array(z.string().min(1)).min(1).max(50).optional(),
  // What it reports at all; absent uses review.severityFloor.
  severityFloor: severitySchema.optional(),
  // At most this many of its findings per review, the most severe first.
  maxFindings: z.number().int().min(1).max(50).optional(),
  // A disabled reviewer is kept in the settings but never runs.
  enabled: z.boolean().optional(),
});
export type CustomReviewer = z.infer<typeof customReviewerSchema>;

function reviewerChars(reviewers: CustomReviewer[]): number {
  // Paths are counted without separators: unlike rule paths, a reviewer's
  // paths only filter files and are never printed in a prompt.
  return reviewers.reduce(
    (sum, reviewer) =>
      sum +
      reviewer.name.length +
      reviewer.instructions.length +
      (reviewer.paths?.reduce((pathSum, path) => pathSum + path.length, 0) ?? 0),
    0,
  );
}

// The limits on a list as a whole, for the combination of layers (resolve.ts).
export function combinedReviewersError(reviewers: CustomReviewer[]): string | undefined {
  if (reviewers.length > MAX_REVIEWERS) return `At most ${MAX_REVIEWERS} custom reviewers`;
  if (reviewerChars(reviewers) > MAX_REVIEWER_CHARS) {
    return `Custom reviewers may hold at most ${MAX_REVIEWER_CHARS} characters in total (names, instructions and paths)`;
  }
  return undefined;
}

export const reviewersSchema = z
  .array(customReviewerSchema)
  .max(MAX_REVIEWERS)
  .superRefine((reviewers, ctx) => {
    const seen = new Set<string>();
    for (const [index, reviewer] of reviewers.entries()) {
      if (seen.has(reviewer.id)) ctx.addIssue({ code: "custom", path: [index, "id"], message: `Duplicate reviewer id ${reviewer.id}` });
      seen.add(reviewer.id);
    }
    if (reviewerChars(reviewers) > MAX_REVIEWER_CHARS) {
      ctx.addIssue({ code: "custom", message: combinedReviewersError(reviewers)! });
    }
  });

// Set by resolution only, never by a layer: the override schemas are strict
// and do not list it. A repository file or trigger may tighten the floor and
// confidence for dashboard rules but not loosen them, and may not hide files
// from their patterns, so it cannot silence what the workspace requires.
const ruleGuardSchema = z.strictObject({
  ids: z.array(z.string()),
  severityFloor: severitySchema,
  minConfidence: z.number().min(0).max(1),
  ignorePaths: z.array(z.string()),
});
export type RuleGuard = z.infer<typeof ruleGuardSchema>;

// Set by resolution only, like ruleGuard. The verdict follows the merged
// review.blockOn, which a repository file or trigger may loosen for the review
// itself; an approval still answers to the dashboard's blocking threshold
// (publish/approve.ts). `narrowed` lists the settings such a layer loosened
// that decide which findings exist at all (a higher floor, fewer categories,
// more ignored paths...): no threshold can recover a finding that was never
// reported, so any of them holds the approval back. Present only when the
// dashboard is the stricter one or something was narrowed.
const approvalGuardSchema = z.strictObject({
  blockOn: severitySchema,
  toolFindingsBlock: z.boolean(),
  narrowed: z.array(z.string()),
});
export type ApprovalGuard = z.infer<typeof approvalGuardSchema>;

// Set by resolution only, like the guards: the layer that turned approval off
// while the dashboard layers have it on. A repository's veto is a per-run
// decision, not the operator switching the feature off, so an approval given
// before it is withdrawn rather than left standing (publish/approve.ts).
export const APPROVAL_VETO_LAYERS = ["repoFile", "trigger"] as const;

const topLevelShape = {
  version: z.literal(1),
  profile: profileNameSchema,
  ignorePaths: z.array(z.string().min(1)).max(200),
  instructions: z.string().max(4000),
  languageInstructions: z.record(z.string().min(1), z.string().max(2000)),
  // Team rules (rules.ts). Unlike every other list they combine across
  // layers instead of replacing, and a lower layer's rule always wins
  // (resolve.ts), so a repository file cannot loosen workspace rules. Their
  // thresholds are held too (ruleGuard).
  rules: rulesSchema,
  // Custom reviewers combine across layers the same way rules do, so a
  // repository file can add one but never drop or redefine the workspace's.
  reviewers: reviewersSchema,
};

export const configSchema = z.strictObject({
  ...topLevelShape,
  ruleGuard: ruleGuardSchema.optional(),
  approvalGuard: approvalGuardSchema.optional(),
  approvalVeto: z.enum(APPROVAL_VETO_LAYERS).optional(),
  llm: z.strictObject(dashboardLlmShape),
  review: z.strictObject(reviewShape),
  output: z.strictObject(outputShape),
  triggers: z.strictObject(triggersShape),
});
export type Config = z.infer<typeof configSchema>;

export const configOverrideSchema = z
  .strictObject({
    ...topLevelShape,
    llm: z.strictObject(llmShape).partial(),
    // Nested objects are partial too, so a layer may set one cap alone.
    review: z
      .strictObject({
        ...reviewShape,
        agent: z.strictObject(agentShape).partial(),
        deep: z.strictObject(deepShape).partial(),
        agentFiles: z.strictObject(agentFilesShape).partial(),
      })
      .partial(),
    output: z
      .strictObject({ ...outputShape, approval: z.strictObject(approvalShape).partial() })
      .partial(),
    triggers: z.strictObject(triggersShape).partial(),
  })
  .partial();
export type ConfigOverride = z.infer<typeof configOverrideSchema>;

// The global config and repository settings, saved by the repository owner in
// the dashboard. Only these layers may set endpoints; the repository file and
// triggers use configOverrideSchema, which rejects them as unknown settings.
export const dashboardOverrideSchema = configOverrideSchema.extend({
  llm: z
    .strictObject({ ...dashboardLlmShape, capabilities: z.strictObject(capabilitiesShape).partial() })
    .partial()
    .optional(),
});
export type DashboardOverride = z.infer<typeof dashboardOverrideSchema>;

// Folders of a monorepo with settings of their own, saved in the dashboard
// next to the repository settings. A review uses at most one of them (see
// directories.ts), so folders must not nest: with one inside another, a change
// to the inner one would sit in both.
export const MAX_DIRECTORIES = 50;
const MAX_DIRECTORY_CHARS = 300;

// Paths are plain folders relative to the repository root, compared by prefix,
// so glob characters and parent references are refused rather than half-read.
export function normalizeDirectory(path: string): string {
  return path
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/|\/$/g, "");
}

export const directoryPathSchema = z
  .string()
  // A loose cap before normalizing, so oversized input is refused without
  // being scanned; the exact limit applies to the normalized path below.
  .max(MAX_DIRECTORY_CHARS * 4, `Use at most ${MAX_DIRECTORY_CHARS} characters`)
  .transform(normalizeDirectory)
  .pipe(
    z
      .string()
      .min(1, "Enter a folder path")
      .max(MAX_DIRECTORY_CHARS, `Use at most ${MAX_DIRECTORY_CHARS} characters`)
      .refine((path) => !/[*?[\]{}\0]/.test(path), "Enter a folder path, not a pattern")
      .refine((path) => !path.split("/").some((part) => part === "." || part === ".."), "Use a path inside the repository"),
  );

// True when `inner` is `outer` or a folder below it.
export function directoryContains(outer: string, inner: string): boolean {
  return inner === outer || inner.startsWith(`${outer}/`);
}

export const directorySettingsSchema = z
  .array(z.strictObject({ path: directoryPathSchema, settings: dashboardOverrideSchema }))
  .max(MAX_DIRECTORIES, `Use at most ${MAX_DIRECTORIES} folders`)
  .superRefine((dirs, ctx) => {
    dirs.forEach((dir, i) => {
      const other = dirs.findIndex((o, j) => j < i && (directoryContains(o.path, dir.path) || directoryContains(dir.path, o.path)));
      if (other === -1) return;
      ctx.addIssue({
        code: "custom",
        path: [i, "path"],
        message:
          dirs[other]!.path === dir.path
            ? `${dir.path} is already configured`
            : `${dir.path} overlaps ${dirs[other]!.path}; folders cannot be inside one another`,
      });
    });
  });
export type DirectorySettings = z.infer<typeof directorySettingsSchema>;
export type DirectorySetting = DirectorySettings[number];

export const DEFAULT_CONFIG: Config = {
  version: 1,
  profile: "balanced",
  llm: {
    model: "anthropic/claude-sonnet-5-5",
    fallbackModels: [],
    walkthroughModel: null,
    verifyModel: null,
    specialistModel: null,
    temperature: 0.2,
    maxTokens: 8000,
    contextBudget: null,
    thinking: "off",
    verifyThinking: null,
    connection: null,
    baseUrl: null,
    endpointKey: null,
    capabilities: { thinking: "auto", tools: "auto" },
  },
  review: {
    categories: ["security", "bug", "performance", "logic", "reliability"],
    severityFloor: "minor",
    blockOn: "critical",
    maxFindings: 25,
    maxChunks: 12,
    minConfidence: 0.5,
    requireEvidence: true,
    suppressIgnored: true,
    fullFile: false,
    committableSuggestions: true,
    disableCache: false,
    fileContext: true,
    impactDepth: 2,
    verify: "blocking",
    checkClaims: true,
    toolFindings: true,
    toolFindingsBlock: false,
    context: "static",
    agent: { maxSteps: 8, maxToolTokens: 30_000, maxSearches: 5 },
    deep: { enabled: false, autoOn: [...RISK_KINDS], specialists: [...SPECIALISTS], passes: "separate", scope: "all" },
    agentFiles: { enabled: false, maxChars: 8000 },
  },
  // The quiet setup the Display tab offers as its Standard preset: findings
  // inline and in one summary comment with a short PR summary, without the
  // extra lines, labels, diagrams or commit status. Each one is a switch away.
  output: {
    walkthrough: true,
    postInline: true,
    inlineMinSeverity: "info",
    maxInlineComments: null,
    postSummary: true,
    summaryOnlyWithFindings: false,
    postCheck: false,
    resolveFixedThreads: true,
    findingCounts: false,
    findingLifecycle: false,
    reviewStats: false,
    agentPrompts: true,
    agentPromptAll: true,
    summaryLocation: "dynamic",
    blastRadiusLabel: false,
    effortLabel: false,
    sequenceDiagrams: false,
    estimateEffort: false,
    assessLinkedIssues: false,
    relatedIssues: true,
    highLevelSummary: false,
    highLevelSummaryPlacement: "description",
    highLevelSummaryInstructions: "",
    walkthroughLabels: false,
    walkthroughBlastRadius: true,
    approval: {
      enabled: false,
      when: "pass",
      requestChanges: false,
      blockPaths: [],
      onlyAuthors: [],
      skipAuthors: [],
      blockLabels: [],
      blockOnRisk: [],
    },
  },
  triggers: {
    review: "published",
    reviewOnPush: true,
    fullReviewOnPush: false,
    pauseOnBurst: false,
    pauseAfterPushes: 5,
    pauseWindowMinutes: 15,
    onPush: true,
    drafts: false,
    summary: "published",
    command: true,
    replies: true,
    abortOnClose: true,
    ignoreTitles: [],
    skipAuthors: [],
    skipLabels: [],
    skipSourceBranches: [],
    skipTargetBranches: [],
  },
  ignorePaths: [
    "**/*.lock",
    "**/package-lock.json",
    "**/pnpm-lock.yaml",
    "**/*.min.js",
    "**/*.min.css",
    "**/*.map",
    "**/vendor/**",
    "**/node_modules/**",
    "**/dist/**",
    "**/build/**",
  ],
  instructions: "",
  languageInstructions: {},
  rules: [],
  reviewers: [],
};

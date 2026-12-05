import { z } from "zod";
import { pageSchema } from "./pagination.ts";
import { PROVIDERS } from "../review/llm/providers.ts";
import { normalizeHostPattern } from "../services/privacyPolicy.ts";

// A hostname, optionally `*.`-prefixed for any host below it, or a bracketed
// IPv6 literal, with an optional port. No scheme or path survives normalizing.
const HOST_PATTERN = /^(?:(?:\*\.)?(?:[a-z0-9-]+\.)*[a-z0-9-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;

const hostPatternSchema = z
  .string()
  .max(253)
  .transform(normalizeHostPattern)
  .refine((value) => HOST_PATTERN.test(value), "Use a host name such as llm.internal, *.example.com or 10.0.0.5:11434");

const retentionSchema = z.number().int().min(1, "At least 1 day").max(3650, "At most 3650 days").nullable();

export const privacyLayerSchema = z.object({
  allowedProviders: z
    .array(z.enum(PROVIDERS))
    .max(PROVIDERS.length)
    .transform((values) => [...new Set(values)]),
  allowedHosts: z
    .array(hostPatternSchema)
    .max(50, "At most 50 hosts")
    .transform((values) => [...new Set(values)]),
  localOnly: z.boolean(),
  retentionDays: retentionSchema,
});

export const instanceSettingsSchema = privacyLayerSchema.extend({
  auditRetentionDays: retentionSchema,
  allowDirectMemberAdd: z.boolean().optional(),
});

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function parseAuditDate(raw: string | Date, ctx: z.RefinementCtx): { date: Date; dateOnly: boolean } | null {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) {
      ctx.addIssue({ code: "custom", message: "Invalid date" });
      return null;
    }
    return { date: raw, dateOnly: false };
  }
  const trimmed = raw.trim();
  const match = DATE_ONLY.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
      ctx.addIssue({ code: "custom", message: "Invalid date" });
      return null;
    }
    return { date, dateOnly: true };
  }
  const date = trimmed ? new Date(trimmed) : new Date(NaN);
  if (Number.isNaN(date.getTime())) {
    ctx.addIssue({ code: "custom", message: "Invalid date" });
    return null;
  }
  return { date, dateOnly: false };
}

const auditFromSchema = z
  .union([z.string(), z.date()])
  .transform((value, ctx) => {
    const parsed = parseAuditDate(value, ctx);
    if (!parsed) return z.NEVER;
    return parsed.date;
  });

// A bare YYYY-MM-DD `to` covers the whole UTC day, so advance to the next UTC
// midnight as an exclusive bound (matching sub-millisecond Postgres timestamps
// up to 23:59:59.999999Z). Explicit timestamps keep exact `lte` filtering.
const auditToSchema = z
  .union([z.string(), z.date()])
  .transform((value, ctx) => {
    const parsed = parseAuditDate(value, ctx);
    if (!parsed) return z.NEVER;
    return parsed.dateOnly
      ? { date: new Date(parsed.date.getTime() + DAY_MS), exclusive: true as const }
      : { date: parsed.date, exclusive: false as const };
  });

const filters = {
  provider: z.enum(PROVIDERS).optional(),
  purpose: z.enum(["review", "walkthrough", "verify", "probe", "reply", "rule_suggest", "test"]).optional(),
  outcome: z.enum(["ok", "failed"]).optional(),
  q: z.string().trim().max(200).optional(),
  from: auditFromSchema.optional(),
  to: auditToSchema.optional(),
};

export const auditLogQuerySchema = z.object({
  ...filters,
  page: pageSchema,
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const auditExportQuerySchema = z.object({
  ...filters,
  format: z.enum(["csv", "json"]).default("csv"),
});

// Instance admins may narrow the instance-wide log to one workspace.
export const instanceAuditFilterSchema = z.object({ workspaceId: z.uuid().optional() });

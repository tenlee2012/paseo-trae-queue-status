import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const usageDetailPeriodSchema = z.enum(["today", "yesterday", "week"]);
export type UsageDetailPeriod = z.output<typeof usageDetailPeriodSchema>;

const responseSummarySchema = z.object({
  count: z.number().int().nonnegative(),
  firstAt: z.number().nullable(),
  lastAt: z.number().nullable(),
});
export type ResponseSummary = z.output<typeof responseSummarySchema>;

export const sessionUsageDetailSchema = z.object({
  sessionId: z.string(),
  parentSessionId: z.string().nullable(),
  title: z.string().nullable(),
  model: z.string(),
  cwd: z.string().nullable(),
  isSubagent: z.boolean(),
  todayTokens: z.number().int().nonnegative(),
  yesterdayTokens: z.number().int().nonnegative(),
  weekTokens: z.number().int().nonnegative(),
  responses: z.object({
    today: responseSummarySchema,
    yesterday: responseSummarySchema,
    week: responseSummarySchema,
  }),
});
export type SessionUsageDetail = z.output<typeof sessionUsageDetailSchema>;

export const sessionUsageDetailsSnapshotSchema = z.object({
  sessions: z.array(sessionUsageDetailSchema),
  todayStart: z.number(),
  yesterdayStart: z.number(),
  weekStart: z.number(),
  timeZone: z.string(),
  refreshedAt: z.number(),
});
export type SessionUsageDetailsSnapshot = z.output<typeof sessionUsageDetailsSnapshotSchema>;

export const getSessionUsageDetails = defineRpc({
  name: "sessions.usage-details",
  input: z.object({}),
  output: z.object({
    snapshot: sessionUsageDetailsSnapshotSchema.nullable(),
    refreshError: z.string().nullable(),
  }),
});

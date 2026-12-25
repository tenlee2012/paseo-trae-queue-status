import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const pluginUpdateSettings = defineSettings({
  id: "auto-update",
  scope: "host",
  version: 1,
  schema: z.object({ enabled: z.boolean().default(true) }),
});

export const pluginUpdateStatusSchema = z.object({
  supported: z.boolean().nullable(),
  manualSupported: z.boolean().nullable().default(null),
  localDirectory: z.boolean().default(false),
  reason: z.string().nullable(),
  phase: z.enum([
    "disabled",
    "checking",
    "current",
    "available",
    "waiting",
    "updating",
    "unsupported",
    "error",
  ]),
  updateAvailable: z.boolean().default(false),
  currentRevision: z.string().nullable(),
  latestRevision: z.string().nullable(),
  checkedAt: z.number().nullable(),
  error: z.string().nullable(),
});

export type PluginUpdateStatus = z.output<typeof pluginUpdateStatusSchema>;

export const getPluginUpdateStatus = defineRpc({
  name: "plugin-update.status",
  input: z.object({}),
  output: pluginUpdateStatusSchema,
});

export const installPluginUpdate = defineRpc({
  name: "plugin-update.install",
  input: z.object({ revision: z.string().min(1), confirmed: z.literal(true) }),
  output: z.object({ accepted: z.literal(true) }),
});

export const checkPluginUpdate = defineRpc({
  name: "plugin-update.check",
  input: z.object({}),
  output: pluginUpdateStatusSchema,
});

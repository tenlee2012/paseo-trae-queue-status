import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const subagentMessageKind = "trae-subagent-message";
export const subagentMessageSourceSchema = z.object({
  messageId: z.string().min(1),
  threadId: z.string().min(1),
  name: z.string().min(1),
  role: z.string().nullable(),
});
export type SubagentMessageSource = z.output<typeof subagentMessageSourceSchema>;

export const subagentMessageSchema = z.object({
  source: subagentMessageSourceSchema,
  text: z.string(),
});

export const getSubagentMessageSources = defineRpc({
  name: "subagents.message-sources",
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({
    sources: z.array(subagentMessageSourceSchema),
    refreshError: z.string().nullable(),
  }),
});

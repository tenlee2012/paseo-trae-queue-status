import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const historyAttachmentKind = "trae-history-attachments";
const index = z.number().int().nonnegative();
export const historyAttachmentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("image"), index }),
  z.object({
    type: z.literal("uploaded_file"),
    index,
    id: z.string(),
    fileName: z.string(),
    mimeType: z.string(),
    size: z.number().int().nonnegative(),
    path: z.string(),
  }),
  z.object({
    type: z.enum([
      "text",
      "review",
      "forge_change_request",
      "forge_issue",
      "github_pr",
      "github_issue",
    ]),
    index,
    title: z.string(),
    text: z.string(),
    url: z.string().optional(),
  }),
]);
export type HistoryAttachment = z.output<typeof historyAttachmentSchema>;
export const historyAttachmentsSchema = z.object({
  messageId: z.string().min(1),
  attachments: z.array(historyAttachmentSchema),
});
export type HistoryAttachmentsData = z.output<typeof historyAttachmentsSchema>;

export const getHistoryImage = defineRpc({
  name: "history.image",
  input: z.object({
    agentId: z.string().min(1),
    messageId: z.string().min(1),
    index,
  }),
  output: z.object({
    uri: z.string().startsWith("data:image/"),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  }),
});

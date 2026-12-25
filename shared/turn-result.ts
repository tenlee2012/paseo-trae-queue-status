import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { turnUsageSchema } from "./turn-usage.js";

export const getTurnResult = defineRpc({
  name: "turns.result",
  input: z.object({
    agentId: z.string().min(1),
    source: turnUsageSchema.shape.source.unwrap(),
  }),
  output: z.object({ text: z.string().min(1), turnId: z.string().min(1) }),
});

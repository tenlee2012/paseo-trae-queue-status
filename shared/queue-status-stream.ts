import * as plugin from "@getpaseo/plugin";
import { z } from "zod";
import { queueStatusSchema } from "./queue-status.js";

const input = z.object({ agentId: z.string().min(1) });
const event = z.object({ status: queueStatusSchema.nullable() });

interface QueueStatusSubscription {
  name: string;
  input: typeof input;
  event: typeof event;
}

// The runtime supplies the SDK. Paseo 0.13 has no subscription export.
export const queueStatusStream = (
  plugin as typeof plugin & {
    defineSubscription?: (contract: QueueStatusSubscription) => QueueStatusSubscription;
  }
).defineSubscription?.({ name: "queue.status", input, event });

export type QueueStatusStreamInput = z.output<typeof input>;
export type QueueStatusStreamEvent = z.output<typeof event>;

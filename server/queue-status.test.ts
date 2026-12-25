import type { AcpVendorUpdate } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import {
  createQueueStatusTransformer,
  formatQueueStatus,
  QUEUE_STATUS_VENDOR_METHOD,
  TraeQueueStatus,
  toQueueStatusVendorNotification,
} from "./queue-status.js";

describe("TRAE queue status", () => {
  it("extracts queue status metadata from a session info update", () => {
    expect(
      toQueueStatusVendorNotification({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "native-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: {
              trae: {
                queueStatus: {
                  state: "queued",
                  position: 7,
                  message: "模型请求正在排队",
                },
              },
            },
          },
        },
      }),
    ).toEqual({
      jsonrpc: "2.0",
      method: QUEUE_STATUS_VENDOR_METHOD,
      params: {
        sessionId: "native-1",
        queueStatus: {
          state: "queued",
          position: 7,
          message: "模型请求正在排队",
        },
      },
    });
  });

  it("ignores unrelated and malformed updates", () => {
    expect(
      toQueueStatusVendorNotification({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "native-1",
          update: { sessionUpdate: "session_info_update", title: "Agent" },
        },
      }),
    ).toBeNull();
    expect(
      toQueueStatusVendorNotification({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "native-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: { trae: { queueStatus: "not-an-object" } },
          },
        },
      }),
    ).toBeNull();
  });

  it("formats queue position and terminal states", () => {
    expect(formatQueueStatus({ state: "queued", position: 3 })).toBe("模型排队中 · 当前第 3 位");
    expect(formatQueueStatus({ state: "generating" })).toBe("排队结束 · 模型正在生成");
    expect(formatQueueStatus({ state: "completed" })).toBe("模型排队结束");
  });

  it("uses the backend message without duplicating its position", () => {
    expect(
      formatQueueStatus({
        state: "queued",
        position: 12,
        message: "Too many requests. Queue position: 12",
      }),
    ).toBe("Too many requests. Queue position: 12");
  });

  it("preserves native ownership in raw timeline snapshots", () => {
    const transformer = createQueueStatusTransformer();
    const transformed = transformer.notification?.(
      {
        method: QUEUE_STATUS_VENDOR_METHOD,
        params: {
          sessionId: "native-1",
          queueStatus: {
            turn_id: "turn-1",
            state: "queued",
            position: 2,
          },
        },
      },
      { sessionId: "paseo-1" },
    );

    expect(transformed).toEqual({
      type: "timeline",
      item: {
        type: "plugin",
        id: "trae-queue-status:snapshot:paseo-1:1",
        pluginId: "trae-queue-status",
        kind: "trae-queue-status",
        version: 1,
        data: {
          message: "模型排队中 · 当前第 2 位",
          state: "queued",
          position: 2,
          active: true,
          nativeTurnId: "turn-1",
        },
      },
    });
  });

  it("deduplicates unchanged updates and reuses the item until the queue ends", () => {
    const queue = new TraeQueueStatus();
    queue.accept(turn("started"));
    const first = queue.accept(queueEvent({ state: "queued", position: 12 }))[0];
    expect(queue.accept(queueEvent({ state: "queued", position: 12 }))).toEqual([]);
    const changed = queue.accept(queueEvent({ state: "queued", position: 11 }))[0];
    const completed = queue.accept(queueEvent({ state: "generating" }))[0];
    const nextCycle = queue.accept(queueEvent({ state: "queued", position: 20 }))[0];

    expect(timelineId(changed)).toBe(timelineId(first));
    expect(timelineId(completed)).toBe(timelineId(first));
    expect(timelineId(nextCycle)).not.toBe(timelineId(first));
  });

  it("keeps raw snapshots distinct until native turn projection resolves their order", () => {
    const transformer = createQueueStatusTransformer();
    const first = transformQueue(transformer, { state: "queued", position: 12 });
    expect(itemId(transformQueue(transformer, { state: "queued", position: 12 }))).not.toBe(
      itemId(first),
    );
  });

  it.each(["canceled", "completed", "failed"] as const)(
    "closes the active card before the %s terminal and ignores later updates while idle",
    (state) => {
      const queue = new TraeQueueStatus();
      queue.accept(turn("started"));
      const first = queue.accept(queueEvent({ state: "queued", position: 272 }))[0];
      const terminal = turn(state);
      const output = queue.accept(terminal);
      expect(output).toHaveLength(2);
      expect(output[0]).toMatchObject({
        type: "timeline.item",
        item: { id: timelineId(first), data: { active: false, state, position: null } },
      });
      expect(output[1]).toEqual(terminal);
      expect(queue.accept(queueEvent({ state: "queued", position: 271 }))).toEqual([]);
      expect(queue.accept(terminal)).toEqual([terminal]);
    },
  );

  it("starts an independent card in the next turn and retains it when an old terminal arrives", () => {
    const queue = new TraeQueueStatus();
    queue.accept(turn("started"));
    const first = queue.accept(queueEvent({ state: "queued", position: 272 }))[0];
    queue.accept(turn("canceled"));
    queue.accept(turn("started", "turn-2"));
    const second = queue.accept(queueEvent({ state: "queued", position: 180 }))[0];
    expect(timelineId(second)).not.toBe(timelineId(first));
    expect(queue.accept(turn("canceled"))).toEqual([turn("canceled")]);
    expect(queue.accept(queueEvent({ state: "queued", position: 179 }))[0]).toMatchObject({
      item: { id: timelineId(second), data: { active: true, position: 179 } },
    });
  });

  it.each(["canceled", "cancelled", "failed", "closed"])(
    "recognizes the backend %s queue state without ending the whole turn",
    (state) => {
      const queue = new TraeQueueStatus();
      queue.accept(turn("started"));
      const first = queue.accept(queueEvent({ state: "queued", position: 2 }))[0];
      expect(queue.accept(queueEvent({ state }))[0]).toMatchObject({
        item: { id: timelineId(first), data: { state, active: false } },
      });
      expect(timelineId(queue.accept(queueEvent({ state: "queued", position: 3 }))[0])).not.toBe(
        timelineId(first),
      );
    },
  );

  it("does not create a card when a request never queued, or repeat an ended card on turn completion", () => {
    const queue = new TraeQueueStatus();
    queue.accept(turn("started"));
    expect(queue.accept(queueEvent({ state: "running" }))).toEqual([]);
    queue.accept(queueEvent({ state: "queued", position: 1 }));
    queue.accept(queueEvent({ state: "running" }));
    expect(queue.accept(turn("completed"))).toEqual([turn("completed")]);
  });

  it.each(["session.closed", "session.runtime_failed"] as const)(
    "closes its active card on %s",
    (type) => {
      const queue = new TraeQueueStatus();
      queue.accept(turn("started"));
      queue.accept(queueEvent({ state: "queued", position: 1 }));
      const event: ProviderEvent =
        type === "session.closed"
          ? { type, sessionId: "paseo-1" }
          : { type, sessionId: "paseo-1", error: { message: "Transport failed" } };
      const output = queue.accept(event);
      expect(output[0]).toMatchObject({ item: { data: { active: false, position: null } } });
      expect(output[1]).toEqual(event);
      expect(queue.accept(queueEvent({ state: "queued", position: 1 }))).toEqual([]);
    },
  );

  it("isolates simultaneous sessions and clears connection-owned queue state", () => {
    const queue = new TraeQueueStatus();
    queue.accept(turn("started"));
    queue.accept({ ...turn("started"), sessionId: "paseo-2" });
    const first = queue.accept(queueEvent({ state: "queued", position: 2 }))[0];
    const secondQueue = { ...queueEvent({ state: "queued", position: 3 }), sessionId: "paseo-2" };
    const second = queue.accept(secondQueue)[0];
    queue.accept(turn("canceled"));
    expect(
      queue.accept({ ...secondQueue, item: queueEvent({ state: "queued", position: 2 }).item })[0],
    ).toMatchObject({ item: { id: timelineId(second) } });
    expect(timelineId(first)).not.toBe(timelineId(second));
    queue.clear();
    expect(queue.accept(secondQueue)).toEqual([]);
  });

  it("does not publish timeline items during provider probes", () => {
    expect(
      createQueueStatusTransformer().notification?.(
        {
          method: QUEUE_STATUS_VENDOR_METHOD,
          params: {
            sessionId: "native-probe",
            queueStatus: { state: "queued", position: 9 },
          },
        },
        { sessionId: "catalog" },
      ),
    ).toBeNull();
  });
});

function turn(
  state: Extract<ProviderEvent, { type: "session.turn" }>["state"],
  turnId = "turn-1",
): Extract<ProviderEvent, { type: "session.turn" }> {
  return { type: "session.turn", sessionId: "paseo-1", turnId, state };
}

function queueEvent(queueStatus: JsonValue): Extract<ProviderEvent, { type: "timeline.item" }> {
  const update = transformQueue(createQueueStatusTransformer(), queueStatus);
  if (!update || !isSingleUpdate(update) || update.type !== "timeline")
    throw new Error("Expected a queue snapshot");
  return { type: "timeline.item", sessionId: "paseo-1", item: update.item };
}

function timelineId(event: ProviderEvent): string | undefined {
  return event.type === "timeline.item" ? event.item.id : undefined;
}

function transformQueue(
  transformer: ReturnType<typeof createQueueStatusTransformer>,
  queueStatus: JsonValue,
) {
  return transformer.notification?.(
    {
      method: QUEUE_STATUS_VENDOR_METHOD,
      params: { sessionId: "native-1", queueStatus },
    },
    { sessionId: "paseo-1" },
  );
}

function itemId(update: ReturnType<typeof transformQueue>): string | undefined {
  if (!update || !isSingleUpdate(update) || update.type !== "timeline") return undefined;
  return update.item.id;
}

function isSingleUpdate(
  update: AcpVendorUpdate | readonly AcpVendorUpdate[],
): update is AcpVendorUpdate {
  return !Array.isArray(update);
}

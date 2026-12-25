import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TraePromptRecovery } from "./acp-prompt-recovery.js";

const send = (id: number, method: string, params: Record<string, unknown>): AcpStreamMessage => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});
const reply = (id: number, result: unknown = {}): AcpStreamMessage => ({
  jsonrpc: "2.0",
  id,
  result,
});
const cancel: AcpStreamMessage = {
  jsonrpc: "2.0",
  method: "session/cancel",
  params: { sessionId: "native" },
};

function fixture(request = vi.fn(async (_method: string, _params: unknown) => ({}))) {
  vi.useFakeTimers();
  const fail = vi.fn();
  const recovery = new TraePromptRecovery({ request, fail });
  recovery.outgoing(send(1, "session/new", { cwd: "/fixture", mcpServers: [] }));
  recovery.incoming(reply(1, { sessionId: "native" }));
  recovery.outgoing(send(2, "session/prompt", { sessionId: "native", prompt: [] }));
  return { recovery, request, fail };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ACP cancellation recovery", () => {
  it("leaves long turns alone, and clears the deadline on an ordinary prompt response", async () => {
    const { recovery, request } = fixture();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request).not.toHaveBeenCalled();
    recovery.outgoing(cancel);
    await vi.advanceTimersByTimeAsync(1_000);
    recovery.incoming(reply(2, { stopReason: "cancelled" }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request).not.toHaveBeenCalled();
    recovery.close();
  });

  it("bounds repeated cancel requests, gates new input, and restores only acknowledged settings", async () => {
    let finishLoad!: () => void;
    const { recovery, request, fail } = fixture();
    request.mockImplementation(async (method) => {
      if (method === "session/close") recovery.incoming(reply(2, { stopReason: "cancelled" }));
      if (method === "session/load")
        await new Promise<void>((resolve) => {
          finishLoad = resolve;
        });
      return {};
    });
    const model = { sessionId: "native", modelId: "fixture/high" };
    recovery.outgoing(send(3, "session/set_model", model));
    recovery.incoming(reply(3));
    recovery.outgoing(send(4, "session/set_mode", { sessionId: "native", modeId: "default" }));
    recovery.incoming(reply(4));
    const mode = { sessionId: "native", modeId: "bypass_permissions" };
    recovery.outgoing(send(5, "session/set_mode", mode));
    recovery.incoming(reply(5));
    recovery.outgoing(send(6, "session/set_model", { sessionId: "native", modelId: "rejected" }));
    recovery.incoming({ jsonrpc: "2.0", id: 6, error: { code: -32602, message: "refused" } });

    recovery.outgoing(cancel);
    await vi.advanceTimersByTimeAsync(1_500);
    recovery.outgoing(cancel);
    await vi.advanceTimersByTimeAsync(500);
    expect(request.mock.calls.map(([method]) => method)).toEqual(["session/close", "session/load"]);
    const admitted = vi.fn();
    const ready = recovery
      .beforeWrite(send(7, "session/prompt", { sessionId: "native", prompt: [] }))
      .then(admitted);
    await Promise.resolve();
    expect(admitted).not.toHaveBeenCalled();
    for (const update of [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "history" } },
      { sessionUpdate: "tool_call", _meta: { traex: { type: "subagent_control" } } },
    ])
      expect(
        recovery.incoming({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "native", update },
        }),
      ).toBe(true);
    finishLoad();
    await ready;
    expect(request).toHaveBeenCalledWith(
      "session/load",
      {
        cwd: "/fixture",
        mcpServers: [],
        sessionId: "native",
      },
      10_000,
    );
    expect(request.mock.calls.slice(2)).toEqual([
      ["session/set_model", model, 10_000],
      ["session/set_mode", mode, 10_000],
    ]);
    expect(fail).not.toHaveBeenCalled();
    recovery.close();
  });

  it.each(["close_error", "missing_prompt_response", "load_error"])(
    "fails the transport instead of inventing a terminal response (%s)",
    async (failure) => {
      const { recovery, request, fail } = fixture();
      request.mockImplementation(async (method) => {
        if (method === "session/close" && failure === "close_error")
          throw new Error("close failed");
        if (method === "session/close" && failure !== "missing_prompt_response")
          recovery.incoming(reply(2, { stopReason: "cancelled" }));
        if (method === "session/load") throw new Error("load failed");
        return {};
      });
      recovery.outgoing(cancel);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: expect.stringContaining("recovery failed") }),
      );
      await expect(
        recovery.beforeWrite(send(3, "session/prompt", { sessionId: "native", prompt: [] })),
      ).rejects.toThrow("transport closed");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fail).toHaveBeenCalledTimes(1);
    },
  );

  it("does not reload after a caller closes the session during recovery", async () => {
    let finishClose!: () => void;
    const { recovery, request, fail } = fixture();
    request.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        finishClose = resolve;
      });
      return {};
    });
    recovery.outgoing(cancel);
    await vi.advanceTimersByTimeAsync(2_000);
    await recovery.beforeWrite(send(3, "session/close", { sessionId: "native" }));
    finishClose();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
    recovery.close();
  });

  it("clears cancel timers during transport teardown", async () => {
    const { recovery, request } = fixture();
    recovery.outgoing(cancel);
    recovery.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request).not.toHaveBeenCalled();
  });
});

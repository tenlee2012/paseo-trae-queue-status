import { channel } from "node:diagnostics_channel";
import { request, type ServerResponse } from "node:http";
import type { ProviderEvent, ProviderPermissionResponse } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PaseoQuestionTool, type QuestionFollowup } from "./question-tool.js";

const input = {
  questions: [
    {
      header: "Season",
      question: "Which season?",
      options: [{ label: "Spring" }, { label: "Autumn" }],
      allowOther: false,
    },
  ],
};
const allow: ProviderPermissionResponse = {
  behavior: "allow",
  updatedInput: { answers: { Season: "Autumn" } },
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dispose) => dispose()));
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// Real TCP requests, including client aborts. Outcomes settle on network errors
// so deliberately disconnected requests never leave unhandled rejections.
function rpc(url: string, method: string, params?: unknown, id?: string | number) {
  const requestBody = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  let client!: ReturnType<typeof request>;
  const result = new Promise<{ status: number; body: string; error?: Error }>((resolve) => {
    client = request(
      url,
      {
        method: "POST",
        agent: false,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(requestBody),
        },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode!, body }));
        response.on("error", (error) => resolve({ status: 0, body, error }));
      },
    );
    client.on("error", (error) => resolve({ status: 0, body: "", error }));
    client.end(requestBody);
  });
  return { client, result };
}

async function fixture(followup?: (answer: QuestionFollowup) => Promise<void>) {
  const events: ProviderEvent[] = [];
  const tool = new PaseoQuestionTool((event) => events.push(event), followup);
  cleanup.push(() => tool.close());
  const urls = new Map<string, string>();
  const serverResponses = new Map<string, ServerResponse[]>();
  const requests = channel("http.server.request.start");
  const observe = (message: unknown) => {
    const { request: incoming, response } = message as {
      request: { url: string };
      response: ServerResponse;
    };
    const responses = serverResponses.get(incoming.url);
    responses?.push(response);
  };
  requests.subscribe(observe);
  cleanup.push(async () => {
    requests.unsubscribe(observe);
  });
  async function open(sessionId: string) {
    const config = await tool.open(sessionId);
    if (config.type !== "http") throw new Error("Expected HTTP MCP");
    urls.set(sessionId, config.url);
    serverResponses.set(new URL(config.url).pathname, []);
    return config.url;
  }
  await open("first");
  function resolved() {
    return events.filter((event) => event.type === "session.permission_resolved");
  }
  async function ask(sessionId = "first", requestId: string | number = 1) {
    const url = urls.get(sessionId)!;
    const previous = events.length;
    const call = rpc(url, "tools/call", { name: "AskUserQuestion", arguments: input }, requestId);
    await vi.waitFor(() => {
      expect(events.slice(previous).some((event) => event.type === "session.permission")).toBe(
        true,
      );
    });
    const permission = events.slice(previous).find((event) => event.type === "session.permission")!;
    if (permission.type !== "session.permission") throw new Error("Missing question");
    const response = serverResponses.get(new URL(url).pathname)!.at(-1)!;
    return { ...call, id: permission.request.id, response, sessionId };
  }
  async function abort(call: Awaited<ReturnType<typeof ask>>) {
    const closed = new Promise<void>((resolve) => call.response.once("close", resolve));
    call.client.destroy(new Error("Client timed out"));
    expect((await call.result).error).toBeDefined();
    await closed;
  }
  async function cancelRequest(sessionId = "first", requestId: string | number = 1) {
    const notification = await rpc(urls.get(sessionId)!, "notifications/cancelled", { requestId })
      .result;
    expect(notification.status).toBe(202);
  }
  return { tool, events, urls, open, ask, abort, cancelRequest, resolved };
}

describe("Paseo question late answers over HTTP", () => {
  it("returns an active answer through MCP without a followup", async () => {
    const followup = vi.fn(async () => {});
    const f = await fixture(followup);
    const call = await f.ask();
    await f.tool.respond(call.id, call.sessionId, allow);
    expect(JSON.parse((await call.result).body)).toMatchObject({
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify({ answers: { Season: "Autumn" } }) }],
      },
    });
    expect(followup).not.toHaveBeenCalled();
    expect(f.resolved()).toHaveLength(1);
    await expect(f.tool.respond(call.id, call.sessionId, allow)).rejects.toThrow("Unknown");
  });

  it.each(["abort", "notification", "turn ended"] as const)(
    "keeps the card after %s and delivers its answer as a followup",
    async (cause) => {
      const followup = vi.fn(async () => {});
      const f = await fixture(followup);
      const call = await f.ask();
      if (cause === "abort") await f.abort(call);
      else {
        if (cause === "notification") await f.cancelRequest();
        else f.tool.detachSession(call.sessionId);
        expect(JSON.parse((await call.result).body)).toMatchObject({ result: { isError: true } });
      }
      expect(f.resolved()).toHaveLength(0);
      await f.tool.respond(call.id, call.sessionId, allow);
      expect(followup).toHaveBeenCalledExactlyOnceWith({
        permissionId: call.id,
        sessionId: call.sessionId,
        input: {
          questions: [{ ...input.questions[0], multiSelect: false, allowOther: false }],
        },
        answers: { Season: "Autumn" },
      });
      expect(f.resolved()).toHaveLength(1);
    },
  );

  it.each(["destroyed", "writableEnded"] as const)(
    "detects a response that is %s before its close event",
    async (state) => {
      const followup = vi.fn(async () => {});
      const f = await fixture(followup);
      const call = await f.ask();
      let closed = false;
      call.response.once("close", () => {
        closed = true;
      });
      if (state === "destroyed") call.response.destroy();
      else call.response.end();
      expect(call.response[state]).toBe(true);
      expect(closed).toBe(false);
      await f.tool.respond(call.id, call.sessionId, allow);
      await call.result;
      expect(followup).toHaveBeenCalledTimes(1);
      expect(f.resolved()).toHaveLength(1);
    },
  );

  it("retains a detached card without a callback and still permits explicit deny", async () => {
    const f = await fixture();
    const call = await f.ask();
    await f.abort(call);
    await expect(f.tool.respond(call.id, call.sessionId, allow)).rejects.toThrow(
      "late answer delivery is unavailable",
    );
    await expect(f.tool.respond(call.id, call.sessionId, allow)).rejects.toThrow("unavailable");
    expect(f.resolved()).toHaveLength(0);
    await f.tool.respond(call.id, call.sessionId, { behavior: "deny" });
    expect(f.resolved()).toHaveLength(1);
  });

  it("retains failed deliveries and unlocks the card for a retry", async () => {
    const followup = vi
      .fn()
      .mockRejectedValueOnce(new Error("Delivery failed"))
      .mockResolvedValueOnce(undefined);
    const f = await fixture(followup);
    const call = await f.ask();
    await f.cancelRequest();
    await call.result;
    await expect(f.tool.respond(call.id, call.sessionId, allow)).rejects.toThrow("Delivery failed");
    expect(f.resolved()).toHaveLength(0);
    await f.tool.respond(call.id, call.sessionId, allow);
    expect(followup).toHaveBeenCalledTimes(2);
    expect(f.resolved()).toHaveLength(1);
  });

  it("blocks simultaneous submissions until delivery finishes", async () => {
    const delivery = deferred();
    const followup = vi.fn(() => delivery.promise);
    const f = await fixture(followup);
    const call = await f.ask();
    await f.abort(call);
    const submitting = f.tool.respond(call.id, call.sessionId, allow);
    await expect(f.tool.respond(call.id, call.sessionId, allow)).rejects.toThrow(
      "already being submitted",
    );
    await f.cancelRequest();
    f.tool.detachSession(call.sessionId);
    expect(followup).toHaveBeenCalledTimes(1);
    expect(f.resolved()).toHaveLength(0);
    delivery.resolve();
    await submitting;
    expect(f.resolved()).toHaveLength(1);
  });

  it.each(["cancel", "release", "close", "deny"] as const)(
    "%s removes active and detached cards exactly once",
    async (action) => {
      const followup = vi.fn(async () => {});
      const f = await fixture(followup);
      const active = await f.ask("first", 1);
      const detached = await f.ask("first", 2);
      await f.abort(detached);
      if (action === "close") await f.tool.close();
      else if (action === "deny") {
        await f.tool.respond(active.id, "first", { behavior: "deny" });
        await f.tool.respond(detached.id, "first", { behavior: "deny" });
      } else f.tool[action]("first");
      const outcome = await active.result;
      // close may terminate the TCP socket before the cancellation body is flushed.
      if (outcome.status === 200)
        expect(JSON.parse(outcome.body)).toMatchObject({ result: { isError: true } });
      expect(f.resolved()).toHaveLength(2);
      f.tool.cancel("first");
      await expect(f.tool.respond(detached.id, "first", allow)).rejects.toThrow("Unknown");
      expect(f.resolved()).toHaveLength(2);
      expect(followup).not.toHaveBeenCalled();
      if (action === "release")
        expect((await rpc(f.urls.get("first")!, "ping", {}, 3).result).status).toBe(404);
      if (action === "close") await expect(f.tool.open("new")).rejects.toThrow("closed");
    },
  );

  it.each(["cancel", "release", "close", "deny"] as const)(
    "%s during delivery does not finish twice or revive the question",
    async (action) => {
      const delivery = deferred();
      const delivered: QuestionFollowup[] = [];
      const f = await fixture(async (answer) => {
        await delivery.promise;
        // The provider owns message delivery and checks its session lifecycle.
        if (!f.resolved().some((event) => event.permissionId === answer.permissionId))
          delivered.push(answer);
      });
      const call = await f.ask();
      await f.abort(call);
      const submitting = f.tool.respond(call.id, "first", allow);
      if (action === "close") await f.tool.close();
      else if (action === "deny") await f.tool.respond(call.id, "first", { behavior: "deny" });
      else f.tool[action]("first");
      expect(f.resolved()).toHaveLength(1);
      delivery.resolve();
      await submitting;
      expect(delivered).toHaveLength(0);
      expect(f.resolved()).toHaveLength(1);
      await expect(f.tool.respond(call.id, "first", allow)).rejects.toThrow("Unknown");
    },
  );

  it("does not resurrect a cancelled card when an in-flight delivery rejects", async () => {
    const delivery = deferred();
    const f = await fixture(() => delivery.promise);
    const call = await f.ask();
    await f.abort(call);
    const submitting = f.tool.respond(call.id, "first", allow);
    const rejected = expect(submitting).rejects.toThrow("Session stopped");
    f.tool.cancel("first");
    delivery.reject(new Error("Session stopped"));
    await rejected;
    expect(f.resolved()).toHaveLength(1);
    await expect(f.tool.respond(call.id, "first", allow)).rejects.toThrow("Unknown");
  });

  it("isolates cancellation notifications by both session and request id", async () => {
    const followup = vi.fn(async () => {});
    const f = await fixture(followup);
    await f.open("second");
    const first = await f.ask("first", 7);
    const second = await f.ask("second", 7);
    const otherId = await f.ask("first", "7");
    await expect(f.tool.respond(first.id, "second", allow)).rejects.toThrow("Unknown");
    await f.cancelRequest("first", 7);
    await first.result;
    expect(f.resolved()).toHaveLength(0);
    await f.tool.respond(second.id, "second", allow);
    await f.tool.respond(otherId.id, "first", allow);
    expect(JSON.parse((await second.result).body).result.isError).toBeUndefined();
    expect(JSON.parse((await otherId.result).body).result.isError).toBeUndefined();
    expect(followup).not.toHaveBeenCalled();
    await f.tool.respond(first.id, "first", allow);
    expect(followup).toHaveBeenCalledTimes(1);
    expect(f.resolved()).toHaveLength(3);
  });

  it("detaches only the ended session and accepts new active questions there", async () => {
    const followup = vi.fn(async () => {});
    const f = await fixture(followup);
    await f.open("second");
    const first = await f.ask("first");
    const second = await f.ask("second");
    f.tool.detachSession("first");
    expect(JSON.parse((await first.result).body).result.isError).toBe(true);
    const next = await f.ask("first", 2);
    await f.tool.respond(second.id, "second", allow);
    await f.tool.respond(next.id, "first", allow);
    await second.result;
    await next.result;
    expect(followup).not.toHaveBeenCalled();
    await f.tool.respond(first.id, "first", allow);
    expect(followup).toHaveBeenCalledTimes(1);
  });

  it("validates answers before delivery and keeps invalid cards available", async () => {
    const followup = vi.fn(async () => {});
    const f = await fixture(followup);
    const call = await f.ask();
    await f.abort(call);
    await expect(
      f.tool.respond(call.id, "first", {
        behavior: "allow",
        updatedInput: { answers: { Season: " " } },
      }),
    ).rejects.toThrow("Answer required");
    await expect(
      f.tool.respond(call.id, "first", {
        behavior: "allow",
        updatedInput: { answers: { Season: "Winter" } },
      }),
    ).rejects.toThrow("Invalid choice");
    expect(followup).not.toHaveBeenCalled();
    expect(f.resolved()).toHaveLength(0);
    await f.tool.respond(call.id, "first", allow);
    expect(f.resolved()).toHaveLength(1);
  });
});

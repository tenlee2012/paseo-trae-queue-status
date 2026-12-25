import type { PaseoApi } from "@getpaseo/client";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TraeSubagentMessages } from "./subagent-messages.js";

const nativeId = "root-native";
const agentId = "paseo-parent";
const row = (type: string, payload: unknown) => JSON.stringify({ type, payload }) + "\n";
const meta = (id: string, parent?: string, name = "Jason") =>
  row("session_meta", {
    id,
    agent_nickname: name,
    agent_role: "worker",
    ...(parent ? { source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } : {}),
  });
const completed = (item: unknown) => row("event_msg", { type: "item_completed", item });
const spawn = (parent: string, children: string[]) =>
  completed({
    type: "CollabAgentToolCall",
    tool: "spawn_agent",
    sender_thread_id: parent,
    receiver_thread_ids: children,
  });
const send = (messageId: string, recipient = agentId, extra = {}) =>
  completed({
    type: "McpToolCall",
    server: "paseo",
    tool: "send_agent_prompt",
    status: "completed",
    arguments: { agentId: recipient, prompt: "The same update from every worker" },
    result: { structuredContent: { success: true, deliveryStatus: "queued", messageId } },
    ...extra,
  });

let directory: string;
let service: TraeSubagentMessages;
const path = (id: string) => join(directory, "sessions", `${id}.jsonl`);
const paseo = (provider = "traecli-queue", session = nativeId) =>
  ({
    agents: {
      ref: vi.fn(() => ({
        refresh: vi.fn().mockResolvedValue({
          agent: {
            provider,
            persistence: {
              sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: session } })}`,
            },
          },
        }),
      })),
    },
  }) as unknown as PaseoApi;
const read = (api = paseo()) => service.getSources(api, { agentId });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "trae-subagent-messages-"));
  await mkdir(join(directory, "sessions"));
  service = new TraeSubagentMessages({ env: { TRAECLI_HOME: directory }, intervalMs: 0 });
  await writeFile(path(nativeId), meta(nativeId));
});
afterEach(async () => {
  service.dispose();
  await rm(directory, { recursive: true, force: true });
});

describe("subagent message provenance", () => {
  it("attributes identical concurrent updates by send receipt, including after service restart", async () => {
    await appendFile(path(nativeId), spawn(nativeId, ["runtime", "core", "api"]));
    await Promise.all([
      writeFile(path("runtime"), meta("runtime", nativeId, "Jason") + send("m-runtime")),
      writeFile(path("core"), meta("core", nativeId, "Galileo") + send("m-core")),
      writeFile(path("api"), meta("api", nativeId, "Huygens") + send("m-api")),
    ]);
    const before = await readFile(path("runtime"), "utf8");
    const expected = {
      sources: [
        { messageId: "m-api", threadId: "api", name: "Huygens", role: "worker" },
        { messageId: "m-core", threadId: "core", name: "Galileo", role: "worker" },
        { messageId: "m-runtime", threadId: "runtime", name: "Jason", role: "worker" },
      ],
      refreshError: null,
    };
    expect(await Promise.all([read(), read()])).toEqual([expected, expected]);
    service.dispose();
    service = new TraeSubagentMessages({ env: { TRAECLI_HOME: directory } });
    expect(await read()).toEqual(expected);
    expect(await readFile(path("runtime"), "utf8")).toBe(before);
  });

  it("follows nested spawn relationships but rejects unrelated, inherited, failed and other-recipient sends", async () => {
    await appendFile(
      path(nativeId),
      spawn(nativeId, ["child", "wrong-parent"]) + send("root-send"),
    );
    await writeFile(
      path("child"),
      meta("child", nativeId) +
        spawn("child", ["nested"]) +
        send("other-recipient", "another-agent") +
        send("failed", agentId, { status: "failed" }) +
        send("error-result", agentId, {
          result: {
            isError: true,
            structuredContent: { success: true, messageId: "error-result" },
          },
        }) +
        row("history_mutation", { items: [{ type: "message", content: send("inherited") }] }),
    );
    await writeFile(path("nested"), meta("nested", "child", "Nested") + send("nested-message"));
    await writeFile(
      path("wrong-parent"),
      meta("wrong-parent", "another-root") + send("wrong-parent"),
    );
    await writeFile(path("unlinked"), meta("unlinked", nativeId) + send("unlinked"));
    expect(await read()).toEqual({
      sources: [
        { messageId: "nested-message", threadId: "nested", name: "Nested", role: "worker" },
      ],
      refreshError: null,
    });
  });

  it("waits for a flushed receipt and incrementally discovers new children and sends", async () => {
    await appendFile(path(nativeId), spawn(nativeId, ["child"]));
    const receipt = send("first");
    await writeFile(path("child"), meta("child", nativeId) + receipt.slice(0, -1));
    expect((await read()).sources).toEqual([]);
    await appendFile(path("child"), "\n" + send("second"));
    await appendFile(path(nativeId), spawn(nativeId, ["new-child"]));
    await writeFile(path("new-child"), meta("new-child", nativeId, "New") + send("third"));
    expect((await read()).sources.map((source) => source.messageId)).toEqual([
      "first",
      "second",
      "third",
    ]);
  });

  it("reads archived children and older text-only MCP receipts without guessing from prompts", async () => {
    await appendFile(
      path(nativeId),
      row("event_msg", {
        type: "collab_agent_spawn_end",
        sender_thread_id: nativeId,
        new_thread_id: "child",
      }),
    );
    await mkdir(join(directory, "archived_sessions"));
    await writeFile(
      join(directory, "archived_sessions", "child.jsonl"),
      meta("child", nativeId) +
        send("unused", agentId, {
          result: {
            content: [
              { type: "text", text: "Ordinary tool output" },
              { type: "text", text: JSON.stringify({ success: true, messageId: "legacy" }) },
            ],
          },
        }),
    );
    expect((await read()).sources).toEqual([
      { messageId: "legacy", threadId: "child", name: "Jason", role: "worker" },
    ]);
  });

  it("does not attribute ambiguous receipt IDs to either child", async () => {
    await appendFile(path(nativeId), spawn(nativeId, ["one", "two"]));
    await Promise.all(
      ["one", "two"].map((id) => writeFile(path(id), meta(id, nativeId, id) + send("collision"))),
    );
    expect((await read()).sources).toEqual([]);
  });

  it("rejects file identity mismatches and reports rewritten records instead of stale attribution", async () => {
    await appendFile(path(nativeId), spawn(nativeId, ["child"]));
    await writeFile(path("child"), meta("another-id", nativeId) + send("wrong"));
    expect((await read()).refreshError).toBeTruthy();
    service.dispose();
    service = new TraeSubagentMessages({ env: { TRAECLI_HOME: directory }, intervalMs: 0 });
    await writeFile(path("child"), meta("child", nativeId) + send("valid"));
    expect((await read()).sources).toHaveLength(1);
    await writeFile(path("child"), meta("child", nativeId));
    expect(await read()).toMatchObject({ sources: [], refreshError: expect.any(String) });
  });

  it("skips other providers and cannot query after disposal", async () => {
    await writeFile(path(nativeId), "not JSON\n");
    expect(await read(paseo("codex"))).toEqual({ sources: [], refreshError: null });
    service.dispose();
    expect((await read()).refreshError).toBeTruthy();
  });
});

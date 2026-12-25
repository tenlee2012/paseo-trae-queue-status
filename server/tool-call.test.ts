import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import {
  buildToolTimelineItem,
  createToolCallNormalizer,
  normalizeToolTimelineItem,
} from "./tool-call.js";

function parseTool(item: ReturnType<typeof buildToolTimelineItem>) {
  const event = ProviderEventSchema.parse({ type: "timeline.item", sessionId: "s", item });
  if (event.type !== "timeline.item" || event.item.type !== "tool_call") {
    throw new Error("Expected valid tool_call timeline item");
  }
  return event.item;
}

describe("TRAE tool call normalization", () => {
  it("normalizes multi-line TRAE shell commands into typed shell details without output bloat", () => {
    const script = ["python3 - <<'PY'", "import urllib.request", "print('ok')", "PY"].join("\n");
    const item = parseTool(
      buildToolTimelineItem({
        id: "exec-1",
        title: script,
        kind: "execute",
        status: "completed",
        input: { command: script, cwd: "/workspace/app" },
        output: {
          call_id: "exec-1",
          command: ["/usr/bin/zsh", "-lc", script],
          cwd: "/workspace/app",
          stdout: "ok\n",
          stderr: "",
          aggregated_output: "ok\n",
          formatted_output: "Total output lines: 1\n\nok\n",
          exit_code: 0,
          status: "completed",
        },
        locations: [],
      }),
    );

    expect(item).toEqual({
      type: "tool_call",
      id: "exec-1",
      callId: "exec-1",
      name: "shell",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: script,
        cwd: "/workspace/app",
        output: "ok\n",
        exitCode: 0,
      },
    });
  });

  it("normalizes TRAE webSearch tool calls into typed web_search details", () => {
    const item = parseTool(
      buildToolTimelineItem({
        id: "ws-1",
        title: 'Searching for: "fixture-flash" API',
        status: "completed",
        input: {
          type: "webSearch",
          id: "ws-1",
          query: '"fixture-flash" API',
          action: { type: "search", query: '"fixture-flash" API', queries: null },
        },
        output: {
          results: [{ title: "Example Docs", url: "https://example.com/docs" }],
        },
        locations: [],
      }),
    );

    expect(item).toEqual({
      type: "tool_call",
      id: "ws-1",
      callId: "ws-1",
      name: "web_search",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        toolName: "web_search",
        query: '"fixture-flash" API',
        webResults: [{ title: "Example Docs", url: "https://example.com/docs" }],
      },
    });
  });

  it("maps single parsed_cmd read and search calls to typed read and grep details", () => {
    const readItem = parseTool(
      buildToolTimelineItem({
        id: "read-1",
        title: "Read file 'SKILL.md'",
        status: "completed",
        input: {
          command: ["/usr/bin/zsh", "-lc", "cat /skills/SKILL.md"],
          cwd: "/workspace",
          parsed_cmd: [{ type: "read", cmd: "cat /skills/SKILL.md", path: "/skills/SKILL.md" }],
        },
        output: {
          stdout: "# Skill\n",
          stderr: "",
          aggregated_output: "# Skill\n",
          exit_code: 0,
        },
        locations: [],
      }),
    );
    expect(readItem).toMatchObject({
      name: "read",
      detail: { type: "read", filePath: "/skills/SKILL.md", content: "# Skill\n" },
    });

    const grepItem = parseTool(
      buildToolTimelineItem({
        id: "grep-1",
        title: "Search for 'ark' in MEMORY.md",
        status: "completed",
        input: {
          command: ["/usr/bin/zsh", "-lc", "rg -n 'ark' MEMORY.md"],
          cwd: "/workspace",
          parsed_cmd: [
            { type: "search", cmd: "rg -n 'ark' MEMORY.md", query: "ark", path: "MEMORY.md" },
          ],
        },
        output: {
          stdout: "1:ark\n",
          stderr: "",
          aggregated_output: "1:ark\n",
          exit_code: 0,
        },
        locations: [],
      }),
    );
    expect(grepItem).toMatchObject({
      name: "grep",
      detail: {
        type: "search",
        toolName: "grep",
        query: "ark",
        filePaths: ["MEMORY.md"],
        content: "1:ark\n",
      },
    });
  });

  it("produces concise error payloads for failed shell calls while keeping exitCode", () => {
    const item = parseTool(
      buildToolTimelineItem({
        id: "fail-1",
        title: "false",
        kind: "execute",
        status: "failed",
        input: { command: "false", cwd: "/workspace" },
        output: {
          call_id: "fail-1",
          command: ["/usr/bin/zsh", "-lc", "false"],
          stdout: "",
          stderr: "permission denied",
          aggregated_output: "permission denied",
          exit_code: 1,
        },
        locations: [],
      }),
    );

    expect(item).toEqual({
      type: "tool_call",
      id: "fail-1",
      callId: "fail-1",
      name: "shell",
      status: "failed",
      error: { message: "permission denied" },
      detail: {
        type: "shell",
        command: "false",
        cwd: "/workspace",
        output: "permission denied",
        exitCode: 1,
      },
    });
  });

  it("preserves question tools and sanitizes multi-line fallback unknown tool names", () => {
    const question = parseTool(
      buildToolTimelineItem({
        id: "q-1",
        title: "Ask User Question",
        status: "in_progress",
        input: { questions: [{ header: "Scope", question: "Which?" }] },
        output: null,
        locations: [],
      }),
    );
    expect(question).toMatchObject({
      name: "Ask User Question",
      detail: { type: "unknown", input: { questions: [{ header: "Scope", question: "Which?" }] } },
    });

    const unknown = parseTool(
      buildToolTimelineItem({
        id: "u-1",
        title: "First line\nSecond line\nThird line",
        status: "completed",
        input: { foo: "bar" },
        output: { ok: true },
        locations: [],
      }),
    );
    expect(unknown).toMatchObject({
      name: "First line",
      detail: { type: "unknown", input: { foo: "bar" }, output: { ok: true } },
    });
  });

  it("preserves canceled status and structured details through live normalizer", () => {
    const normalizer = createToolCallNormalizer();
    normalizer.transformer.toolCall?.(
      {
        id: "exec-2",
        title: "sleep 10",
        kind: "execute",
        status: "in_progress",
        input: { command: "sleep 10", cwd: "/workspace" },
        output: null,
        locations: [],
      },
      { sessionId: "session-1" },
    );

    const canceled = normalizer.normalize("session-1", {
      type: "tool_call",
      id: "exec-2",
      callId: "exec-2",
      name: "sleep 10",
      status: "canceled",
      error: null,
      detail: { type: "unknown", input: { command: "sleep 10", cwd: "/workspace" }, output: null },
    });
    expect(canceled).toEqual({
      type: "tool_call",
      id: "exec-2",
      callId: "exec-2",
      name: "shell",
      status: "canceled",
      error: null,
      detail: { type: "shell", command: "sleep 10", cwd: "/workspace" },
    });

    const subAgent = normalizeToolTimelineItem({
      type: "tool_call",
      id: "sub-1",
      callId: "sub-1",
      name: "spawn_agent",
      status: "completed",
      error: null,
      detail: { type: "sub_agent", childSessionId: "child-1", log: "done" },
    });
    expect(subAgent.detail.type).toBe("sub_agent");
    normalizer.release("session-1");
    normalizer.clear();
  });
});

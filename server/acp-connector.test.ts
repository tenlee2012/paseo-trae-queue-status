import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProcessAcpConnector, createTraeAcpSteeringRegistry } from "./acp-connector.js";
import { modelStatusLabel } from "./model-status.js";
import { QUEUE_STATUS_VENDOR_METHOD } from "./queue-status.js";
import { createTraeCliCommand } from "./traecli-command.js";

describe.skipIf(process.platform === "win32")("TRAE CLI executable discovery", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });
  const fixture = () => {
    const home = mkdtempSync(join(tmpdir(), "trae cli discovery "));
    directories.push(home);
    const executable = (relative: string, mode = 0o755) => {
      const file = join(home, relative);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode });
      return file;
    };
    return { home, executable, env: { HOME: home, PATH: "", TRAECLI_BIN: "" } };
  };

  it("honors explicit launch commands and daemon TRAECLI_BIN before scanning", () => {
    const { env, executable } = fixture();
    executable(".local/bin/traecli");
    env.TRAECLI_BIN = "  /custom/missing/traecli  ";
    expect(createTraeCliCommand({ env })()).toBe("/custom/missing/traecli");
    expect(createTraeCliCommand({ command: process.execPath, env })()).toBe(process.execPath);
    env.TRAECLI_BIN = "~/custom/traecli";
    expect(createTraeCliCommand({ env })()).toBe(join(env.HOME, "custom/traecli"));
  });

  it("preserves PATH order before scanning installation directories", () => {
    const { env, executable, home } = fixture();
    executable("second/traecli");
    const first = executable("first/traecli");
    executable(".local/bin/traecli");
    env.PATH = `${join(home, "first")}:${join(home, "second")}`;
    expect(createTraeCliCommand({ env })()).toBe(first);
  });

  it.each(["", "/missing/daemon/path"])("finds a local installation with PATH=%j", (PATH) => {
    const { env, executable } = fixture();
    const binary = executable(".local/bin/traecli");
    expect(createTraeCliCommand({ env: { ...env, PATH } })()).toBe(binary);
    expect(createTraeCliCommand({ env: { HOME: env.HOME } })()).toBe(binary);
  });

  it("skips non-executable files, directories and broken symlinks", () => {
    const { env, executable, home } = fixture();
    executable("not executable/traecli", 0o644);
    mkdirSync(join(home, "directory/traecli"), { recursive: true });
    mkdirSync(join(home, "broken"));
    symlinkSync(join(home, "missing"), join(home, "broken/traecli"));
    const binary = executable(".local/bin/traecli");
    env.PATH = ["not executable", "directory", "broken"].map((name) => join(home, name)).join(":");
    expect(createTraeCliCommand({ env })()).toBe(binary);
  });

  it("retains an executable symlink path so installer updates keep working", () => {
    const { env, executable, home } = fixture();
    const target = executable("releases/current/traex");
    const binary = join(home, ".local/bin/traecli");
    mkdirSync(dirname(binary), { recursive: true });
    symlinkSync(target, binary);
    const command = createTraeCliCommand({ env });
    expect(command()).toBe(binary);
    chmodSync(target, 0o644);
    expect(command()).toBe(binary);
  });

  it("scans installed nvm versions in numeric descending order", () => {
    const { env, executable } = fixture();
    executable(".nvm/versions/node/v9.0.0/bin/traecli");
    const latest = executable(".nvm/versions/node/v22.0.0/bin/traecli");
    expect(createTraeCliCommand({ env })()).toBe(latest);
  });

  it("reports searched directories and allows retry after a failed lookup", () => {
    const { env, executable } = fixture();
    const command = createTraeCliCommand({ env, platform: "win32" });
    expect(() => command()).toThrow(/Searched daemon PATH.*TRAECLI_BIN/);
    env.TRAECLI_BIN = executable(".local/bin/traecli");
    expect(command()).toBe(env.TRAECLI_BIN);
  });
});

describe("TRAE model status labels", () => {
  it.each([
    [0, "🟢 0%"],
    [99.9, "🟢 99.9%"],
    [100, "🟡 100%"],
    [140, "🟡 140%"],
    [150, "🟡 150%"],
    [150.1, "🔴 150.1%"],
    [214, "🔴 214%"],
  ])("shows the load color for %s percent without capping the value", (percent, suffix) => {
    expect(modelStatusLabel("Alpha", { trae: { load: { percent } } })).toBe(`Alpha ${suffix}`);
  });

  it.each([
    undefined,
    {},
    { trae: { load: null } },
    { trae: { load: { percent: -1 } } },
    { trae: { load: { percent: "140" } } },
  ])("leaves model names unchanged when load metadata is missing or invalid (%j)", (metadata) => {
    expect(modelStatusLabel("Alpha", metadata)).toBe("Alpha");
  });

  it.each([
    [{ applies: true, remainingPercent: 0, isDepleted: true }, " · 周剩余 0%"],
    [{ applies: true, remainingPercent: 35.5 }, " · 周剩余 35.5%"],
    [{ applies: true, remainingPercent: 100 }, " · 周剩余 100%"],
    [{ applies: true, usedPercent: 63.25 }, " · 周剩余 36.75%"],
    [{ applies: true, isDepleted: true }, " · 周剩余 0%"],
    [{ applies: true, isDepleted: true, remainingPercent: 25 }, " · 周剩余 0%"],
    [{ applies: false, remainingPercent: 0 }, ""],
    [{ applies: true }, ""],
    [{ applies: true, remainingPercent: -1 }, ""],
    [{ applies: true, remainingPercent: 101 }, ""],
    [{ applies: true, remainingPercent: "50" }, ""],
  ])("shows remaining quota only when applicable and known (%j)", (weeklyQuota, suffix) => {
    expect(
      modelStatusLabel("quota-model-fixture", { trae: { load: { percent: 257 }, weeklyQuota } }),
    ).toBe(`quota-model-fixture 🔴 257%${suffix}`);
  });

  it("shows quota independently of absent or invalid load data", () => {
    expect(
      modelStatusLabel("openrouter-fixture", {
        trae: { weeklyQuota: { applies: true, remainingPercent: 0 } },
      }),
    ).toBe("openrouter-fixture · 周剩余 0%");
    expect(
      modelStatusLabel("openrouter-fixture", {
        trae: { load: { percent: -1 }, weeklyQuota: { applies: true, remainingPercent: 40 } },
      }),
    ).toBe("openrouter-fixture · 周剩余 40%");
  });
});

describe("ACP process connector", () => {
  it("retains error data on internal session listing requests", async () => {
    const registry = createTraeAcpSteeringRegistry({
      command: process.execPath,
      args: [
        "-e",
        `
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const request = JSON.parse(line);
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,...(request.method === 'initialize'
          ? { result: {} } : { error: {code:-32603,message:'Internal error',data:'History database unavailable'} })})+'\\n');
      });`,
      ],
    });
    try {
      await expect(registry.listSessions({ type: "sessions", requestId: "list" })).rejects.toThrow(
        "Internal error: History database unavailable",
      );
    } finally {
      await registry.dispose();
    }
  });

  it("does not replace a model explicitly supplied in launch arguments", async () => {
    const fallbackModel = vi.fn(async () => "replacement");
    const error = {
      code: -32603,
      message: "Internal error",
      data: "model `retired` is unavailable because its metadata could not be resolved",
    };
    const connector = createProcessAcpConnector({
      command: process.execPath,
      fallbackModel,
      args: [
        "-e",
        `require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const request = JSON.parse(line);
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,...(request.method === 'initialize'
          ? { result: {} } : { error: ${JSON.stringify(error)} })})+'\\n');
      });`,
        "--",
        'model="retired"',
      ],
    });
    const reader = connector.readable.getReader();
    const writer = connector.writable.getWriter();
    try {
      await writer.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      await reader.read();
      await writer.write({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} });
      expect((await reader.read()).value).toMatchObject({ id: 2, error: { data: error.data } });
      expect(fallbackModel).not.toHaveBeenCalled();
    } finally {
      await reader.cancel();
      writer.releaseLock();
    }
  });

  it.each([
    ["model missing", "Internal error: model missing"],
    [{ message: "model missing" }, "Internal error: model missing"],
    [{ other: "detail" }, "Internal error"],
    ["  ", "Internal error"],
    ["Internal error", "Internal error"],
  ])("preserves useful RPC error details (%j)", async (data, message) => {
    const error = { code: -32603, message: "Internal error", data };
    const connector = createProcessAcpConnector({
      command: process.execPath,
      args: [
        "-e",
        `require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const request = JSON.parse(line);
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:${JSON.stringify(error)}})+'\\n');
      });`,
      ],
    });
    const reader = connector.readable.getReader();
    const writer = connector.writable.getWriter();
    try {
      await writer.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      expect((await reader.read()).value).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { ...error, message },
      });
    } finally {
      await reader.cancel();
      writer.releaseLock();
    }
  });

  it("forwards ACP messages and injects a queue-status vendor notification", async () => {
    const queueUpdate = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "native-1",
        update: {
          sessionUpdate: "session_info_update",
          _meta: { trae: { queueStatus: { state: "queued", position: 4 } } },
        },
      },
    });
    const connector = createProcessAcpConnector({
      command: process.execPath,
      args: ["-e", `process.stdout.write(${JSON.stringify(`${queueUpdate}\n`)});`],
    });
    const reader = connector.readable.getReader();

    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: JSON.parse(queueUpdate),
    });
    await expect(reader.read()).resolves.toMatchObject({
      done: false,
      value: { method: QUEUE_STATUS_VENDOR_METHOD },
    });
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
  });

  it("exposes context choices and sends Max through TRAE's advertised model ID", async () => {
    const connector = createProcessAcpConnector({
      command: process.execPath,
      args: ["-e", CONTEXT_ACP],
    });
    const reader = connector.readable.getReader();
    const writer = connector.writable.getWriter();
    try {
      await writer.write({
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: { cwd: "/tmp", mcpServers: [] },
      });
      const opened = await reader.read();
      expect(opened.value).toMatchObject({
        result: {
          configOptions: [
            { id: "model", currentValue: "alpha" },
            {
              id: "trae_context_mode",
              currentValue: "standard",
              options: [
                { value: "standard", name: "Standard" },
                { value: "max", name: "Max" },
              ],
            },
            { id: "effort", currentValue: "high" },
          ],
        },
      });
      await writer.write({
        jsonrpc: "2.0",
        id: 2,
        method: "session/set_config_option",
        params: { sessionId: "native-1", configId: "trae_context_mode", value: "max" },
      });
      expect((await reader.read()).value).toMatchObject({
        id: 2,
        result: {
          nativeModelId: "alpha/max/high",
          configOptions: [
            { id: "model", currentValue: "alpha" },
            { id: "trae_context_mode", currentValue: "max" },
            { id: "effort", currentValue: "high" },
          ],
        },
      });
    } finally {
      await reader.cancel();
      writer.releaseLock();
    }
  });

  it("terminates a running child when Paseo cancels the connector", async () => {
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const connector = createProcessAcpConnector({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      onExit: () => resolveExit(),
    });
    const reader = connector.readable.getReader();

    await reader.cancel("test complete");
    await expect(Promise.race([exited.then(() => true), timeout(false, 2_000)])).resolves.toBe(
      true,
    );
  });

  it("surfaces an unexpected child exit", async () => {
    const connector = createProcessAcpConnector({
      command: process.execPath,
      args: ["-e", "process.exit(7)"],
    });
    const reader = connector.readable.getReader();

    await expect(reader.read()).rejects.toThrow("TRAE ACP process exited (7)");
  });

  it.each([
    "Fatal error: Failed to initialize session: thread-store conflict: thread native-1 already has an active writer (owner PID 123)",
    { message: "thread-store conflict: thread native-1 already has an active writer" },
  ])("translates native writer conflicts into an actionable import error", async (data) => {
    const error = { code: -32603, message: "Internal error", data };
    const connector = createProcessAcpConnector({
      command: process.execPath,
      args: [
        "-e",
        `require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const request = JSON.parse(line);
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:${JSON.stringify(error)}})+'\\n');
      });`,
      ],
    });
    const reader = connector.readable.getReader();
    const writer = connector.writable.getWriter();
    try {
      await writer.write({
        jsonrpc: "2.0",
        id: "restore",
        method: "session/load",
        params: { sessionId: "native-1", cwd: "/tmp", mcpServers: [] },
      });
      expect((await reader.read()).value).toMatchObject({
        id: "restore",
        error: {
          code: -32603,
          message: "该会话仍被 TRAE CLI 或其他客户端占用，请先关闭原会话后重试导入。",
        },
      });
    } finally {
      await reader.cancel();
      writer.releaseLock();
    }
  });
});

describe.each(["session/new", "session/load"])("TRAE system prompt on %s", (method) => {
  const sessionParams = {
    cwd: "/tmp/project",
    mcpServers: [],
    ...(method === "session/load" ? { sessionId: "native-1" } : {}),
  };

  it("appends the original text while preserving every parameter, metadata field and input", async () => {
    await withSystemPromptConnector(async (request) => {
      const text = "  保留原文\nFollow workspace instructions.\t ";
      const message = {
        jsonrpc: "2.0" as const,
        id: "open",
        method,
        params: {
          cwd: "/tmp/project",
          mcpServers: [{ name: "local", command: "node", args: ["server.js"], env: [] }],
          ...(method === "session/load" ? { sessionId: "native-1" } : {}),
          custom: { flags: ["keep"] },
          _meta: {
            _paseo: { systemPrompt: text, workspace: { id: "workspace-1" } },
            trae: { keep: true },
            other: ["metadata"],
          },
        },
        _meta: { trace: "request-metadata" },
      };
      const original = structuredClone(message);
      expect(await request(message)).toHaveProperty("result.received", {
        ...original,
        params: {
          ...original.params,
          systemPrompt: { mode: "append", content: [{ type: "text", text }] },
        },
      });
      expect(message).toEqual(original);
    });
  });

  it("injects when the explicit top-level value is undefined", async () => {
    await withSystemPromptConnector(async (request) => {
      const message = {
        jsonrpc: "2.0" as const,
        id: "open",
        method,
        params: {
          ...sessionParams,
          systemPrompt: undefined,
          _meta: { _paseo: { systemPrompt: "instructions" } },
        },
      };
      expect(await request(message)).toHaveProperty("result.received", {
        ...message,
        params: {
          ...message.params,
          systemPrompt: { mode: "append", content: [{ type: "text", text: "instructions" }] },
        },
      });
      expect(message.params).toHaveProperty("systemPrompt", undefined);
    });
  });

  it.each([
    { label: "metadata", params: {} },
    { label: "Paseo metadata", params: { _meta: {} } },
    { label: "private prompt", params: { _meta: { _paseo: { workspaceId: "workspace-1" } } } },
  ])("leaves requests unchanged when $label is missing", async ({ params }) => {
    await withSystemPromptConnector(async (request) => {
      const message = {
        jsonrpc: "2.0" as const,
        id: "open",
        method,
        params: { ...sessionParams, ...params },
      };
      expect(await request(message)).toHaveProperty("result.received", message);
    });
  });

  it.each([
    { label: "undefined", systemPrompt: undefined },
    { label: "null", systemPrompt: null },
    { label: "empty text", systemPrompt: "" },
    { label: "whitespace", systemPrompt: " \t\r\n " },
    { label: "number", systemPrompt: 0 },
    { label: "boolean", systemPrompt: true },
    { label: "array", systemPrompt: ["instructions"] },
    { label: "object", systemPrompt: { text: "instructions" } },
  ])("does not inject empty or non-string private prompts ($label)", async ({ systemPrompt }) => {
    await withSystemPromptConnector(async (request) => {
      const message = {
        jsonrpc: "2.0" as const,
        id: "open",
        method,
        params: { ...sessionParams, _meta: { _paseo: { systemPrompt }, other: "keep" } },
      };
      const original = structuredClone(message);
      expect(await request(message)).toHaveProperty(
        "result.received",
        JSON.parse(JSON.stringify(original)),
      );
      expect(message).toEqual(original);
    });
  });

  it.each([
    null,
    "",
    false,
    0,
    { mode: "replace", content: [{ type: "text", text: "explicit replacement" }] },
    { mode: "append", content: [{ type: "text", text: "already appended" }] },
  ])(
    "preserves an explicit top-level prompt without adding private instructions (%j)",
    async (systemPrompt) => {
      await withSystemPromptConnector(async (request) => {
        const message = {
          jsonrpc: "2.0" as const,
          id: "open",
          method,
          params: {
            ...sessionParams,
            systemPrompt,
            _meta: { _paseo: { systemPrompt: "private instructions must not win" }, other: "keep" },
          },
        };
        const original = structuredClone(message);
        expect(await request(message)).toHaveProperty("result.received", original);
        expect(message).toEqual(original);
      });
    },
  );

  it("retains one appended prompt through automatic close/load cancellation recovery", async () => {
    await withSystemPromptConnector(async (request, write, read) => {
      const text = "  Recovery instructions\n保留末尾空白  ";
      const opening = {
        jsonrpc: "2.0" as const,
        id: "open",
        method,
        params: {
          cwd: "/tmp/project",
          mcpServers: [],
          ...(method === "session/load" ? { sessionId: "native-1" } : {}),
          _meta: { _paseo: { systemPrompt: text, workspaceId: "workspace-1" }, other: "keep" },
        },
      };
      const original = structuredClone(opening);
      const nativeParams = {
        ...original.params,
        systemPrompt: { mode: "append", content: [{ type: "text", text }] },
      };
      await request(opening);
      const firstPrompt = {
        sessionId: "native-1",
        prompt: [{ type: "text", text: "hang until session/close" }],
      };
      await write({
        jsonrpc: "2.0",
        id: "hung-prompt",
        method: "session/prompt",
        params: firstPrompt,
      });
      await write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "native-1" } });
      expect(await read()).toEqual({
        jsonrpc: "2.0",
        id: "hung-prompt",
        result: { stopReason: "cancelled" },
      });
      const nextPrompt = {
        sessionId: "native-1",
        prompt: [{ type: "text", text: "report the recovered requests" }],
      };
      expect(
        await request({
          jsonrpc: "2.0",
          id: "next-prompt",
          method: "session/prompt",
          params: nextPrompt,
        }),
      ).toEqual({
        jsonrpc: "2.0",
        id: "next-prompt",
        result: {
          stopReason: "end_turn",
          requests: [
            { method, params: nativeParams },
            { method: "session/prompt", params: firstPrompt },
            { method: "session/cancel", params: { sessionId: "native-1" } },
            { method: "session/close", params: { sessionId: "native-1" } },
            { method: "session/load", params: { ...nativeParams, sessionId: "native-1" } },
            { method: "session/prompt", params: nextPrompt },
          ],
        },
      });
      expect(opening).toEqual(original);
    }, SYSTEM_PROMPT_RECOVERY_ACP);
  }, 10_000);
});

describe("TRAE system prompt method boundary", () => {
  it("leaves a session/new request without parameters unchanged", async () => {
    await withSystemPromptConnector(async (request) => {
      const message = { jsonrpc: "2.0" as const, id: "open", method: "session/new" };
      expect(await request(message)).toHaveProperty("result.received", message);
    });
  });

  it.each(["session/prompt", "session/list", "session/set_mode", "custom/session/new"])(
    "does not convert private prompts on %s",
    async (method) => {
      await withSystemPromptConnector(async (request) => {
        const message = {
          jsonrpc: "2.0" as const,
          id: "other",
          method,
          params: {
            sessionId: "native-1",
            prompt: [{ type: "text", text: "user text" }],
            modeId: "custom-mode",
            _meta: { _paseo: { systemPrompt: "private instructions" } },
          },
        };
        const original = structuredClone(message);
        expect(await request(message)).toHaveProperty("result.received", original);
        expect(message).toEqual(original);
      });
    },
  );
});

const SYSTEM_PROMPT_ACP = String.raw`
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "native-1", received: request } });
});
`;

const SYSTEM_PROMPT_RECOVERY_ACP = String.raw`
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const requests = [];
let pendingPrompt;
let promptCount = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  requests.push({ method: request.method, params: request.params });
  if (request.method === "session/new") {
    send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "native-1" } });
  } else if (request.method === "session/load") {
    send({ jsonrpc: "2.0", id: request.id, result: {} });
  } else if (request.method === "session/prompt") {
    if (++promptCount === 1) pendingPrompt = request;
    else send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn", requests } });
  } else if (request.method === "session/close") {
    if (pendingPrompt) {
      send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "cancelled" } });
      pendingPrompt = undefined;
    }
    send({ jsonrpc: "2.0", id: request.id, result: {} });
  }
  // session/cancel intentionally does not settle the first prompt.
});
`;

async function withSystemPromptConnector(
  run: (
    request: (message: AcpStreamMessage) => Promise<AcpStreamMessage | undefined>,
    write: (message: AcpStreamMessage) => Promise<void>,
    read: () => Promise<AcpStreamMessage | undefined>,
  ) => Promise<void>,
  script = SYSTEM_PROMPT_ACP,
): Promise<void> {
  const connector = createProcessAcpConnector({ command: process.execPath, args: ["-e", script] });
  const reader = connector.readable.getReader();
  const writer = connector.writable.getWriter();
  const write = (message: AcpStreamMessage) => writer.write(message);
  const read = async () => (await reader.read()).value;
  const request = async (message: AcpStreamMessage) => {
    await write(message);
    return read();
  };
  try {
    await run(request, write, read);
  } finally {
    await reader.cancel();
    writer.releaseLock();
  }
}

function timeout<T>(value: T, timeoutMs: number): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), timeoutMs));
}

const CONTEXT_ACP = String.raw`
const readline = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const configOptions = [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "alpha", options: [
    { value: "alpha", name: "Alpha", _meta: { trae: { supportsMaxMode: true } } },
    { value: "small", name: "Small", _meta: { trae: { supportsMaxMode: false } } },
    { value: "router", name: "Router", _meta: { trae: { supportsMaxMode: true } } },
    ...(process.env.BARE_MAX ? [{ value: "Bare-Max-Fixture", name: "Bare-Max-Label", _meta: { trae: { supportsMaxMode: true, contextWindow: 256000, maxContextWindow: 1000000 } } }] : []),
  ] },
  { id: "effort", name: "Thinking", category: "thought_level", type: "select", currentValue: "high", options: [
    { value: "low", name: "Low" }, { value: "high", name: "High" },
  ] },
];
if (process.env.MODEL_LOAD) configOptions[0].options[0]._meta.trae.load = { percent: 150 };
if (process.env.GROUP_MODELS) configOptions[0].options = [{ group: "available", name: "Available", options: configOptions[0].options }];
if (process.env.NATIVE_CONTEXT) configOptions.push({ id: "native_context", name: "Context", category: "model_config", type: "select", currentValue: "standard", options: [{value:"standard",name:"Standard"},{value:"max",name:"Max"}] });
let currentModelId = process.env.INITIAL_MODEL || "alpha/high";
const ids = ["alpha/low", "alpha/high", "alpha/max/low", "alpha/max/high", "small", "router/high", "router/max", "router/max/high", "router/max/max", ...(process.env.BARE_MAX ? ["Bare-Max-Fixture"] : [])];
const acceptedWireIds = new Set([...ids, ...(process.env.BARE_MAX ? ["Bare-Max-Fixture__dev", "Bare-Max-Fixture__max", "ultra-std-key", "ultra-max-key"] : [])]);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "session/new") send({ jsonrpc: "2.0", id: request.id, result: {
    sessionId: "native-1", configOptions,
    models: { currentModelId, availableModels: ids.map((modelId) => ({ modelId, name: modelId })) },
  } });
  else if (request.method === "session/set_model") {
    if (request.params.modelId === process.env.REJECT_MODEL) send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "Max temporarily unavailable" } });
    else if (!acceptedWireIds.has(request.params.modelId)) send({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Invalid model" } });
    else {
      currentModelId = request.params.modelId;
      send({ jsonrpc: "2.0", id: request.id, result: { nativeModelId: currentModelId } });
    }
  } else if (request.method === "session/set_config_option" && ["speed", "native_context"].includes(request.params.configId)) {
    const updated = structuredClone(configOptions);
    if (request.params.configId === "speed") updated.push({ id: "speed", name: "Speed", type: "boolean", currentValue: request.params.value });
    else updated.find((option) => option.id === "native_context").currentValue = request.params.value;
    send({ jsonrpc: "2.0", id: request.id, result: { configOptions: updated } });
  } else send({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Unsupported config option" } });
});
`;

async function withContextConnector(
  run: (
    request: (message: import("@getpaseo/plugin/server/acp").AcpStreamMessage) => Promise<unknown>,
  ) => Promise<void>,
  env: NodeJS.ProcessEnv = {},
  modelVariants?: (modelId: string) => { standardKey?: string; maxKey?: string } | undefined,
): Promise<void> {
  const stream = createProcessAcpConnector({
    command: process.execPath,
    args: ["-e", CONTEXT_ACP],
    env: { ...process.env, ...env },
    modelVariants,
  });
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  const request = async (
    message: import("@getpaseo/plugin/server/acp").AcpStreamMessage,
  ): Promise<unknown> => {
    await writer.write(message);
    return (await reader.read()).value;
  };
  try {
    await request({
      jsonrpc: "2.0",
      id: "open",
      method: "session/new",
      params: { cwd: "/tmp", mcpServers: [] },
    });
    await run(request);
  } finally {
    await reader.cancel();
    writer.releaseLock();
  }
}

function setting(
  id: string | number,
  configId: string,
  value: string | boolean,
): import("@getpaseo/plugin/server/acp").AcpStreamMessage {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/set_config_option",
    params: { sessionId: "native-1", configId, value },
  };
}

describe("TRAE context mode configuration", () => {
  it.each([false, true])(
    "preserves load labels through fresh snapshots and Max changes (grouped: %s)",
    async (grouped) => {
      await withContextConnector(
        async (request) => {
          const alpha = {
            value: "alpha",
            name: "Alpha 🟡 150%",
            _meta: { trae: { load: { percent: 150 } } },
          };
          const options = grouped
            ? [{ group: "available", options: [alpha, { name: "Small" }, { name: "Router" }] }]
            : [alpha, { name: "Small" }, { name: "Router" }];
          expect(await request(setting(2, "speed", true))).toMatchObject({
            result: {
              configOptions: [
                { id: "model", options },
                { id: "trae_context_mode" },
                { id: "effort" },
                { id: "speed" },
              ],
            },
          });
          expect(await request(setting(3, "trae_context_mode", "max"))).toMatchObject({
            result: {
              configOptions: [
                { id: "model", options },
                { id: "trae_context_mode", currentValue: "max" },
                { id: "effort" },
                { id: "speed" },
              ],
            },
          });
        },
        { MODEL_LOAD: "true", GROUP_MODELS: grouped ? "true" : "" },
      );
    },
  );

  it("preserves Max when changing thinking, returns to Standard, and normalizes unsupported models", async () => {
    await withContextConnector(async (request) => {
      expect(await request(setting(2, "trae_context_mode", "max"))).toMatchObject({
        result: { nativeModelId: "alpha/max/high" },
      });
      expect(await request(setting(3, "effort", "low"))).toMatchObject({
        result: {
          nativeModelId: "alpha/max/low",
          configOptions: [
            { currentValue: "alpha" },
            { currentValue: "max" },
            { currentValue: "low" },
          ],
        },
      });
      expect(await request(setting(4, "trae_context_mode", "standard"))).toMatchObject({
        result: { nativeModelId: "alpha/low" },
      });
      await request(setting(5, "trae_context_mode", "max"));
      expect(await request(setting(6, "model", "small"))).toMatchObject({
        result: {
          nativeModelId: "small",
          configOptions: [
            { id: "model", currentValue: "small" },
            {
              id: "trae_context_mode",
              currentValue: "standard",
              options: [{ value: "standard", name: "Standard" }],
            },
          ],
        },
      });
      expect(await request(setting(7, "trae_context_mode", "max"))).toMatchObject({
        id: 7,
        error: { code: -32602 },
      });
      expect(await request(setting(8, "model", "alpha"))).toMatchObject({
        result: {
          nativeModelId: "alpha/low",
          configOptions: [
            { currentValue: "alpha" },
            { currentValue: "standard" },
            { currentValue: "low" },
          ],
        },
      });
    });
  });

  it("distinguishes Max context from a reasoning level also named max", async () => {
    await withContextConnector(async (request) => {
      await request(setting(2, "model", "router"));
      expect(await request(setting(3, "effort", "max"))).toMatchObject({
        result: {
          nativeModelId: "router/max",
          configOptions: [
            { currentValue: "router" },
            { currentValue: "standard" },
            { currentValue: "max" },
          ],
        },
      });
      expect(await request(setting(4, "trae_context_mode", "max"))).toMatchObject({
        result: {
          nativeModelId: "router/max/max",
          configOptions: [
            { currentValue: "router" },
            { currentValue: "max" },
            { currentValue: "max" },
          ],
        },
      });
      expect(await request(setting(5, "trae_context_mode", "standard"))).toMatchObject({
        result: { nativeModelId: "router/max" },
      });
    });
  });

  it("keeps the previous selection after a native refusal", async () => {
    await withContextConnector(
      async (request) => {
        expect(await request(setting(2, "trae_context_mode", "max"))).toEqual({
          jsonrpc: "2.0",
          id: 2,
          error: { code: -32000, message: "Max temporarily unavailable" },
        });
        expect(await request(setting(3, "effort", "low"))).toMatchObject({
          result: {
            nativeModelId: "alpha/low",
            configOptions: [
              { currentValue: "alpha" },
              { currentValue: "standard" },
              { currentValue: "low" },
            ],
          },
        });
      },
      { REJECT_MODEL: "alpha/max/high" },
    );
  });

  it("restores Max from the native session instead of assuming Standard", async () => {
    await withContextConnector(
      async (request) => {
        expect(await request(setting(2, "effort", "low"))).toMatchObject({
          result: {
            nativeModelId: "alpha/max/low",
            configOptions: [
              { currentValue: "alpha" },
              { currentValue: "max" },
              { currentValue: "low" },
            ],
          },
        });
      },
      { INITIAL_MODEL: "alpha/max/high" },
    );
  });

  it("retains context controls when an unrelated configuration returns a new snapshot", async () => {
    await withContextConnector(async (request) => {
      await request(setting(2, "trae_context_mode", "max"));
      expect(await request(setting(3, "speed", true))).toMatchObject({
        result: {
          configOptions: [
            { id: "model", currentValue: "alpha" },
            { id: "trae_context_mode", currentValue: "max" },
            { id: "effort", currentValue: "high" },
            { id: "speed", currentValue: true },
          ],
        },
      });
    });
  });

  it("passes through agents that already expose native context controls", async () => {
    await withContextConnector(
      async (request) => {
        expect(await request(setting(2, "native_context", "max"))).toMatchObject({
          result: {
            configOptions: [
              { id: "model" },
              { id: "effort" },
              { id: "native_context", currentValue: "max" },
            ],
          },
        });
      },
      { NATIVE_CONTEXT: "true" },
    );
  });

  it("exposes Max and switches backend variant keys for fixed-reasoning models that support Max", async () => {
    await withContextConnector(
      async (request) => {
        expect(await request(setting(2, "model", "Bare-Max-Fixture"))).toMatchObject({
          result: {
            nativeModelId: "Bare-Max-Fixture__dev",
            configOptions: [
              { id: "model", currentValue: "Bare-Max-Fixture" },
              {
                id: "trae_context_mode",
                currentValue: "standard",
                options: [
                  { value: "standard", name: "Standard" },
                  { value: "max", name: "Max" },
                ],
              },
            ],
          },
        });
        expect(await request(setting(3, "trae_context_mode", "max"))).toMatchObject({
          result: {
            nativeModelId: "Bare-Max-Fixture__max",
            configOptions: [
              { id: "model", currentValue: "Bare-Max-Fixture" },
              { id: "trae_context_mode", currentValue: "max" },
            ],
          },
        });
        expect(await request(setting(4, "trae_context_mode", "standard"))).toMatchObject({
          result: {
            nativeModelId: "Bare-Max-Fixture__dev",
            configOptions: [
              { id: "model", currentValue: "Bare-Max-Fixture" },
              { id: "trae_context_mode", currentValue: "standard" },
            ],
          },
        });
      },
      { BARE_MAX: "true" },
    );
  });

  it("prefers authoritative app-server variant keys for bare Max models and restores __max sessions", async () => {
    await withContextConnector(
      async (request) => {
        expect(await request(setting(2, "trae_context_mode", "standard"))).toMatchObject({
          result: {
            nativeModelId: "ultra-std-key",
            configOptions: [
              { id: "model", currentValue: "Bare-Max-Fixture" },
              { id: "trae_context_mode", currentValue: "standard" },
            ],
          },
        });
        expect(await request(setting(3, "trae_context_mode", "max"))).toMatchObject({
          result: {
            nativeModelId: "ultra-max-key",
            configOptions: [
              { id: "model", currentValue: "Bare-Max-Fixture" },
              { id: "trae_context_mode", currentValue: "max" },
            ],
          },
        });
      },
      { BARE_MAX: "true", INITIAL_MODEL: "ultra-max-key" },
      (modelId) =>
        modelId === "Bare-Max-Fixture"
          ? { standardKey: "ultra-std-key", maxKey: "ultra-max-key" }
          : undefined,
    );
  });
});

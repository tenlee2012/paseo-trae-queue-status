import type { AcpStreamMessage, RunAcpProviderOptions } from "@getpaseo/plugin/server/acp";
import type { ProviderInput, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TRAE_SYSTEM_PROMPT_META_KEY,
  systemPromptTransformer,
  withTraeSystemPrompt,
  type SessionOpenAcpTransformer,
} from "./system-prompt.js";

const capturedProviderOptions: RunAcpProviderOptions[] = [];

vi.mock("@getpaseo/plugin/server/acp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@getpaseo/plugin/server/acp")>();
  return {
    ...actual,
    runAcpProvider(options: RunAcpProviderOptions): ProviderRegistration {
      capturedProviderOptions.push(options);
      return actual.runAcpProvider(options);
    },
  };
});

import { createTraeQueueStatusProvider } from "./provider.js";

const ECHO_ACP = String.raw`
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion: request.params?.protocolVersion ?? 1,
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "native-1", received: request } });
});
`;

describe("systemPromptTransformer.sessionOpen", () => {
  it("supplies the carrier metadata while preserving original whitespace and Unicode", () => {
    const prompt = "  苦行僧使劲干活\nFollow workspace instructions.\t ";
    expect(
      systemPromptTransformer.sessionOpen?.({
        persistence: { version: 1, data: { sessionId: "native-1" } },
        systemPrompt: prompt,
        agentMetadata: null,
      }),
    ).toEqual({
      metadata: { [TRAE_SYSTEM_PROMPT_META_KEY]: prompt },
    });
  });

  it.each([undefined, "", " \t\r\n "])("returns empty metadata for %j", (systemPrompt) => {
    expect(
      systemPromptTransformer.sessionOpen?.({
        systemPrompt,
        agentMetadata: null,
      }),
    ).toEqual({});
  });
});

describe("withTraeSystemPrompt carrier handling", () => {
  it.each(["session/new", "session/load"] as const)(
    "converts carrier metadata to TRAE systemPrompt and strips the internal key (%s)",
    (method) => {
      const prompt = "  保留原文\nRole instructions.\t ";
      const message: AcpStreamMessage = {
        jsonrpc: "2.0",
        id: "open",
        method,
        params: {
          cwd: "/tmp/project",
          mcpServers: [],
          ...(method === "session/load" ? { sessionId: "native-1" } : {}),
          _meta: { [TRAE_SYSTEM_PROMPT_META_KEY]: prompt },
        },
      };
      const original = structuredClone(message);
      expect(withTraeSystemPrompt(message)).toEqual({
        jsonrpc: "2.0",
        id: "open",
        method,
        params: {
          cwd: "/tmp/project",
          mcpServers: [],
          ...(method === "session/load" ? { sessionId: "native-1" } : {}),
          systemPrompt: { mode: "append", content: [{ type: "text", text: prompt }] },
        },
      });
      expect(message).toEqual(original);
    },
  );

  it("strips the internal carrier while preserving sibling metadata such as SDK 0.17 _paseo fields", () => {
    const prompt = "Role instructions";
    const message: AcpStreamMessage = {
      jsonrpc: "2.0",
      id: "open",
      method: "session/new",
      params: {
        cwd: "/tmp/project",
        mcpServers: [],
        _meta: {
          _paseo: { systemPrompt: prompt, persist: true, toolPolicy: "default" },
          [TRAE_SYSTEM_PROMPT_META_KEY]: prompt,
          trae: { keep: true },
        },
      },
    };
    expect(withTraeSystemPrompt(message)).toEqual({
      jsonrpc: "2.0",
      id: "open",
      method: "session/new",
      params: {
        cwd: "/tmp/project",
        mcpServers: [],
        _meta: {
          _paseo: { systemPrompt: prompt, persist: true, toolPolicy: "default" },
          trae: { keep: true },
        },
        systemPrompt: { mode: "append", content: [{ type: "text", text: prompt }] },
      },
    });
  });

  it("strips the internal carrier without overriding an explicit top-level systemPrompt", () => {
    const explicit = { mode: "replace", content: [{ type: "text", text: "explicit" }] };
    const message: AcpStreamMessage = {
      jsonrpc: "2.0",
      id: "open",
      method: "session/new",
      params: {
        cwd: "/tmp/project",
        mcpServers: [],
        systemPrompt: explicit,
        _meta: { [TRAE_SYSTEM_PROMPT_META_KEY]: "carrier must not win" },
      },
    };
    expect(withTraeSystemPrompt(message)).toEqual({
      jsonrpc: "2.0",
      id: "open",
      method: "session/new",
      params: {
        cwd: "/tmp/project",
        mcpServers: [],
        systemPrompt: explicit,
      },
    });
  });

  it.each(["", " \t\n ", null, 42])(
    "strips empty or non-string carrier metadata (%j) without injecting systemPrompt",
    (carrierValue) => {
      const message: AcpStreamMessage = {
        jsonrpc: "2.0",
        id: "open",
        method: "session/load",
        params: {
          sessionId: "native-1",
          cwd: "/tmp/project",
          mcpServers: [],
          _meta: { [TRAE_SYSTEM_PROMPT_META_KEY]: carrierValue },
        },
      };
      expect(withTraeSystemPrompt(message)).toEqual({
        jsonrpc: "2.0",
        id: "open",
        method: "session/load",
        params: {
          sessionId: "native-1",
          cwd: "/tmp/project",
          mcpServers: [],
        },
      });
    },
  );
});

describe("Paseo SDK >=0.18 sessionOpen integration through createTraeQueueStatusProvider", () => {
  beforeEach(() => {
    capturedProviderOptions.length = 0;
  });

  it.each(["session/new", "session/load"] as const)(
    "forwards systemPrompt via transformer.sessionOpen on %s without legacy _meta._paseo",
    async (method) => {
      const provider = createTraeQueueStatusProvider(
        { command: process.execPath, args: ["-e", ECHO_ACP] },
        null,
      );
      const connection = await provider.connect({
        versions: [1],
        capabilities: ["session.persistence"],
      });
      try {
        const options = capturedProviderOptions.at(-1);
        expect(options).toBeDefined();
        if (!options || !("connector" in options) || !options.connector) {
          throw new Error("Expected connector-based runAcpProvider options");
        }

        const prompt = "  苦行僧使劲干活\nKeep every workspace rule.\t ";
        const input: Extract<ProviderInput, { type: "session.open" }> = {
          type: "session.open",
          requestId: "open-1",
          sessionId: "session-1",
          history: "skip",
          ...(method === "session/load"
            ? { persistence: { version: 1, data: { sessionId: "native-1" } } }
            : {}),
          config: {
            cwd: "/tmp/project",
            env: {},
            persist: true,
            systemPrompt: prompt,
            mcpServers: {},
            settings: {},
          },
        };

        // Mirrors @getpaseo/plugin >=0.18 acp-internal/connection.js open():
        // no automatic _meta._paseo; metadata comes strictly from transformer.sessionOpen.
        const metadata: Record<string, unknown> = {};
        for (const transformer of options.transformers ?? []) {
          const prepared = (transformer as SessionOpenAcpTransformer).sessionOpen?.({
            persistence: input.persistence,
            systemPrompt: input.config.systemPrompt,
            agentMetadata: null,
          });
          Object.assign(metadata, prepared?.metadata);
        }
        const meta = Object.keys(metadata).length > 0 ? metadata : undefined;

        const stream = await options.connector();
        const writer = stream.writable.getWriter();
        const reader = stream.readable.getReader();
        try {
          const outgoing: AcpStreamMessage = {
            jsonrpc: "2.0",
            id: "req-1",
            method,
            params: {
              cwd: input.config.cwd,
              mcpServers: [],
              ...(method === "session/load" ? { sessionId: "native-1" } : {}),
              ...(meta ? { _meta: meta } : {}),
            },
          };
          await writer.write(outgoing);
          const response = await reader.read();
          expect(response.done).toBe(false);
          expect(response.value).toHaveProperty("result.received", {
            jsonrpc: "2.0",
            id: "req-1",
            method,
            params: {
              cwd: input.config.cwd,
              mcpServers: [],
              ...(method === "session/load" ? { sessionId: "native-1" } : {}),
              systemPrompt: { mode: "append", content: [{ type: "text", text: prompt }] },
            },
          });
        } finally {
          await writer.close().catch(() => undefined);
          await reader.cancel().catch(() => undefined);
        }
      } finally {
        await connection.close();
      }
    },
  );
});

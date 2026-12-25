import { ReadableStream, WritableStream } from "node:stream/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TraeSessionTitles } from "./session-titles.js";
import { createManagedProcessAcpConnection } from "./acp-connector.js";
import { QUESTION_TOOL_GUIDANCE } from "./prompt-text.js";

vi.mock("./acp-connector.js", () => ({ createManagedProcessAcpConnection: vi.fn() }));

function fixture() {
  const cancel = vi.fn();
  const request = vi.fn<(method: string, params: unknown) => Promise<unknown>>(
    async (method, params) => {
      if (method === "initialize") return {};
      return (params as { cursor?: string }).cursor
        ? { sessions: [{ sessionId: "child", cwd: "/repo", title: "子任务主题" }] }
        : {
            sessions: [
              { sessionId: "parent", cwd: "/repo", title: "主会话主题" },
              { sessionId: "other", cwd: "/other", title: "其他主题" },
            ],
            nextCursor: "next",
          };
    },
  );
  const connection = {
    request,
    stream: {
      readable: new ReadableStream({ cancel }),
      writable: new WritableStream(),
    },
    questions: {} as never,
    supportsSteering: () => false,
    markSessionBound() {},
  };
  vi.mocked(createManagedProcessAcpConnection).mockReturnValue(connection);
  const env = { TRAECLI_HOME: "/custom/cli" };
  const source = new TraeSessionTitles({ command: () => "custom-traecli", env });
  return { source, request, cancel, env };
}

afterEach(() => vi.clearAllMocks());

describe("saved session titles", () => {
  it("reads requested parent and child names across pages without opening a session", async () => {
    const f = fixture();
    expect(await f.source.read(["parent", "child"])).toEqual(
      new Map([
        ["parent", "主会话主题"],
        ["child", "子任务主题"],
      ]),
    );
    expect(f.request.mock.calls).toEqual([
      ["initialize", expect.any(Object)],
      ["session/list", { cursor: undefined }],
      ["session/list", { cursor: "next" }],
    ]);
    expect(createManagedProcessAcpConnection).toHaveBeenCalledWith({
      command: "custom-traecli",
      args: ["acp", "serve"],
      env: f.env,
      fallbackModel: undefined,
    });
    expect(f.cancel).toHaveBeenCalledOnce();
  });

  it("stops after all requested names are found and reads renamed titles on the next refresh", async () => {
    const f = fixture();
    expect(await f.source.read(["parent"])).toEqual(new Map([["parent", "主会话主题"]]));
    expect(f.request).toHaveBeenCalledTimes(2);
    const next = fixture();
    next.request.mockImplementation(async (method) =>
      method === "initialize"
        ? {}
        : { sessions: [{ sessionId: "parent", cwd: "/repo", title: "更新的主题" }] },
    );
    expect(await next.source.read(["parent"])).toEqual(new Map([["parent", "更新的主题"]]));
  });

  it("does not create a connection for an empty usage period", async () => {
    const f = fixture();
    expect(await f.source.read([])).toEqual(new Map());
    expect(createManagedProcessAcpConnection).not.toHaveBeenCalled();
  });

  it("cleans old appended tool instructions and omits missing names", async () => {
    const f = fixture();
    f.request.mockImplementation(async (method) =>
      method === "initialize"
        ? {}
        : {
            sessions: [
              { sessionId: "parent", cwd: "/repo", title: `真实主题\n${QUESTION_TOOL_GUIDANCE}` },
              { sessionId: "child", cwd: "/repo", title: null },
            ],
          },
    );
    expect(await f.source.read(["parent", "child", "missing"])).toEqual(
      new Map([["parent", "真实主题"]]),
    );
  });

  it("closes the query connection on a native failure", async () => {
    const f = fixture();
    f.request.mockRejectedValue(new Error("native query failed"));
    await expect(f.source.read(["parent"])).rejects.toThrow("native query failed");
    expect(f.cancel).toHaveBeenCalledOnce();
  });

  it("rejects repeated pagination and still releases the connection", async () => {
    const f = fixture();
    f.request.mockImplementation(async (method) =>
      method === "initialize" ? {} : { sessions: [], nextCursor: "same" },
    );
    await expect(f.source.read(["missing"])).rejects.toThrow("repeated session cursor");
    expect(f.cancel).toHaveBeenCalledOnce();
  });

  it("cancels an active native read during plugin cleanup", async () => {
    const f = fixture();
    let release!: () => void;
    f.request.mockImplementation(async () => new Promise<void>((resolve) => (release = resolve)));
    const pending = f.source.read(["parent"]);
    await f.source.dispose();
    expect(f.cancel).toHaveBeenCalledOnce();
    release();
    f.request.mockResolvedValue({ sessions: [] });
    await pending;
    await expect(f.source.read(["parent"])).rejects.toThrow("closed");
  });
});

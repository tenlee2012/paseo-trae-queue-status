import type { PaseoApi } from "@getpaseo/client";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TraeHistoryAttachments } from "./history-attachments.js";

const uri = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
const image = (image_url = uri) => ({ type: "input_image", image_url });
const inputText = (text: string) => ({ type: "input_text", text });
const fileAttachment = {
  type: "uploaded_file",
  id: "file-1",
  fileName: "样例.mp4",
  mimeType: "video/mp4",
  size: 12,
  path: "/daemon/uploads/样例.mp4",
};
const contextAttachment = {
  type: "text",
  mimeType: "text/plain",
  title: "代码上下文",
  contextKind: "workspace_file",
  text: "context body",
};
const row = (type: string, payload: unknown, timestamp = "2026-11-30T10:00:00.000Z") =>
  JSON.stringify({ type, payload, timestamp }) + "\n";
const message = (id: string, content: unknown[], role = "user") =>
  row("response_item", { type: "message", id, role, content });
const event = (
  messageId: string,
  text: string,
): Extract<ProviderEvent, { type: "timeline.item" }> => ({
  type: "timeline.item",
  sessionId: "boundary-1",
  item: { type: "user_message", id: `user:${messageId}`, messageId, text },
});
const api = (sessionId = "native-1", archivedAt?: string) =>
  ({
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: {
            provider: "traecli-queue",
            archivedAt,
            persistence: {
              sessionId: `plugin:${JSON.stringify({ version: 2, data: { sessionId } })}`,
            },
          },
        }),
      }),
    },
  }) as unknown as PaseoApi;
let directory: string;
let file: string;
let service: TraeHistoryAttachments;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "trae-history-attachments-"));
  await mkdir(join(directory, "sessions"));
  file = join(directory, "sessions", "native-1.jsonl");
  await writeFile(file, row("session_meta", { id: "native-1" }));
  service = new TraeHistoryAttachments({ TRAECLI_HOME: directory });
});
afterEach(async () => {
  service.dispose();
  await rm(directory, { recursive: true, force: true });
});

describe("historical attachments", () => {
  it("restores mixed attachments in original order while keeping the caption and native identity", async () => {
    await appendFile(
      file,
      message("mixed", [
        inputText("查看这些附件"),
        image(),
        inputText(JSON.stringify(fileAttachment)),
        image(),
        inputText(JSON.stringify(contextAttachment)),
      ]),
    );
    const history = await service.restoreHistory("native-1", [
      event(
        "mixed",
        "查看这些附件\n" +
          JSON.stringify(fileAttachment) +
          "\n" +
          JSON.stringify(contextAttachment),
      ),
    ]);
    expect(history).toEqual([
      { ...event("mixed", "查看这些附件"), timestamp: "2026-11-30T10:00:00.000Z" },
      {
        type: "timeline.item",
        sessionId: "boundary-1",
        timestamp: "2026-11-30T10:00:00.000Z",
        item: {
          type: "plugin",
          id: '["trae-history-attachments","mixed"]',
          pluginId: "trae-queue-status",
          kind: "trae-history-attachments",
          version: 1,
          data: {
            messageId: "mixed",
            attachments: [
              { type: "image", index: 1 },
              { ...fileAttachment, index: 2 },
              { type: "image", index: 3 },
              { type: "text", index: 4, title: "代码上下文", text: "context body" },
            ],
          },
        },
      },
    ]);
    expect(
      await service.getImage(api(), { agentId: "agent", messageId: "mixed", index: 3 }),
    ).toEqual({ uri, width: 1, height: 1 });
    expect(await service.restoreHistory("native-1", [event("mixed", "original")])).toEqual(history);
  });

  it("recovers every existing structured attachment type instead of converting ordinary JSON to cards", async () => {
    const attachments = [
      { ...fileAttachment, fileName: "document.pdf", mimeType: "application/pdf" },
      { ...fileAttachment, fileName: "recording.wav", mimeType: "audio/wav" },
      contextAttachment,
      {
        type: "forge_change_request",
        mimeType: "application/paseo-forge-change-request",
        number: 41,
        title: "MR",
        url: "https://git.example.com/repo/mr/41",
        body: "description",
      },
      {
        type: "forge_issue",
        mimeType: "application/paseo-forge-issue",
        number: 42,
        title: "Issue",
        url: "https://git.example.com/repo/issues/42",
      },
      {
        type: "github_pr",
        mimeType: "application/github-pr",
        number: 43,
        title: "PR",
        url: "https://github.com/a/b/pull/43",
      },
      {
        type: "github_issue",
        mimeType: "application/github-issue",
        number: 44,
        title: "Issue",
        url: "https://github.com/a/b/issues/44",
      },
      {
        type: "review",
        mimeType: "application/paseo-review",
        cwd: "/repo",
        mode: "uncommitted",
        comments: [
          {
            filePath: "a.ts",
            side: "new",
            lineNumber: 12,
            body: "Review note",
            context: {
              hunkHeader: "@@ -1 +1 @@",
              targetLine: {
                oldLineNumber: null,
                newLineNumber: 12,
                type: "add",
                content: "new line",
              },
              lines: [],
            },
          },
        ],
      },
    ];
    await appendFile(
      file,
      message("all", [
        inputText('{"type":"text","text":"ordinary JSON"}'),
        ...attachments.map((part) => inputText(JSON.stringify(part))),
      ]),
    );
    const restored = await service.restoreHistory("native-1", [event("all", "original")]);
    expect(restored[0].item).toMatchObject({ text: '{"type":"text","text":"ordinary JSON"}' });
    const plugin = restored[1].item;
    if (plugin.type !== "plugin") throw new Error("Expected attachment row");
    expect(
      (plugin.data as { attachments: { type: string }[] }).attachments.map((part) => part.type),
    ).toEqual(attachments.map((part) => part.type));
    expect(plugin.data).toMatchObject({
      attachments: expect.arrayContaining([
        {
          type: "forge_change_request",
          index: 4,
          title: "#41 MR",
          text: "description",
          url: "https://git.example.com/repo/mr/41",
        },
      ]),
    });
  });

  it("keeps pure attachment messages distinct and reads archived session files without creating image copies", async () => {
    await appendFile(
      file,
      message("picture-only", [image()]) +
        message("file-only", [inputText(JSON.stringify(fileAttachment))]),
    );
    await mkdir(join(directory, "archived_sessions"));
    const archived = join(directory, "archived_sessions", "native-1.jsonl");
    const bytes = await readFile(file);
    await writeFile(archived, bytes);
    await rm(file);
    const history = await service.restoreHistory("native-1", [
      event("picture-only", ""),
      event("file-only", JSON.stringify(fileAttachment)),
    ]);
    expect(history.map((entry) => entry.item.type)).toEqual([
      "user_message",
      "plugin",
      "user_message",
      "plugin",
    ]);
    expect(history[2].item).toMatchObject({ text: "" });
    expect(
      await service.getImage(api("native-1", "2026-12-01T00:00:00Z"), {
        agentId: "agent",
        messageId: "picture-only",
        index: 0,
      }),
    ).toMatchObject({ uri });
    expect(await readFile(archived)).toEqual(bytes);
  });

  it("reads early and recent image records beyond 512 messages using byte positions", async () => {
    await appendFile(
      file,
      Array.from({ length: 513 }, (_, index) =>
        message(`msg-${index}`, [inputText(`第 ${index} 条消息`), image()]),
      ).join(""),
    );
    const history = await service.restoreHistory("native-1", [
      event("msg-0", "old"),
      event("msg-512", "new"),
    ]);
    expect(history).toHaveLength(4);
    const images = await Promise.all(
      ["msg-0", "msg-512"].map((messageId) =>
        service.getImage(api(), { agentId: "agent", messageId, index: 1 }),
      ),
    );
    expect(images).toEqual([expect.objectContaining({ uri }), expect.objectContaining({ uri })]);
  });

  it("resolves only the selected message's native blob and validates its size and digest", async () => {
    const hash = createHash("sha256").update(uri).digest("hex");
    const blob = join(
      file.slice(0, -6) + ".artifacts",
      "rollout-blobs",
      "sha256",
      hash.slice(0, 2),
      hash,
    );
    await mkdir(join(blob, ".."), { recursive: true });
    await writeFile(blob, uri);
    await appendFile(
      file,
      message("blob", [image(`traex-rollout-blob:v1:sha256:${hash}:${Buffer.byteLength(uri)}`)]),
    );
    expect(
      await service.getImage(api(), { agentId: "agent", messageId: "blob", index: 0 }),
    ).toMatchObject({ uri });
    await writeFile(blob, uri.replace("AAAAE", "AAAAB"));
    await expect(
      service.getImage(api(), { agentId: "agent", messageId: "blob", index: 0 }),
    ).rejects.toThrow();
  });

  it("rejects cross-session, non-image and caller-supplied path reads", async () => {
    await appendFile(
      file,
      message("file", [inputText(JSON.stringify(fileAttachment))]) +
        message("image", [image()]) +
        message("assistant", [image()], "assistant"),
    );
    await Promise.all(
      ["file", "assistant", "../../outside"].map((messageId) =>
        expect(
          service.getImage(api(), { agentId: "agent", messageId, index: 0 }),
        ).rejects.toThrow(),
      ),
    );
    await expect(
      service.getImage(api("other-native"), { agentId: "agent", messageId: "image", index: 0 }),
    ).rejects.toThrow();
  });

  it("indexes only complete records and retains new attachments on incremental reads", async () => {
    const pending = message("new", [image()]);
    await appendFile(file, pending.slice(0, -1));
    expect(await service.restoreHistory("native-1", [event("new", "caption")])).toEqual([
      event("new", "caption"),
    ]);
    await appendFile(file, "\n");
    expect(await service.restoreHistory("native-1", [event("new", "caption")])).toHaveLength(2);
  });
});

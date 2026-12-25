import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { createContext, createElement, useContext, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { Image, Modal, Pressable, Text, useWindowDimensions } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTurnResult } from "../shared/turn-result.js";
import type { TurnUsageData } from "../shared/turn-usage.js";
import { darkTheme, lightTheme } from "./__tests__/themes.js";
import { TurnResultCapture } from "./turn-insights/turn-result-capture.js";
import type { WebResultImage } from "./web.js";

const bridge = vi.hoisted(() => ({
  read: vi.fn(),
  measure: vi.fn(),
  capture: vi.fn(),
  release: vi.fn(),
  copy: vi.fn(),
  download: vi.fn(),
}));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: vi.fn(() => bridge.read) }));
vi.mock("./web.js", () => ({
  measureWebResultWidth: bridge.measure,
  captureWebResult: bridge.capture,
  releaseWebResult: bridge.release,
  copyWebResult: bridge.copy,
  downloadWebResult: bridge.download,
  webTooltipProps: (title: string) => ({ title }),
}));
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Image: "Image",
  Modal: ({ children, visible }: { children: ReactNode; visible: boolean }) =>
    visible ? children : null,
  useWindowDimensions: vi.fn(() => ({ width: 800, height: 700 })),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  ScrollView: "ScrollView",
  Markdown: ({ children }: { children: string }) =>
    createElement(HostMarkdown, { context: useContext(HostContext), children }),
}));

type Theme = PluginTimelineItemProps["theme"];
const HostContext = createContext<{ theme: Theme; workspaceId: string } | null>(null);
function HostMarkdown({ children }: { context: unknown; children: string }) {
  return children;
}
const source = { sessionId: "session-a", turnIds: ["turn-a", "turn-b"] };
const data: TurnUsageData = {
  state: "ready",
  outcome: "completed",
  source,
  inputTokens: 100,
  outputTokens: 10,
  cachedInputTokens: 0,
};
const result = {
  text: "# 完整回答\n\n正文与 **强调**\n\n```ts\nconst x = 1;\n```",
  turnId: "turn-b",
};
const image: WebResultImage = {
  blob: new Blob(["fixture-png"], { type: "image/png", lastModified: 0 }),
  uri: "blob:answer-a",
  width: 688,
  height: 3000,
};
const captureTarget = { fixture: "full-markdown-content" };
const anchorTarget = { fixture: "screenshot-button" };
let tree: ReactTestRenderer | undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function content(
  usage = data,
  platform: "web" | "ios" | "android" = "web",
  theme = darkTheme,
  agentId = "agent-a",
) {
  return (
    <HostContext.Provider value={{ theme, workspaceId: "workspace-a" }}>
      <TurnResultCapture
        data={usage}
        agentId={agentId}
        theme={theme}
        layout={{ compact: false, platform }}
      />
    </HostContext.Provider>
  );
}

async function render(usage = data, platform: "web" | "ios" | "android" = "web") {
  await act(async () => {
    tree = create(content(usage, platform), {
      createNodeMock: (element) =>
        (element.props as { testID?: string }).testID === "turn-result-capture-content"
          ? captureTarget
          : anchorTarget,
    });
  });
}
function button(label: string) {
  return tree!.root
    .findAllByType(Pressable)
    .find((node) => node.props.accessibilityLabel === label)!;
}
async function press(label = "截图本轮回答") {
  await act(async () => button(label).props.onPress());
}
function texts() {
  return tree!.root
    .findAllByType(Text)
    .map((node) => node.props.children)
    .join(" | ");
}
function captureView() {
  return tree!.root.findByProps({ testID: "turn-result-capture-content" });
}
async function layout(width = 688, height = 3000) {
  await act(async () =>
    captureView().props.onLayout({ nativeEvent: { layout: { width, height } } }),
  );
}
async function close() {
  await act(async () => tree!.root.findByType(Modal).props.onRequestClose());
}
async function ready() {
  await render();
  await press();
  await layout();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(useWindowDimensions).mockReturnValue({
    width: 800,
    height: 700,
    scale: 1,
    fontScale: 1,
  });
  bridge.read.mockResolvedValue(result);
  bridge.measure.mockReturnValue(640);
  bridge.capture.mockResolvedValue(image);
  bridge.copy.mockResolvedValue(undefined);
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("turn result capture", () => {
  it.each(["ios", "android"] as const)(
    "omits screenshots on %s without using web helpers or RPC",
    async (platform) => {
      await render(data, platform);
      expect(tree!.toJSON()).toBeNull();
      expect(useRpc).not.toHaveBeenCalled();
      expect(bridge.measure).not.toHaveBeenCalled();
      expect(bridge.capture).not.toHaveBeenCalled();
    },
  );

  it.each([
    { usage: { ...data, source: undefined }, reason: "缺少回答来源" },
    { usage: { ...data, outcome: "failed" as const }, reason: "执行失败" },
    { usage: { ...data, outcome: "canceled" as const }, reason: "已停止" },
  ])("disables unavailable screenshots with a tooltip: $reason", async ({ usage, reason }) => {
    await render(usage);
    expect(button("截图本轮回答").props.disabled).toBe(true);
    expect(button("截图本轮回答").props.accessibilityState).toEqual({ disabled: true });
    expect(button("截图本轮回答").props.accessibilityHint).toContain(reason);
    expect(tree!.root.findByProps({ testID: "turn-result-capture-tooltip" }).props.title).toContain(
      reason,
    );
    await press();
    expect(bridge.read).not.toHaveBeenCalled();
    expect(bridge.measure).not.toHaveBeenCalled();
    expect(tree!.root.findAllByType(Modal)).toHaveLength(0);
  });

  it("fetches only on click and keeps full host Markdown in the normal modal context until layout", async () => {
    await render();
    expect(bridge.read).not.toHaveBeenCalled();
    expect(useRpc).toHaveBeenCalledWith(getTurnResult);
    await press();
    expect(bridge.read).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-a", source });
    expect(bridge.measure).toHaveBeenCalledWith(anchorTarget, 736);
    expect(texts()).toContain("正在生成图片…");
    expect(bridge.capture).not.toHaveBeenCalled();
    const markdown = tree!.root.findByType(Markdown);
    expect(markdown.props.children).toBe(result.text);
    expect(markdown.findByType(HostMarkdown).props.context).toEqual({
      theme: darkTheme,
      workspaceId: "workspace-a",
    });
    expect(tree!.root.findByType(Modal).findByType(Markdown)).toBe(markdown);
    expect(captureView().props.style).toMatchObject({
      width: 688,
      paddingHorizontal: 24,
      flexShrink: 0,
      backgroundColor: darkTheme.colors.surface0,
    });
    expect(tree!.root.findAllByType(ScrollView).some((node) => node.props.horizontal)).toBe(true);
    await layout();
    expect(bridge.capture).toHaveBeenCalledWith(
      captureTarget,
      darkTheme.colors.surface0,
      expect.any(AbortSignal),
    );
    expect(tree!.root.findAllByType(Markdown)).toHaveLength(0);
    expect(tree!.root.findByType(Image).props).toMatchObject({
      source: { uri: image.uri },
      style: { width: 686, height: (3000 * 686) / 688, flexShrink: 0 },
    });
    expect(texts()).not.toContain("完整回答长图");
  });

  it("shows the loading state and permits screenshotting completed turns without usage statistics", async () => {
    const pending = deferred<typeof result>();
    bridge.read.mockReturnValue(pending.promise);
    await render({ ...data, state: "pending", inputTokens: null, outputTokens: null });
    expect(button("截图本轮回答").props.disabled).toBe(false);
    await press();
    expect(texts()).toContain("正在获取本轮回答…");
    expect(tree!.root.findAllByType(Markdown)).toHaveLength(0);
    await press();
    expect(bridge.read).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(result));
    expect(texts()).toContain("正在生成图片…");
  });

  it("sizes a short preview to the image without setting a full dialog height", async () => {
    bridge.capture.mockResolvedValue({ ...image, height: 120 });
    await ready();
    const dialog = tree!.root.findByProps({ testID: "turn-result-preview-dialog" });
    expect(dialog.props.style).toMatchObject({ width: 720, maxHeight: 595 });
    expect(dialog.props.style.height).toBeUndefined();
    expect(tree!.root.findByType(Image).props.style).toMatchObject({
      width: 686,
      height: (120 * 686) / 688,
    });
    expect(tree!.root.findAllByType(ScrollView).some((node) => node.props.horizontal)).toBe(false);
    expect(texts()).not.toContain("完整回答长图");
  });

  it("fits a wide image to the dialog while keeping its original PNG for copying", async () => {
    vi.mocked(useWindowDimensions).mockReturnValue({
      width: 600,
      height: 700,
      scale: 1,
      fontScale: 1,
    });
    bridge.measure.mockReturnValue(1000);
    bridge.capture.mockResolvedValue({ ...image, width: 1048, height: 2000 });
    await render();
    await press();
    expect(captureView().props.style.width).toBe(1048);
    expect(captureView().props.style.paddingHorizontal).toBe(24);
    await layout(1048, 2000);
    expect(tree!.root.findByProps({ testID: "turn-result-preview-dialog" }).props.style.width).toBe(
      540,
    );
    expect(tree!.root.findByType(Image).props.style).toMatchObject({
      width: 506,
      height: (2000 * 506) / 1048,
    });
    await press("复制图片");
    expect(bridge.copy).toHaveBeenCalledWith(image.blob);
  });

  it("closes from the header button and releases the preview image", async () => {
    await ready();
    await press("关闭截图预览");
    expect(tree!.root.findAllByType(Modal)).toHaveLength(0);
    expect(bridge.release).toHaveBeenCalledExactlyOnceWith(image);
  });

  it("closes from the backdrop and releases the preview image", async () => {
    await ready();
    const backdrop = tree!.root
      .findAllByType(Pressable)
      .find((node) => node.props.accessible === false)!;
    await act(async () => backdrop.props.onPress());
    expect(tree!.root.findAllByType(Modal)).toHaveLength(0);
    expect(bridge.release).toHaveBeenCalledExactlyOnceWith(image);
  });

  it("ignores zero layouts and captures a measured answer once despite repeated layout events", async () => {
    const pending = deferred<WebResultImage>();
    bridge.capture.mockReturnValue(pending.promise);
    await render();
    await press();
    await layout(0, 0);
    expect(bridge.capture).not.toHaveBeenCalled();
    await layout();
    await layout();
    expect(bridge.capture).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(image));
  });

  it("inherits a theme update before capture without a separate Markdown provider", async () => {
    await render();
    await press();
    await act(async () => tree!.update(content(data, "web", lightTheme)));
    expect(tree!.root.findByType(Markdown).findByType(HostMarkdown).props.context.theme).toBe(
      lightTheme,
    );
    await layout();
    expect(bridge.capture).toHaveBeenCalledWith(
      captureTarget,
      lightTheme.colors.surface0,
      expect.any(AbortSignal),
    );
  });

  it("copies and downloads the generated PNG with a filename safe for opaque turn IDs", async () => {
    bridge.read.mockResolvedValue({ ...result, turnId: "turn/b:../../result" });
    await ready();
    await press("复制图片");
    expect(bridge.copy).toHaveBeenCalledWith(image.blob);
    expect(texts()).not.toContain("图片已复制");
    expect(texts()).toContain("✅已复制");
    await press("下载 PNG");
    expect(bridge.download).toHaveBeenCalledWith(image.blob, "回答-turn_b_______result.png");
    expect(texts()).not.toContain("已下载");
    expect(texts()).not.toContain("图片已复制");
    expect(texts()).toContain("✅已复制");
    await close();
    await press();
    await layout();
    expect(texts()).not.toContain("✅已复制");
    expect(texts()).toContain("复制图片");
  });

  it("keeps the preview and download available after copy failure, then permits retry", async () => {
    bridge.copy.mockRejectedValueOnce(new Error("剪贴板权限被拒绝"));
    await ready();
    await press("复制图片");
    expect(texts()).toContain("剪贴板权限被拒绝");
    expect(texts()).not.toContain("✅已复制");
    expect(tree!.root.findAllByType(Image)).toHaveLength(1);
    await press("下载 PNG");
    expect(bridge.download).toHaveBeenCalledOnce();
    expect(texts()).not.toContain("剪贴板权限被拒绝");
    await press("复制图片");
    expect(bridge.copy).toHaveBeenCalledTimes(2);
    expect(texts()).not.toContain("图片已复制");
    expect(texts()).toContain("✅已复制");
    expect(texts()).not.toContain("剪贴板权限被拒绝");
  });

  it("reports download failures without discarding the generated image", async () => {
    bridge.download.mockImplementation(() => {
      throw new Error("下载失败");
    });
    await ready();
    await press("下载 PNG");
    expect(texts()).toContain("下载失败");
    expect(tree!.root.findAllByType(Image)).toHaveLength(1);
    expect(bridge.release).not.toHaveBeenCalled();
  });

  it("retries result fetching after an RPC error", async () => {
    bridge.read.mockRejectedValueOnce(new Error("回答不存在"));
    await render();
    await press();
    expect(texts()).toContain("回答不存在");
    expect(tree!.root.findAllByType(Markdown)).toHaveLength(0);
    await press("重试截图");
    expect(bridge.read).toHaveBeenCalledTimes(2);
    await layout();
    expect(tree!.root.findAllByType(Image)).toHaveLength(1);
  });

  it("keeps the full answer and retries image generation without requesting the text again", async () => {
    bridge.capture.mockRejectedValueOnce(new Error("回答过长，无法生成完整图片。"));
    await render();
    await press();
    await layout();
    expect(texts()).toContain("回答过长，无法生成完整图片。");
    expect(tree!.root.findByType(Markdown).props.children).toBe(result.text);
    const previous = bridge.capture.mock.calls[0][2] as AbortSignal;
    const obsoleteLayout = captureView().props.onLayout;
    await press("重试截图");
    expect(previous.aborted).toBe(true);
    await layout();
    await act(async () =>
      obsoleteLayout({ nativeEvent: { layout: { width: 640, height: 3000 } } }),
    );
    expect(bridge.read).toHaveBeenCalledOnce();
    expect(bridge.capture).toHaveBeenCalledTimes(2);
    expect(tree!.root.findAllByType(Image)).toHaveLength(1);
  });

  it("discards a late RPC result after closing and reopening the preview", async () => {
    const first = deferred<typeof result>();
    const second = deferred<typeof result>();
    bridge.read.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await render();
    await press();
    await close();
    await press();
    await act(async () => first.resolve({ ...result, text: "过期的回答" }));
    expect(texts()).toContain("正在获取本轮回答…");
    expect(tree!.root.findAllByType(Markdown)).toHaveLength(0);
    await act(async () => second.resolve(result));
    expect(tree!.root.findByType(Markdown).props.children).toBe(result.text);
  });

  it("aborts a closed capture and releases its late image without replacing a newly opened preview", async () => {
    const pending = deferred<WebResultImage>();
    bridge.capture.mockReturnValueOnce(pending.promise);
    await render();
    await press();
    await layout();
    const signal = bridge.capture.mock.calls[0][2] as AbortSignal;
    await close();
    expect(signal.aborted).toBe(true);
    expect(tree!.root.findAllByType(Markdown)).toHaveLength(0);
    await press();
    await layout();
    const stale = { ...image, uri: "blob:obsolete" };
    await act(async () => pending.resolve(stale));
    expect(bridge.release).toHaveBeenCalledExactlyOnceWith(stale);
    expect(tree!.root.findByType(Image).props.source.uri).toBe(image.uri);
  });

  it("releases a successful image once on close and removes the capture tree", async () => {
    await ready();
    await close();
    expect(bridge.release).toHaveBeenCalledExactlyOnceWith(image);
    expect(tree!.root.findAllByType(Modal)).toHaveLength(0);
    expect(tree!.root.findAllByType(Image)).toHaveLength(0);
    expect(tree!.root.findAllByType(Markdown)).toHaveLength(0);
    await act(async () => tree!.unmount());
    tree = undefined;
    expect(bridge.release).toHaveBeenCalledOnce();
  });

  it.each(["resolve", "reject"] as const)(
    "ignores a capture %s after unmount",
    async (completion) => {
      const pending = deferred<WebResultImage>();
      bridge.capture.mockReturnValue(pending.promise);
      await render();
      await press();
      await layout();
      const signal = bridge.capture.mock.calls[0][2] as AbortSignal;
      await act(async () => tree!.unmount());
      tree = undefined;
      expect(signal.aborted).toBe(true);
      await act(async () => {
        if (completion === "resolve") pending.resolve(image);
        else pending.reject(new Error("过期错误"));
      });
      expect(bridge.release).toHaveBeenCalledTimes(completion === "resolve" ? 1 : 0);
    },
  );

  it("releases a displayed image when the timeline row unmounts", async () => {
    await ready();
    await act(async () => tree!.unmount());
    tree = undefined;
    expect(bridge.release).toHaveBeenCalledExactlyOnceWith(image);
  });

  it("prevents duplicate copies and ignores copy completion after closing", async () => {
    const pending = deferred<void>();
    bridge.copy.mockReturnValue(pending.promise);
    await ready();
    await press("复制图片");
    expect(button("复制图片").props.disabled).toBe(true);
    await press("复制图片");
    expect(bridge.copy).toHaveBeenCalledOnce();
    await close();
    await press();
    await act(async () => pending.resolve());
    expect(texts()).not.toContain("图片已复制");
    expect(texts()).not.toContain("✅已复制");
    expect(texts()).toContain("正在生成图片…");
  });

  it.each(["agent", "source", "outcome", "platform"] as const)(
    "cleans the preview when the row's %s changes",
    async (change) => {
      await ready();
      await act(async () =>
        tree!.update(
          content(
            change === "source"
              ? { ...data, source: { ...source, turnIds: ["turn-c"] } }
              : change === "outcome"
                ? { ...data, outcome: "canceled" }
                : data,
            change === "platform" ? "ios" : "web",
            darkTheme,
            change === "agent" ? "agent-b" : "agent-a",
          ),
        ),
      );
      expect(bridge.release).toHaveBeenCalledExactlyOnceWith(image);
      expect(tree!.root.findAllByType(Modal)).toHaveLength(0);
    },
  );
});

import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { Image, Pressable, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HistoryAttachmentsRow, contributeHistoryAttachments } from "./history-attachments.js";
import type { HistoryAttachmentsData } from "../shared/history-attachments.js";
import { darkTheme } from "./__tests__/themes.js";

const bridge = vi.hoisted(() => ({ read: vi.fn(), open: vi.fn() }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => bridge.read }));
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Image: "Image",
  Pressable: "Pressable",
  Modal: "Modal",
  ScrollView: "ScrollView",
  Linking: { openURL: bridge.open },
  useWindowDimensions: () => ({ width: 1024, height: 768 }),
}));
let tree: ReactTestRenderer | undefined;
let cache: QueryClient;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  cache = new QueryClient();
  bridge.read
    .mockReset()
    .mockResolvedValue({ uri: "data:image/png;base64,cG5n", width: 2000, height: 312 });
  bridge.open.mockReset().mockResolvedValue(undefined);
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  cache.clear();
  vi.unstubAllGlobals();
});
async function render(data: HistoryAttachmentsData, platform: "ios" | "android" | "web" = "web") {
  const props = {
    agentId: "agent",
    host: { id: "host" },
    item: { type: "plugin", kind: "trae-history-attachments", version: 1, data },
    timestamp: new Date(),
    theme: darkTheme,
    layout: { compact: platform !== "web", platform },
  } as PluginTimelineItemProps<HistoryAttachmentsData>;
  await act(async () => {
    tree = create(
      <QueryClientProvider client={cache}>
        <HistoryAttachmentsRow {...props} />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}
const data: HistoryAttachmentsData = {
  messageId: "native-message",
  attachments: [
    { type: "image", index: 1 },
    {
      type: "uploaded_file",
      index: 2,
      id: "file",
      fileName: "clip.mp4",
      mimeType: "video/mp4",
      size: 42,
      path: "/daemon/uploads/clip.mp4",
    },
    {
      type: "text",
      index: 3,
      title: "上下文",
      text: "原始上下文",
      url: "https://example.com/context",
    },
  ],
};

describe("historical attachment renderer", () => {
  it.each(["ios", "android", "web"] as const)(
    "renders mixed attachments in order, shows file details and expands images on %s",
    async (platform) => {
      await render(data, platform);
      expect(bridge.read).toHaveBeenCalledWith({
        agentId: "agent",
        messageId: "native-message",
        index: 1,
      });
      expect(
        tree!.root.findAllByType(Pressable).map((node) => node.props.accessibilityLabel),
      ).toEqual(["查看图片 1", "查看附件 clip.mp4", "查看附件 上下文"]);
      const gallery = tree!.root.findAllByType(View).find((node) => node.props.onLayout)!;
      await act(async () => gallery.props.onLayout({ nativeEvent: { layout: { width: 480 } } }));
      const width = platform === "web" ? 480 : 320;
      expect(tree!.root.findAllByType(Pressable)[0].props.style.width).toBe(width);
      expect(tree!.root.findAllByType(Pressable)[0].props.style.height).toBeCloseTo(
        (width * 312) / 2000,
      );
      // The Web callback lacks native source dimensions. RPC metadata determines layout.
      await act(async () =>
        tree!.root
          .findByType(Image)
          .props.onLoad({ nativeEvent: { target: { naturalWidth: 2000 } } }),
      );
      await act(async () => tree!.root.findAllByType(Pressable)[0].props.onPress());
      expect(tree!.root.findAllByType(Image)).toHaveLength(2);
      await act(async () =>
        tree!.root
          .findAllByType(Pressable)
          .find((node) => node.props.accessibilityLabel === "关闭图片")!
          .props.onPress(),
      );
      expect(tree!.root.findAllByType(Image)).toHaveLength(1);
      await act(async () =>
        tree!.root
          .findAllByType(Pressable)
          .find((node) => node.props.accessibilityLabel === "查看附件 clip.mp4")!
          .props.onPress(),
      );
      expect(
        tree!.root
          .findAllByType(Text)
          .some((node) => String(node.props.children).includes("/daemon/uploads/clip.mp4")),
      ).toBe(true);
      await act(async () =>
        tree!.root
          .findAllByType(Pressable)
          .find((node) => node.props.accessibilityLabel === "关闭附件")!
          .props.onPress(),
      );
    },
  );

  it("opens structured attachment content and its original source without querying image bytes", async () => {
    await render({ ...data, attachments: [data.attachments[2]] });
    expect(bridge.read).not.toHaveBeenCalled();
    await act(async () => tree!.root.findByType(Pressable).props.onPress());
    expect(tree!.root.findAllByType(Text).map((node) => node.props.children)).toContain(
      "原始上下文",
    );
    await act(async () =>
      tree!.root
        .findAllByType(Pressable)
        .find((node) => node.props.accessibilityLabel === "打开附件来源")!
        .props.onPress(),
    );
    expect(bridge.open).toHaveBeenCalledWith("https://example.com/context");
  });

  it("offers retry after image decoding fails", async () => {
    await render({ ...data, attachments: [data.attachments[0]] });
    await act(async () => tree!.root.findByType(Image).props.onError());
    const button = tree!.root.findByType(Pressable);
    expect(button.props.accessibilityLabel).toBe("重新加载图片 1");
    await act(async () => button.props.onPress());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(tree!.root.findAllByType(Image)).toHaveLength(1);
    expect(bridge.read).toHaveBeenCalledTimes(2);
  });

  it("registers a renderer without adding realtime user transformers or composer observers", () => {
    const remove = vi.fn();
    const client = {
      addTimelineRenderer: vi.fn(() => remove),
      addTimelineTransformer: vi.fn(),
      addComposerPill: vi.fn(),
    };
    const dispose = contributeHistoryAttachments(client as unknown as PluginClientContext);
    expect(client.addTimelineRenderer).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "trae-history-attachments" }),
    );
    expect(client.addTimelineTransformer).not.toHaveBeenCalled();
    expect(client.addComposerPill).not.toHaveBeenCalled();
    dispose();
    expect(remove).toHaveBeenCalledOnce();
  });
});

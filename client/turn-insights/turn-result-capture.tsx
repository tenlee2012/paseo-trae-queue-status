import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Image, Modal, Pressable, Text, View, useWindowDimensions } from "react-native";
import { getTurnResult } from "../../shared/turn-result.js";
import type { TurnUsageData } from "../../shared/turn-usage.js";
import {
  captureWebResult,
  copyWebResult,
  downloadWebResult,
  measureWebResultWidth,
  releaseWebResult,
  webTooltipProps,
  type WebResultImage,
} from "../web.js";

const screenshotHorizontalPadding = 24;

type CaptureProps = Pick<PluginTimelineItemProps<TurnUsageData>, "theme" | "layout" | "agentId"> & {
  data: TurnUsageData;
};
interface ResultText {
  text: string;
  turnId: string;
}
interface Preview {
  id: number;
  width: number;
  phase: "loading" | "rendering" | "ready" | "error";
  result?: ResultText;
  image?: WebResultImage;
  error?: string;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function TurnResultCapture(props: CaptureProps) {
  if (props.layout.platform !== "web") return null;
  // A recycled timeline row must not retain another turn's preview or async work.
  return (
    <WebTurnResultCapture
      key={JSON.stringify([props.agentId, props.data.source, props.data.outcome])}
      {...props}
    />
  );
}

function WebTurnResultCapture({ data, theme, layout, agentId }: CaptureProps) {
  const readResult = useRpc(getTurnResult);
  const anchor = useRef<View>(null);
  const captureNode = useRef<View>(null);
  const operation = useRef<AbortController | null>(null);
  const image = useRef<WebResultImage | null>(null);
  const sequence = useRef(0);
  const captureStarted = useRef<number | null>(null);
  const mounted = useRef(true);
  const copyPending = useRef(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [measured, setMeasured] = useState<number | null>(null);
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const viewport = useWindowDimensions();
  const disabledReason =
    data.outcome !== "completed"
      ? data.outcome === "canceled"
        ? "本轮已停止，完成的回答才可截图。"
        : "本轮执行失败，完成的回答才可截图。"
      : !data.source
        ? "本轮缺少回答来源，无法截图。"
        : undefined;

  function invalidate() {
    operation.current?.abort();
    operation.current = null;
    copyPending.current = false;
    if (image.current) releaseWebResult(image.current);
    image.current = null;
  }

  function current(controller: AbortController) {
    return mounted.current && operation.current === controller && !controller.signal.aborted;
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      invalidate();
    };
  }, []);

  function close() {
    invalidate();
    setPreview(null);
    setMeasured(null);
    setCopying(false);
    setCopied(false);
    setNotice(null);
  }

  function begin(width: number, result?: ResultText) {
    invalidate();
    const controller = new AbortController();
    operation.current = controller;
    const next: Preview = {
      id: ++sequence.current,
      width,
      phase: result ? "rendering" : "loading",
      result,
    };
    setMeasured(null);
    setCopying(false);
    setCopied(false);
    setNotice(null);
    setPreview(next);
    return { controller, next };
  }

  async function fetchResult(width: number) {
    if (!data.source || disabledReason) return;
    const { controller, next } = begin(width);
    try {
      const result = await readResult({ agentId, source: data.source });
      if (!current(controller)) return;
      setPreview({ ...next, phase: "rendering", result });
    } catch (error) {
      if (current(controller))
        setPreview({
          ...next,
          phase: "error",
          error: errorMessage(error, "获取本轮回答失败，请重试。"),
        });
    }
  }

  useEffect(() => {
    if (
      preview?.phase !== "rendering" ||
      measured !== preview.id ||
      !captureNode.current ||
      captureStarted.current === preview.id
    )
      return;
    const controller = operation.current;
    if (!controller || !current(controller)) return;
    captureStarted.current = preview.id;
    void captureWebResult(captureNode.current, theme.colors.surface0, controller.signal).then(
      (result) => {
        if (!current(controller)) {
          releaseWebResult(result);
          return undefined;
        }
        image.current = result;
        setPreview({ ...preview, phase: "ready", image: result });
        return undefined;
      },
      (error: unknown) => {
        if (current(controller))
          setPreview({
            ...preview,
            phase: "error",
            error: errorMessage(error, "图片生成失败，请重试。"),
          });
      },
    );
  }, [preview, measured, theme.colors.surface0]);

  function retry() {
    if (preview?.phase !== "error") return;
    if (preview.result) begin(preview.width, preview.result);
    else void fetchResult(preview.width);
  }

  async function copy() {
    const controller = operation.current;
    if (!controller || !current(controller) || !preview?.image || copyPending.current) return;
    copyPending.current = true;
    setCopying(true);
    setCopied(false);
    setNotice(null);
    try {
      await copyWebResult(preview.image.blob);
      if (current(controller)) setCopied(true);
    } catch (error) {
      if (current(controller)) setNotice(errorMessage(error, "复制图片失败，请重试或下载 PNG。"));
    } finally {
      if (current(controller)) {
        copyPending.current = false;
        setCopying(false);
      }
    }
  }

  function download() {
    if (!preview?.image || !preview.result) return;
    const turnId = preview.result.turnId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
    setNotice(null);
    try {
      downloadWebResult(preview.image.blob, `回答-${turnId}.png`);
    } catch (error) {
      setNotice(errorMessage(error, "下载图片失败，请重试。"));
    }
  }

  const buttonStyle = { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 };
  const buttonText = { color: theme.colors.foreground, fontSize: 14, lineHeight: 20 };
  const padding = layout.compact ? 12 : 16;
  const dialogWidth = preview
    ? Math.min(
        (preview.image?.width ?? preview.width + screenshotHorizontalPadding * 2) + padding * 2 + 2,
        viewport.width * 0.9,
      )
    : 0;
  const imageWidth = preview?.image
    ? Math.min(preview.image.width, dialogWidth - padding * 2 - 2)
    : 0;
  return (
    <>
      <View
        {...webTooltipProps(disabledReason ?? "预览、复制或下载本轮回答截图")}
        style={{ flexShrink: 0 }}
        testID="turn-result-capture-tooltip"
      >
        <Pressable
          ref={anchor}
          accessibilityRole="button"
          accessibilityLabel="截图本轮回答"
          accessibilityHint={disabledReason ?? "生成本轮完整回答的 PNG 图片。"}
          accessibilityState={{ disabled: !!disabledReason }}
          disabled={!!disabledReason}
          onPress={() => {
            if (preview || disabledReason) return;
            void fetchResult(
              measureWebResultWidth(anchor.current, Math.max(240, viewport.width - 64)),
            );
          }}
          style={{ ...buttonStyle, opacity: disabledReason ? 0.5 : 1 }}
        >
          <View accessible={false} importantForAccessibility="no-hide-descendants">
            <Icon name="Camera" size={14} color={theme.colors.foregroundMuted} />
          </View>
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}
          >
            截图
          </Text>
        </Pressable>
      </View>
      {preview ? (
        <Modal transparent visible animationType="fade" onRequestClose={close}>
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
            <Pressable
              accessible={false}
              focusable={false}
              onPress={close}
              style={{
                position: "absolute",
                inset: 0,
                backgroundColor: "rgba(0, 0, 0, 0.45)",
              }}
            />
            <View
              testID="turn-result-preview-dialog"
              accessibilityLabel="本轮回答截图"
              accessibilityViewIsModal
              style={{
                width: dialogWidth,
                maxHeight: viewport.height * 0.85,
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 12,
                overflow: "hidden",
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  padding,
                  borderBottomWidth: 1,
                  borderColor: theme.colors.border,
                  gap: 12,
                  flexShrink: 0,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    color: theme.colors.foreground,
                    fontSize: 18,
                    fontWeight: "600",
                    flex: 1,
                  }}
                >
                  本轮回答截图
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="关闭截图预览"
                  onPress={close}
                  style={{ padding: 4 }}
                >
                  <Icon name="X" size={20} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
              <View style={{ padding, gap: 12, flexShrink: 1, minHeight: 0 }}>
                {preview.phase !== "ready" ? (
                  <Text
                    accessibilityLiveRegion="polite"
                    style={{ color: theme.colors.foregroundMuted, fontSize: 14, lineHeight: 20 }}
                  >
                    {preview.phase === "loading"
                      ? "正在获取本轮回答…"
                      : preview.phase === "rendering"
                        ? "正在生成图片…"
                        : preview.error}
                  </Text>
                ) : null}
                {preview.result ? (
                  <ScrollView style={{ flexGrow: 0, flexShrink: 1, minHeight: 0 }}>
                    {preview.image ? (
                      <Image
                        accessibilityLabel="本轮完整回答截图"
                        source={{ uri: preview.image.uri }}
                        resizeMode="contain"
                        style={{
                          width: imageWidth,
                          height: (preview.image.height * imageWidth) / preview.image.width,
                          flexShrink: 0,
                        }}
                      />
                    ) : (
                      <ScrollView horizontal style={{ flexGrow: 0 }}>
                        <View
                          key={preview.id}
                          ref={captureNode}
                          collapsable={false}
                          testID="turn-result-capture-content"
                          onLayout={(event) => {
                            if (
                              preview.phase === "rendering" &&
                              preview.id === sequence.current &&
                              operation.current &&
                              current(operation.current) &&
                              event.nativeEvent.layout.width > 0 &&
                              event.nativeEvent.layout.height > 0
                            )
                              setMeasured(preview.id);
                          }}
                          style={{
                            width: preview.width + screenshotHorizontalPadding * 2,
                            paddingHorizontal: screenshotHorizontalPadding,
                            flexShrink: 0,
                            backgroundColor: theme.colors.surface0,
                          }}
                        >
                          <Markdown>{preview.result.text}</Markdown>
                        </View>
                      </ScrollView>
                    )}
                  </ScrollView>
                ) : null}
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16, flexShrink: 0 }}>
                  {preview.image ? (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="复制图片"
                        accessibilityState={{ disabled: copying }}
                        disabled={copying}
                        onPress={() => void copy()}
                        style={buttonStyle}
                      >
                        <Icon name="Copy" size={16} color={theme.colors.foreground} />
                        <Text style={buttonText}>
                          {copying ? "正在复制…" : copied ? "✅已复制" : "复制图片"}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="下载 PNG"
                        onPress={download}
                        style={buttonStyle}
                      >
                        <Icon name="Download" size={16} color={theme.colors.foreground} />
                        <Text style={buttonText}>下载 PNG</Text>
                      </Pressable>
                    </>
                  ) : null}
                  {preview.phase === "error" ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="重试截图"
                      onPress={retry}
                      style={buttonStyle}
                    >
                      <Icon name="RotateCcw" size={16} color={theme.colors.foreground} />
                      <Text style={buttonText}>重试</Text>
                    </Pressable>
                  ) : null}
                </View>
                {notice ? (
                  <Text
                    accessibilityLiveRegion="polite"
                    style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}
                  >
                    {notice}
                  </Text>
                ) : null}
              </View>
            </View>
          </View>
        </Modal>
      ) : null}
    </>
  );
}

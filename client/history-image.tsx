import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  Image,
  Modal,
  Pressable,
  Text,
  View,
  useWindowDimensions,
  type ImageLoadEvent,
} from "react-native";
import {
  fitImageToBounds,
  hasImageDimensions,
  type ImageDimensions,
} from "./history-image-layout.js";
import { getHistoryImage, historyAttachmentKind } from "../shared/history-attachments.js";

export function HistoryImage({
  agentId,
  hostId,
  messageId,
  index,
  ordinal,
  theme,
  compact,
  availableWidth,
}: {
  agentId: string;
  hostId: string;
  messageId: string;
  index: number;
  ordinal: number;
  theme: PluginTimelineItemProps["theme"];
  compact: boolean;
  availableWidth: number;
}) {
  const readImage = useRpc(getHistoryImage);
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [naturalSize, setNaturalSize] = useState<ImageDimensions | null>(null);
  const viewport = useWindowDimensions();
  const handleLoad = ({ nativeEvent }: ImageLoadEvent) => {
    const size = nativeEvent?.source;
    if (hasImageDimensions(size))
      setNaturalSize((previous) =>
        previous?.width === size.width && previous.height === size.height
          ? previous
          : { width: size.width, height: size.height },
      );
  };
  const query = useQuery({
    queryKey: [historyAttachmentKind, "image-dimensions", hostId, agentId, messageId, index],
    queryFn: () => readImage({ agentId, messageId, index }),
    staleTime: Infinity,
    gcTime: 30_000,
    retry: 2,
  });
  const suppliedSize =
    query.data?.width !== undefined && query.data.height !== undefined
      ? { width: query.data.width, height: query.data.height }
      : null;
  const imageSize = hasImageDimensions(suppliedSize) ? suppliedSize : naturalSize;
  const preview = fitImageToBounds(
    imageSize,
    Math.min(availableWidth, compact ? 320 : 560),
    compact ? 360 : 420,
  );
  const enlarged = fitImageToBounds(imageSize, viewport.width - 40, viewport.height - 112);
  const unavailable = failed || query.isError;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={unavailable ? `重新加载图片 ${ordinal + 1}` : `查看图片 ${ordinal + 1}`}
        disabled={!unavailable && !query.data}
        onPress={() => {
          if (unavailable) {
            setFailed(false);
            setNaturalSize(null);
            void query.refetch();
          } else setExpanded(true);
        }}
        style={{
          width: preview.width,
          height: preview.height,
          maxWidth: "100%",
          backgroundColor: theme.colors.surface1,
          borderRadius: 8,
          overflow: "hidden",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {query.data && !unavailable ? (
          <Image
            source={{ uri: query.data.uri }}
            resizeMode="contain"
            accessibilityLabel={`图片 ${ordinal + 1}`}
            onError={() => setFailed(true)}
            onLoad={handleLoad}
            style={{ width: "100%", height: "100%" }}
          />
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted }}>
            {unavailable ? "图片不可用，点击重试" : "图片加载中…"}
          </Text>
        )}
      </Pressable>
      {expanded && query.data ? (
        <Modal visible transparent animationType="fade" onRequestClose={() => setExpanded(false)}>
          <View
            style={{
              flex: 1,
              backgroundColor: theme.colors.surface0,
              alignItems: "center",
              justifyContent: "center",
              gap: 16,
              padding: 20,
            }}
          >
            <Image
              source={{ uri: query.data.uri }}
              resizeMode="contain"
              accessibilityLabel={`图片 ${ordinal + 1} 大图`}
              onLoad={handleLoad}
              style={{ width: enlarged.width, height: enlarged.height }}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭图片"
              onPress={() => setExpanded(false)}
              style={{ padding: 12 }}
            >
              <Text style={{ color: theme.colors.foreground }}>关闭</Text>
            </Pressable>
          </View>
        </Modal>
      ) : null}
    </>
  );
}

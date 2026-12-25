import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import {
  Linking,
  Modal,
  Pressable,
  ScrollView,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import {
  historyAttachmentKind,
  historyAttachmentsSchema,
  type HistoryAttachment,
  type HistoryAttachmentsData,
} from "../shared/history-attachments.js";
import { HistoryImage } from "./history-image.js";

export function contributeHistoryAttachments(client: PluginClientContext): () => void {
  return client.addTimelineRenderer({
    kind: historyAttachmentKind,
    version: 1,
    schema: historyAttachmentsSchema,
    Component: HistoryAttachmentsRow,
  });
}

export function HistoryAttachmentsRow({
  item,
  theme,
  layout,
  agentId,
  host,
}: PluginTimelineItemProps<HistoryAttachmentsData>) {
  const viewport = useWindowDimensions();
  const [width, setWidth] = useState(viewport.width - 48);
  return (
    <View
      onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      style={{ width: "100%", alignItems: "flex-end", gap: 8 }}
    >
      {item.data.attachments.map((attachment, ordinal) =>
        attachment.type === "image" ? (
          <HistoryImage
            key={attachment.index}
            agentId={agentId}
            hostId={host.id}
            messageId={item.data.messageId}
            index={attachment.index}
            ordinal={ordinal}
            theme={theme}
            compact={layout.compact}
            availableWidth={width}
          />
        ) : (
          <AttachmentCard key={attachment.index} attachment={attachment} theme={theme} />
        ),
      )}
    </View>
  );
}

function AttachmentCard({
  attachment,
  theme,
}: {
  attachment: Exclude<HistoryAttachment, { type: "image" }>;
  theme: PluginTimelineItemProps["theme"];
}) {
  const [expanded, setExpanded] = useState(false);
  const file = attachment.type === "uploaded_file";
  const title = file ? attachment.fileName : attachment.title;
  const subtitle = file
    ? `${attachment.mimeType} · ${attachment.size.toLocaleString()} 字节`
    : "查看附件内容";
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`查看附件 ${title}`}
        onPress={() => setExpanded(true)}
        style={{
          maxWidth: "100%",
          padding: 12,
          borderRadius: 8,
          gap: 4,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <Text style={{ color: theme.colors.foreground }}>{title}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{subtitle}</Text>
      </Pressable>
      {expanded ? (
        <Modal visible transparent animationType="fade" onRequestClose={() => setExpanded(false)}>
          <View
            style={{
              flex: 1,
              padding: 24,
              justifyContent: "center",
              backgroundColor: theme.colors.surface0,
              gap: 16,
            }}
          >
            <Text selectable style={{ color: theme.colors.foreground, fontSize: 18 }}>
              {title}
            </Text>
            <ScrollView style={{ maxHeight: "75%" }}>
              <Text selectable style={{ color: theme.colors.foreground, lineHeight: 22 }}>
                {file ? `${subtitle}\n\n文件路径\n${attachment.path}` : attachment.text}
              </Text>
            </ScrollView>
            {!file && attachment.url ? (
              <Pressable
                accessibilityRole="link"
                accessibilityLabel="打开附件来源"
                onPress={() => {
                  void Linking.openURL(attachment.url!);
                }}
                style={{ padding: 12 }}
              >
                <Text style={{ color: theme.colors.foreground }}>打开来源</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭附件"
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

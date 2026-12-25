import type { PluginClientContext } from "@getpaseo/plugin/client";
import { QueueStatusCard } from "./client/queue-status.js";
import { contributeQueueStatusPill } from "./client/queue-status-pill.js";
import { refreshModelLoads } from "./client/model-load-refresh.js";
import { queueStatusKind, queueStatusSchema } from "./shared/queue-status.js";
import { modelStatusIcon } from "./client/icons.js";
import { ModelStatusPanel, ModelStatusScreen } from "./client/model-status-panel.js";
import { ModelStatusSidebarItem } from "./client/model-status-sidebar.js";
import { WorkspaceImportPanel } from "./client/workspace-import-panel.js";
import { contributeTurnInsights } from "./client/turn-insights/index.js";
import { contributeSessionUsage } from "./client/session-usage.js";
import { contributeSubagentMessages } from "./client/subagent-messages.js";
import { PluginSettings } from "./client/plugin-settings.js";
import { contributeHistoryAttachments } from "./client/history-attachments.js";
import { contributeWorkspaceConversationCounts } from "./client/workspace-conversation-counts.js";

export default function contribute(client: PluginClientContext) {
  const settingsScreenId = "settings";
  const openPluginSettings = () => client.openSettings(settingsScreenId);
  client.addSettingsScreen({
    id: settingsScreenId,
    title: "插件设置",
    icon: "Settings",
    Component: PluginSettings,
  });
  client.addScreen({
    id: "model-status",
    title: "TraeX 模型状态",
    Component: (props) => <ModelStatusScreen {...props} openPluginSettings={openPluginSettings} />,
  });
  client.addSidebarHeaderItem({
    id: "model-status",
    title: "TraeX 模型状态",
    Component: ModelStatusSidebarItem,
  });
  client.addWorkspacePanel({
    id: "workspace-import",
    title: "导入 TraeX 会话",
    icon: "Import",
    locations: ["workspace", "explorer"],
    Component: WorkspaceImportPanel,
  });
  client.addCommandCenterItem({
    id: "workspace-import",
    title: "导入 TraeX 会话到当前工作区",
    icon: "Import",
    keywords: ["trae", "import", "session", "导入", "会话", "工作区"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("workspace-import");
    },
  });
  client.addWorkspacePanel({
    id: "model-status",
    title: "TraeX 模型状态",
    icon: modelStatusIcon,
    locations: ["workspace", "explorer"],
    Component: (props) => <ModelStatusPanel {...props} openPluginSettings={openPluginSettings} />,
  });
  client.addCommandCenterItem({
    id: "model-status",
    title: "查看 TraeX 模型负载、额度与用量",
    icon: modelStatusIcon,
    keywords: ["trae", "model", "load", "quota", "tokens", "usage", "负载", "额度", "用量"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("model-status");
    },
  });
  client.addTimelineRenderer({
    kind: queueStatusKind,
    version: 1,
    schema: queueStatusSchema,
    Component: QueueStatusCard,
  });
  const disposeTurnInsights = contributeTurnInsights(client);
  const disposeQueuePill = contributeQueueStatusPill(client);
  const subagentMessages = contributeSubagentMessages(client);
  const disposeHistoryAttachments = contributeHistoryAttachments(client);
  const disposeSessionUsage = contributeSessionUsage(client, subagentMessages.Observer);
  const disposeModelLoads = refreshModelLoads(client.paseo.providers);
  const disposeWorkspaceConversationCounts = contributeWorkspaceConversationCounts(client);
  return () => {
    disposeTurnInsights();
    disposeQueuePill();
    disposeSessionUsage();
    subagentMessages.dispose();
    disposeHistoryAttachments();
    disposeModelLoads();
    disposeWorkspaceConversationCounts();
  };
}

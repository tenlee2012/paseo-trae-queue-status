import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createTraeQueueStatusProvider } from "./server/provider.js";
import { TraeModelLoadRefresh } from "./server/model-load-refresh.js";
import { createTraeCliCommand } from "./server/traecli-command.js";
import { getModelStatus } from "./shared/model-status.js";
import { getModelUsage } from "./shared/model-usage.js";
import { TraeModelUsage } from "./server/model-usage.js";
import { TraeSessionTitles } from "./server/session-titles.js";
import { getSessionUsageDetails } from "./shared/session-usage-details.js";
import { WorkspaceImports } from "./server/workspace-import.js";
import { TraeSessionCatalog } from "./server/session-list.js";
import { importIntoWorkspace, listWorkspaceImports } from "./shared/workspace-import.js";
import { getSessionUsage } from "./shared/session-usage.js";
import { TraeSessionUsage } from "./server/session-usage.js";
import { ModelsDevPricing } from "./server/model-pricing.js";
import { registerTurnInsights } from "./server/turn-insights/index.js";
import {
  checkPluginUpdate,
  getPluginUpdateStatus,
  installPluginUpdate,
  pluginUpdateSettings,
} from "./shared/plugin-update.js";
import { identifyUpdateInstance, PluginAutoUpdater } from "./server/plugin-update.js";
import { TraeSubagentMessages } from "./server/subagent-messages.js";
import { getSubagentMessageSources } from "./shared/subagent-messages.js";
import { QuestionFollowups } from "./server/question-followup.js";
import { createSessionTitleFilter, sessionFilterSettings } from "./shared/session-filter.js";
import { TraeHistoryAttachments } from "./server/history-attachments.js";
import { getHistoryImage } from "./shared/history-attachments.js";
import { registerQueueStatusStream, TraeLiveQueues } from "./server/live-queues.js";

export default function contribute(server: PluginServerContext) {
  const sessionFilters = server.registerSettings(sessionFilterSettings);
  const readSessionFilter = async () => {
    const settings = await sessionFilters.read();
    if (settings.status !== "ready") throw new Error(settings.error);
    return createSessionTitleFilter(settings.values);
  };
  const autoUpdates = new PluginAutoUpdater(server.registerSettings(pluginUpdateSettings));
  server.handle(identifyUpdateInstance, () => ({ instanceId: autoUpdates.instanceId }));
  server.handle(getPluginUpdateStatus, () => autoUpdates.getStatus());
  server.handle(checkPluginUpdate, () => autoUpdates.refresh());
  server.handle(installPluginUpdate, (input) => autoUpdates.install(input));
  const modelLoads = new TraeModelLoadRefresh({
    command: createTraeCliCommand(),
    env: process.env,
  });
  const pricing = new ModelsDevPricing();
  const sessionTitles = new TraeSessionTitles({
    command: createTraeCliCommand(),
    env: process.env,
    fallbackModel: (model) => modelLoads.fallbackModel(model),
  });
  const modelUsage = new TraeModelUsage({
    pricing,
    titles: sessionTitles,
    readSessionFilter,
  });
  const sessionUsage = new TraeSessionUsage({ pricing });
  const liveQueues = new TraeLiveQueues();
  registerQueueStatusStream(server, liveQueues);
  const disposeTurnInsights = registerTurnInsights(server, {
    pricing,
    traeSessionUsage: sessionUsage,
  });
  const workspaceImports = new WorkspaceImports();
  const sessionCatalog = new TraeSessionCatalog(undefined, readSessionFilter);
  const subagentMessages = new TraeSubagentMessages();
  const historyAttachments = new TraeHistoryAttachments();
  server.handle(getHistoryImage, (input, { paseo }) => historyAttachments.getImage(paseo, input));
  const questionFollowups = new QuestionFollowups(server);
  server.handle(getSubagentMessageSources, (input, { paseo }) =>
    subagentMessages.getSources(paseo, input),
  );
  server.handle(getModelStatus, () => modelLoads.getStatus());
  server.handle(getModelUsage, () => modelUsage.getStatus());
  server.handle(getSessionUsageDetails, () => modelUsage.getDetails());
  server.handle(getSessionUsage, (input, { paseo }) => sessionUsage.getStatus(paseo, input));
  server.handle(listWorkspaceImports, (input, { paseo }) => {
    if (input.refresh) sessionCatalog.invalidate();
    return workspaceImports.list(paseo, input);
  });
  server.handle(importIntoWorkspace, (input, { paseo }) => workspaceImports.import(paseo, input));
  server.registerProvider(
    createTraeQueueStatusProvider({}, modelLoads, pricing, sessionCatalog, questionFollowups, {
      liveQueues,
      sessionUsage,
    }),
  );
  return async () => {
    disposeTurnInsights();
    questionFollowups.dispose();
    await autoUpdates.dispose();
    modelLoads.dispose();
    modelUsage.dispose();
    await sessionTitles.dispose();
    sessionUsage.dispose();
    subagentMessages.dispose();
    historyAttachments.dispose();
    pricing.dispose();
    await workspaceImports.dispose();
  };
}

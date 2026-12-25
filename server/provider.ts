import type { AcpTransformer } from "@getpaseo/plugin/server/acp";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderConfigState,
  ProviderContent,
  ProviderEvent,
  ProviderInput,
  ProviderPersistence,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  createTraeAcpSteeringRegistry,
  type TraeAcpLaunchOptions,
  type TraeAcpSteeringRegistry,
} from "./acp-connector.js";
import { TraeModelLoadRefresh } from "./model-load-refresh.js";
import { COLLABORATION_MODE_ID, PLAN_MODE_ID, preferredPlanSettings } from "./plan-mode.js";
import { historyReplayTransformer } from "./history-replay.js";
import { systemPromptTransformer } from "./system-prompt.js";
import { PaseoQuestionTool, QUESTION_SERVER_NAME } from "./question-tool.js";

import { createQueueStatusTransformer, TraeQueueStatus } from "./queue-status.js";
import { queueStatusKind, queueStatusSchema } from "../shared/queue-status.js";
import { createTraeCliCommand } from "./traecli-command.js";
import { createTraeProviderDiagnostics } from "./provider-diagnostics.js";
import { sessionMetricsCapability, usageMetrics } from "./provider-metrics.js";
import type { TraeLiveQueues } from "./live-queues.js";
import type { TraeSessionUsage } from "./session-usage.js";
import { canonicalSessionCwd, workspaceSessionPersistence } from "./session-persistence.js";
import { TraeSubagents } from "./subagents.js";
import { TraeTurnUsage } from "./turn-usage.js";
import { TraeCallCounts } from "./call-counts.js";
import type { ModelPricingSource } from "./model-pricing.js";
import { TraeSessionCatalog } from "./session-list.js";
import type { QuestionFollowupDelivery } from "./question-followup.js";
import { NativeTurnTracker, nativeTurnId } from "./native-turn-tracker.js";
import type { NativeTurn } from "./native-turn-tracker.js";
import { NativeTurnTimeline } from "./native-turn-timeline.js";
import { createToolCallNormalizer, type ToolCallNormalizer } from "./tool-call.js";
import { UserMessageIdentity } from "./user-message-identity.js";
import { TraeHistoryAttachments } from "./history-attachments.js";

const steeringResponseSchema = z.object({ outcome: z.string() }).passthrough();

type AcpPromptPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface ProviderSurfaces {
  liveQueues?: TraeLiveQueues;
  sessionUsage?: TraeSessionUsage;
}

export function createTraeQueueStatusProvider(
  launch: TraeAcpLaunchOptions = {},
  modelLoads?: TraeModelLoadRefresh | null,
  pricing?: ModelPricingSource,
  sessionCatalog = new TraeSessionCatalog(launch.env),
  questionFollowups?: QuestionFollowupDelivery,
  surfaces: ProviderSurfaces = {},
): ProviderRegistration {
  const command = createTraeCliCommand(launch);
  modelLoads =
    modelLoads === undefined
      ? new TraeModelLoadRefresh({
          command,
          env: launch.env ?? process.env,
        })
      : modelLoads;

  return {
    id: "traecli-queue",
    label: "TraeX",
    icon: "shared/trae-icon.svg",
    description: "TRAE CLI ACP with backend queue status and steering",
    ...createTraeProviderDiagnostics(command, launch.env),
    // This plugin has one fixed launch and TRAE's model list is account-wide.
    // Share the catalog so load refreshes reach both global and workspace menus.
    async getCatalogCacheKey() {
      return "traecli-account-models";
    },
    async connect(request) {
      const subagents = new TraeSubagents(
        request.capabilities.includes("session.subsession"),
        launch.env ?? process.env,
      );
      const callCounts = await TraeCallCounts.create(launch.env ?? process.env);
      const nativeTurns = new NativeTurnTracker(callCounts.env);
      const toolCalls = createToolCallNormalizer();
      const steering = createTraeAcpSteeringRegistry(
        { ...launch, env: callCounts.env },
        command,
        modelLoads ? (unavailableModel) => modelLoads.fallbackModel(unavailableModel) : undefined,
        (message) => subagents.capture(message),
        sessionCatalog,
        (event) => nativeTurns.observePrompt(event),
        modelLoads ? (modelId) => modelLoads.contextVariants(modelId) : undefined,
      );
      const base = runAcpProvider({
        id: "traecli-queue",
        label: "TraeX",
        description: "TRAE CLI ACP with backend queue status and steering",
        connector: steering.connector,
        acpOptions: {
          waitForInitialCommands: true,
          initialCommandsTimeoutMs: 10_000,
        },
        transformers: [
          systemPromptTransformer,
          modelConfiguration(steering, modelLoads),
          createQueueStatusTransformer(),
          toolCalls.transformer,
          historyReplayTransformer,
        ],
      });

      try {
        const connection = await base.connect(request);
        const steeringEnabled =
          request.capabilities.includes("prompt.steer") && steering.supportsSteering();
        return wrapConnection(
          connection,
          steering,
          steeringEnabled,
          request.capabilities,
          modelLoads,
          callCounts,
          subagents,
          nativeTurns,
          toolCalls,
          pricing,
          questionFollowups,
          surfaces,
        );
      } catch (error) {
        toolCalls.clear();
        nativeTurns.dispose();
        await steering.dispose();
        await callCounts.dispose();
        throw error;
      }
    },
  };
}

function modelConfiguration(
  steering: TraeAcpSteeringRegistry,
  modelLoads: TraeModelLoadRefresh | null,
): AcpTransformer {
  return {
    async discover(catalog) {
      if (modelLoads) {
        await modelLoads.refresh().catch((error: unknown) => {
          console.warn("TRAE model load discovery refresh failed", error);
        });
      }
      const models = new Map(steering.modelCatalog().map((model) => [model.id, model]));
      if (models.size === 0)
        return {
          ...catalog,
          models: modelPickerModels(catalog.models, modelLoads),
        };
      return {
        ...catalog,
        thinkingOptions: [],
        defaultThinkingOption: undefined,
        models: modelPickerModels(
          catalog.models.map((model) => {
            const native = models.get(model.id);
            if (!native) return model;
            return {
              ...model,
              label: native.label,
              thinkingOptions: native.thinkingOptions,
              defaultThinkingOptionId: native.defaultThinkingOptionId,
            };
          }),
          modelLoads,
        ),
      };
    },
    async configure(change, context) {
      if (change.target === "mode" && change.value === "plan") {
        const current = await context.config.read();
        if (COLLABORATION_MODE_ID in current) {
          await context.config.set(COLLABORATION_MODE_ID, "plan");
          return "handled";
        }
      }
      if (change.target !== "thinking") return "pass";
      const current = await context.config.read();
      const model = steering.modelCatalog().find((candidate) => candidate.id === current.model);
      // Fixed-reasoning models have no adjustable level. Discard a saved
      // level instead of asking the ACP shim to set a nonexistent selector.
      if (model?.thinkingOptions?.length === 0) return "handled";
      return "pass";
    },
  };
}

function wrapConnection(
  connection: ProviderConnection,
  steering: ReturnType<typeof createTraeAcpSteeringRegistry>,
  steeringEnabled: boolean,
  offeredCapabilities: readonly string[],
  modelLoads: TraeModelLoadRefresh | null,
  callCounts: TraeCallCounts,
  subagents: TraeSubagents,
  nativeTurns: NativeTurnTracker,
  toolCalls: ToolCallNormalizer,
  pricing?: ModelPricingSource,
  questionFollowups?: QuestionFollowupDelivery,
  { liveQueues, sessionUsage }: ProviderSurfaces = {},
): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const activeTurns = new Map<string, string>();
  const sdkTurns = new Map<string, { id: string; settled: Promise<void>; finish(): void }>();
  const deferredNativeTurns = new Map<
    string,
    { event: Extract<ProviderEvent, { type: "session.turn" }>; native: NativeTurn }[]
  >();
  const nativeTimeline = new NativeTurnTimeline(nativeTurns);
  const userMessages = new UserMessageIdentity();
  const historyAttachments = new TraeHistoryAttachments(callCounts.env);
  const queueStatus = new TraeQueueStatus();
  const replayItems = new Map<string, Extract<ProviderEvent, { type: "timeline.item" }>[]>();
  let eventLane = Promise.resolve();
  const promptLanes = new Map<string, Promise<void>>();
  const interruptRequests = new Map<string, { resolve(): void; reject(error: Error): void }>();
  let interruptSequence = 0;
  const skippedHistory = new Map<string, string>();
  const launches = new Map<
    string,
    { cwd: string; requestId: string; nativeId?: string; metricsRevision?: symbol }
  >();
  const capabilities = offeredCapabilities.filter(
    (capability) =>
      connection.capabilities.includes(capability) ||
      capability === "session.subsession" ||
      (steeringEnabled && capability === "prompt.steer") ||
      (sessionUsage && capability === sessionMetricsCapability),
  );
  const supportsMetrics = capabilities.includes(sessionMetricsCapability);
  let closed = false;
  const replaying = new Set<string>();
  const configs = new Map<string, ProviderConfigState>();

  function refreshSessionMetrics(sessionId: string) {
    const launch = launches.get(sessionId);
    if (!supportsMetrics || !sessionUsage || !launch?.nativeId) return;
    const revision = Symbol();
    launch.metricsRevision = revision;
    void sessionUsage.read(launch.nativeId, { fresh: true }).then((snapshot) => {
      if (launches.get(sessionId)?.metricsRevision !== revision) return undefined;
      // This event is absent from the baseline 0.13 types. Only send it when negotiated.
      const event = { type: sessionMetricsCapability, sessionId, metrics: usageMetrics(snapshot) };
      for (const listener of listeners) listener(event as unknown as ProviderEvent);
      return undefined;
    });
  }

  const emit = async (incomingEvent: ProviderEvent, projected = false): Promise<void> => {
    if (closed) return;
    if (incomingEvent.type === "request.completed" || incomingEvent.type === "request.failed") {
      const request = interruptRequests.get(incomingEvent.requestId);
      if (request) {
        interruptRequests.delete(incomingEvent.requestId);
        if (incomingEvent.type === "request.failed")
          request.reject(new Error(incomingEvent.error.message));
        else request.resolve();
        return;
      }
    }
    if (
      !projected &&
      incomingEvent.type === "session.turn" &&
      !incomingEvent.turnId.startsWith("trae-native:")
    ) {
      if (incomingEvent.state === "started") {
        let finish!: () => void;
        const settled = new Promise<void>((resolve) => {
          finish = resolve;
        });
        sdkTurns.set(incomingEvent.sessionId, { id: incomingEvent.turnId, settled, finish });
      } else if (sdkTurns.get(incomingEvent.sessionId)?.id === incomingEvent.turnId) {
        sdkTurns.get(incomingEvent.sessionId)!.finish();
        sdkTurns.delete(incomingEvent.sessionId);
      }
    }
    if (!projected) {
      if (incomingEvent.type === "timeline.item" && skippedHistory.has(incomingEvent.sessionId))
        return;
      if (incomingEvent.type === "timeline.item" && incomingEvent.item.type === "tool_call") {
        incomingEvent = {
          ...incomingEvent,
          item: toolCalls.normalize(incomingEvent.sessionId, incomingEvent.item),
        };
      } else if (
        incomingEvent.type === "timeline.item" &&
        incomingEvent.item.type === "assistant_message" &&
        !replayItems.has(incomingEvent.sessionId) &&
        !replaying.has(incomingEvent.sessionId) &&
        !activeTurns.has(incomingEvent.sessionId) &&
        !sdkTurns.has(incomingEvent.sessionId) &&
        nativeTurns.current(incomingEvent.sessionId)?.state !== "started" &&
        !incomingEvent.item.messageId &&
        /^Warning:\s/.test(incomingEvent.item.text.trimStart())
      ) {
        incomingEvent = {
          ...incomingEvent,
          item: {
            type: "notification",
            id: incomingEvent.item.id,
            level: "warning",
            message: incomingEvent.item.text.trim(),
          },
        };
      }
      if (incomingEvent.type === "timeline.item" && replayItems.has(incomingEvent.sessionId)) {
        replayItems.get(incomingEvent.sessionId)!.push(incomingEvent);
        return;
      }
      if (incomingEvent.type === "timeline.item" && incomingEvent.item.type === "user_message") {
        const activeTurnId = activeTurns.get(incomingEvent.sessionId);
        const activeNativeId = activeTurnId
          ? nativeTimeline.nativeForTurn(incomingEvent.sessionId, activeTurnId)?.id
          : undefined;
        const nativeTurn = nativeTurns.turnForItem(incomingEvent.sessionId, incomingEvent.item);
        const normalized = userMessages.normalize(
          incomingEvent.sessionId,
          incomingEvent.item,
          nativeTurn?.id ?? (incomingEvent.item.clientMessageId ? activeNativeId : undefined),
          sdkTurns.get(incomingEvent.sessionId)?.id,
        );
        if (normalized !== incomingEvent.item) {
          incomingEvent = { ...incomingEvent, item: normalized };
        }
      }
      for (const event of nativeTimeline.accept(incomingEvent)) {
        // oxlint-disable-next-line no-await-in-loop -- Preserve native turn and item order.
        await emit(event, true);
      }
      const sdkTurn =
        "sessionId" in incomingEvent ? sdkTurns.get(incomingEvent.sessionId) : undefined;
      if (sdkTurn && "sessionId" in incomingEvent) {
        const boundNative = nativeTimeline.nativeForTurn(incomingEvent.sessionId, sdkTurn.id);
        if (boundNative)
          userMessages.associateTurn(incomingEvent.sessionId, sdkTurn.id, boundNative.id);
      }
      if (incomingEvent.type === "session.opened") {
        const nativeId = readNativeSessionId(incomingEvent.persistence);
        if (nativeId) userMessages.bindSession(incomingEvent.sessionId, nativeId);
        const history = replayItems.get(incomingEvent.sessionId);
        replayItems.delete(incomingEvent.sessionId);
        if (history?.length) {
          const normalizedHistory = history.map((entry) => {
            const timestamp =
              entry.timestamp ?? nativeTurns.timestampForItem(entry.sessionId, entry.item);
            const item =
              entry.item.type === "user_message"
                ? userMessages.normalize(
                    entry.sessionId,
                    entry.item,
                    nativeTurns.turnForItem(entry.sessionId, entry.item)?.id,
                  )
                : entry.item;
            return item === entry.item && timestamp === entry.timestamp
              ? entry
              : Object.assign({}, entry, { item, timestamp });
          });
          const restoredHistory = nativeId
            ? await historyAttachments.restoreHistory(nativeId, normalizedHistory)
            : normalizedHistory;
          for (const event of nativeTimeline.replayHistory(
            incomingEvent.sessionId,
            restoredHistory,
          )) {
            // oxlint-disable-next-line no-await-in-loop -- Historical turns retain their source order.
            await emit(event, true);
          }
        }
      }
      return;
    }
    if (
      incomingEvent.type === "session.closed" ||
      incomingEvent.type === "session.runtime_failed"
    ) {
      replaying.delete(incomingEvent.sessionId);
      skippedHistory.delete(incomingEvent.sessionId);
      liveQueues?.release(incomingEvent.sessionId);
      const launch = launches.get(incomingEvent.sessionId);
      if (launch) launch.metricsRevision = undefined;
      toolCalls.release(incomingEvent.sessionId);
      userMessages.unbindSession(incomingEvent.sessionId);
      nativeTurns.release(incomingEvent.sessionId);
      sdkTurns.get(incomingEvent.sessionId)?.finish();
      sdkTurns.delete(incomingEvent.sessionId);
      deferredNativeTurns.delete(incomingEvent.sessionId);
      replayItems.delete(incomingEvent.sessionId);
      if (incomingEvent.type === "session.runtime_failed") {
        turnUsage.release(incomingEvent.sessionId);
        nativeTimeline.release(incomingEvent.sessionId);
      }
    }
    const native =
      "sessionId" in incomingEvent ? nativeTurns.current(incomingEvent.sessionId) : undefined;
    const otherNativeTurn =
      native?.state === "started" &&
      (native.source === "scheduled" || native.source === "notification") &&
      incomingEvent.type === "session.turn" &&
      incomingEvent.turnId !== nativeTurnId(native.id);
    if (incomingEvent.type === "session.closed") subagents.release(incomingEvent.sessionId);
    if (
      incomingEvent.type === "session.turn" &&
      incomingEvent.state !== "started" &&
      !replaying.has(incomingEvent.sessionId) &&
      !otherNativeTurn
    )
      subagents.finish(incomingEvent.sessionId, incomingEvent.state);
    if (
      incomingEvent.type === "session.turn" &&
      incomingEvent.state !== "started" &&
      !replaying.has(incomingEvent.sessionId) &&
      activeTurns.get(incomingEvent.sessionId) === incomingEvent.turnId
    ) {
      if (incomingEvent.state === "canceled") questionTool.cancel(incomingEvent.sessionId);
      else questionTool.detachSession(incomingEvent.sessionId);
    }
    if (incomingEvent.type === "session.ready" && replaying.delete(incomingEvent.sessionId)) {
      const ready = incomingEvent;
      void subagents.restore(ready.sessionId).then(() => {
        if (launches.has(ready.sessionId)) emit(ready);
        return undefined;
      });
      return;
    }
    if (incomingEvent.type === "timeline.item" && skippedHistory.has(incomingEvent.sessionId))
      return;
    if (incomingEvent.type === "session.ready" || incomingEvent.type === "session.closed")
      skippedHistory.delete(incomingEvent.sessionId);
    if (incomingEvent.type === "request.failed") {
      for (const [sessionId, requestId] of skippedHistory) {
        if (requestId === incomingEvent.requestId) skippedHistory.delete(sessionId);
      }
      for (const [sessionId, launch] of launches) {
        if (launch.requestId !== incomingEvent.requestId) continue;
        launches.delete(sessionId);
        replaying.delete(sessionId);
        replayItems.delete(sessionId);
        nativeTimeline.release(sessionId);
        nativeTurns.release(sessionId);
        toolCalls.release(sessionId);
        userMessages.unbindSession(sessionId);
        turnUsage.release(sessionId);
        if (launch.nativeId) subagents.discard(launch.nativeId);
        questionTool.release(sessionId);
      }
    }
    if (incomingEvent.type === "session.opened" && capabilities.includes("session.subsession"))
      incomingEvent = {
        ...incomingEvent,
        capabilities: [...incomingEvent.capabilities, "session.subsession"],
      };
    if (incomingEvent.type === "session.opened" && supportsMetrics)
      incomingEvent = {
        ...incomingEvent,
        capabilities: [...new Set([...incomingEvent.capabilities, sessionMetricsCapability])],
      };
    let event = exposeSessionSteering(deduplicateModeSettings(incomingEvent), steeringEnabled);
    if (event.type === "session.opened" || event.type === "session.persistence") {
      const nativeId = readNativeSessionId(event.persistence);
      if (nativeId) {
        userMessages.bindSession(event.sessionId, nativeId);
        turnUsage.bind(event.sessionId, nativeId);
      }
      if (nativeId && (event.type !== "session.opened" || !event.parentSessionId))
        nativeTurns.bind(event.sessionId, nativeId);
      const launch = launches.get(event.sessionId);
      if (launch && event.persistence) {
        if (nativeId) launch.nativeId = nativeId;
        event = {
          ...event,
          persistence: workspaceSessionPersistence(event.persistence, launch.cwd),
        };
      }
    }
    if (event.type === "session.config") {
      configs.set(event.sessionId, event.config);
      event = {
        ...event,
        config: {
          ...event.config,
          models: modelPickerModels(event.config.models, modelLoads),
          settings: event.config.settings.map((setting) =>
            setting.id === PLAN_MODE_ID
              ? Object.assign({}, setting, { icon: "list-todo", tooltip: "Toggle plan mode" })
              : setting,
          ),
        },
      };
    } else if (event.type === "session.closed") {
      launches.delete(event.sessionId);
      configs.delete(event.sessionId);
      questionTool.release(event.sessionId);
    }
    observeEvent(event, steering, activeTurns);
    const queueUpdates = queueStatus.accept(event);
    for (const update of queueUpdates) {
      if (
        liveQueues &&
        update.type === "timeline.item" &&
        update.item.type === "plugin" &&
        update.item.kind === queueStatusKind
      ) {
        const nativeId = launches.get(update.sessionId)?.nativeId;
        if (nativeId)
          liveQueues.update(nativeId, update.sessionId, queueStatusSchema.parse(update.item.data));
      }
    }
    if (
      event.type === "session.turn" &&
      event.state !== "started" &&
      native?.state === "started" &&
      (native.source === "scheduled" || native.source === "notification")
    )
      activeTurns.set(event.sessionId, nativeTurnId(native.id));
    turnUsage.observe(
      event,
      event.type === "session.turn"
        ? nativeTimeline.nativeForTurn(event.sessionId, event.turnId)
        : undefined,
    );
    if (
      event.type === "session.turn" &&
      event.state !== "started" &&
      nativeTimeline.nativeForTurn(event.sessionId, event.turnId)?.finalMessageId
    ) {
      const usage = await turnUsage.waitUntilSettled(event.sessionId, event.turnId);
      if (closed || !launches.has(event.sessionId)) return;
      if (supportsMetrics && event.state === "completed") {
        const metrics = usageMetrics(usage);
        if (metrics.length) {
          const enriched = { ...event, metrics };
          queueUpdates[queueUpdates.length - 1] = enriched;
        }
      }
    }
    for (const update of queueUpdates) for (const listener of listeners) listener(update);
    if (
      event.type === "session.ready" ||
      (event.type === "session.turn" && event.state !== "started")
    )
      refreshSessionMetrics(event.sessionId);
    if (
      event.type === "session.turn" &&
      event.state !== "started" &&
      !sdkTurns.has(event.sessionId)
    ) {
      const deferred = deferredNativeTurns.get(event.sessionId) ?? [];
      deferredNativeTurns.delete(event.sessionId);
      for (const { event: nativeEvent, native: nativeTurn } of deferred)
        for (const projectedEvent of nativeTimeline.observeNative(nativeEvent, nativeTurn)) {
          // oxlint-disable-next-line no-await-in-loop -- Finish one projected native turn before the next.
          await emit(projectedEvent, true);
        }
    }
    if (event.type === "session.ready")
      void nativeTurns.ready(event.sessionId).catch((error: unknown) => {
        if (!closed)
          console.warn("TRAE native turn status initialization failed", {
            sessionId: event.sessionId,
            error,
          });
      });
    if (event.type === "session.opened" && !event.parentSessionId) {
      const nativeId = readNativeSessionId(event.persistence);
      if (nativeId) subagents.bind(event.sessionId, nativeId, event.cwd);
    }
  };
  const reportDeliveryError = async (
    sessionId: string | undefined,
    error: unknown,
  ): Promise<void> => {
    if (closed) return;
    console.warn("TRAE native timeline delivery failed", { sessionId, error });
    if (sessionId && launches.has(sessionId))
      await emit(
        { type: "session.runtime_failed", sessionId, error: { message: describeError(error) } },
        true,
      ).catch((failure: unknown) => {
        console.warn("TRAE native timeline failure reporting failed", {
          sessionId,
          error: failure,
        });
      });
  };
  const queueEvent = (sessionId: string | undefined, operation: () => Promise<void>): void => {
    eventLane = eventLane
      .then(operation)
      .catch((error: unknown) => reportDeliveryError(sessionId, error));
  };
  nativeTurns.setEmitter((event) => {
    if (event.type !== "session.turn") return;
    const native = nativeTurns.current(event.sessionId);
    if (!native) return;
    if (sdkTurns.has(event.sessionId)) {
      const deferred = deferredNativeTurns.get(event.sessionId) ?? [];
      deferred.push({ event, native });
      deferredNativeTurns.set(event.sessionId, deferred);
    }
    queueEvent(event.sessionId, async () => {
      if (closed) return;
      for (const projectedEvent of nativeTimeline.observeNative(event, native)) {
        // oxlint-disable-next-line no-await-in-loop -- Keep native content and terminal events ordered.
        await emit(projectedEvent, true);
      }
      return undefined;
    });
  });
  subagents.setEmitter((event) => {
    if (closed) return;
    if (event.type === "timeline.item" && skippedHistory.has(event.sessionId)) return;
    for (const listener of listeners) listener(event);
  });
  const turnUsage = new TraeTurnUsage(
    (event) => {
      // Usage is feedback for the terminal currently held in eventLane; queuing
      // its snapshot behind that terminal would stamp it with the next turn.
      void emit(event).catch((error: unknown) =>
        reportDeliveryError("sessionId" in event ? event.sessionId : undefined, error),
      );
    },
    { env: callCounts.env, callCounts, pricing },
  );
  const questionTool = new PaseoQuestionTool(
    (event) => {
      if (event.type === "session.permission_resolved")
        questionFollowups?.cancel(event.permissionId);
      queueEvent("sessionId" in event ? event.sessionId : undefined, () => emit(event));
    },
    questionFollowups ? (answer) => questionFollowups.submit(answer) : undefined,
  );
  const unsubscribe = connection.onEvent((event) => {
    queueEvent("sessionId" in event ? event.sessionId : undefined, async () => {
      if (closed) return;
      if (
        "sessionId" in event &&
        (event.type === "timeline.item" ||
          event.type === "session.ready" ||
          (event.type === "session.turn" && event.state !== "started"))
      ) {
        await nativeTurns.refresh(event.sessionId).catch((error: unknown) => {
          if (!closed)
            console.warn("TRAE native timeline association failed", {
              sessionId: event.sessionId,
              error,
            });
        });
      }
      if (!closed) await emit(event);
      return undefined;
    });
  });
  const unsubscribeQuestions = steering.onQuestionEvent((event) => {
    queueEvent("sessionId" in event ? event.sessionId : undefined, () => emit(event));
  });
  const unsubscribeLoads = modelLoads?.subscribe(() => {
    for (const [sessionId, config] of configs) emit({ type: "session.config", sessionId, config });
  });

  const requestNativeInterrupt = async (sessionId: string): Promise<void> => {
    const requestId = `trae-native-cancel:${++interruptSequence}`;
    const completed = new Promise<void>((resolve, reject) => {
      interruptRequests.set(requestId, { resolve, reject });
    });
    try {
      await Promise.all([
        completed,
        connection.send({ type: "session.interrupt", sessionId, requestId }),
      ]);
    } catch (error) {
      interruptRequests.delete(requestId);
      throw error;
    }
  };

  const deliverPrompt = async (
    input: Extract<ProviderInput, { type: "session.prompt" }>,
  ): Promise<void> => {
    try {
      await eventLane;
      const native = await nativeTurns.refresh(input.sessionId);
      if (steeringEnabled && input.prompt.delivery === "steer") {
        if (native?.state === "started" && native.source === "scheduled") {
          const activeSdk = sdkTurns.get(input.sessionId);
          if (activeSdk) await activeSdk.settled;
          if (closed || !launches.has(input.sessionId))
            throw new Error("TRAE session closed before input was delivered");
        }
        await sendSteer(input, steering, activeTurns, emit);
        return;
      }
      await interruptActiveNativeTurn(input.sessionId);
      // Question guidance is supplied by MCP initialize instructions and the
      // tool description, never appended to the user's persisted message.
      if (!activeTurns.has(input.sessionId)) await turnUsage.prepare(input.sessionId);
      // Usage preparation reads the rollout asynchronously. A scheduler can
      // start a turn during that read, so refresh again before SDK admission.
      await nativeTurns.refresh(input.sessionId);
      await interruptActiveNativeTurn(input.sessionId);
      if (!launches.has(input.sessionId) || closed)
        throw new Error("TRAE session closed before input was delivered");
      await connection.send(input);
    } catch (error) {
      emitSteerFailure(input, emit, describeError(error));
    }
  };

  const interruptActiveNativeTurn = async (sessionId: string): Promise<void> => {
    const native = nativeTurns.current(sessionId);
    if (
      native?.state === "started" &&
      (native.source === "scheduled" ||
        native.source === "notification" ||
        !nativeTurns.hasPendingPrompt(sessionId))
    ) {
      questionTool.cancel(sessionId);
      await requestNativeInterrupt(sessionId);
      await nativeTurns.waitUntilIdle(sessionId);
    }
  };

  return {
    version: connection.version,
    capabilities,
    async send(input) {
      if (input.type === "session.close" && subagents.closeChild(input.sessionId)) {
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      if (input.type === "sessions" && capabilities.includes("session.list")) {
        const requestId = input.requestId;
        void steering.listSessions(input).then(
          (sessions) => emit({ type: "sessions", requestId, sessions }),
          (error: unknown) =>
            emit({
              type: "request.failed",
              requestId,
              error: { message: describeError(error) },
            }),
        );
        return;
      }
      if (input.type === "session.configure" && input.changes.settings) {
        input = {
          ...input,
          changes: { ...input.changes, settings: preferredPlanSettings(input.changes.settings) },
        };
      }
      if (input.type === "session.open") {
        input = {
          ...input,
          config: { ...input.config, settings: preferredPlanSettings(input.config.settings) },
        };
        const sessionId = input.sessionId;
        if (input.persistence) replaying.add(sessionId);
        if (input.persistence && input.history === "replay") replayItems.set(sessionId, []);
        launches.set(sessionId, {
          cwd: await canonicalSessionCwd(input.config.cwd),
          requestId: input.requestId,
          nativeId: readNativeSessionId(input.persistence) ?? undefined,
        });
        if (input.history === "skip" && input.persistence)
          skippedHistory.set(sessionId, input.requestId);
        try {
          const nativeId = readNativeSessionId(input.persistence);
          if (nativeId) {
            userMessages.bindSession(sessionId, nativeId);
            nativeTurns.bind(sessionId, nativeId);
            turnUsage.bind(sessionId, nativeId);
            await nativeTurns.refresh(sessionId);
            if (input.history === "replay")
              turnUsage.preserveHistory(sessionId, nativeTurns.historyStartedAt(sessionId));
          }
          if (capabilities.includes("permission")) {
            if (QUESTION_SERVER_NAME in input.config.mcpServers)
              throw new Error(
                `MCP server name ${QUESTION_SERVER_NAME} is reserved by the Paseo plugin`,
              );
            const server = await questionTool.open(sessionId);
            input = {
              ...input,
              config: {
                ...input.config,
                mcpServers: { ...input.config.mcpServers, [QUESTION_SERVER_NAME]: server },
              },
            };
          }
          await connection.send(input);
        } catch (error) {
          launches.delete(sessionId);
          replaying.delete(sessionId);
          replayItems.delete(sessionId);
          nativeTimeline.release(sessionId);
          nativeTurns.release(sessionId);
          toolCalls.release(sessionId);
          userMessages.unbindSession(sessionId);
          turnUsage.release(sessionId);
          const nativeId = readNativeSessionId(input.persistence);
          if (nativeId) subagents.discard(nativeId);
          skippedHistory.delete(sessionId);
          questionTool.release(sessionId);
          throw error;
        }
        return;
      }
      if (input.type === "session.permission" && input.permissionId.startsWith("paseo-question:")) {
        await questionTool.respond(input.permissionId, input.sessionId, input.response);
        return;
      }
      if (input.type === "session.interrupt") questionTool.cancel(input.sessionId);
      if (input.type === "session.close") {
        questionTool.release(input.sessionId);
        nativeTurns.release(input.sessionId);
      }

      if (input.type === "session.permission" && input.permissionId.startsWith("trae-question:")) {
        const handled = await steering.respondToQuestion(
          input.sessionId,
          input.permissionId,
          input.response,
        );
        if (!handled) throw new Error(`Unknown TRAE question: ${input.permissionId}`);
        return;
      }

      if (input.type === "session.prompt") {
        const admission = (promptLanes.get(input.sessionId) ?? Promise.resolve()).then(() =>
          deliverPrompt(input),
        );
        const settled = admission.catch(() => undefined);
        promptLanes.set(input.sessionId, settled);
        void settled.finally(() => {
          if (promptLanes.get(input.sessionId) === settled) promptLanes.delete(input.sessionId);
        });
        return admission;
      }
      await connection.send(input);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      nativeTurns.dispose();
      for (const request of interruptRequests.values())
        request.reject(new Error("TRAE provider closed"));
      interruptRequests.clear();
      promptLanes.clear();
      for (const turn of sdkTurns.values()) turn.finish();
      sdkTurns.clear();
      deferredNativeTurns.clear();
      replayItems.clear();
      nativeTimeline.clear();
      toolCalls.clear();
      userMessages.clear();
      historyAttachments.dispose();
      queueStatus.clear();
      turnUsage.dispose();
      subagents.clear();
      replaying.clear();
      unsubscribe();
      unsubscribeQuestions();
      unsubscribeLoads?.();
      configs.clear();
      for (const sessionId of launches.keys()) liveQueues?.release(sessionId);
      launches.clear();
      skippedHistory.clear();
      listeners.clear();
      try {
        await Promise.all([questionTool.close(), steering.dispose()]);
      } finally {
        try {
          await connection.close();
        } finally {
          await callCounts.dispose();
        }
      }
    },
  };
}

function modelPickerModels(
  models: ProviderConfigState["models"],
  modelLoads: TraeModelLoadRefresh | null,
): ProviderConfigState["models"] {
  const loaded = modelLoads ? modelLoads.apply(models) : models;
  // An absent description makes Paseo display the internal model ID.
  // An explicit empty description keeps TRAE rows to their name and load.
  return loaded.map((model) => Object.assign({}, model, { description: "" }));
}

// The ACP shim renders mode configOptions as settings even when legacy modes
// already supply the permission selector. Keep the legacy control as the owner.
function deduplicateModeSettings(event: ProviderEvent): ProviderEvent {
  if (event.type !== "session.config" || event.config.modes.length === 0) return event;
  const modeIds = new Set(event.config.modes.map((mode) => mode.id));
  const settings = event.config.settings.filter((setting) => {
    if (setting.type !== "select" || setting.options.length !== modeIds.size) return true;
    return !setting.options.every(
      (option) => typeof option.value === "string" && modeIds.has(option.value),
    );
  });
  if (settings.length === event.config.settings.length) return event;
  return { ...event, config: { ...event.config, settings } };
}

function exposeSessionSteering(event: ProviderEvent, steeringEnabled: boolean): ProviderEvent {
  if (!steeringEnabled || event.type !== "session.opened") return event;
  if (event.capabilities.includes("prompt.steer")) return event;
  return { ...event, capabilities: [...event.capabilities, "prompt.steer"] };
}

function observeEvent(
  event: ProviderEvent,
  steering: ReturnType<typeof createTraeAcpSteeringRegistry>,
  activeTurns: Map<string, string>,
): void {
  if (event.type === "session.opened" || event.type === "session.persistence") {
    const nativeSessionId = readNativeSessionId(event.persistence);
    if (nativeSessionId) steering.bindSession(event.sessionId, nativeSessionId);
  }
  if (event.type === "session.turn") {
    if (event.state === "started") activeTurns.set(event.sessionId, event.turnId);
    else if (activeTurns.get(event.sessionId) === event.turnId) activeTurns.delete(event.sessionId);
  }
  if (event.type === "session.closed" || event.type === "session.runtime_failed") {
    activeTurns.delete(event.sessionId);
    steering.unbindSession(event.sessionId);
  }
}

async function sendSteer(
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  steering: ReturnType<typeof createTraeAcpSteeringRegistry>,
  activeTurns: Map<string, string>,
  emit: (event: ProviderEvent) => void,
): Promise<void> {
  const turnId = activeTurns.get(input.sessionId);
  if (!turnId) {
    emitSteerFailure(input, emit, "There is no active turn to steer");
    return;
  }
  if (input.prompt.input.type !== "message") {
    emitSteerFailure(input, emit, "Only message prompts can steer a TRAE turn");
    return;
  }

  const prompt = input.prompt.input.content.map(toAcpContent);
  try {
    const response = steeringResponseSchema.parse(await steering.steer(input.sessionId, prompt));
    if (response.outcome !== "injected") {
      emitSteerFailure(input, emit, `TRAE CLI did not inject steer input: ${response.outcome}`);
      return;
    }
  } catch (error) {
    emitSteerFailure(input, emit, describeError(error));
    return;
  }
  if (activeTurns.get(input.sessionId) !== turnId) {
    emitSteerFailure(input, emit, "The active TRAE turn changed before steering was acknowledged");
    return;
  }

  emit({
    type: "timeline.item",
    sessionId: input.sessionId,
    item: {
      type: "user_message",
      id: input.prompt.clientMessageId,
      text: prompt
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
      clientMessageId: input.prompt.clientMessageId,
    },
  });
  emit({
    type: "session.prompt_result",
    sessionId: input.sessionId,
    clientMessageId: input.prompt.clientMessageId,
    result: { type: "steer", turnId },
  });
}

function emitSteerFailure(
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  emit: (event: ProviderEvent) => void,
  message: string,
): void {
  emit({
    type: "session.prompt_result",
    sessionId: input.sessionId,
    clientMessageId: input.prompt.clientMessageId,
    result: { type: "failed", error: { message } },
  });
}

function toAcpContent(content: ProviderContent): AcpPromptPart {
  if (content.type === "text" || content.type === "image") return content;
  return { type: "text", text: JSON.stringify(content) };
}

function readNativeSessionId(persistence: ProviderPersistence | undefined): string | null {
  if (!persistence || typeof persistence.data !== "object" || persistence.data === null)
    return null;
  if (Array.isArray(persistence.data)) return null;
  const sessionId = persistence.data.sessionId;
  return typeof sessionId === "string" ? sessionId : null;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

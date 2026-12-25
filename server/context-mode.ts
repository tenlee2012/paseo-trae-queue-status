import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderModel } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { ModelBackendVariants } from "./model-load-refresh.js";
import { modelStatusLabel } from "./model-status.js";
import { hasNativeContext } from "./native-context.js";

export const CONTEXT_MODE_ID = "trae_context_mode";

const valueSchema = z.looseObject({ value: z.string(), name: z.string() });
const groupSchema = z.looseObject({
  group: z.string(),
  name: z.string(),
  options: z.array(valueSchema),
});
const selectSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  category: z.string().optional(),
  type: z.literal("select"),
  currentValue: z.string(),
  options: z.array(z.union([valueSchema, groupSchema])),
});
const configSchema = z.union([
  selectSchema,
  z.looseObject({ id: z.string(), type: z.literal("boolean"), currentValue: z.boolean() }),
]);
const sessionSchema = z.looseObject({
  configOptions: z.array(configSchema),
  models: z.looseObject({
    currentModelId: z.string(),
    availableModels: z.array(z.looseObject({ modelId: z.string(), name: z.string() })),
  }),
});
const metadataSchema = z.object({
  trae: z.object({ supportsMaxMode: z.boolean() }),
});
const paramsSchema = z.looseObject({ sessionId: z.string() });
const settingSchema = paramsSchema.extend({ configId: z.string(), value: z.unknown() });
const updateSchema = z.looseObject({
  sessionId: z.string(),
  update: z.looseObject({ sessionUpdate: z.string() }),
});

type Select = z.infer<typeof selectSchema>;
type Config = z.infer<typeof configSchema>;
type Value = z.infer<typeof valueSchema>;
type RequestId = string | number | null;
type ContextMode = "standard" | "max";

interface ModelSelection {
  nativeId: string;
  wireId: string;
  model: string;
  context: ContextMode;
  thinking: string | null;
  bareBackendVariant?: boolean;
}

export interface ModelCatalogSnapshot {
  readonly modelOption: Select;
  readonly thinkingOption: Select | null;
  readonly modelAliases: ReadonlyMap<string, string>;
  readonly selections: readonly ModelSelection[];
}

interface SessionState {
  options: Config[];
  modelOption: Select;
  thinkingOption: Select | null;
  modelAliases: ReadonlyMap<string, string>;
  selections: ModelSelection[];
  selected: ModelSelection;
  changing: boolean;
  syncedCatalog?: ModelCatalogSnapshot;
}

interface NativeSessionState {
  modelOptionId: string | null;
  modelAliases: Map<string, string>;
  reverseAliases: Map<string, string>;
  syncedCatalog?: ModelCatalogSnapshot;
}

interface PendingRequest {
  method: string;
  params: unknown;
  change?: { state: SessionState; selected: ModelSelection };
}

type Outgoing = { message: AcpStreamMessage } | { response: AcpStreamMessage };

// TRAE's configOptions omit context mode. Its legacy model IDs encode both
// context and effort, so model/effort changes must use the same legacy setter.
export class TraeContextModeBridge {
  private readonly sessions = new Map<string, SessionState>();
  private readonly nativeSessions = new Map<string, NativeSessionState>();
  private readonly pending = new Map<RequestId, PendingRequest>();
  private catalogState: SessionState | null = null;
  private latestSnapshot: ModelCatalogSnapshot | undefined;
  constructor(
    private initializing = false,
    private readonly modelVariants?: (modelId: string) => ModelBackendVariants | undefined,
    private readonly sharedCatalog?: () => ModelCatalogSnapshot | undefined,
  ) {}

  markSessionBound(): void {
    this.initializing = false;
  }

  catalogSnapshot(): ModelCatalogSnapshot | undefined {
    return this.latestSnapshot;
  }

  modelCatalog(): readonly ProviderModel[] {
    const state = this.sessions.values().next().value ?? this.catalogState;
    if (!state) return [];
    const labels = state.thinkingOption ? values(state.thinkingOption) : [];
    return values(state.modelOption).map((model) => {
      const candidates = state.selections.filter(
        (candidate) => candidate.model === model.value && candidate.context === "standard",
      );
      const levels =
        state.modelOption.currentValue === model.value && state.thinkingOption?.options.length === 0
          ? []
          : [
              ...new Set(
                candidates.flatMap((candidate) =>
                  candidate.thinking === null ? [] : [candidate.thinking],
                ),
              ),
            ];
      const thinkingOptions = levels.map((id) => ({
        id,
        label:
          labels.find((option) => option.value === id)?.name ??
          id.charAt(0).toUpperCase() + id.slice(1),
      }));
      const current = state.thinkingOption?.currentValue;
      const defaultThinkingOptionId = levels.find((id) => id === current) ?? levels[0];
      return {
        id: model.value,
        label: modelStatusLabel(model.name, model._meta),
        thinkingOptions,
        defaultThinkingOptionId,
      };
    });
  }

  outgoing(message: AcpStreamMessage): Outgoing {
    if (!("method" in message) || !("id" in message)) return { message };
    const request: PendingRequest = { method: message.method, params: message.params };
    if (message.method === "session/set_config_option") {
      const parsed = settingSchema.safeParse(message.params);
      if (parsed.success) {
        const state = this.sessions.get(parsed.data.sessionId);
        if (state && !state.changing) this.syncCatalog(state);
        if (state && isSelectionSetting(state, parsed.data.configId)) {
          if (state.changing)
            return { response: rpcError(message.id, "Model configuration is already changing") };
          const selected = selectChange(
            state,
            parsed.data.configId,
            parsed.data.value,
            this.initializing,
          );
          if (!selected)
            return {
              response: rpcError(
                message.id,
                "This model, context mode, or thinking level is unavailable",
              ),
            };
          state.changing = true;
          request.change = { state, selected };
          this.pending.set(message.id, request);
          return {
            message: {
              ...message,
              method: "session/set_model",
              params: {
                sessionId: parsed.data.sessionId,
                modelId: resolveWireId(selected, this.modelVariants),
              },
            },
          };
        }
        if (parsed.data.configId === CONTEXT_MODE_ID) {
          return {
            response: rpcError(message.id, "TRAE CLI did not expose context mode for this session"),
          };
        }
        const nativeSession = this.nativeSessions.get(parsed.data.sessionId);
        if (
          nativeSession &&
          parsed.data.configId === nativeSession.modelOptionId &&
          typeof parsed.data.value === "string"
        ) {
          this.syncNativeAliases(nativeSession);
          const nativeValue = nativeSession.reverseAliases.get(parsed.data.value);
          this.pending.set(message.id, request);
          if (nativeValue !== undefined) {
            return {
              message: {
                ...message,
                params: { ...parsed.data, value: nativeValue },
              },
            };
          }
          return { message };
        }
      }
    }
    this.pending.set(message.id, request);
    return { message };
  }

  incoming(message: AcpStreamMessage): AcpStreamMessage[] {
    if ("method" in message) return this.notification(message);
    const request = this.pending.get(message.id);
    if (!request) return [message];
    this.pending.delete(message.id);
    if (request.change) {
      const { state, selected } = request.change;
      state.changing = false;
      if ("error" in message) return [message];
      state.selected = selected;
      const result = z.record(z.string(), z.unknown()).parse(message.result);
      return [{ ...message, result: { ...result, configOptions: decorate(state) } }];
    }
    if ("error" in message) return [message];
    const params = paramsSchema.safeParse(request.params);
    if (request.method === "session/close" && params.success) {
      this.sessions.delete(params.data.sessionId);
      this.nativeSessions.delete(params.data.sessionId);
      return [message];
    }
    const snapshot = z.object({ configOptions: z.array(configSchema) }).safeParse(message.result);
    const existing = params.success ? this.sessions.get(params.data.sessionId) : undefined;
    if (existing && snapshot.success) {
      this.syncCatalog(existing);
      updateOptions(
        existing,
        normalizeModelOptions(snapshot.data.configOptions, existing.modelAliases),
      );
      if (existing.syncedCatalog) preserveCatalogModels(existing, existing.syncedCatalog);
      const result = z.record(z.string(), z.unknown()).parse(message.result);
      return [{ ...message, result: { ...result, configOptions: decorate(existing) } }];
    }
    const nativeExisting = params.success
      ? this.nativeSessions.get(params.data.sessionId)
      : undefined;
    if (nativeExisting && snapshot.success) {
      this.syncNativeAliases(nativeExisting);
      const model = findSelect(snapshot.data.configOptions, "model");
      if (model) nativeExisting.modelOptionId = model.id;
      const result = z.record(z.string(), z.unknown()).parse(message.result);
      return [
        {
          ...message,
          result: {
            ...result,
            configOptions: decorateModelOptions(
              normalizeModelOptions(snapshot.data.configOptions, nativeExisting.modelAliases),
            ),
          },
        },
      ];
    }
    const native = sessionSchema.safeParse(message.result);
    const aliases = native.success ? modelAliases(native.data) : new Map<string, string>();
    const snapshotWithStableIds =
      native.success && aliases.size
        ? {
            ...native.data,
            configOptions: normalizeModelOptions(native.data.configOptions, aliases),
          }
        : message.result;
    const result = sessionSchema.safeParse(snapshotWithStableIds);
    const sessionId = z.object({ sessionId: z.string() }).safeParse(message.result);
    const id = sessionId.success
      ? sessionId.data.sessionId
      : params.success
        ? params.data.sessionId
        : null;
    if (!result.success) {
      if (snapshot.success) {
        if (id && hasNativeContext(snapshot.data.configOptions)) {
          const modelOption = findSelect(snapshot.data.configOptions, "model");
          this.sessions.delete(id);
          this.nativeSessions.set(id, {
            modelOptionId: modelOption?.id ?? null,
            modelAliases: new Map(),
            reverseAliases: new Map(),
          });
        }
        const raw = z.record(z.string(), z.unknown()).parse(message.result);
        return [
          {
            ...message,
            result: { ...raw, configOptions: decorateModelOptions(snapshot.data.configOptions) },
          },
        ];
      }
      return [message];
    }
    if (!id) return [message];
    this.catalogState = createState(result.data, aliases, this.modelVariants, true);
    const catalogSnapshot = this.catalogState ? toCatalogSnapshot(this.catalogState) : undefined;
    if (catalogSnapshot) this.latestSnapshot = catalogSnapshot;
    const state = createState(result.data, aliases, this.modelVariants);
    if (!state) {
      if (hasNativeContext(result.data.configOptions)) {
        const modelOption = findSelect(result.data.configOptions, "model");
        this.sessions.delete(id);
        this.nativeSessions.set(id, {
          modelOptionId: modelOption?.id ?? null,
          modelAliases: new Map(aliases),
          reverseAliases: new Map([...aliases].map(([alias, target]) => [target, alias])),
          syncedCatalog: catalogSnapshot,
        });
      }
      return [
        {
          ...message,
          result: {
            ...result.data,
            configOptions: decorateModelOptions(result.data.configOptions),
          },
        },
      ];
    }
    state.syncedCatalog = catalogSnapshot;
    this.nativeSessions.delete(id);
    this.sessions.set(id, state);
    return [{ ...message, result: { ...result.data, configOptions: decorate(state) } }];
  }

  private syncCatalog(state: SessionState): void {
    const catalog = this.sharedCatalog?.();
    if (!catalog || catalog === state.syncedCatalog) return;
    mergeCatalog(state, catalog);
  }

  private syncNativeAliases(nativeState: NativeSessionState): void {
    const catalog = this.sharedCatalog?.();
    if (!catalog || catalog === nativeState.syncedCatalog) return;
    for (const [alias, id] of catalog.modelAliases) {
      nativeState.modelAliases.set(alias, id);
      nativeState.reverseAliases.set(id, alias);
    }
    nativeState.syncedCatalog = catalog;
  }

  private notification(message: Extract<AcpStreamMessage, { method: string }>): AcpStreamMessage[] {
    if (message.method !== "session/update") return [message];
    const parsed = updateSchema.safeParse(message.params);
    if (!parsed.success) return [message];
    const state = this.sessions.get(parsed.data.sessionId);
    const update = parsed.data.update;
    if (update.sessionUpdate !== "config_option_update") return [message];
    if (!state) {
      const nativeSession = this.nativeSessions.get(parsed.data.sessionId);
      if (!nativeSession) return [message];
      const options = z.object({ configOptions: z.array(configSchema) }).safeParse(update);
      if (!options.success) return [message];
      this.syncNativeAliases(nativeSession);
      const model = findSelect(options.data.configOptions, "model");
      if (model) nativeSession.modelOptionId = model.id;
      return [
        {
          ...message,
          params: {
            ...parsed.data,
            update: {
              ...update,
              configOptions: decorateModelOptions(
                normalizeModelOptions(options.data.configOptions, nativeSession.modelAliases),
              ),
            },
          },
        },
      ];
    }
    // Do not publish a partial snapshot while the legacy setter is in flight.
    if (state.changing) return [];
    const options = z.object({ configOptions: z.array(configSchema) }).safeParse(update);
    if (!options.success) return [message];
    this.syncCatalog(state);
    updateOptions(state, normalizeModelOptions(options.data.configOptions, state.modelAliases));
    if (state.syncedCatalog) preserveCatalogModels(state, state.syncedCatalog);
    const model = findSelect(state.options, "model");
    const thinking = findSelect(state.options, "thought_level");
    const selected = state.selections.find(
      (candidate) =>
        candidate.model === model?.currentValue &&
        candidate.context === state.selected.context &&
        candidate.thinking === (thinking?.currentValue ?? null),
    );
    const committed =
      selected ??
      state.selections.find(
        (candidate) =>
          candidate.model === model?.currentValue &&
          candidate.context === "standard" &&
          candidate.thinking === (thinking?.currentValue ?? null),
      );
    if (!committed) {
      // An unrecognized native model cannot safely inherit a synthetic Max value.
      this.sessions.delete(parsed.data.sessionId);
      return [message];
    }
    state.selected = committed;
    return [
      {
        ...message,
        params: { ...parsed.data, update: { ...update, configOptions: decorate(state) } },
      },
    ];
  }
}

function toCatalogSnapshot(state: SessionState): ModelCatalogSnapshot {
  return {
    modelOption: state.modelOption,
    thinkingOption: state.thinkingOption,
    modelAliases: new Map(state.modelAliases),
    selections: state.selections.map((selection) => ({ ...selection })),
  };
}

function mergeCatalog(state: SessionState, catalog: ModelCatalogSnapshot): void {
  const aliases = new Map(state.modelAliases);
  for (const [alias, id] of catalog.modelAliases) aliases.set(alias, id);
  state.modelAliases = aliases;

  const current = state.selected;
  const selections = catalog.selections.map((selection) => ({ ...selection }));
  const hasCurrentModel = selections.some((candidate) => candidate.model === current.model);
  if (!hasCurrentModel) {
    // Keep the active session's current model selectable if it was retired from
    // the account-wide catalog so thinking/context switches keep working.
    for (const candidate of state.selections) {
      if (candidate.model === current.model) selections.push({ ...candidate });
    }
  } else if (
    !selections.some(
      (candidate) =>
        candidate.model === current.model &&
        candidate.context === current.context &&
        candidate.thinking === current.thinking,
    )
  ) {
    selections.push({ ...current });
  }
  state.selections = selections;
  state.selected =
    selections.find(
      (candidate) =>
        candidate.model === current.model &&
        candidate.context === current.context &&
        candidate.thinking === current.thinking,
    ) ?? current;

  const nextModelOption = mergeCatalogModelOption(
    state.modelOption,
    catalog.modelOption,
    current.model,
  );
  state.modelOption = nextModelOption;
  state.options = state.options.map((option) =>
    option.type === "select" && option.category === "model" ? nextModelOption : option,
  );

  if (catalog.thinkingOption) {
    if (!state.thinkingOption) {
      state.thinkingOption = {
        ...catalog.thinkingOption,
        options: [...catalog.thinkingOption.options],
      };
    } else {
      const existingValues = new Set(values(state.thinkingOption).map((entry) => entry.value));
      const added = values(catalog.thinkingOption).filter(
        (entry) => !existingValues.has(entry.value),
      );
      if (added.length > 0) {
        state.thinkingOption = {
          ...state.thinkingOption,
          options: [...state.thinkingOption.options, ...added],
        };
      }
    }
  }

  state.syncedCatalog = catalog;
}

function mergeCatalogModelOption(current: Select, catalog: Select, selectedModel: string): Select {
  const options = [...catalog.options];
  if (!values(catalog).some((entry) => entry.value === selectedModel)) {
    const retained = values(current).find((entry) => entry.value === selectedModel);
    if (retained) options.push(retained);
  }
  return {
    ...current,
    currentValue: selectedModel,
    options,
  };
}

function preserveCatalogModels(state: SessionState, catalog: ModelCatalogSnapshot): void {
  const existing = new Set(values(state.modelOption).map((entry) => entry.value));
  const missing = values(catalog.modelOption).filter((entry) => !existing.has(entry.value));
  if (missing.length === 0) return;
  const nextModelOption: Select = {
    ...state.modelOption,
    options: [...state.modelOption.options, ...missing],
  };
  state.modelOption = nextModelOption;
  state.options = state.options.map((option) =>
    option.type === "select" && option.category === "model" ? nextModelOption : option,
  );
}

function updateOptions(state: SessionState, options: Config[]): void {
  const restored = [...options];
  const model = findSelect(restored, "model");
  if (!restored.some((option) => option.category === "model"))
    restored.push({ ...state.modelOption, currentValue: state.selected.model });
  if (
    (!model || model.currentValue === state.selected.model) &&
    !restored.some((option) => option.category === "thought_level") &&
    state.selected.thinking !== null &&
    state.thinkingOption
  )
    restored.push({ ...state.thinkingOption, currentValue: state.selected.thinking });
  state.options = restored;
  const thinking = findSelect(restored, "thought_level");
  if (model) state.modelOption = model;
  if (thinking) state.thinkingOption = thinking;
}

function createState(
  response: z.infer<typeof sessionSchema>,
  aliases: ReadonlyMap<string, string>,
  modelVariants?: (modelId: string) => ModelBackendVariants | undefined,
  forCatalog = false,
): SessionState | null {
  // A future native model_config control owns context selection without this bridge.
  const nativeContext = hasNativeContext(response.configOptions);
  if (nativeContext && !forCatalog) return null;
  const modelOption = findSelect(response.configOptions, "model");
  if (!modelOption) return null;
  const models = values(modelOption).toSorted(
    (left, right) => right.value.length - left.value.length,
  );
  const selections: ModelSelection[] = [];
  for (const model of models) {
    const native = response.models.availableModels.filter((entry) => {
      const owner = models.find(
        (candidate) =>
          entry.modelId === candidate.value || entry.modelId.startsWith(`${candidate.value}/`),
      );
      return owner === model;
    });
    const metadata = metadataSchema.safeParse(model._meta);
    const supportsMax = metadata.success && metadata.data.trae.supportsMaxMode;
    const hasBareModel = native.some((entry) => entry.modelId === model.value);
    const modelSelections: ModelSelection[] = [];
    for (const entry of native) {
      const suffix = entry.modelId
        .slice(model.value.length + 1)
        .split("/")
        .filter(Boolean);
      let context: ContextMode = "standard";
      let thinking: string | null = suffix[0] ?? null;
      if (supportsMax && suffix[0] === "max" && (suffix.length === 2 || hasBareModel)) {
        context = "max";
        thinking = suffix[1] ?? null;
      } else if (suffix.length > 1) continue;
      modelSelections.push({
        nativeId: entry.modelId,
        wireId: entry.modelId,
        model: model.value,
        context,
        thinking,
      });
    }
    if (
      supportsMax &&
      hasBareModel &&
      modelSelections.length === 1 &&
      modelSelections[0].context === "standard" &&
      modelSelections[0].thinking === null
    ) {
      // TRAE CLI omits a legacy max variant from availableModels for fixed-reasoning
      // models that still support Max context.
      // Switching via the backend variant keys (<id>__dev / <id>__max) activates
      // and resets the extended context window directly.
      modelSelections[0].bareBackendVariant = true;
      modelSelections.push({
        nativeId: `${model.value}__max`,
        wireId: `${model.value}__max`,
        model: model.value,
        context: "max",
        thinking: null,
        bareBackendVariant: true,
      });
    }
    selections.push(...modelSelections);
  }
  if (selections.length === 0) return null;
  const selected = selections.find((selection) =>
    matchesCurrentModel(selection, response.models.currentModelId, modelVariants),
  );
  if (!selected) return null;
  return {
    options: response.configOptions,
    modelOption,
    thinkingOption: findSelect(response.configOptions, "thought_level"),
    modelAliases: aliases,
    selections,
    selected,
    changing: false,
  };
}

function resolveWireId(
  selection: ModelSelection,
  modelVariants?: (modelId: string) => ModelBackendVariants | undefined,
): string {
  if (!selection.bareBackendVariant) return selection.wireId;
  const variants = modelVariants?.(selection.model);
  if (selection.context === "max") return variants?.maxKey ?? `${selection.model}__max`;
  return variants?.standardKey ?? `${selection.model}__dev`;
}

function matchesCurrentModel(
  selection: ModelSelection,
  currentModelId: string,
  modelVariants?: (modelId: string) => ModelBackendVariants | undefined,
): boolean {
  if (selection.nativeId === currentModelId) return true;
  if (!selection.bareBackendVariant) return false;
  return resolveWireId(selection, modelVariants) === currentModelId;
}

function selectChange(
  state: SessionState,
  id: string,
  value: unknown,
  initializing: boolean,
): ModelSelection | undefined {
  if (typeof value !== "string") return undefined;
  const current = state.selected;
  if (id === state.thinkingOption?.id) {
    return state.selections.find(
      (candidate) =>
        candidate.model === current.model &&
        candidate.context === current.context &&
        candidate.thinking === value,
    );
  }
  const model =
    id === state.modelOption.id ? (state.modelAliases.get(value) ?? value) : current.model;
  let context = current.context;
  if (id === CONTEXT_MODE_ID) {
    if (value !== "standard" && value !== "max") return undefined;
    context = value;
    // A new/restored session can inherit GPT's saved Max setting before the
    // composer receives the selected model's controls. Trust this session's
    // native variants and use Standard only during initial configuration.
    if (
      initializing &&
      context === "max" &&
      !state.selections.some(
        (candidate) => candidate.model === model && candidate.context === "max",
      )
    )
      context = "standard";
  } else if (
    !state.selections.some(
      (candidate) => candidate.model === model && candidate.context === context,
    )
  ) {
    context = "standard";
  }
  const choices = state.selections.filter(
    (candidate) => candidate.model === model && candidate.context === context,
  );
  return choices.find((candidate) => candidate.thinking === current.thinking) ?? choices[0];
}

function decorate(state: SessionState): Config[] {
  const selected = state.selected;
  const choices = state.selections.filter(
    (candidate) => candidate.model === selected.model && candidate.context === selected.context,
  );
  const hasMax = state.selections.some(
    (candidate) => candidate.model === selected.model && candidate.context === "max",
  );
  const options: Config[] = [
    {
      ...state.modelOption,
      currentValue: selected.model,
      options: state.modelOption.options.map((entry) => {
        if ("group" in entry) {
          const group = groupSchema.parse(entry);
          return { ...group, options: group.options.map(modelLoadValue) };
        }
        return modelLoadValue(valueSchema.parse(entry));
      }),
    },
    {
      id: CONTEXT_MODE_ID,
      name: "Context",
      category: "model_config",
      type: "select",
      currentValue: selected.context,
      options: hasMax
        ? [
            { value: "standard", name: "Standard" },
            { value: "max", name: "Max" },
          ]
        : [{ value: "standard", name: "Standard" }],
    },
  ];
  const thoughts = choices.flatMap((candidate) =>
    candidate.thinking === null ? [] : [candidate.thinking],
  );
  if (
    selected.thinking !== null &&
    findSelect(state.options, "thought_level")?.options.length !== 0
  ) {
    const template = state.thinkingOption ?? {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select" as const,
      currentValue: selected.thinking,
      options: [],
    };
    const labels = values(template);
    const thinkingOption: Select = {
      ...template,
      currentValue: selected.thinking,
      options: [...new Set(thoughts)].map(
        (value) =>
          labels.find((option) => option.value === value) ?? {
            value,
            name: value.charAt(0).toUpperCase() + value.slice(1),
          },
      ),
    };
    state.thinkingOption = thinkingOption;
    options.push(thinkingOption);
  }
  options.push(
    ...state.options.filter(
      (option) =>
        option.id !== CONTEXT_MODE_ID &&
        !(
          option.type === "select" &&
          (option.category === "model" || option.category === "thought_level")
        ),
    ),
  );
  return options;
}

function findSelect(options: Config[], category: string): Select | null {
  return (
    options.find(
      (option): option is Select => option.type === "select" && option.category === category,
    ) ?? null
  );
}

function values(option: Select): Value[] {
  return option.options.flatMap((entry) =>
    "group" in entry ? groupSchema.parse(entry).options : [valueSchema.parse(entry)],
  );
}

// TRAE 0.220 uses display names in configOptions and config IDs in legacy variants.
// Match the names carried by the variants and keep Paseo's model IDs stable.
function modelAliases(response: z.infer<typeof sessionSchema>): Map<string, string> {
  const model = findSelect(response.configOptions, "model");
  const aliases = new Map<string, string>();
  if (!model) return aliases;
  const choices = values(model);
  const variants = response.models.availableModels;
  const idsByName = new Map<string, Set<string>>();
  for (const { modelId, name } of variants) {
    // Legacy variant labels append "(level)" or "(level, max)" to the model name.
    const match = /^(.*) \(([^,()]+)(, max)?\)$/.exec(name);
    const suffix = match ? `/${match[3] ? "max/" : ""}${match[2]}` : "";
    const isVariant = suffix !== "" && modelId.endsWith(suffix);
    const displayName = isVariant ? match![1] : name;
    const id = isVariant ? modelId.slice(0, -suffix.length) : modelId;
    const ids = idsByName.get(displayName) ?? new Set<string>();
    ids.add(id);
    idsByName.set(displayName, ids);
  }
  for (const choice of choices) {
    const ids = idsByName.get(choice.name);
    if (ids?.size !== 1 || choices.some((other) => other !== choice && other.name === choice.name))
      continue;
    const id = ids.values().next().value!;
    if (
      choices.some((other) => other.value === id) ||
      variants.some(
        (variant) =>
          variant.modelId === choice.value || variant.modelId.startsWith(choice.value + "/"),
      )
    )
      continue;
    aliases.set(choice.value, id);
  }
  return aliases;
}

function normalizeModelOptions(options: Config[], aliases: ReadonlyMap<string, string>): Config[] {
  if (aliases.size === 0) return options;
  const normalize = (choice: Value): Value => ({
    ...choice,
    value: aliases.get(choice.value) ?? choice.value,
  });
  return options.map((option) => {
    if (option.type !== "select" || option.category !== "model") return option;
    return {
      ...option,
      currentValue: aliases.get(option.currentValue) ?? option.currentValue,
      options: option.options.map((entry) => {
        if ("group" in entry) {
          const group = groupSchema.parse(entry);
          return { ...group, options: group.options.map(normalize) };
        }
        return normalize(valueSchema.parse(entry));
      }),
    };
  });
}

function decorateModelOptions(options: Config[]): Config[] {
  return options.map((option) => {
    if (option.type !== "select" || option.category !== "model") return option;
    return {
      ...option,
      options: option.options.map((entry) => {
        if ("group" in entry) {
          const group = groupSchema.parse(entry);
          return { ...group, options: group.options.map(modelLoadValue) };
        }
        return modelLoadValue(valueSchema.parse(entry));
      }),
    };
  });
}

function modelLoadValue(value: Value): Value {
  return { ...value, name: modelStatusLabel(value.name, value._meta) };
}

function isSelectionSetting(state: SessionState, id: string): boolean {
  return id === CONTEXT_MODE_ID || id === state.modelOption.id || id === state.thinkingOption?.id;
}

function rpcError(id: RequestId, message: string): AcpStreamMessage {
  return { jsonrpc: "2.0", id, error: { code: -32602, message } };
}

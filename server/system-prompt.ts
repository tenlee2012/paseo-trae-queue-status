import type { AcpStreamMessage, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderPersistence } from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

// Private metadata carrier used by Paseo SDK >=0.18's transformer.sessionOpen
// hook to forward systemPrompt into the ACP connector without overwriting
// SDK 0.17's _meta._paseo object during shallow metadata merging.
export const TRAE_SYSTEM_PROMPT_META_KEY = "_traeSystemPrompt";

export interface SessionOpenContext {
  persistence?: ProviderPersistence;
  systemPrompt?: string;
  agentMetadata: JsonValue;
}

export interface SessionOpenResult {
  sessionId?: string;
  metadata?: Readonly<Record<string, JsonValue>>;
}

export interface SessionOpenAcpTransformer extends AcpTransformer {
  sessionOpen?(context: SessionOpenContext): SessionOpenResult;
}

export const systemPromptTransformer: SessionOpenAcpTransformer = {
  sessionOpen(context) {
    const prompt = readNonEmptyPrompt(context?.systemPrompt);
    if (prompt === undefined) return {};
    return { metadata: { [TRAE_SYSTEM_PROMPT_META_KEY]: prompt } };
  },
};

// Paseo SDK 0.13-0.17 carries appended instructions in _meta._paseo.systemPrompt,
// while SDK >=0.18 delegates session/new and session/load metadata to
// transformer.sessionOpen. Convert either form into TRAE's top-level append
// object and strip our internal carrier key before writing to TRAE ACP.
export function withTraeSystemPrompt(message: AcpStreamMessage): AcpStreamMessage {
  if (
    !("method" in message) ||
    (message.method !== "session/new" && message.method !== "session/load")
  )
    return message;
  const params = asRecord(message.params);
  if (!params) return message;
  const metadata = asRecord(params._meta);
  const hasCarrier = metadata !== null && Object.hasOwn(metadata, TRAE_SYSTEM_PROMPT_META_KEY);
  const carrierPrompt = hasCarrier
    ? readNonEmptyPrompt(metadata[TRAE_SYSTEM_PROMPT_META_KEY])
    : undefined;
  const paseo = asRecord(metadata?._paseo);
  const legacyPrompt = readNonEmptyPrompt(paseo?.systemPrompt);
  const prompt = carrierPrompt ?? legacyPrompt;
  const shouldInject = params.systemPrompt === undefined && prompt !== undefined;

  if (!hasCarrier && !shouldInject) return message;

  const nextParams: Record<string, unknown> = { ...params };
  if (hasCarrier && metadata) {
    const nextMetadata: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(metadata)) {
      if (key !== TRAE_SYSTEM_PROMPT_META_KEY) nextMetadata[key] = value;
    }
    if (Object.keys(nextMetadata).length > 0) nextParams._meta = nextMetadata;
    else delete nextParams._meta;
  }
  if (shouldInject) {
    nextParams.systemPrompt = { mode: "append", content: [{ type: "text", text: prompt }] };
  }
  return { ...message, params: nextParams };
}

function readNonEmptyPrompt(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

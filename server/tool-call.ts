import type { AcpToolCallSnapshot, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";

type ToolCallItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type JsonValue = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

const MAX_TOOL_NAME_LENGTH = 120;
const MAX_SHELL_ERROR_LENGTH = 4_000;
const STRUCTURED_DETAILS = new Set<ProviderToolCallDetail["type"]>([
  "shell",
  "read",
  "edit",
  "write",
  "search",
  "fetch",
  "worktree_setup",
  "sub_agent",
  "plain_text",
  "plan",
]);

interface NormalizedPresentation {
  name: string;
  detail: ProviderToolCallDetail;
}

export interface ToolCallNormalizer {
  transformer: AcpTransformer;
  normalize(sessionId: string, item: ToolCallItem): ToolCallItem;
  release(sessionId: string): void;
  clear(): void;
}

// @getpaseo/plugin's ACP adapter maps every non-edit tool call to `unknown`
// with `name = title`. TRAE CLI omits `name` and puts full multi-line commands
// in `title`, plus duplicated stdout/aggregated_output/formatted_output blobs
// in `rawOutput`. Normalize both live and replayed calls into Paseo's typed
// tool details so default and third-party renderers display them cleanly.
export function createToolCallNormalizer(): ToolCallNormalizer {
  const snapshots = new Map<string, Map<string, AcpToolCallSnapshot>>();
  return {
    transformer: {
      toolCall(snapshot, context) {
        let session = snapshots.get(context.sessionId);
        if (!session) {
          session = new Map();
          snapshots.set(context.sessionId, session);
        }
        session.set(snapshot.id, snapshot);
        return snapshot;
      },
    },
    normalize(sessionId, item) {
      const snapshot = snapshots.get(sessionId)?.get(item.callId);
      return normalizeToolTimelineItem(item, snapshot);
    },
    release(sessionId) {
      snapshots.delete(sessionId);
    },
    clear() {
      snapshots.clear();
    },
  };
}

export function buildToolTimelineItem(
  snapshot: AcpToolCallSnapshot,
  content?: unknown,
): ToolCallItem {
  const presentation = classifyToolSnapshot(snapshot, content);
  const base = {
    type: "tool_call" as const,
    id: snapshot.id,
    callId: snapshot.id,
    name: presentation.name,
    detail: presentation.detail,
  };
  if (snapshot.status === "failed") {
    return {
      ...base,
      status: "failed",
      error: conciseToolError(presentation.detail, snapshot.output),
    };
  }
  const status = snapshot.status === "completed" ? "completed" : "running";
  return { ...base, status, error: null };
}

export function normalizeToolTimelineItem(
  item: ToolCallItem,
  snapshot?: AcpToolCallSnapshot,
): ToolCallItem {
  if (STRUCTURED_DETAILS.has(item.detail.type)) {
    const cleanName = singleLineName(item.name);
    return cleanName === item.name ? item : { ...item, name: cleanName };
  }
  const effective: AcpToolCallSnapshot = snapshot ?? {
    id: item.callId,
    title: item.name,
    status:
      item.status === "completed"
        ? "completed"
        : item.status === "failed"
          ? "failed"
          : "in_progress",
    input: item.detail.type === "unknown" ? item.detail.input : null,
    output: item.detail.type === "unknown" ? item.detail.output : null,
    locations: [],
  };
  const presentation = classifyToolSnapshot(effective);
  if (item.status === "failed") {
    return {
      ...item,
      name: presentation.name,
      detail: presentation.detail,
      error: conciseToolError(presentation.detail, item.error),
    };
  }
  return {
    ...item,
    name: presentation.name,
    detail: presentation.detail,
  };
}

function classifyToolSnapshot(
  snapshot: AcpToolCallSnapshot,
  content?: unknown,
): NormalizedPresentation {
  const inputRecord = asRecord(snapshot.input);
  const outputRecord = asRecord(snapshot.output);
  const contentText = extractToolContentText(content);
  const fallbackName = singleLineName(snapshot.name ?? snapshot.title);

  // Preserve question tools as-is so Paseo/plugin question renderers match them.
  if (Array.isArray(inputRecord?.questions)) {
    return {
      name: fallbackName,
      detail: { type: "unknown", input: snapshot.input, output: snapshot.output },
    };
  }

  const isEdit =
    snapshot.kind === "edit" ||
    snapshot.kind === "delete" ||
    snapshot.name?.toLowerCase().includes("edit") === true;
  if (isEdit) {
    const filePath =
      nonEmptyString(inputRecord?.filePath) ??
      nonEmptyString(inputRecord?.path) ??
      snapshot.locations[0] ??
      "";
    const oldString =
      typeof inputRecord?.oldString === "string"
        ? inputRecord.oldString
        : typeof inputRecord?.oldText === "string"
          ? inputRecord.oldText
          : undefined;
    const newString =
      snapshot.kind === "delete"
        ? ""
        : typeof inputRecord?.newString === "string"
          ? inputRecord.newString
          : typeof inputRecord?.newText === "string"
            ? inputRecord.newText
            : undefined;
    const unifiedDiff =
      typeof inputRecord?.unifiedDiff === "string" ? inputRecord.unifiedDiff : undefined;
    return {
      name: fallbackName,
      detail: {
        type: "edit",
        filePath,
        ...(oldString !== undefined ? { oldString } : {}),
        ...(newString !== undefined ? { newString } : {}),
        ...(unifiedDiff !== undefined ? { unifiedDiff } : {}),
      },
    };
  }

  const inputType = nonEmptyString(inputRecord?.type)?.toLowerCase();
  if (inputType === "websearch" || inputType === "web_search") {
    const actionRecord = asRecord(inputRecord?.action);
    const query =
      nonEmptyString(inputRecord?.query) ??
      nonEmptyString(actionRecord?.query) ??
      stripPrefix(snapshot.title, /^Searching for:\s*/i) ??
      fallbackName;
    const webResults = extractWebResults(outputRecord);
    const textOutput =
      typeof snapshot.output === "string" && snapshot.output.length > 0
        ? snapshot.output
        : contentText;
    return {
      name: "web_search",
      detail: {
        type: "search",
        toolName: "web_search",
        query,
        ...(webResults ? { webResults } : {}),
        ...(textOutput ? { content: textOutput } : {}),
      },
    };
  }

  const shellOutput = extractShellOutput(snapshot.output, contentText);
  const parsedCmd = singleParsedCommand(inputRecord, outputRecord);
  if (parsedCmd?.type === "read") {
    const filePath = nonEmptyString(parsedCmd.path) ?? snapshot.locations[0];
    if (filePath) {
      return {
        name: "read",
        detail: {
          type: "read",
          filePath,
          ...(shellOutput ? { content: shellOutput } : {}),
        },
      };
    }
  }
  if (parsedCmd?.type === "search") {
    const query =
      nonEmptyString(parsedCmd.query) ?? stripPrefix(snapshot.title, /^Search(?:ing)? for:?\s*/i);
    if (query) {
      const targetPath = nonEmptyString(parsedCmd.path);
      return {
        name: "grep",
        detail: {
          type: "search",
          toolName: "grep",
          query,
          ...(targetPath ? { filePaths: [targetPath] } : {}),
          ...(shellOutput ? { content: shellOutput } : {}),
        },
      };
    }
  }

  if (snapshot.kind === "read") {
    const filePath =
      snapshot.locations[0] ??
      nonEmptyString(inputRecord?.filePath) ??
      nonEmptyString(inputRecord?.path) ??
      nonEmptyString(inputRecord?.file_path) ??
      nonEmptyString(inputRecord?.file);
    if (filePath) {
      const readContent =
        shellOutput ??
        nonEmptyString(outputRecord?.content) ??
        nonEmptyString(outputRecord?.text) ??
        contentText;
      const offset = readNumber(inputRecord, ["offset", "line"]);
      const limit = readNumber(inputRecord, ["limit"]);
      return {
        name: "read",
        detail: {
          type: "read",
          filePath,
          ...(readContent ? { content: readContent } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    }
  }

  if (snapshot.kind === "search") {
    const query =
      nonEmptyString(inputRecord?.query) ??
      nonEmptyString(inputRecord?.pattern) ??
      stripPrefix(snapshot.title, /^Search(?:ing)? for:?\s*/i) ??
      fallbackName;
    const filePaths = snapshot.locations.length > 0 ? [...snapshot.locations] : undefined;
    const searchContent =
      shellOutput ??
      nonEmptyString(outputRecord?.content) ??
      nonEmptyString(outputRecord?.text) ??
      contentText;
    return {
      name: "search",
      detail: {
        type: "search",
        toolName: "search",
        query,
        ...(filePaths ? { filePaths } : {}),
        ...(searchContent ? { content: searchContent } : {}),
      },
    };
  }

  if (snapshot.kind === "fetch") {
    const url = nonEmptyString(inputRecord?.url) ?? fallbackName;
    const prompt = nonEmptyString(inputRecord?.prompt);
    const result =
      (typeof snapshot.output === "string" && snapshot.output.length > 0
        ? snapshot.output
        : undefined) ??
      nonEmptyString(outputRecord?.result) ??
      nonEmptyString(outputRecord?.text) ??
      nonEmptyString(outputRecord?.content) ??
      contentText;
    const code = readNumber(outputRecord, ["status", "code"]);
    return {
      name: "fetch",
      detail: {
        type: "fetch",
        url,
        ...(prompt ? { prompt } : {}),
        ...(result ? { result } : {}),
        ...(code !== undefined ? { code } : {}),
      },
    };
  }

  const command =
    extractShellCommand(inputRecord?.command) ?? extractShellCommand(outputRecord?.command);
  if (snapshot.kind === "execute" || command !== undefined || isTraeShellOutput(outputRecord)) {
    const cwd = nonEmptyString(inputRecord?.cwd) ?? nonEmptyString(outputRecord?.cwd);
    const exitCode = extractExitCode(outputRecord);
    return {
      name: "shell",
      detail: {
        type: "shell",
        command: command ?? snapshot.title,
        ...(cwd ? { cwd } : {}),
        ...(shellOutput !== undefined ? { output: shellOutput } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      },
    };
  }

  return {
    name: fallbackName,
    detail: { type: "unknown", input: snapshot.input, output: snapshot.output },
  };
}

function conciseToolError(detail: ProviderToolCallDetail, rawError: JsonValue): JsonValue {
  if (detail.type === "shell") {
    const record = asRecord(rawError);
    if (record && isTraeShellOutput(record)) {
      const text =
        nonEmptyString(record.stderr) ??
        nonEmptyString(record.aggregated_output) ??
        nonEmptyString(record.formatted_output) ??
        nonEmptyString(record.message);
      const exitCode = extractExitCode(record);
      const message = text
        ? truncateText(text, MAX_SHELL_ERROR_LENGTH)
        : exitCode !== undefined
          ? `Command exited with code ${exitCode}`
          : "Command failed";
      return { message };
    }
  }
  return rawError ?? { message: "Tool failed" };
}

function singleParsedCommand(
  inputRecord: Record<string, unknown> | null,
  outputRecord: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const candidates = Array.isArray(inputRecord?.parsed_cmd)
    ? inputRecord.parsed_cmd
    : Array.isArray(outputRecord?.parsed_cmd)
      ? outputRecord.parsed_cmd
      : null;
  if (!candidates || candidates.length !== 1) return null;
  return asRecord(candidates[0]);
}

function isTraeShellOutput(record: Record<string, unknown> | null): boolean {
  if (!record) return false;
  return (
    ("stdout" in record || "aggregated_output" in record || "exit_code" in record) &&
    ("command" in record || "call_id" in record || "cwd" in record || "exit_code" in record)
  );
}

function extractShellCommand(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : undefined;
  }
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every((part): part is string => typeof part === "string")) return undefined;
  if (
    value.length === 3 &&
    /(?:^|\/)(?:sh|bash|zsh|fish|dash)$/.test(value[0]) &&
    /^-[a-z]*c[a-z]*$/.test(value[1]) &&
    value[2].trim().length > 0
  ) {
    return value[2];
  }
  const joined = value.join(" ");
  return joined.trim().length > 0 ? joined : undefined;
}

function extractShellOutput(rawOutput: unknown, contentText?: string): string | undefined {
  if (typeof rawOutput === "string") {
    return rawOutput.length > 0 ? rawOutput : undefined;
  }
  const record = asRecord(rawOutput);
  if (record) {
    const aggregated = nonEmptyString(record.aggregated_output);
    if (aggregated) return aggregated;
    const stdout =
      typeof record.stdout === "string" && record.stdout.length > 0 ? record.stdout : "";
    const stderr =
      typeof record.stderr === "string" && record.stderr.length > 0 ? record.stderr : "";
    if (stdout && stderr) return `${stdout}\n${stderr}`;
    if (stdout) return stdout;
    if (stderr) return stderr;
    const formatted = nonEmptyString(record.formatted_output);
    if (formatted) return formatted;
    const output = nonEmptyString(record.output) ?? nonEmptyString(record.text);
    if (output) return output;
  }
  return contentText;
}

function extractExitCode(record: Record<string, unknown> | null): number | undefined {
  return readNumber(record, ["exit_code", "exitCode"]);
}

function extractWebResults(
  record: Record<string, unknown> | null,
): Array<{ title: string; url: string }> | undefined {
  if (!Array.isArray(record?.results)) return undefined;
  const results: Array<{ title: string; url: string }> = [];
  for (const entry of record.results) {
    const item = asRecord(entry);
    const title = nonEmptyString(item?.title);
    const url = nonEmptyString(item?.url);
    if (title && url) results.push({ title, url });
  }
  return results.length > 0 ? results : undefined;
}

function extractToolContentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const entry of content) {
    const block = asRecord(entry);
    if (!block) continue;
    const nested = asRecord(block.content);
    const text =
      (block.type === "content" && nested?.type === "text"
        ? nonEmptyString(nested.text)
        : undefined) ?? (block.type === "text" ? nonEmptyString(block.text) : undefined);
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function singleLineName(name: string): string {
  if (!/[\r\n]/.test(name)) return name;
  const firstLine =
    name
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? name.trim();
  return truncateText(firstLine || "Tool call", MAX_TOOL_NAME_LENGTH);
}

function truncateText(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function stripPrefix(value: string, prefix: RegExp): string | undefined {
  if (!prefix.test(value)) return undefined;
  const rest = value.replace(prefix, "").trim();
  return rest.length > 0 ? rest : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function readNumber(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

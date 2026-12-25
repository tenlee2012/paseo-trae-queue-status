import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

function isValidPattern(pattern: string): boolean {
  try {
    return Boolean(new RegExp(pattern));
  } catch {
    return false;
  }
}

const pattern = z.string().default("").refine(isValidPattern, "请输入有效的正则表达式");

export const sessionFilterSettings = defineSettings({
  id: "session-filter",
  scope: "host",
  version: 1,
  schema: z.object({ include: pattern, exclude: pattern }),
});

export type SessionFilterValues = z.output<typeof sessionFilterSettings.schema>;
export type SessionTitleFilter = (title: string | null | undefined) => boolean;
export type ReadSessionTitleFilter = () => Promise<SessionTitleFilter>;

export function createSessionTitleFilter(values: SessionFilterValues): SessionTitleFilter {
  const include = values.include ? new RegExp(values.include) : null;
  const exclude = values.exclude ? new RegExp(values.exclude) : null;
  return (title) => {
    const text = title ?? "";
    return (!include || include.test(text)) && (!exclude || !exclude.test(text));
  };
}

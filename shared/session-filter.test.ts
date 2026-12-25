import { describe, expect, it } from "vitest";
import { createSessionTitleFilter, sessionFilterSettings } from "./session-filter.js";

describe("session title filters", () => {
  it("defaults to empty include and exclude patterns so all sessions remain visible", () => {
    const values = sessionFilterSettings.schema.parse({});
    expect(values).toEqual({ include: "", exclude: "" });
    const matches = createSessionTitleFilter(values);
    expect(matches("开发任务")).toBe(true);
    expect(matches(null)).toBe(true);
    expect(matches(undefined)).toBe(true);
  });

  it("uses an explicitly saved exclusion instead of the default", () => {
    const values = sessionFilterSettings.schema.parse({ exclude: "^临时" });
    const matches = createSessionTitleFilter(values);
    expect(matches("临时检查")).toBe(false);
    expect(matches("通知处理")).toBe(true);
  });

  it("includes matching titles and gives exclusion priority", () => {
    const matches = createSessionTitleFilter({ include: "^任务", exclude: "内部|测试$" });
    expect(matches("任务：实现插件设置")).toBe(true);
    expect(matches("其他任务")).toBe(false);
    expect(matches("任务：内部巡检")).toBe(false);
    expect(matches("任务：测试")).toBe(false);
    expect(matches(null)).toBe(false);
    expect(matches("任务：实现插件设置")).toBe(true);
  });

  it("supports exclusion without an inclusion pattern", () => {
    const matches = createSessionTitleFilter({ include: "", exclude: "^临时" });
    expect(matches("临时检查")).toBe(false);
    expect(matches("开发插件")).toBe(true);
    expect(matches(null)).toBe(true);
  });

  it("uses regular expression case and whitespace literally", () => {
    const matches = createSessionTitleFilter({ include: "^TraeX ", exclude: "" });
    expect(matches("TraeX 会话")).toBe(true);
    expect(matches("traex 会话")).toBe(false);
    expect(matches("TraeX会话")).toBe(false);
  });

  it.each(["include", "exclude"])("rejects an invalid %s pattern before saving", (field) => {
    const result = sessionFilterSettings.schema.safeParse({ [field]: "[" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]).toMatchObject({
        path: [field],
        message: "请输入有效的正则表达式",
      });
    }
  });
});

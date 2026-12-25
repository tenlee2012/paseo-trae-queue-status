import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginSettings } from "./plugin-settings.js";
import { PluginAutoUpdate } from "./plugin-auto-update.js";
import { darkTheme, lightTheme, styleOf } from "./__tests__/themes.js";

const mock = vi.hoisted(() => ({
  filter: {} as Record<string, unknown>,
  auto: {} as Record<string, unknown>,
  saveFilter: vi.fn(),
  saveAuto: vi.fn(),
  reload: vi.fn(),
  status: vi.fn(),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useSettings: (definition: { id: string }) =>
    definition.id === "session-filter" ? mock.filter : mock.auto,
  useRpc: () => mock.status,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsSection: "SettingsSection",
  SettingsCard: "SettingsCard",
  SettingsRow: "SettingsRow",
  SettingsAction: "SettingsAction",
  TextInput: "TextInput",
  Modal: Object.assign(() => null, { Content: () => null }),
  useToast: () => ({ error: vi.fn() }),
}));
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Platform: { OS: "web" },
}));

const props = {
  host: { id: "host-1", label: "Host one" },
  theme: lightTheme,
  layout: { compact: false, platform: "web" },
} as unknown as PluginSurfaceProps;
let tree: ReactTestRenderer;
let cache: QueryClient;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mock.saveFilter.mockReset().mockResolvedValue(true);
  mock.saveAuto.mockReset().mockResolvedValue(true);
  mock.reload.mockReset().mockResolvedValue(undefined);
  mock.filter = {
    status: "ready",
    values: { include: "^开发", exclude: "临时" },
    revision: "filter-1",
    saving: false,
    saveError: null,
    save: mock.saveFilter,
    reload: mock.reload,
  };
  mock.auto = {
    status: "ready",
    values: { enabled: false },
    revision: "auto-1",
    saving: false,
    saveError: null,
    save: mock.saveAuto,
  };
  mock.status.mockReset().mockResolvedValue({ supported: true, phase: "disabled" });
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  tree = undefined as unknown as ReactTestRenderer;
  cache.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(selectedProps = props, showOriginalSwitch = false) {
  await act(async () => {
    const element = (
      <QueryClientProvider client={cache}>
        <PluginSettings {...selectedProps} />
        {showOriginalSwitch ? (
          <PluginAutoUpdate theme={selectedProps.theme} host={selectedProps.host} />
        ) : null}
      </QueryClientProvider>
    );
    if (tree) tree.update(element);
    else tree = create(element);
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}
const input = (field: string) => tree.root.findByProps({ testID: `trae-session-filter-${field}` });
const save = () => tree.root.findByProps({ testID: "trae-session-filter-save" });
const edit = async (field: string, value: string) => {
  await act(async () => input(field).props.onChangeText(value));
};

describe("plugin settings", () => {
  it("loads saved rules and saves both fields before refreshing the host's affected pages", async () => {
    const invalidate = vi.spyOn(cache, "invalidateQueries");
    await render();
    expect(input("include").props.value).toBe("^开发");
    expect(input("exclude").props.value).toBe("临时");
    expect(save().props.disabled).toBe(true);
    await edit("include", "^任务");
    await edit("exclude", "测试|巡检");
    await act(async () => save().props.onPress());
    expect(mock.saveFilter).toHaveBeenCalledWith(
      { include: "^任务", exclude: "测试|巡检" },
      "filter-1",
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["trae-workspace-imports", "host-1"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["trae-session-usage-details", "host-1"] });
    expect(mock.saveAuto).not.toHaveBeenCalled();
  });

  it.each(["include", "exclude"])("rejects an invalid %s without persisting it", async (field) => {
    await render();
    await edit(field, "[");
    expect(save().props.disabled).toBe(true);
    expect(tree.root.findAllByProps({ error: "请输入有效的正则表达式" })).toHaveLength(1);
    await act(async () => save().props.onPress());
    expect(mock.saveFilter).not.toHaveBeenCalled();
    expect(input(field).props.value).toBe("[");
  });

  it("keeps the original revision and draft after a concurrent update rejects saving", async () => {
    const invalidate = vi.spyOn(cache, "invalidateQueries");
    await render();
    await edit("include", "^本地草稿");
    mock.filter = {
      ...mock.filter,
      revision: "filter-2",
      values: { include: "^远端", exclude: "远端排除" },
    };
    await render();
    await edit("exclude", "本地排除");
    mock.saveFilter.mockResolvedValue(false);
    await act(async () => save().props.onPress());
    expect(mock.saveFilter).toHaveBeenCalledWith(
      { include: "^本地草稿", exclude: "本地排除" },
      "filter-1",
    );
    expect(input("include").props.value).toBe("^本地草稿");
    expect(invalidate).not.toHaveBeenCalled();
    mock.filter = { ...mock.filter, saveError: "设置已被其他客户端修改" };
    await render();
    expect(save().props.error).toBe("设置已被其他客户端修改");
    await act(async () =>
      tree.root.findByProps({ testID: "trae-session-filter-reload" }).props.onPress(),
    );
    expect(mock.reload).toHaveBeenCalledOnce();
    expect(input("include").props.value).toBe("^远端");
    expect(input("exclude").props.value).toBe("远端排除");
  });

  it("reflects saved changes when clean and isolates drafts when switching hosts", async () => {
    await render();
    mock.filter = {
      ...mock.filter,
      revision: "filter-2",
      values: { include: "^更新", exclude: "" },
    };
    await render();
    expect(input("include").props.value).toBe("^更新");
    await edit("include", "Host one draft");
    mock.filter = {
      ...mock.filter,
      revision: "other-host",
      values: { include: "^另一个宿主", exclude: "" },
    };
    await render({ ...props, host: { ...props.host, id: "host-2", label: "Host two" } });
    expect(input("include").props.value).toBe("^另一个宿主");
    expect(save().props.disabled).toBe(true);
    await edit("exclude", "其他宿主排除");
    await act(async () => save().props.onPress());
    expect(mock.saveFilter).toHaveBeenCalledWith(
      { include: "^另一个宿主", exclude: "其他宿主排除" },
      "other-host",
    );
  });

  it("shows loading and read errors without presenting defaults as saved rules", async () => {
    mock.filter = { ...mock.filter, status: "loading" };
    await render();
    expect(tree.root.findAllByProps({ testID: "trae-session-filter-include" })).toHaveLength(0);
    expect(tree.root.findAllByProps({ hint: "正在读取已保存规则…" })).toHaveLength(1);
    mock.filter = { ...mock.filter, status: "error", error: "宿主连接已断开" };
    await render();
    expect(tree.root.findAllByProps({ error: "宿主连接已断开" })).toHaveLength(1);
    expect(mock.saveFilter).not.toHaveBeenCalled();
  });

  it("shares the existing auto-update preference between both switch locations", async () => {
    await render(props, true);
    const switches = () => tree.root.findAllByProps({ accessibilityRole: "switch" });
    expect(switches()).toHaveLength(2);
    expect(switches().map((node) => node.props.accessibilityState.checked)).toEqual([false, false]);
    await act(async () => switches()[0].props.onPress());
    expect(mock.saveAuto).toHaveBeenCalledWith({ enabled: true }, "auto-1");
    mock.auto = { ...mock.auto, values: { enabled: true }, revision: "auto-2" };
    await render(props, true);
    expect(switches().map((node) => node.props.accessibilityState.checked)).toEqual([true, true]);
    await act(async () => switches()[1].props.onPress());
    expect(mock.saveAuto).toHaveBeenLastCalledWith({ enabled: false }, "auto-2");
  });

  it.each([false, true])("updates input colors across themes with compact=%s", async (compact) => {
    await render({ ...props, layout: { ...props.layout, compact } });
    await edit("include", "草稿");
    await render({ ...props, theme: darkTheme, layout: { ...props.layout, compact } });
    expect(styleOf(input("include").props.style)).toMatchObject({
      color: darkTheme.colors.foreground,
      backgroundColor: darkTheme.colors.surface0,
      borderColor: darkTheme.colors.border,
    });
    expect(input("include").props.value).toBe("草稿");
    expect(input("include").props.placeholderTextColor).toBe(darkTheme.colors.foregroundMuted);
  });
});

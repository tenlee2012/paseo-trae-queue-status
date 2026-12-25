import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceImportPanel } from "./workspace-import-panel.js";
import { darkTheme, lightTheme, styleOf } from "./__tests__/themes.js";

const mock = vi.hoisted(() => ({ list: vi.fn(), import: vi.fn(), inputMounts: 0 }));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) =>
    contract.name === "sessions.list" ? mock.list : mock.import,
  useWorkspace: () => ({ name: "Workspace B", directory: "/workspace/B" }),
}));
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  return {
    Icon: "Icon",
    ScrollView: "ScrollView",
    // Paseo's Loading is a file-panel overlay. Its presence during search would
    // cover the input and controls even though their React instances survive.
    Loading: () => React.createElement("GlobalLoading", { testID: "global-loading" }),
    TextInput: React.forwardRef((props, ref) => {
      React.useEffect(() => {
        mock.inputMounts++;
      }, []);
      return React.createElement("TextInput", { ...props, ref });
    }),
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const entry = (id: string, title: string) => ({
  providerHandleId: id,
  title,
  preview: title + " first prompt",
  lastActivityAt: "2026-10-30T00:00:00Z",
});
const response = (entries = [entry("alpha", "Alpha task"), entry("beta", "Beta task")]) => ({
  workspaceId: "workspace-B",
  directory: "/workspace/B",
  entries,
  filteredAlreadyImportedCount: 0,
  errors: [],
});
const props = {
  workspaceId: "workspace-B",
  host: { id: "host-1", label: "This host" },
  layout: { compact: false, platform: "web" },
  theme: {
    colors: {
      foreground: "black",
      foregroundMuted: "gray",
      surface0: "white",
      surface1: "white",
      accent: "green",
      border: "gray",
      statusDanger: "red",
    },
  },
} as unknown as PluginWorkspacePanelProps;

let tree: ReactTestRenderer;
let cache: QueryClient;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mock.list.mockReset();
  mock.import.mockReset();
  mock.inputMounts = 0;
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  cache.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => {
    tree = create(
      <QueryClientProvider client={cache}>
        <WorkspaceImportPanel {...props} />
      </QueryClientProvider>,
    );
  });
}
async function settle(action: () => void) {
  await act(async () => {
    action();
    await vi.advanceTimersByTimeAsync(0);
  });
}
const input = () => tree.root.findByProps({ testID: "trae-session-search" });
const refresh = () => tree.root.findByProps({ testID: "trae-session-refresh" });
const scopeButton = (scope: "workspace" | "all") =>
  tree.root.findByProps({ testID: `trae-session-scope-${scope}` });
const more = () => tree.root.findByProps({ children: "显示更多会话" }).parent!;
const rendered = () => JSON.stringify(tree.toJSON());

describe("workspace import panel interactions", () => {
  it("starts with the current workspace scope and explains how to import from other directories", async () => {
    mock.list.mockResolvedValue(response());
    await render();
    await settle(() => {});
    expect(mock.list).toHaveBeenCalledWith({
      workspaceId: "workspace-B",
      scope: "workspace",
      query: "",
      limit: 50,
    });
    expect(scopeButton("workspace").props.accessibilityState.selected).toBe(true);
    expect(scopeButton("all").props.accessibilityState.selected).toBe(false);
    expect(rendered()).toContain("当前仅显示此目录的会话");
    expect(rendered()).toContain("/workspace/B");
  });

  it("isolates scope caches without flashing previous rows and keeps the search input mounted", async () => {
    const all = deferred<ReturnType<typeof response>>();
    const workspaceSearch = deferred<ReturnType<typeof response>>();
    mock.list
      .mockResolvedValueOnce(response([entry("local", "Workspace conversation")]))
      .mockReturnValueOnce(all.promise)
      .mockResolvedValueOnce(response([entry("other-search", "Other directory search result")]))
      .mockReturnValueOnce(workspaceSearch.promise);
    await render();
    await settle(() => {});
    const originalInput = input();
    await settle(() => scopeButton("all").props.onPress());
    expect(rendered()).not.toContain("Workspace conversation");
    expect(mock.list).toHaveBeenLastCalledWith({
      workspaceId: "workspace-B",
      scope: "all",
      query: "",
      limit: 50,
    });
    expect(rendered()).toContain("显示此主机全部目录的会话");
    await settle(() => all.resolve(response([entry("other", "Other directory conversation")])));
    await settle(() => input().props.onChangeText("Other"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await settle(() => {});
    expect(rendered()).toContain("Other directory search result");
    await settle(() => scopeButton("workspace").props.onPress());
    expect(mock.list).toHaveBeenLastCalledWith({
      workspaceId: "workspace-B",
      scope: "workspace",
      query: "Other",
      limit: 50,
    });
    expect(rendered()).not.toContain("Other directory search result");
    expect(rendered()).not.toContain("Workspace conversation");
    expect(rendered()).toContain("正在搜索");
    expect(input()).toBe(originalInput);
    expect(input().props.value).toBe("Other");
    expect(mock.inputMounts).toBe(1);
    await settle(() =>
      workspaceSearch.resolve(response([entry("local-search", "Other local result")])),
    );
    expect(rendered()).toContain("Other local result");
    await settle(() => scopeButton("all").props.onPress());
    expect(rendered()).toContain("Other directory search result");
    expect(rendered()).not.toContain("Other local result");
    expect(mock.list).toHaveBeenCalledTimes(4);
    expect(
      cache.getQueryData([
        "trae-workspace-imports",
        "host-1",
        "workspace-B",
        "workspace",
        "Other",
        50,
      ]),
    ).toEqual(response([entry("local-search", "Other local result")]));
    expect(
      cache.getQueryData(["trae-workspace-imports", "host-1", "workspace-B", "all", "Other", 50]),
    ).toEqual(response([entry("other-search", "Other directory search result")]));
  });

  it("resets the display limit in both directions when switching source scopes", async () => {
    const page = (scope: "workspace" | "all", limit: number) =>
      response(
        Array.from({ length: limit }, (_, i) => entry(`${scope}-${i}`, `${scope} task ${i}`)),
      );
    const workspaceMore = deferred<ReturnType<typeof response>>();
    const allInitial = deferred<ReturnType<typeof response>>();
    const allMore = deferred<ReturnType<typeof response>>();
    mock.list
      .mockResolvedValueOnce(page("workspace", 50))
      .mockReturnValueOnce(workspaceMore.promise)
      .mockReturnValueOnce(allInitial.promise)
      .mockReturnValueOnce(allMore.promise)
      .mockResolvedValueOnce(page("workspace", 50));
    await render();
    await settle(() => {});
    await settle(() => more().props.onPress());
    expect(mock.list).toHaveBeenLastCalledWith({
      workspaceId: "workspace-B",
      scope: "workspace",
      query: "",
      limit: 100,
    });
    await settle(() => workspaceMore.resolve(page("workspace", 100)));
    await settle(() => scopeButton("all").props.onPress());
    expect(mock.list).toHaveBeenLastCalledWith({
      workspaceId: "workspace-B",
      scope: "all",
      query: "",
      limit: 50,
    });
    expect(rendered()).not.toContain("workspace task 99");
    await settle(() => allInitial.resolve(page("all", 50)));
    await settle(() => more().props.onPress());
    expect(mock.list).toHaveBeenLastCalledWith({
      workspaceId: "workspace-B",
      scope: "all",
      query: "",
      limit: 100,
    });
    await settle(() => allMore.resolve(page("all", 100)));
    await settle(() => scopeButton("workspace").props.onPress());
    expect(rendered()).toContain("显示 50 条会话");
    expect(rendered()).not.toContain("workspace task 99");
    expect(scopeButton("workspace").props.accessibilityState.selected).toBe(true);
    expect(mock.list).toHaveBeenCalledTimes(4);
    await settle(() => refresh().props.onPress());
    expect(mock.list).toHaveBeenLastCalledWith({
      workspaceId: "workspace-B",
      scope: "workspace",
      query: "",
      limit: 50,
      refresh: true,
    });
  });

  it.each([
    ["workspace", { ...props, workspaceId: "workspace-C" }],
    ["host", { ...props, host: { ...props.host, id: "host-2", label: "Other host" } }],
  ])(
    "resets scope, search, pagination and success state after switching %s",
    async (_target, nextProps) => {
      mock.list.mockImplementation(({ limit }) =>
        Promise.resolve(
          response(Array.from({ length: limit }, (_, i) => entry(`saved-${i}`, `Saved task ${i}`))),
        ),
      );
      mock.import.mockResolvedValue({
        agentId: "imported-agent",
        workspaceId: "workspace-B",
        cwd: "/workspace/B",
      });
      await render();
      await settle(() => {});
      await settle(() => scopeButton("all").props.onPress());
      await settle(() => input().props.onChangeText("Saved"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      await settle(() => {});
      await settle(() => more().props.onPress());
      expect(mock.list).toHaveBeenLastCalledWith({
        workspaceId: "workspace-B",
        scope: "all",
        query: "Saved",
        limit: 100,
      });
      await settle(() =>
        tree.root
          .findByProps({ accessibilityLabel: "将Saved task 0导入当前工作区" })
          .props.onPress(),
      );
      await settle(() => {});
      expect(rendered()).toContain("已将");
      await act(async () =>
        tree.update(
          <QueryClientProvider client={cache}>
            <WorkspaceImportPanel {...(nextProps as PluginWorkspacePanelProps)} />
          </QueryClientProvider>,
        ),
      );
      await settle(() => {});
      expect(mock.list).toHaveBeenLastCalledWith({
        workspaceId: nextProps.workspaceId,
        scope: "workspace",
        query: "",
        limit: 50,
      });
      expect(input().props.value).toBe("");
      expect(mock.inputMounts).toBe(2);
      expect(scopeButton("workspace").props.accessibilityState.selected).toBe(true);
      expect(scopeButton("all").props.accessibilityState.selected).toBe(false);
      expect(rendered()).not.toContain("已将");
      expect(rendered()).toContain("显示 50 条会话");
    },
  );

  it("updates text, icons, fields, and backgrounds during live theme changes", async () => {
    mock.list.mockResolvedValue(response());
    await render();
    await settle(() => {});
    const originalInput = input();
    await settle(() => input().props.onChangeText("Alpha"));
    for (const theme of [lightTheme, darkTheme, lightTheme]) {
      // oxlint-disable-next-line no-await-in-loop
      await act(async () =>
        tree.update(
          <QueryClientProvider client={cache}>
            <WorkspaceImportPanel {...props} theme={theme} />
          </QueryClientProvider>,
        ),
      );
      expect(input()).toBe(originalInput);
      expect(input().props.value).toBe("Alpha");
      expect(styleOf(input().props.style).color).toBe(theme.colors.foreground);
      expect(input().props.placeholderTextColor).toBe(theme.colors.foregroundMuted);
      expect(tree.root.findByType(ScrollView).props.style.backgroundColor).toBe(
        theme.colors.surface0,
      );
      for (const node of tree.root.findAllByType(Text))
        expect(Object.values(theme.colors)).toContain(styleOf(node.props.style).color);
      for (const node of tree.root.findAllByType(Icon))
        expect(Object.values(theme.colors)).toContain(node.props.color);
    }
  });

  it("keeps the form visible during initial loading without the host's full-page overlay", async () => {
    mock.list.mockReturnValue(new Promise(() => {}));
    await render();
    expect(input().props.value).toBe("");
    expect(refresh().props.disabled).toBe(false);
    expect(rendered()).toContain("正在加载会话");
    expect(tree.root.findAllByProps({ testID: "global-loading" })).toHaveLength(0);
  });

  it("filters immediately, keeps input mounted and retains matching rows while remote search runs", async () => {
    const initial = deferred<ReturnType<typeof response>>();
    const search = deferred<ReturnType<typeof response>>();
    mock.list.mockReturnValueOnce(initial.promise).mockReturnValueOnce(search.promise);
    await render();
    await settle(() => initial.resolve(response()));
    const originalInput = input();
    await settle(() => input().props.onChangeText("Beta"));
    expect(rendered()).toContain("Beta task");
    expect(rendered()).not.toContain("Alpha task");
    expect(mock.list).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(mock.list).toHaveBeenLastCalledWith({
      workspaceId: "workspace-B",
      scope: "workspace",
      query: "Beta",
      limit: 50,
    });
    expect(input()).toBe(originalInput);
    expect(input().props.value).toBe("Beta");
    expect(mock.inputMounts).toBe(1);
    expect(rendered()).toContain("Beta task");
    expect(rendered()).toContain("正在搜索");
    expect(tree.root.findAllByProps({ testID: "global-loading" })).toHaveLength(0);
    expect(refresh().props.disabled).toBe(false);
    await settle(() => refresh().props.onPress());
    expect(refresh().props.disabled).toBe(true);
    expect(mock.list).toHaveBeenCalledTimes(2);
    await settle(() => search.resolve(response([entry("beta-new", "Beta remote match")])));
    expect(rendered()).toContain("Beta remote match");
    expect(refresh().props.disabled).toBe(false);
    expect(input()).toBe(originalInput);
  });

  it("refreshes the list, shows progress and prevents duplicate clicks without hiding existing rows", async () => {
    const initial = deferred<ReturnType<typeof response>>();
    const next = deferred<ReturnType<typeof response>>();
    mock.list.mockReturnValueOnce(initial.promise).mockReturnValueOnce(next.promise);
    await render();
    await settle(() => initial.resolve(response()));
    await settle(() => {
      refresh().props.onPress();
      refresh().props.onPress();
    });
    expect(mock.list).toHaveBeenCalledTimes(2);
    expect(refresh().props.accessibilityState.busy).toBe(true);
    expect(mock.list).toHaveBeenLastCalledWith({
      workspaceId: "workspace-B",
      scope: "workspace",
      query: "",
      limit: 50,
      refresh: true,
    });
    expect(rendered()).toContain("刷新中");
    expect(rendered()).toContain("Alpha task");
    await settle(() => next.resolve(response([entry("fresh", "A fresh conversation")])));
    expect(rendered()).toContain("A fresh conversation");
    expect(rendered()).not.toContain("Alpha task");
    expect(refresh().props.disabled).toBe(false);
    expect(rendered()).toContain("更新于");
  });

  it("keeps the last result after a failed refresh and makes retry available", async () => {
    const initial = deferred<ReturnType<typeof response>>();
    const next = deferred<ReturnType<typeof response>>();
    mock.list.mockReturnValueOnce(initial.promise).mockReturnValueOnce(next.promise);
    await render();
    await settle(() => initial.resolve(response()));
    await settle(() => refresh().props.onPress());
    await settle(() =>
      next.reject(
        new Error(
          "Request failed: 暂时无法读取会话 requestType=plugin.rpc.invoke.request code=handler_error",
        ),
      ),
    );
    expect(rendered()).toContain("Alpha task");
    expect(rendered()).toContain("暂时无法读取会话");
    expect(rendered()).not.toContain("requestType=");
    expect(refresh().props.disabled).toBe(false);
  });
});

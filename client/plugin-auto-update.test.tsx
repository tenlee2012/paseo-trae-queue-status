import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Text } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginAutoUpdate } from "./plugin-auto-update.js";
import { pluginUpdateSettings } from "../shared/plugin-update.js";
import { darkTheme, lightTheme, styleOf } from "./__tests__/themes.js";

const mock = vi.hoisted(() => ({
  readStatus: vi.fn(),
  check: vi.fn(),
  install: vi.fn(),
  save: vi.fn(),
  error: vi.fn(),
  settings: {} as Record<string, unknown>,
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) =>
    contract.name === "plugin-update.install"
      ? mock.install
      : contract.name === "plugin-update.check"
        ? mock.check
        : mock.readStatus,
  useSettings: () => mock.settings,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  useToast: () => ({ error: mock.error }),
  Modal: Object.assign(
    ({ children, open }: { children: ReactNode; open: boolean }) => (open ? children : null),
    { Content: ({ children }: { children: ReactNode }) => children },
  ),
}));
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Platform: { OS: "web" },
}));

let tree: ReactTestRenderer;
let cache: QueryClient;
const host = { id: "fixture-host", label: "Fixture" } as PluginHostProps["host"];
const status = {
  supported: true,
  reason: null,
  phase: "disabled",
  updateAvailable: false,
  currentRevision: "abcdefgh12345678",
  latestRevision: null,
  checkedAt: null,
  error: null,
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mock.readStatus.mockReset().mockResolvedValue(status);
  mock.install.mockReset().mockResolvedValue({ accepted: true });
  mock.check.mockReset().mockResolvedValue(status);
  mock.save.mockReset().mockResolvedValue(true);
  mock.error.mockReset();
  mock.settings = {
    status: "ready",
    revision: "fixture-revision",
    values: { enabled: false },
    saving: false,
    saveError: null,
    save: mock.save,
  };
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  tree = undefined as unknown as ReactTestRenderer;
  cache.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function render(theme = lightTheme, selectedHost = host, compact = false) {
  const element = (
    <QueryClientProvider client={cache}>
      <PluginAutoUpdate theme={theme} host={selectedHost} compact={compact} />
    </QueryClientProvider>
  );
  await act(async () => {
    if (tree) tree.update(element);
    else tree = create(element);
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}
const control = () => tree.root.findByProps({ testID: "trae-plugin-auto-update-switch" });
const available = () => ({
  ...status,
  phase: "available",
  latestRevision: "new-commit",
  updateAvailable: true,
});

describe("automatic update control", () => {
  it("saves an immediate toggle with the displayed host revision", async () => {
    await render();
    expect(control().props.accessibilityLabel).toBe("自动更新插件版本");
    expect(control().props.accessibilityRole).toBe("switch");
    expect(control().props.accessibilityState.checked).toBe(false);
    expect(control().props.disabled).toBe(false);
    await act(async () => control().props.onPress());
    expect(mock.save).toHaveBeenCalledExactlyOnceWith({ enabled: true }, "fixture-revision");
    // The persisted value remains authoritative until the host confirms it.
    expect(control().props.accessibilityState.checked).toBe(false);
  });

  it("shows a fresh installation's default enabled switch and allows turning it off", async () => {
    mock.settings.values = pluginUpdateSettings.schema.parse({});
    mock.readStatus.mockResolvedValue({ ...status, phase: "waiting", checkedAt: 1000 });
    await render(darkTheme);
    expect(control().props.accessibilityState.checked).toBe(true);
    expect(JSON.stringify(tree.toJSON())).toContain("等待 TraeX 任务空闲");
    expect(JSON.stringify(tree.toJSON())).toContain("abcdefgh");
    await render(lightTheme);
    expect(styleOf(control().findByType(Text).props.style).color).toBe(
      lightTheme.colors.foreground,
    );
    await act(async () => control().props.onPress());
    expect(mock.save).toHaveBeenCalledWith({ enabled: false }, "fixture-revision");
  });

  it("keeps a local development directory disabled even with the default enabled preference", async () => {
    mock.settings.values = pluginUpdateSettings.schema.parse({});
    mock.readStatus.mockResolvedValue({
      ...status,
      supported: false,
      reason: "当前为本地目录安装",
    });
    await render();
    expect(control().props.disabled).toBe(true);
    expect(control().props.accessibilityState.checked).toBe(false);
    expect(control().props.accessibilityHint).toContain("本地目录安装");
    await act(async () => control().props.onPress());
    expect(mock.save).not.toHaveBeenCalled();
    mock.settings.values = { enabled: false };
    await render();
    expect(control().props.disabled).toBe(true);
    expect(control().props.accessibilityState.checked).toBe(false);
  });

  it("reports a failed save and keeps the last saved switch value", async () => {
    await render();
    mock.save.mockResolvedValue(false);
    await act(async () => control().props.onPress());
    expect(mock.error).toHaveBeenCalledOnce();
    mock.settings.saveError = "设置已在另一台设备更新，请重试";
    await render();
    expect(control().props.accessibilityHint).toContain("另一台设备");
    expect(control().props.accessibilityState.checked).toBe(false);
  });

  it.each(["loading", "invalid", "error"])(
    "disables the switch while settings are %s",
    async (state) => {
      mock.settings.status = state;
      mock.settings.error = "fixture settings error";
      await render();
      expect(control().props.disabled).toBe(true);
      expect(JSON.stringify(tree.toJSON())).not.toContain("自动更新已关闭");
    },
  );

  it("isolates status across hosts and stops polling when the page closes", async () => {
    await render();
    expect(mock.readStatus).toHaveBeenCalledOnce();
    await render(lightTheme, { ...host, id: "other-fixture-host" });
    expect(mock.readStatus).toHaveBeenCalledTimes(2);
    await act(async () => tree.unmount());
    tree = undefined as unknown as ReactTestRenderer;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mock.readStatus).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "keeps manual checks available for a current Git installation with auto=%s",
    async (enabled) => {
      mock.settings.values = { enabled };
      mock.readStatus.mockResolvedValue({ ...status, phase: "current" });
      mock.check.mockResolvedValue(available());
      await render();
      const check = tree.root.findByProps({ testID: "trae-plugin-check-update" });
      expect(check.props.disabled).toBe(false);
      expect(JSON.stringify(tree.toJSON())).toContain("暂无可安装的更新");
      await act(async () => check.props.onPress());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(mock.check).toHaveBeenCalledExactlyOnceWith({});
      expect(tree.root.findByProps({ testID: "trae-plugin-update-now" }).props.disabled).toBe(
        false,
      );
      expect(mock.install).not.toHaveBeenCalled();
      expect(mock.save).not.toHaveBeenCalled();
      expect(tree.root.findAllByType(Modal)).toHaveLength(0);
    },
  );

  it("shows a red dot and inline update notice even when automatic installation is off", async () => {
    mock.readStatus.mockResolvedValue(available());
    await render();
    expect(control().props.accessibilityState.checked).toBe(false);
    expect(
      tree.root.findByProps({ testID: "trae-plugin-update-dot" }).props.style.backgroundColor,
    ).toBe(lightTheme.colors.statusDanger);
    expect(JSON.stringify(tree.toJSON())).toContain("发现新版本");
    expect(
      tree.root.findByProps({ testID: "trae-plugin-update-now" }).findByType(Text).props.children,
    ).toBe("立即更新插件");
    expect(mock.install).not.toHaveBeenCalled();
  });

  it("opens a warning and performs no update when the user cancels", async () => {
    mock.readStatus.mockResolvedValue(available());
    await render();
    await act(async () =>
      tree.root.findByProps({ testID: "trae-plugin-update-now" }).props.onPress(),
    );
    expect(tree.root.findByType(Modal).props.open).toBe(true);
    expect(JSON.stringify(tree.toJSON())).toContain("正在运行的任务也会被中断");
    expect(mock.install).not.toHaveBeenCalled();
    await act(async () =>
      tree.root.findByProps({ testID: "trae-plugin-update-cancel" }).props.onPress(),
    );
    expect(tree.root.findAllByType(Modal)).toHaveLength(0);
    expect(mock.install).not.toHaveBeenCalled();
  });

  it("only requests the displayed revision after confirmation and shows installation progress", async () => {
    mock.readStatus.mockResolvedValue(available());
    await render(darkTheme);
    await act(async () =>
      tree.root.findByProps({ testID: "trae-plugin-update-now" }).props.onPress(),
    );
    await act(async () =>
      tree.root.findByProps({ testID: "trae-plugin-update-confirm" }).props.onPress(),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.install).toHaveBeenCalledExactlyOnceWith({
      revision: "new-commit",
      confirmed: true,
    });
    expect(tree.root.findAllByType(Modal)).toHaveLength(0);
    expect(JSON.stringify(tree.toJSON())).toContain("正在更新插件");
    expect(tree.root.findAllByProps({ testID: "trae-plugin-update-now" })).toHaveLength(0);
  });

  it("keeps the notice and confirmation available after a rejected update request", async () => {
    mock.readStatus.mockResolvedValue(available());
    mock.install.mockRejectedValue(new Error("可更新版本已变化，请重新确认更新。"));
    await render();
    await act(async () =>
      tree.root.findByProps({ testID: "trae-plugin-update-now" }).props.onPress(),
    );
    await act(async () =>
      tree.root.findByProps({ testID: "trae-plugin-update-confirm" }).props.onPress(),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(tree.root.findByType(Modal).props.open).toBe(true);
    expect(JSON.stringify(tree.toJSON())).toContain("可更新版本已变化");
    expect(tree.root.findAllByProps({ testID: "trae-plugin-update-dot" })).toHaveLength(1);
  });

  it("does not carry a confirmation dialog over to a different host", async () => {
    mock.readStatus.mockResolvedValue(available());
    await render();
    await act(async () =>
      tree.root.findByProps({ testID: "trae-plugin-update-now" }).props.onPress(),
    );
    await render(lightTheme, { ...host, id: "other-host" });
    expect(tree.root.findAllByType(Modal)).toHaveLength(0);
    expect(mock.install).not.toHaveBeenCalled();
  });
});

describe("local manual update controls", () => {
  function localStatus(updateAvailable = false) {
    return {
      ...status,
      supported: false,
      manualSupported: true,
      localDirectory: true,
      phase: updateAvailable ? "available" : "current",
      updateAvailable,
      latestRevision: updateAvailable ? "new-commit" : status.currentRevision,
    };
  }
  it("keeps a usable repository-check action when the local auto switch is disabled", async () => {
    mock.settings.values = pluginUpdateSettings.schema.parse({});
    mock.readStatus.mockResolvedValue(localStatus());
    mock.check.mockResolvedValue(localStatus(true));
    await render();
    expect(control().props.disabled).toBe(true);
    const check = tree.root.findByProps({ testID: "trae-plugin-check-update" });
    expect(check.props.disabled).toBe(false);
    const checkStyle = styleOf(check.props.style({ pressed: false }));
    expect(styleOf(control().props.style({ pressed: false }))).toMatchObject({
      height: checkStyle.minHeight,
      minHeight: checkStyle.minHeight,
      borderRadius: checkStyle.borderRadius,
      paddingHorizontal: checkStyle.paddingHorizontal,
    });
    await act(async () => check.props.onPress());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mock.check).toHaveBeenCalledWith({});
    expect(tree.root.findByProps({ testID: "trae-plugin-update-dot" })).toBeTruthy();
    expect(tree.root.findByProps({ testID: "trae-plugin-update-now" }).props.disabled).toBe(false);
    expect(mock.install).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    "allows confirmed local Git installation with the auto switch disabled in compact=%s",
    async (compact) => {
      mock.readStatus.mockResolvedValue(localStatus(true));
      await render(lightTheme, host, compact);
      expect(control().props.disabled).toBe(true);
      expect(tree.root.findByProps({ testID: "trae-plugin-update-dot" })).toBeTruthy();
      await act(async () =>
        tree.root.findByProps({ testID: "trae-plugin-update-now" }).props.onPress(),
      );
      expect(mock.install).not.toHaveBeenCalled();
      expect(
        tree.root
          .findAllByType(Text)
          .some((text) => text.props.children?.includes?.("Git 仓库快进")),
      ).toBe(true);
      await act(async () =>
        tree.root.findByProps({ testID: "trae-plugin-update-confirm" }).props.onPress(),
      );
      expect(mock.install).toHaveBeenCalledExactlyOnceWith({
        revision: "new-commit",
        confirmed: true,
      });
      expect(mock.save).not.toHaveBeenCalled();
    },
  );
});

describe("compact update toolbar interactions", () => {
  it.each([false, true])(
    "keeps a single version notice readable and confirms after a live theme switch in compact=%s",
    async (compact) => {
      mock.readStatus.mockResolvedValue({
        ...available(),
        supported: false,
        manualSupported: true,
        localDirectory: true,
      });
      await render(lightTheme, host, compact);
      const notice = tree.root
        .findByProps({ testID: "trae-plugin-update-notice" })
        .findByType(Text);
      expect(notice.props.numberOfLines).toBe(1);
      expect(notice.props.accessibilityLabel).toBe("发现新版本 new-comm · 本地安装 · 支持手动更新");
      expect(notice.props.title).toBe(notice.props.accessibilityLabel);
      expect(styleOf(control().props.style({ pressed: false })).minHeight).toBeGreaterThanOrEqual(
        compact ? 44 : 34,
      );
      await act(async () =>
        tree.root.findByProps({ testID: "trae-plugin-update-now" }).props.onPress(),
      );
      await render(darkTheme, host, compact);
      expect(tree.root.findByType(Modal).props.open).toBe(true);
      expect(mock.install).not.toHaveBeenCalled();
      for (const text of tree.root.findAllByType(Text))
        expect(Object.values(darkTheme.colors)).toContain(styleOf(text.props.style).color);
      const confirm = tree.root.findByProps({ testID: "trae-plugin-update-confirm" });
      expect(styleOf(confirm.props.style({ pressed: false })).minHeight).toBeGreaterThanOrEqual(
        compact ? 44 : 34,
      );
      await act(async () => confirm.props.onPress());
      expect(mock.install).toHaveBeenCalledExactlyOnceWith({
        revision: "new-commit",
        confirmed: true,
      });
      expect(mock.save).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "disables repeated checks while pending and shows check errors without clipping in compact=%s",
    async (compact) => {
      let rejectCheck!: (error: Error) => void;
      mock.check.mockReturnValue(
        new Promise((_resolve, reject) => {
          rejectCheck = reject;
        }),
      );
      mock.readStatus.mockResolvedValue({ ...status, phase: "current" });
      await render(darkTheme, host, compact);
      const check = () => tree.root.findByProps({ testID: "trae-plugin-check-update" });
      await act(async () => check().props.onPress());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(check().props.accessibilityState).toEqual({ disabled: true, busy: true });
      expect(check().findByType(Text).props.children).toBe("检查中…");
      await act(async () => check().props.onPress());
      expect(mock.check).toHaveBeenCalledOnce();
      await act(async () => {
        rejectCheck(new Error("仓库检查失败，请稍后重试。"));
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(check().props.disabled).toBe(false);
      const error = tree.root.findByProps({ accessibilityRole: "alert" });
      expect(error.props.children).toBe("仓库检查失败，请稍后重试。");
      expect(error.props.numberOfLines).toBeUndefined();
      expect(control().props.accessibilityHint).toContain("仓库检查失败");
      expect(mock.install).not.toHaveBeenCalled();
    },
  );

  it("keeps a failed installation retry bound to the revision shown in its confirmation", async () => {
    mock.readStatus.mockResolvedValue(available());
    mock.install.mockRejectedValueOnce(new Error("安装失败，请重试。"));
    await render(darkTheme, host, true);
    await act(async () =>
      tree.root.findByProps({ testID: "trae-plugin-update-now" }).props.onPress(),
    );
    await act(async () =>
      tree.root.findByProps({ testID: "trae-plugin-update-confirm" }).props.onPress(),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await render(lightTheme, host, true);
    expect(tree.root.findByType(Modal).props.open).toBe(true);
    expect(JSON.stringify(tree.toJSON())).toContain("安装失败，请重试。");
    await act(async () =>
      tree.root.findByProps({ testID: "trae-plugin-update-confirm" }).props.onPress(),
    );
    expect(mock.install).toHaveBeenCalledTimes(2);
    expect(mock.install.mock.calls).toEqual([
      [{ revision: "new-commit", confirmed: true }],
      [{ revision: "new-commit", confirmed: true }],
    ]);
    expect(mock.save).not.toHaveBeenCalled();
  });

  it("keeps the persisted switch authoritative and blocks toggles while saving in compact mode", async () => {
    mock.settings.saving = true;
    await render(darkTheme, host, true);
    expect(control().props.accessibilityState).toEqual({
      checked: false,
      disabled: true,
      busy: true,
    });
    await act(async () => control().props.onPress());
    expect(mock.save).not.toHaveBeenCalled();
    mock.settings.saving = false;
    mock.settings.values = { enabled: true };
    await render(lightTheme, host, true);
    expect(control().props.accessibilityState.checked).toBe(true);
    await act(async () => control().props.onPress());
    expect(mock.save).toHaveBeenCalledExactlyOnceWith({ enabled: false }, "fixture-revision");
  });

  it("keeps manual check available when the initial check fails before installation support is known", async () => {
    mock.readStatus.mockResolvedValue({
      ...status,
      supported: null,
      manualSupported: null,
      phase: "error",
      error: "本机 Paseo 正在启动，尚未发布监听地址，稍后将自动重试。",
    });
    mock.check.mockResolvedValue({ ...status, phase: "current" });
    await render();
    const check = tree.root.findByProps({ testID: "trae-plugin-check-update" });
    expect(check.props.disabled).toBe(false);
    await act(async () => check.props.onPress());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mock.check).toHaveBeenCalledExactlyOnceWith({});
  });
});

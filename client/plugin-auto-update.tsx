import { useRpc, useSettings, type PluginHostProps } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import {
  checkPluginUpdate,
  getPluginUpdateStatus,
  installPluginUpdate,
  pluginUpdateSettings,
  type PluginUpdateStatus,
} from "../shared/plugin-update.js";
import { webTooltipProps } from "./web.js";
import { modelStatusToolbarMetrics } from "./model-status-toolbar.js";

const phaseLabels = {
  disabled: "自动更新已关闭",
  checking: "正在检查仓库更新…",
  current: "暂无可安装的更新",
  available: "发现新版本，可手动更新",
  waiting: "发现新版本，等待 TraeX 任务空闲后更新",
  updating: "正在安装更新，插件将自动重新加载",
  unsupported: "当前安装方式不支持自动更新",
  error: "更新失败，可重试更新",
};

export function PluginAutoUpdate({
  theme,
  host,
  compact = false,
  children,
}: Pick<PluginHostProps, "theme" | "host"> & { compact?: boolean; children?: ReactNode }) {
  const toast = useToast();
  const cache = useQueryClient();
  const [confirmation, setConfirmation] = useState<{
    revision: string;
    hostId: string;
    hostLabel: string;
  } | null>(null);
  const settings = useSettings(pluginUpdateSettings);
  const readStatus = useRpc(getPluginUpdateStatus);
  const requestInstall = useRpc(installPluginUpdate);
  const requestCheck = useRpc(checkPluginUpdate);
  const checking = useMutation({
    mutationFn: ({ hostId }: { hostId: string }) => {
      if (hostId !== host.id) throw new Error("当前宿主已切换，请重新检查更新。");
      return requestCheck({});
    },
    onSuccess: (result, input) => cache.setQueryData(["trae-plugin-update", input.hostId], result),
  });
  const installing = useMutation({
    mutationFn: ({ revision, hostId }: { revision: string; hostId: string }) => {
      if (hostId !== host.id) throw new Error("当前宿主已切换，请重新确认更新。");
      return requestInstall({ revision, confirmed: true });
    },
    onSuccess: (_result, input) => {
      setConfirmation((current) => (current?.hostId === input.hostId ? null : current));
      cache.setQueryData<PluginUpdateStatus>(["trae-plugin-update", input.hostId], (current) =>
        current ? { ...current, phase: "updating", error: null } : current,
      );
    },
    onError: (_error, input) => {
      void cache.invalidateQueries({ queryKey: ["trae-plugin-update", input.hostId] });
    },
  });
  const status = useQuery({
    queryKey: ["trae-plugin-update", host.id],
    queryFn: () => readStatus({}),
    refetchInterval: 10_000,
    retry: false,
  });
  const preferenceEnabled = settings.status === "ready" && settings.values.enabled;
  const unsupported = status.data?.supported === false;
  const manualSupported = status.data?.manualSupported ?? status.data?.supported;
  const enabled = preferenceEnabled && !unsupported;
  const localDirectory = status.data?.localDirectory === true;
  const updateAvailable =
    status.data?.updateAvailable === true && (status.data.manualSupported ?? !unsupported);
  const isInstalling = status.data?.phase === "updating" || installing.isPending;
  const installError = installing.error instanceof Error ? installing.error.message : null;
  const error =
    settings.saveError ??
    (settings.status === "error" || settings.status === "invalid" ? settings.error : null) ??
    status.data?.error ??
    (checking.error instanceof Error ? checking.error.message : null) ??
    (status.isError ? "无法读取自动更新状态，请检查宿主连接。" : null);
  const disabled =
    settings.status !== "ready" ||
    settings.saving ||
    unsupported ||
    (!preferenceEnabled && status.data?.supported !== true);
  const summary =
    settings.status === "loading"
      ? "正在读取自动更新设置…"
      : settings.status !== "ready"
        ? "无法读取自动更新设置"
        : isInstalling
          ? phaseLabels.updating
          : enabled
            ? !status.data || status.data.phase === "disabled"
              ? "自动更新已开启，等待检查…"
              : phaseLabels[status.data.phase]
            : updateAvailable
              ? phaseLabels.available
              : localDirectory
                ? "本地安装，可从 Git 仓库手动更新"
                : "自动更新已关闭，仍会检查新版本";
  const details = [
    summary,
    status.data?.reason ??
      "每 30 分钟检查仓库新版本；开启后在 TraeX 任务空闲时自动安装，关闭后仍提示新版本，可手动更新。",
    status.data?.currentRevision ? `当前版本 ${status.data.currentRevision.slice(0, 8)}` : null,
    status.data?.checkedAt ? `上次检查：${new Date(status.data.checkedAt).toLocaleString()}` : null,
    enabled ? "设置保存在当前宿主，关闭页面后仍然生效。已开始安装的更新会继续完成。" : null,
    error,
  ]
    .filter(Boolean)
    .join("\n");
  const { colors } = theme;
  const toolbar = modelStatusToolbarMetrics(compact);

  const isChecking = status.data?.phase === "checking" || checking.isPending;
  const canInstall =
    updateAvailable && !isInstalling && !isChecking && !!status.data?.latestRevision;
  const hasAction =
    updateAvailable ||
    localDirectory ||
    isInstalling ||
    manualSupported === true ||
    (status.data?.phase === "error" && manualSupported !== false);
  const hasNotice =
    localDirectory ||
    updateAvailable ||
    isInstalling ||
    (manualSupported === true && (isChecking || status.data?.phase === "current"));
  const versionNotice = isInstalling
    ? "正在安装更新，完成后会自动重新加载"
    : isChecking
      ? "正在检查仓库更新…"
      : updateAvailable
        ? `发现新版本 ${status.data?.latestRevision?.slice(0, 8)}${
            localDirectory
              ? " · 本地安装 · 支持手动更新"
              : enabled
                ? " · 等待空闲时自动更新"
                : " · 支持手动更新"
          }`
        : localDirectory
          ? status.data?.phase === "current"
            ? `${phaseLabels.current} · 本地安装`
            : "本地安装 · 支持手动更新"
          : phaseLabels.current;

  return (
    <View
      {...webTooltipProps(details)}
      style={{ gap: 4, maxWidth: "100%", flexShrink: 1, ...(compact ? { width: "100%" } : {}) }}
      testID="trae-plugin-auto-update"
    >
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          flexWrap: compact ? "nowrap" : "wrap",
          columnGap: toolbar.gap,
          rowGap: toolbar.gap,
        }}
        testID="trae-plugin-update-toolbar"
      >
        <Pressable
          accessibilityRole="switch"
          accessibilityLabel="自动更新插件版本"
          accessibilityHint={details}
          accessibilityState={{ checked: enabled, disabled, busy: settings.saving }}
          disabled={disabled}
          onPress={() => {
            if (disabled || settings.status !== "ready") return;
            void settings
              .save({ ...settings.values, enabled: !enabled }, settings.revision)
              .then((saved) => {
                if (!saved) toast.error("无法保存自动更新设置，请稍后重试。");
                return undefined;
              });
          }}
          hitSlop={6}
          style={({ pressed }) => ({
            height: toolbar.height,
            minHeight: toolbar.height,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: compact ? "space-between" : "flex-start",
            gap: toolbar.gap,
            paddingVertical: 6,
            paddingHorizontal: toolbar.paddingHorizontal,
            borderRadius: toolbar.radius,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface1 : colors.surface0,
          })}
          testID="trae-plugin-auto-update-switch"
        >
          <Text
            style={{
              color: disabled ? colors.foregroundMuted : colors.foreground,
              fontSize: toolbar.fontSize,
              lineHeight: toolbar.lineHeight,
            }}
          >
            自动更新插件版本
          </Text>
          <View
            accessible={false}
            pointerEvents="none"
            style={{
              width: 34,
              height: 20,
              borderRadius: 10,
              padding: 2,
              justifyContent: "center",
              alignItems: enabled ? "flex-end" : "flex-start",
              backgroundColor: enabled ? colors.accent : colors.surface2,
              borderWidth: 1,
              borderColor: enabled ? colors.accent : colors.border,
            }}
          >
            <View
              style={{
                width: 14,
                height: 14,
                borderRadius: 7,
                backgroundColor: enabled ? colors.accentForeground : colors.foregroundMuted,
              }}
            />
          </View>
        </Pressable>
        {hasAction || children ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: compact ? 8 : toolbar.gap,
              maxWidth: "100%",
              flexShrink: 1,
            }}
            testID="trae-plugin-update-actions"
          >
            {!compact && hasAction ? (
              <View
                accessible={false}
                style={{ width: 1, height: 20, backgroundColor: colors.border }}
              />
            ) : null}
            {hasAction ? (
              isInstalling ? (
                <View
                  accessibilityRole="progressbar"
                  accessibilityLabel="正在更新插件"
                  style={{
                    minHeight: toolbar.height,
                    justifyContent: "center",
                    alignItems: "center",
                    ...(compact ? { flexGrow: 1, flexBasis: 0, minWidth: 80 } : {}),
                    paddingHorizontal: compact ? 8 : toolbar.paddingHorizontal,
                    borderRadius: toolbar.radius,
                    backgroundColor: colors.accent,
                    opacity: 0.6,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: colors.accentForeground,
                      fontSize: toolbar.fontSize,
                      lineHeight: toolbar.lineHeight,
                      fontWeight: "500",
                    }}
                  >
                    正在更新插件…
                  </Text>
                </View>
              ) : updateAvailable ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="立即更新插件"
                  accessibilityState={{ disabled: !canInstall }}
                  disabled={!canInstall}
                  onPress={() => {
                    if (!canInstall || !status.data?.latestRevision) return;
                    installing.reset();
                    setConfirmation({
                      revision: status.data.latestRevision,
                      hostId: host.id,
                      hostLabel: host.label,
                    });
                  }}
                  style={({ pressed }) => ({
                    position: "relative",
                    ...(compact ? { flexGrow: 1, flexBasis: 0, minWidth: 80 } : {}),
                    minHeight: toolbar.height,
                    alignItems: "center",
                    justifyContent: "center",
                    paddingHorizontal: compact ? 8 : toolbar.paddingHorizontal,
                    paddingVertical: toolbar.paddingVertical,
                    borderRadius: toolbar.radius,
                    backgroundColor: colors.accent,
                    opacity: !canInstall ? 0.5 : pressed ? 0.85 : 1,
                  })}
                  testID="trae-plugin-update-now"
                >
                  <View
                    testID="trae-plugin-update-dot"
                    accessible={false}
                    pointerEvents="none"
                    style={{
                      position: "absolute",
                      top: -3,
                      right: -3,
                      width: 8,
                      height: 8,
                      borderRadius: 5,
                      backgroundColor: colors.statusDanger,
                      borderWidth: 2,
                      borderColor: colors.surface0,
                    }}
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      color: colors.accentForeground,
                      fontSize: toolbar.fontSize,
                      lineHeight: toolbar.lineHeight,
                      fontWeight: "500",
                    }}
                  >
                    立即更新插件
                  </Text>
                </Pressable>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="检查 Git 仓库更新"
                  accessibilityState={{ disabled: isChecking, busy: isChecking }}
                  disabled={isChecking}
                  onPress={() => {
                    if (!isChecking) checking.mutate({ hostId: host.id });
                  }}
                  style={({ pressed }) => ({
                    ...(compact ? { flexGrow: 1, flexBasis: 0, minWidth: 80 } : {}),
                    minHeight: toolbar.height,
                    justifyContent: "center",
                    alignItems: "center",
                    paddingHorizontal: compact ? 8 : toolbar.paddingHorizontal,
                    borderRadius: toolbar.radius,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface1 : colors.surface0,
                    opacity: isChecking ? 0.6 : 1,
                  })}
                  testID="trae-plugin-check-update"
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: toolbar.fontSize,
                      lineHeight: toolbar.lineHeight,
                    }}
                  >
                    {isChecking ? "检查中…" : "检查更新"}
                  </Text>
                </Pressable>
              )
            ) : null}
            {children}
          </View>
        ) : null}
      </View>
      {hasNotice || error || installError ? (
        <View
          style={{ gap: 4, maxWidth: "100%", flexShrink: 1 }}
          testID="trae-plugin-update-notice"
        >
          {hasNotice ? (
            <Text
              {...webTooltipProps(versionNotice)}
              accessibilityLabel={versionNotice}
              numberOfLines={1}
              style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}
            >
              {versionNotice}
            </Text>
          ) : null}
          {error || installError ? (
            <Text
              accessibilityRole="alert"
              style={{ color: colors.statusDanger, fontSize: 11, lineHeight: 16 }}
            >
              {error ?? installError}
            </Text>
          ) : null}
        </View>
      ) : null}
      {confirmation?.hostId === host.id && status.data?.phase !== "updating" ? (
        <Modal
          title="确认更新插件"
          open
          onOpenChange={(open) => {
            if (!open && !installing.isPending) setConfirmation(null);
          }}
        >
          <Modal.Content contentContainerStyle={{ padding: 20, gap: 12 }}>
            <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20 }}>
              更新将停止 {confirmation.hostLabel} 上的所有 TraeX
              会话，正在运行的任务也会被中断，随后重新加载插件。确定立即更新吗？
            </Text>
            {localDirectory ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
                将从 Git 仓库快进更新本地目录；有未提交修改或分支分叉时会停止更新，保留本地修改。
              </Text>
            ) : null}
            <Text style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
              目标版本：{confirmation.revision.slice(0, 8)}
            </Text>
            {installError ? (
              <Text
                accessibilityRole="alert"
                style={{ color: colors.statusDanger, fontSize: 13, lineHeight: 20 }}
              >
                {installError}
              </Text>
            ) : null}
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "flex-end",
                gap: 8,
                marginTop: 4,
                paddingTop: 12,
                borderTopWidth: 1,
                borderTopColor: colors.border,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="取消更新插件"
                disabled={installing.isPending}
                onPress={() => setConfirmation(null)}
                style={({ pressed }) => ({
                  minHeight: toolbar.height,
                  justifyContent: "center",
                  paddingHorizontal: 12,
                  borderRadius: toolbar.radius,
                  backgroundColor: pressed ? colors.surface1 : colors.surface0,
                  opacity: installing.isPending ? 0.6 : 1,
                })}
                testID="trae-plugin-update-cancel"
              >
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: toolbar.fontSize,
                    lineHeight: toolbar.lineHeight,
                  }}
                >
                  取消
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="确认更新插件并停止 TraeX 会话"
                accessibilityState={{ disabled: installing.isPending, busy: installing.isPending }}
                disabled={installing.isPending}
                onPress={() =>
                  installing.mutate({
                    revision: confirmation.revision,
                    hostId: confirmation.hostId,
                  })
                }
                style={({ pressed }) => ({
                  minHeight: toolbar.height,
                  minWidth: 80,
                  alignItems: "center",
                  justifyContent: "center",
                  paddingHorizontal: 12,
                  borderRadius: toolbar.radius,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface1 : colors.surface0,
                  opacity: installing.isPending ? 0.6 : 1,
                })}
                testID="trae-plugin-update-confirm"
              >
                <Text
                  style={{
                    color: colors.foreground,
                    fontSize: toolbar.fontSize,
                    lineHeight: toolbar.lineHeight,
                    fontWeight: "500",
                  }}
                >
                  {installing.isPending ? "正在提交…" : "确认更新"}
                </Text>
              </Pressable>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

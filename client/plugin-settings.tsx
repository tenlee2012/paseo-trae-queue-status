import { useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { sessionFilterSettings, type SessionFilterValues } from "../shared/session-filter.js";
import { PluginAutoUpdate } from "./plugin-auto-update.js";

type FilterSettingsState = SettingsState<typeof sessionFilterSettings.schema>;
type ReadyFilterSettings = Extract<FilterSettingsState, { status: "ready" }>;

function SessionFilterEditor({
  settings,
  theme: { colors },
  host,
}: Pick<PluginSurfaceProps, "theme" | "host"> & { settings: ReadyFilterSettings }) {
  const cache = useQueryClient();
  const [draft, setDraft] = useState<{ values: SessionFilterValues; revision: string } | null>(
    null,
  );
  const values = draft?.values ?? settings.values;
  const validation = sessionFilterSettings.schema.safeParse(values);
  const save = async () => {
    if (!draft || !validation.success) return;
    const saved = await settings.save(validation.data, draft.revision);
    if (!saved) return;
    setDraft(null);
    await Promise.all([
      cache.invalidateQueries({ queryKey: ["trae-workspace-imports", host.id] }),
      cache.invalidateQueries({ queryKey: ["trae-session-usage-details", host.id] }),
    ]);
  };
  return (
    <SettingsCard>
      {(["include", "exclude"] as const).map((field) => (
        <SettingsRow
          key={field}
          label={field === "include" ? "包含（include）" : "排除（exclude）"}
          hint={
            field === "include"
              ? "留空允许全部会话；填写后只显示标题匹配的会话。"
              : "隐藏标题匹配的会话；同时命中时排除优先。"
          }
          error={
            validation.success
              ? null
              : validation.error.issues.find((issue) => issue.path[0] === field)?.message
          }
        >
          <TextInput
            testID={`trae-session-filter-${field}`}
            accessibilityLabel={field === "include" ? "包含会话标题的正则" : "排除会话标题的正则"}
            value={values[field]}
            onChangeText={(value) =>
              setDraft((current) => ({
                values: { ...(current?.values ?? settings.values), [field]: value },
                revision: current?.revision ?? settings.revision,
              }))
            }
            placeholder={field === "include" ? "例如：^开发" : "例如：临时|测试"}
            placeholderTextColor={colors.foregroundMuted}
            editable={!settings.saving}
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              minHeight: 44,
              paddingHorizontal: 12,
              paddingVertical: 10,
              color: colors.foreground,
              backgroundColor: colors.surface0,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              fontSize: 14,
            }}
          />
        </SettingsRow>
      ))}
      <SettingsAction
        testID="trae-session-filter-save"
        label="保存会话过滤"
        actionLabel={settings.saving ? "保存中…" : "保存"}
        error={settings.saveError}
        disabled={!draft || !validation.success || settings.saving}
        onPress={() => void save()}
      />
      {draft || settings.saveError ? (
        <SettingsAction
          testID="trae-session-filter-reload"
          label="重新读取已保存规则并放弃草稿"
          actionLabel="重新读取"
          disabled={settings.saving}
          onPress={() => void settings.reload().then(() => setDraft(null))}
        />
      ) : null}
    </SettingsCard>
  );
}

export function PluginSettings({ theme, host, layout }: PluginSurfaceProps) {
  const settings = useSettings(sessionFilterSettings);
  return (
    <View style={{ gap: layout.compact ? 16 : 24 }}>
      <SettingsSection title="全局会话过滤">
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 }}>
          规则匹配会话标题，对 {host.label} 的所有工作区生效。保存后应用到历史会话和 Token
          消耗明细，明细页总计和占比按过滤后的会话计算。父子会话按各自标题独立匹配。
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 }}>
          默认不排除任何会话。使用区分大小写的正则表达式，无需外层斜杠。
          清空两项并保存可显示全部会话。
        </Text>
        {settings.status === "ready" ? (
          <SessionFilterEditor key={host.id} settings={settings} theme={theme} host={host} />
        ) : (
          <SettingsCard>
            <SettingsRow
              label="会话过滤设置"
              hint={settings.status === "loading" ? "正在读取已保存规则…" : undefined}
              error={settings.status === "loading" ? null : settings.error}
            />
            {settings.status !== "loading" ? (
              <SettingsAction
                label="重新读取规则"
                actionLabel="重试"
                onPress={() => void settings.reload()}
              />
            ) : null}
          </SettingsCard>
        )}
      </SettingsSection>
      <SettingsSection title="插件更新">
        <SettingsCard>
          <SettingsRow label="自动更新插件版本">
            <PluginAutoUpdate theme={theme} host={host} compact={layout.compact} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

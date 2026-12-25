import * as plugin from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import * as zod from "zod";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bundleClient, evaluateClient } from "./__tests__/bundle.js";

let source: string;
beforeAll(async () => {
  source = await bundleClient(new URL("../index.client.tsx", import.meta.url));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("native client bundle", () => {
  it.each(["ios", "android", "web"])(
    "loads and cleans up on %s without reading unused native or web exports",
    async (platform) => {
      vi.useFakeTimers();
      vi.stubGlobal("window", undefined);
      vi.stubGlobal("document", undefined);
      const unused = vi.fn(() => {
        throw new Error("`new NativeEventEmitter()` requires a non-null argument.");
      });
      const render = vi.fn(() => {
        throw new Error("React Native Web render is unavailable on native clients");
      });
      // The app preserves React Native's lazy export getters. Eager namespace
      // copying must not load optional PushNotificationIOS or web-only exports.
      const native = Object.defineProperties(
        { Platform: { OS: platform } },
        {
          PushNotificationIOS: { enumerable: true, get: unused },
          render: { enumerable: true, get: render },
        },
      );
      const entry = evaluateClient<typeof import("../index.client.js")>(source, {
        react: React,
        "react/jsx-runtime": jsx,
        "react-native": native,
        "@getpaseo/plugin": plugin,
        "@getpaseo/plugin/client": {},
        "@getpaseo/plugin/client/ui": {},
        "@tanstack/react-query": {},
        zod,
      });
      const subscription = { subscribe: vi.fn(() => vi.fn()), release: vi.fn() };
      const client = {
        addSettingsScreen: vi.fn(),
        openSettings: vi.fn(),
        addScreen: vi.fn(),
        addSidebarHeaderItem: vi.fn(),
        addWorkspacePanel: vi.fn(),
        addCommandCenterItem: vi.fn(),
        addTimelineRenderer: vi.fn(() => vi.fn()),
        addTimelineTransformer: vi.fn(),
        paseo: {
          agents: { list: vi.fn().mockResolvedValue({ subscription }) },
          providers: { refresh: vi.fn() },
        },
      };
      const dispose = entry.default(client as unknown as PluginClientContext);
      await Promise.resolve();
      expect(client.addScreen).toHaveBeenCalledOnce();
      expect(client.addSettingsScreen).toHaveBeenCalledWith({
        id: "settings",
        title: "插件设置",
        icon: "Settings",
        Component: expect.any(Function),
      });
      const screen = client.addScreen.mock.calls[0][0];
      const panel = client.addWorkspacePanel.mock.calls.find(
        ([item]) => item.id === "model-status",
      )?.[0];
      expect(panel).toBeDefined();
      screen.Component({}).props.openPluginSettings();
      panel.Component({}).props.openPluginSettings();
      expect(client.openSettings.mock.calls).toEqual([["settings"], ["settings"]]);
      expect(client.addTimelineRenderer).toHaveBeenCalledTimes(4);
      expect(client.addTimelineRenderer).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "trae-history-attachments" }),
      );
      expect(subscription.subscribe).toHaveBeenCalledOnce();
      await dispose();
      expect(subscription.release).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(unused).not.toHaveBeenCalled();
      expect(render).not.toHaveBeenCalled();
    },
  );
});

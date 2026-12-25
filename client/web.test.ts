import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bundleClient, evaluateClient } from "./__tests__/bundle.js";

const host = {
  platform: "web",
  render: vi.fn(),
  update: vi.fn(),
  unmount: vi.fn(),
};
const native = {
  Platform: {
    get OS() {
      return host.platform;
    },
  },
  render: host.render,
};
let web: typeof import("./web.js");
beforeAll(async () => {
  web = evaluateClient(await bundleClient(new URL("./web.ts", import.meta.url)), {
    "react-native": native,
  });
});
const container = { style: {}, contains: vi.fn(() => false), remove: vi.fn() };
const append = vi.fn();
const addListener = vi.fn();
const removeListener = vi.fn();
const addDocumentListener = vi.fn();
const removeDocumentListener = vi.fn();
const page = {
  hidden: false,
  body: { appendChild: append },
  createElement: vi.fn(() => container),
  addEventListener: addDocumentListener,
  removeEventListener: removeDocumentListener,
};
beforeEach(() => {
  host.platform = "web";
  host.render.mockReturnValue({ render: host.update, unmount: host.unmount });
  page.hidden = false;
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", { addEventListener: addListener, removeEventListener: removeListener });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("web hover overlay", () => {
  it("renders RN content above scroll containers without blocking the underlying pointer", async () => {
    const overlay = web.createWebOverlay(vi.fn())!;
    expect(append).toHaveBeenCalledWith(container);
    expect(container.style).toMatchObject({
      position: "fixed",
      inset: "0",
      pointerEvents: "none",
      zIndex: "2147483647",
    });
    overlay.render("fixture");
    expect(host.render).toHaveBeenCalledWith("fixture", container);
    overlay.render("updated");
    expect(host.update).toHaveBeenCalledWith("updated");
    overlay.dispose();
    expect(container.remove).toHaveBeenCalledOnce();
    expect(host.unmount).not.toHaveBeenCalled();
    overlay.dispose();
    overlay.render("disposed");
    await Promise.resolve();
    expect(host.render).toHaveBeenCalledTimes(1);
    expect(host.unmount).toHaveBeenCalledOnce();
    expect(container.remove).toHaveBeenCalledOnce();
    expect(removeListener.mock.calls).toEqual(addListener.mock.calls);
    expect(removeDocumentListener.mock.calls).toEqual(addDocumentListener.mock.calls);
  });

  it("dismisses on Escape, window resize, and ancestor scrolling", () => {
    const dismiss = vi.fn();
    const overlay = web.createWebOverlay(dismiss)!;
    const scroll = addListener.mock.calls.find(([event]) => event === "scroll")!;
    expect(scroll[2]).toBe(true);
    expect(addListener).toHaveBeenCalledWith("resize", dismiss);
    container.contains.mockReturnValueOnce(true);
    scroll[1]({ target: {} });
    expect(dismiss).not.toHaveBeenCalled();
    scroll[1]({ target: {} });
    expect(dismiss).toHaveBeenCalledOnce();
    const keydown = addListener.mock.calls.find(([event]) => event === "keydown")![1];
    keydown({ key: "Enter" });
    expect(dismiss).toHaveBeenCalledOnce();
    keydown({ key: "Escape" });
    expect(dismiss).toHaveBeenCalledTimes(2);
    overlay.dispose();
  });

  it("dismisses outside clicks even when bubbling is stopped, but permits selecting content", () => {
    const dismiss = vi.fn();
    const stop = web.observeWebDismissal(dismiss, () => container);
    const pointerdown = addListener.mock.calls.find(([event]) => event === "pointerdown")!;
    expect(pointerdown[2]).toBe(true);
    container.contains.mockReturnValueOnce(true);
    pointerdown[1]({ target: {} });
    expect(dismiss).not.toHaveBeenCalled();
    pointerdown[1]({ target: {} });
    expect(dismiss).toHaveBeenCalledOnce();
    stop();
  });

  it("dismisses when the window loses focus or the page is hidden", () => {
    const dismiss = vi.fn();
    const stop = web.observeWebDismissal(dismiss, () => container);
    const blur = addListener.mock.calls.find(([event]) => event === "blur")![1];
    blur({});
    expect(dismiss).toHaveBeenCalledOnce();
    const visibility = addDocumentListener.mock.calls[0][1];
    visibility({});
    expect(dismiss).toHaveBeenCalledOnce();
    page.hidden = true;
    visibility({});
    expect(dismiss).toHaveBeenCalledTimes(2);
    stop();
  });

  it("distinguishes keyboard focus from the focus left by a mouse click", () => {
    const matches = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(web.hasWebKeyboardFocus({ matches })).toBe(false);
    expect(web.hasWebKeyboardFocus({ matches })).toBe(true);
    expect(matches).toHaveBeenCalledWith(":focus-visible");
    expect(web.hasWebKeyboardFocus(null)).toBe(false);
  });

  it("leaves host-owned popover toggles, backdrops, and scroll containers to the host", () => {
    const stop = web.observeWebDismissal(vi.fn());
    expect(addListener.mock.calls.map(([type]) => type)).toEqual(["resize", "blur", "keydown"]);
    stop();
    expect(removeListener.mock.calls).toEqual(addListener.mock.calls);
  });

  it.each(["ios", "android"])("does not access browser APIs on %s", (platform) => {
    host.platform = platform;
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("window", undefined);
    expect(web.createWebOverlay(vi.fn())).toBeNull();
    web.observeWebDismissal(vi.fn(), () => null)();
    expect(web.hasWebKeyboardFocus(null)).toBe(false);
    expect(web.webTooltipProps("fixture status")).toEqual({});
    expect(host.render).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });
});

describe("web answer capture boundaries", () => {
  it("uses the actual answer column instead of the narrower statistics toolbar", () => {
    const answer = { getBoundingClientRect: () => ({ width: 804, height: 600 }) };
    const chat = { querySelectorAll: vi.fn(() => [answer]) };
    const anchor = {
      closest: vi.fn(() => chat),
      parentElement: { getBoundingClientRect: () => ({ width: 420, height: 18 }) },
    };
    expect(web.measureWebResultWidth(anchor, 1200)).toBe(804);
    expect(anchor.closest).toHaveBeenCalledWith('[data-testid="agent-chat-scroll"]');
    expect(chat.querySelectorAll).toHaveBeenCalledWith('[data-testid="assistant-message"]');
  });

  it("measures a narrow chat exactly and skips hidden answer rows", () => {
    const anchor = {
      closest: () => ({
        querySelectorAll: () => [
          { getBoundingClientRect: () => ({ width: 0, height: 0 }) },
          { getBoundingClientRect: () => ({ width: 227.5, height: 400 }) },
        ],
      }),
    };
    expect(web.measureWebResultWidth(anchor, 800)).toBe(227.5);
  });

  it("uses the chat scroll container width when another renderer replaces assistant-message nodes", () => {
    const chat = {
      querySelectorAll: vi.fn(() => []),
      getBoundingClientRect: () => ({ width: 760, height: 900 }),
    };
    const anchor = { closest: vi.fn(() => chat) };
    expect(web.measureWebResultWidth(anchor, 1200)).toBe(728);
  });

  it("uses the supplied fallback when the answer column is unavailable", () => {
    expect(web.measureWebResultWidth({ closest: () => null }, 736)).toBe(736);
  });

  it("rejects sandbox diagrams before exporting a misleading blank image", async () => {
    const target = {
      getBoundingClientRect: vi.fn(() => ({ width: 800, height: 400 })),
      querySelectorAll: vi.fn(() => [{ sandbox: "allow-scripts" }]),
    };
    await expect(
      web.captureWebResult(target, "#181B1A", new AbortController().signal),
    ).rejects.toThrow("沙箱图示");
    expect(target.querySelectorAll).toHaveBeenCalledWith("iframe");
    expect(target.getBoundingClientRect).not.toHaveBeenCalled();
  });

  it.each(["ios", "android"])("does not load the DOM exporter on %s", async (platform) => {
    host.platform = platform;
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("window", undefined);
    await expect(
      web.captureWebResult(null, "#181B1A", new AbortController().signal),
    ).rejects.toThrow("仅支持桌面和 Web");
  });

  it("abandons pending fonts when the preview closes", async () => {
    const controller = new AbortController();
    vi.stubGlobal("document", { ...page, fonts: { ready: new Promise(() => {}) } });
    const target = {
      getBoundingClientRect: vi.fn(),
      querySelectorAll: vi.fn(() => []),
    };
    const result = web.captureWebResult(target, "#181B1A", controller.signal);
    controller.abort();
    await expect(result).rejects.toThrow("已取消");
    expect(target.getBoundingClientRect).not.toHaveBeenCalled();
  });
});

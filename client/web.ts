import type { ReactNode } from "react";
import { Platform } from "react-native";

// React Native Web's renderer is supplied by Paseo's react-native host module.
// Keep DOM access in this web-only adapter; all overlay content uses RN views.
interface OverlayElement {
  style: Record<string, string>;
  contains(target: unknown): boolean;
  remove(): void;
}
interface WebRenderer {
  render(
    content: ReactNode,
    container: OverlayElement,
  ): {
    render(content: ReactNode): void;
    unmount(): void;
  };
}
type WebListener = (event: { key?: string; target?: unknown }) => void;
declare const document: {
  hidden: boolean;
  body: { appendChild(element: OverlayElement): void };
  fonts?: { ready: Promise<unknown> };
  createElement(tag: "div"): OverlayElement;
  createElement(tag: "a"): {
    href: string;
    download: string;
    click(): void;
    remove(): void;
    style: Record<string, string>;
    contains(target: unknown): boolean;
  };
  addEventListener(type: string, listener: WebListener): void;
  removeEventListener(type: string, listener: WebListener): void;
};
declare const window: {
  devicePixelRatio?: number;
  requestAnimationFrame(callback: () => void): number;
  cancelAnimationFrame(id: number): void;
  addEventListener(type: string, listener: WebListener, capture?: boolean): void;
  removeEventListener(type: string, listener: WebListener, capture?: boolean): void;
};

declare const navigator: {
  clipboard?: { write(items: unknown[]): Promise<void> };
};
declare const ClipboardItem: undefined | (new (items: Record<string, Blob>) => unknown);

interface ResultElement {
  parentElement?: ResultElement | null;
  closest(selector: string): ResultElement | null;
  scrollWidth: number;
  scrollHeight: number;
  getBoundingClientRect(): { width: number; height: number };
  querySelectorAll(selector: '[data-testid="assistant-message"]'): Iterable<ResultElement>;
  querySelectorAll(selector: "iframe"): { length: number };
  querySelectorAll(selector: "img"): Iterable<{
    complete: boolean;
    naturalWidth: number;
    decode(): Promise<void>;
  }>;
}

export interface WebResultImage {
  blob: Blob;
  uri: string;
  width: number;
  height: number;
}

export function measureWebResultWidth(anchor: unknown, fallback: number): number {
  if (Platform.OS !== "web") return fallback;
  const chat = (anchor as ResultElement | null)?.closest('[data-testid="agent-chat-scroll"]');
  // Statistics have their own horizontal scroller and padding. Read the actual
  // assistant column in this chat instead of treating a toolbar as the answer.
  for (const answer of chat?.querySelectorAll('[data-testid="assistant-message"]') ?? []) {
    const width = answer.getBoundingClientRect().width;
    if (width > 0) return width;
  }
  const chatWidth = chat?.getBoundingClientRect?.().width;
  if (typeof chatWidth === "number" && Number.isFinite(chatWidth) && chatWidth > 0) {
    return Math.min(chatWidth, Math.max(240, Math.round(chatWidth - 32)));
  }
  return Math.max(240, Math.round(fallback));
}

// Bound font/image waiting and discard late work after the preview closes.
function assertResultActive(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("图片生成已取消。");
}

async function waitForResult<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  assertResultActive(signal);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("图片生成超时，请重试。"));
    }, 15_000);
    const abort = () => {
      cleanup();
      reject(new Error("图片生成已取消。"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        cleanup();
        resolve(value);
        return undefined;
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function nextResultFrame(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    assertResultActive(signal);
    const abort = () => {
      window.cancelAnimationFrame(frame);
      reject(new Error("图片生成已取消。"));
    };
    const frame = window.requestAnimationFrame(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    });
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function captureWebResult(
  target: unknown,
  backgroundColor: string,
  signal: AbortSignal,
): Promise<WebResultImage> {
  if (Platform.OS !== "web") throw new Error("截图目前仅支持桌面和 Web。");
  const node = target as ResultElement | null;
  if (!node?.getBoundingClientRect) throw new Error("回答尚未渲染，请重试。");
  // Paseo renders Mermaid in an opaque sandbox iframe. DOM export cannot read
  // those pixels; fail explicitly rather than produce a seemingly complete PNG
  // with a blank diagram. Inline SVG and ordinary images remain capturable.
  if (node.querySelectorAll("iframe").length)
    throw new Error("回答包含沙箱图示，当前版本无法完整截图。请使用系统截图。");
  if (document.fonts) await waitForResult(document.fonts.ready, signal);
  await waitForResult(
    Promise.all(
      [...node.querySelectorAll("img")].map(async (image) => {
        if (!image.complete) await image.decode();
        if (!image.naturalWidth) throw new Error("回答中的图片未加载成功，请重试。");
      }),
    ),
    signal,
  );
  await waitForResult(
    nextResultFrame(signal).then(() => nextResultFrame(signal)),
    signal,
  );
  const rect = node.getBoundingClientRect();
  const width = Math.ceil(Math.max(rect.width, node.scrollWidth));
  const height = Math.ceil(Math.max(rect.height, node.scrollHeight));
  if (!(width > 0 && height > 0)) throw new Error("回答尚未渲染，请重试。");
  // Avoid Chromium's canvas limits without silently truncating or auto-scaling
  // the long answer. Ordinary answers use up to 2x resolution.
  const pixelRatio = Math.min(
    2,
    window.devicePixelRatio || 1,
    Math.sqrt(24_000_000 / (width * height)),
    32_000 / width,
    32_000 / height,
  );
  if (pixelRatio < 0.5) throw new Error("回答过长，无法生成完整图片。请缩小截图范围。");
  // This dependency is bundled, and loaded only after excluding native clients.
  const { toBlob } = require("html-to-image") as {
    toBlob(
      node: ResultElement,
      options: {
        backgroundColor: string;
        width: number;
        height: number;
        pixelRatio: number;
        skipAutoScale: boolean;
      },
    ): Promise<Blob | null>;
  };
  const blob = await waitForResult(
    toBlob(node, { backgroundColor, width, height, pixelRatio, skipAutoScale: true }),
    signal,
  );
  assertResultActive(signal);
  if (!blob || blob.size === 0) throw new Error("图片生成失败，请重试。");
  return { blob, uri: URL.createObjectURL(blob), width, height };
}

export function releaseWebResult(image: { uri: string }): void {
  if (Platform.OS === "web") URL.revokeObjectURL(image.uri);
}

export async function copyWebResult(blob: Blob): Promise<void> {
  if (Platform.OS !== "web" || typeof ClipboardItem === "undefined" || !navigator.clipboard?.write)
    throw new Error("当前客户端无法复制图片，请下载 PNG。");
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

export function downloadWebResult(blob: Blob, filename: string): void {
  if (Platform.OS !== "web") throw new Error("下载目前仅支持桌面和 Web。");
  const uri = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = uri;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Let the browser consume the URL before releasing the download resource.
    setTimeout(() => URL.revokeObjectURL(uri), 1_000);
  }
}

export function hasWebKeyboardFocus(target: unknown): boolean {
  if (Platform.OS !== "web") return false;
  return (
    (target as { matches?(selector: string): boolean } | null)?.matches?.(":focus-visible") ?? false
  );
}

export function webTooltipProps(title: string): { title?: string } {
  return Platform.OS === "web" ? { title } : {};
}

export function observeWebDismissal(dismiss: () => void, content?: () => unknown): () => void {
  if (Platform.OS !== "web") return () => {};
  const contains = (target: unknown) => {
    const element = content?.() as { contains?(node: unknown): boolean } | null;
    return !!target && target !== window && (element?.contains?.(target) ?? false);
  };
  const outside: WebListener = (event) => {
    if (!contains(event.target)) dismiss();
  };
  const keydown: WebListener = (event) => {
    if (event.key === "Escape") dismiss();
  };
  const visibility: WebListener = () => {
    if (document.hidden) dismiss();
  };
  if (content) {
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", outside, true);
  }
  window.addEventListener("resize", dismiss);
  window.addEventListener("blur", dismiss);
  window.addEventListener("keydown", keydown, true);
  document.addEventListener("visibilitychange", visibility);
  return () => {
    if (content) {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", outside, true);
    }
    window.removeEventListener("resize", dismiss);
    window.removeEventListener("blur", dismiss);
    window.removeEventListener("keydown", keydown, true);
    document.removeEventListener("visibilitychange", visibility);
  };
}

export function createWebOverlay(dismiss: () => void) {
  if (Platform.OS !== "web") return null;
  // Namespace imports eagerly read RN's lazy native exports in Paseo bundles.
  // Resolve only the web renderer, after excluding iOS and Android.
  const renderer = require("react-native") as WebRenderer;
  const container = document.createElement("div");
  Object.assign(container.style, {
    position: "fixed",
    inset: "0",
    pointerEvents: "none",
    zIndex: "2147483647",
  });
  document.body.appendChild(container);
  const stopObserving = observeWebDismissal(dismiss, () => container);
  let disposed = false;
  let root: ReturnType<WebRenderer["render"]> | undefined;
  return {
    render(content: ReactNode) {
      if (disposed) return;
      if (root) root.render(content);
      else root = renderer.render(content, container);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopObserving();
      // Detach immediately so an interrupted/deferred React unmount cannot
      // leave a visible card or an interactive orphan behind.
      container.remove();
      // Dispose this separate root after the owning React commit completes.
      queueMicrotask(() => {
        root?.unmount();
      });
    },
  };
}

export function nativeSessionIdFromHandle(handle: string | null | undefined): string | undefined {
  if (!handle) return undefined;
  if (!handle.startsWith("plugin:")) return handle;
  try {
    const persistence = JSON.parse(handle.slice("plugin:".length));
    return typeof persistence?.data?.sessionId === "string"
      ? persistence.data.sessionId
      : undefined;
  } catch {
    return undefined;
  }
}

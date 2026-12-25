import type { createHostClient } from "@getpaseo/client/node";
import type { PaseoApi } from "@getpaseo/client";
import { createLocalDaemonClient } from "./local-daemon-client.js";

export { localDaemonEndpoint as localImportEndpoint } from "./local-daemon-client.js";

export type ImportClient = Pick<
  ReturnType<typeof createHostClient>,
  "connect" | "close" | "fetchRecentProviderSessions" | "importAgent" | "listHosts"
>;

// Paseo 0.13's plugin PaseoApi omits list/import of provider sessions. Keep the
// compatibility connection on the backend and use the official Node client for
// just these operations. Never connect to a different host or expose its token.
export async function createLocalImportClient(
  paseo: PaseoApi,
  home?: string,
): Promise<{ client: ImportClient; serverId: string }> {
  const { self } = await paseo.hosts.list();
  return createLocalDaemonClient({ serverId: self.serverId }, "trae-workspace-import", home);
}

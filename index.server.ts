import type { PluginServerContext } from "@getpaseo/plugin/server";
import { emptyArchiveTrash, getArchiveSummary } from "./server/trash";
import { archiveSummaryRpc, emptyArchiveRpc } from "./shared/trash";

export default function contribute(server: PluginServerContext) {
  server.handle(archiveSummaryRpc, (_input, context) => getArchiveSummary(context));
  server.handle(emptyArchiveRpc, (_input, context) => emptyArchiveTrash(context));
  return () => {};
}

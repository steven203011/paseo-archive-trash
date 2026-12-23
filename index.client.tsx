import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ArchiveTrashScreen } from "./client/trash-screen";
import { installArchivedTabTrash } from "./client/web";
import { archiveSummaryRpc, emptyArchiveRpc } from "./shared/trash";

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  cleanups.push(
    client.addScreen({
      id: "trash",
      title: "Archive Trash",
      Component: ArchiveTrashScreen,
    }),
  );

  if (typeof client.addCommandCenterItem === "function") {
    cleanups.push(
      client.addCommandCenterItem({
        id: "open-archive-trash",
        title: "Empty Archive Trash",
        icon: "Trash2",
        context: "global",
        keywords: ["trash", "archive", "delete", "clean", "purge", "empty", "remove", "permanent"],
        onSelect({ openScreen }) {
          openScreen({ screenId: "trash" });
        },
      }),
    );
  }

  cleanups.push(
    installArchivedTabTrash({
      fetchSummary: () => client.rpc(archiveSummaryRpc, {}),
      emptyTrash: () => client.rpc(emptyArchiveRpc, {}),
    }),
  );

  return () => {
    for (const stop of cleanups.reverse()) stop();
  };
}

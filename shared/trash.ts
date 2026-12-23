import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const archiveSummaryRpc = defineRpc({
  name: "trash.summary",
  input: z.object({}),
  output: z.object({
    archivedWorkspaces: z.number().int().nonnegative(),
    archivedAgents: z.number().int().nonnegative(),
    activeWorkspaces: z.number().int().nonnegative(),
    workspacesFile: z.string(),
    runningActiveAgents: z.array(z.string()),
    serverBootId: z.string(),
  }),
});

export const emptyArchiveRpc = defineRpc({
  name: "trash.empty",
  input: z.object({}),
  output: z.object({
    status: z.enum(["ok", "empty", "blocked_running"]),
    deletedWorkspaces: z.number().int().nonnegative(),
    deletedAgents: z.number().int().nonnegative(),
    restarting: z.boolean(),
    runningAgents: z.array(z.string()),
    backupDir: z.string().nullable(),
    message: z.string(),
    serverBootId: z.string(),
  }),
});

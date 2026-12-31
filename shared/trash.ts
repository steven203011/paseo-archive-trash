import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const emptyModeSchema = z.enum(["all", "agents_only", "schedule_on_idle"]);

export const scheduledEmptySchema = z.object({
  queuedAt: z.string(),
  expiresAt: z.string(),
  targetWorkspaceCount: z.number().int().nonnegative(),
  targetAgentCount: z.number().int().nonnegative(),
  gracePending: z.boolean(),
  runningAgents: z.array(z.string()),
});

export const lastScheduledEventSchema = z.object({
  kind: z.enum(["expired", "failed", "noop"]),
  message: z.string(),
  at: z.string(),
});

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
    scheduledEmpty: scheduledEmptySchema.nullable(),
    lastScheduledEvent: lastScheduledEventSchema.nullable(),
  }),
});

export const emptyArchiveRpc = defineRpc({
  name: "trash.empty",
  input: z.object({
    mode: emptyModeSchema.optional(),
  }),
  output: z.object({
    status: z.enum(["ok", "empty", "blocked_running", "scheduled"]),
    deletedWorkspaces: z.number().int().nonnegative(),
    deletedAgents: z.number().int().nonnegative(),
    remainingWorkspaces: z.number().int().nonnegative(),
    restarting: z.boolean(),
    runningAgents: z.array(z.string()),
    backupDir: z.string().nullable(),
    message: z.string(),
    serverBootId: z.string(),
    scheduledEmpty: scheduledEmptySchema.nullable(),
  }),
});

export const cancelScheduledEmptyRpc = defineRpc({
  name: "trash.cancel",
  input: z.object({}),
  output: z.object({
    cancelled: z.boolean(),
    message: z.string(),
    serverBootId: z.string(),
  }),
});


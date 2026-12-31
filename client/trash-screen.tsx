import type { RpcInput } from "@getpaseo/plugin";
import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { archiveSummaryRpc, cancelScheduledEmptyRpc, emptyArchiveRpc } from "../shared/trash";

type EmptyMode = NonNullable<RpcInput<typeof emptyArchiveRpc>["mode"]>;

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

function formatRunningNames(names: string[]): string {
  if (names.length === 0) return "active tasks";
  if (names.length === 1) return `"${names[0]}"`;
  if (names.length === 2) return `"${names[0]}" and "${names[1]}"`;
  return `"${names[0]}", "${names[1]}", and ${names.length - 2} more`;
}

export function ArchiveTrashScreen({ theme, layout, host }: PluginScreenProps) {
  const readSummary = useRpc(archiveSummaryRpc);
  const runEmpty = useRpc(emptyArchiveRpc);
  const runCancelSchedule = useRpc(cancelScheduledEmptyRpc);
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [blockedInfo, setBlockedInfo] = useState<{
    message: string;
    runningAgents: string[];
  } | null>(null);

  const summary = useQuery({
    queryKey: ["archive-trash", host.id],
    queryFn: () => readSummary({}),
    refetchOnMount: "always",
    refetchInterval: (query) => (query.state.data?.scheduledEmpty ? 3000 : false),
  });

  const emptyMutation = useMutation({
    mutationFn: (mode: EmptyMode) => runEmpty({ mode }),
    onSuccess: (res) => {
      setConfirming(false);
      if (res.status === "blocked_running") {
        setBlockedInfo({ message: res.message, runningAgents: res.runningAgents });
        toast.error(res.message);
      } else {
        setBlockedInfo(null);
        toast.show(res.message);
      }
      void summary.refetch();
    },
    onError: (err) => {
      setConfirming(false);
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const cancelMutation = useMutation({
    mutationFn: () => runCancelSchedule({}),
    onSuccess: (res) => {
      toast.show(res.message);
      void summary.refetch();
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const c = theme.colors;
  const accentColor = c.accent ?? "#2563eb";
  const archivedWorkspaces = summary.data?.archivedWorkspaces ?? 0;
  const archivedAgents = summary.data?.archivedAgents ?? 0;
  const runningActiveAgents = summary.data?.runningActiveAgents ?? [];
  const scheduled = summary.data?.scheduledEmpty ?? null;
  const lastEvent = summary.data?.lastScheduledEvent ?? null;
  const total = archivedWorkspaces + archivedAgents;
  const pad = layout.compact ? 16 : 24;
  const isBusy = emptyMutation.isPending || cancelMutation.isPending;

  const countParts: string[] = [];
  if (archivedWorkspaces > 0) countParts.push(plural(archivedWorkspaces, "archived workspace"));
  if (archivedAgents > 0) countParts.push(plural(archivedAgents, "archived agent"));

  const showBlockedChoices =
    !scheduled &&
    (blockedInfo !== null ||
      (confirming && archivedWorkspaces > 0 && runningActiveAgents.length > 0));

  const effectiveRunning = blockedInfo?.runningAgents ?? runningActiveAgents;
  const blockedMessage =
    blockedInfo?.message ??
    `Removing ${plural(archivedWorkspaces, "archived workspace")} requires a Paseo daemon reload, paused to avoid interrupting ${formatRunningNames(effectiveRunning)}. You can clear archived agents now or schedule auto-empty when idle.`;

  return (
    <View style={{ flex: 1, padding: pad, gap: 16, backgroundColor: c.surface0 }}>
      <View style={{ gap: 6 }}>
        <Text style={{ color: c.foreground, fontSize: theme.fontSize?.xl ?? 20, fontWeight: "600" }}>
          Archive Trash
        </Text>
        <Text style={{ color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>
          Permanently remove archived agents and workspaces. Active workspaces and local files are never deleted.
        </Text>
      </View>

      <View
        style={{
          padding: 16,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          gap: 12,
        }}
      >
        {summary.isLoading ? (
          <Text style={{ color: c.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
            Scanning archive...
          </Text>
        ) : summary.error ? (
          <Text style={{ color: c.statusDanger, fontSize: theme.fontSize?.base ?? 14 }}>
            Failed to read archive:{" "}
            {summary.error instanceof Error ? summary.error.message : String(summary.error)}
          </Text>
        ) : (
          <>
            <Text style={{ color: c.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "500" }}>
              {total === 0 ? "Archive is already empty." : countParts.join(" · ")}
            </Text>
            <Text style={{ color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>
              Protected active workspaces: {summary.data?.activeWorkspaces ?? 0}
              {runningActiveAgents.length > 0
                ? ` · Running: ${formatRunningNames(runningActiveAgents)}`
                : ""}
            </Text>
          </>
        )}

        {scheduled ? (
          <View
            style={{
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: accentColor,
              backgroundColor: c.surface0,
              gap: 10,
            }}
          >
            <Text style={{ color: c.foreground, fontSize: theme.fontSize?.sm ?? 13, lineHeight: 20 }}>
              {scheduled.gracePending
                ? `All active tasks are idle. Running 8s confirmation before removing ${plural(scheduled.targetWorkspaceCount, "archived workspace")}...`
                : `Scheduled auto-empty for ${plural(scheduled.targetWorkspaceCount, "archived workspace")} (waiting for ${formatRunningNames(scheduled.runningAgents)} to finish, up to 2 hours).`}
            </Text>
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <Pressable
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => cancelMutation.mutate()}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: c.surface1,
                  opacity: isBusy ? 0.6 : 1,
                }}
              >
                <Text style={{ color: c.foreground, fontSize: theme.fontSize?.sm ?? 13 }}>
                  {cancelMutation.isPending ? "Cancelling..." : "Cancel Schedule"}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : showBlockedChoices ? (
          <View
            style={{
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: c.statusDanger,
              backgroundColor: c.surface0,
              gap: 10,
            }}
          >
            <Text style={{ color: c.statusDanger, fontSize: theme.fontSize?.sm ?? 13, lineHeight: 20 }}>
              {blockedMessage}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  setConfirming(false);
                  setBlockedInfo(null);
                }}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: c.surface1,
                }}
              >
                <Text style={{ color: c.foreground, fontSize: theme.fontSize?.sm ?? 13 }}>Not Now</Text>
              </Pressable>
              {archivedAgents > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => emptyMutation.mutate("agents_only")}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: c.border,
                    backgroundColor: c.surface1,
                    opacity: isBusy ? 0.6 : 1,
                  }}
                >
                  <Text style={{ color: c.foreground, fontSize: theme.fontSize?.sm ?? 13, fontWeight: "500" }}>
                    {`Clear ${plural(archivedAgents, "Agent")} (No Restart)`}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => emptyMutation.mutate("schedule_on_idle")}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  borderRadius: 8,
                  backgroundColor: accentColor,
                  opacity: isBusy ? 0.6 : 1,
                }}
              >
                <Text style={{ color: "#ffffff", fontSize: theme.fontSize?.sm ?? 13, fontWeight: "600" }}>
                  {emptyMutation.isPending ? "Scheduling..." : "Auto-Empty When Idle"}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <>
            {lastEvent ? (
              <Text
                style={{
                  color: lastEvent.kind === "failed" ? c.statusDanger : c.foregroundMuted,
                  fontSize: theme.fontSize?.sm ?? 13,
                  lineHeight: 19,
                }}
              >
                {lastEvent.message}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
              {confirming ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    disabled={isBusy}
                    onPress={() => setConfirming(false)}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 8,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: c.border,
                      backgroundColor: c.surface0,
                    }}
                  >
                    <Text style={{ color: c.foreground, fontSize: theme.fontSize?.sm ?? 13 }}>Cancel</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={isBusy}
                    onPress={() => emptyMutation.mutate("all")}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: 14,
                      paddingVertical: 8,
                      borderRadius: 8,
                      backgroundColor: c.statusDanger,
                      opacity: isBusy ? 0.6 : 1,
                    }}
                  >
                    <Icon name="Trash2" size={14} color="#ffffff" />
                    <Text style={{ color: "#ffffff", fontSize: theme.fontSize?.sm ?? 13, fontWeight: "600" }}>
                      {emptyMutation.isPending ? "Emptying..." : "Confirm Empty"}
                    </Text>
                  </Pressable>
                </>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  disabled={total === 0 || summary.isLoading || isBusy}
                  onPress={() => setConfirming(true)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 14,
                    paddingVertical: 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: total > 0 ? c.statusDanger : c.border,
                    opacity: total > 0 ? 1 : 0.45,
                  }}
                >
                  <Icon name="Trash2" size={14} color={total > 0 ? c.statusDanger : c.foregroundMuted} />
                  <Text
                    style={{
                      color: total > 0 ? c.statusDanger : c.foregroundMuted,
                      fontSize: theme.fontSize?.sm ?? 13,
                      fontWeight: "500",
                    }}
                  >
                    {total > 0 ? "Empty Archive" : "Archive Empty"}
                  </Text>
                </Pressable>
              )}
            </View>
          </>
        )}
      </View>
    </View>
  );
}


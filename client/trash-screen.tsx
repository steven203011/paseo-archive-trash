import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { archiveSummaryRpc, emptyArchiveRpc } from "../shared/trash";

export function ArchiveTrashScreen({ theme, layout, host }: PluginScreenProps) {
  const readSummary = useRpc(archiveSummaryRpc);
  const runEmpty = useRpc(emptyArchiveRpc);
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);

  const summary = useQuery({
    queryKey: ["archive-trash", host.id],
    queryFn: () => readSummary({}),
    refetchOnMount: "always",
  });

  const emptyMutation = useMutation({
    mutationFn: () => runEmpty({}),
    onSuccess: (res) => {
      setConfirming(false);
      if (res.status === "blocked_running") {
        toast.error(res.message);
      } else {
        toast.show(res.message);
      }
      void summary.refetch();
    },
    onError: (err) => {
      setConfirming(false);
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const c = theme.colors;
  const archivedWorkspaces = summary.data?.archivedWorkspaces ?? 0;
  const archivedAgents = summary.data?.archivedAgents ?? 0;
  const total = archivedWorkspaces + archivedAgents;
  const pad = layout.compact ? 16 : 24;

  const countParts: string[] = [];
  if (archivedWorkspaces > 0) {
    countParts.push(`${archivedWorkspaces} archived ${archivedWorkspaces === 1 ? "workspace" : "workspaces"}`);
  }
  if (archivedAgents > 0) {
    countParts.push(`${archivedAgents} archived ${archivedAgents === 1 ? "agent" : "agents"}`);
  }

  return (
    <View style={{ flex: 1, padding: pad, gap: 16, backgroundColor: c.surface0 }}>
      <View style={{ gap: 6 }}>
        <Text style={{ color: c.foreground, fontSize: theme.fontSize?.xl ?? 20, fontWeight: "600" }}>
          Empty Archive Trash
        </Text>
        <Text style={{ color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>
          Permanently delete all archived agents and workspaces. Active workspaces and local repository files are never touched.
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
            Scanning archived items...
          </Text>
        ) : summary.error ? (
          <Text style={{ color: c.statusDanger, fontSize: theme.fontSize?.base ?? 14 }}>
            Failed to load archive summary:{" "}
            {summary.error instanceof Error ? summary.error.message : String(summary.error)}
          </Text>
        ) : (
          <>
            <Text style={{ color: c.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "500" }}>
              {total === 0 ? "Archive trash is already empty." : countParts.join(" · ")}
            </Text>
            <Text style={{ color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>
              Active workspaces preserved: {summary.data?.activeWorkspaces ?? 0}
            </Text>
          </>
        )}

        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          {confirming ? (
            <>
              <Pressable
                accessibilityRole="button"
                disabled={emptyMutation.isPending}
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
                disabled={emptyMutation.isPending}
                onPress={() => emptyMutation.mutate()}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  borderRadius: 8,
                  backgroundColor: c.statusDanger,
                  opacity: emptyMutation.isPending ? 0.6 : 1,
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
              disabled={total === 0 || summary.isLoading || emptyMutation.isPending}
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
                {total > 0 ? "Empty Archive" : "Emptied"}
              </Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}

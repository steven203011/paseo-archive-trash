import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RpcOutput } from "@getpaseo/plugin";
import type { archiveSummaryRpc, emptyArchiveRpc } from "../shared/trash";

const WORKSPACES_VERSIONED_RE = /^workspaces\.v(\d+)\.json$/i;
export const SERVER_BOOT_ID = randomUUID();

export interface WorkspaceRecord {
  workspaceId: string;
  title?: string | null;
  displayName?: string | null;
  archivedAt?: string | null;
  parentWorkspaceId?: string | null;
  [key: string]: unknown;
}

export interface ArchivedAgentFile {
  filePath: string;
  agentId: string;
  workspaceId: string | null;
  inArchivedWorkspace: boolean;
}

export interface ArchiveScanState {
  paseoHome: string;
  workspacesFile: string;
  allWorkspaces: WorkspaceRecord[];
  activeWorkspaces: WorkspaceRecord[];
  archivedWorkspaces: WorkspaceRecord[];
  activeWorkspaceIds: Set<string>;
  archivedWorkspaceIds: Set<string>;
  archivedAgentFiles: ArchivedAgentFile[];
  activeAgentIds: Set<string>;
}

export interface DaemonTransport {
  deleteAgent(agentId: string): Promise<"deleted" | "not_found">;
  scheduleRestart(reason: string): Promise<void>;
  close(): void;
}

let inFlightEmpty: Promise<RpcOutput<typeof emptyArchiveRpc>> | null = null;

export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PASEO_HOME?.trim();
  if (!raw) return path.join(os.homedir(), ".paseo");
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Auto-selects the highest versioned `workspaces.vN.json`, falling back to legacy `workspaces.json`. */
export async function resolveWorkspacesFile(paseoHome: string): Promise<string> {
  const projectsDir = path.join(paseoHome, "projects");
  let entries;
  try {
    entries = await fs.readdir(projectsDir, { withFileTypes: true });
  } catch {
    throw new Error(`Paseo projects directory not found: ${projectsDir}`);
  }

  const versioned: Array<{ version: number; filePath: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = WORKSPACES_VERSIONED_RE.exec(entry.name);
    if (match) {
      versioned.push({
        version: Number(match[1]),
        filePath: path.join(projectsDir, entry.name),
      });
    }
  }
  if (versioned.length > 0) {
    versioned.sort((a, b) => b.version - a.version);
    return versioned[0].filePath;
  }

  const legacy = path.join(projectsDir, "workspaces.json");
  try {
    await fs.access(legacy);
    return legacy;
  } catch {
    throw new Error(`Workspace registry file (workspaces.v*.json or workspaces.json) not found in ${projectsDir}`);
  }
}

async function walkJsonFiles(rootDir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkJsonFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      out.push(full);
    }
  }
  out.sort();
  return out;
}

export async function scanArchiveState(paseoHome: string): Promise<ArchiveScanState> {
  const workspacesFile = await resolveWorkspacesFile(paseoHome);
  const rawWs = await fs.readFile(workspacesFile, "utf8");
  const parsedWs: unknown = JSON.parse(rawWs);
  if (!Array.isArray(parsedWs)) {
    throw new Error(`Invalid ${path.basename(workspacesFile)} format (expected an array)`);
  }

  const allWorkspaces = parsedWs as WorkspaceRecord[];
  const activeWorkspaces: WorkspaceRecord[] = [];
  const archivedWorkspaces: WorkspaceRecord[] = [];
  const activeWorkspaceIds = new Set<string>();
  const archivedWorkspaceIds = new Set<string>();

  for (const ws of allWorkspaces) {
    if (!ws || typeof ws.workspaceId !== "string" || !ws.workspaceId) {
      throw new Error(`${path.basename(workspacesFile)} contains a record missing workspaceId`);
    }
    if (typeof ws.archivedAt === "string" && ws.archivedAt.trim().length > 0) {
      archivedWorkspaces.push(ws);
      archivedWorkspaceIds.add(ws.workspaceId);
    } else {
      activeWorkspaces.push(ws);
      activeWorkspaceIds.add(ws.workspaceId);
    }
  }

  const agentsDir = path.join(paseoHome, "agents");
  const agentPaths = await walkJsonFiles(agentsDir);
  const archivedAgentFiles: ArchivedAgentFile[] = [];
  const activeAgentIds = new Set<string>();

  for (const fp of agentPaths) {
    let raw: string;
    try {
      raw = await fs.readFile(fp, "utf8");
    } catch {
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const agentId =
      (typeof obj.id === "string" && obj.id) ||
      (typeof obj.agentId === "string" && obj.agentId) ||
      path.basename(fp, ".json");
    const workspaceId = typeof obj.workspaceId === "string" ? obj.workspaceId : null;
    const isSelfArchived =
      (typeof obj.archivedAt === "string" && obj.archivedAt.trim().length > 0) ||
      obj.archived === true;
    const inArchivedWorkspace = workspaceId !== null && archivedWorkspaceIds.has(workspaceId);

    if (inArchivedWorkspace || isSelfArchived) {
      archivedAgentFiles.push({ filePath: fp, agentId, workspaceId, inArchivedWorkspace });
    } else if (workspaceId !== null && activeWorkspaceIds.has(workspaceId)) {
      activeAgentIds.add(agentId);
    }
  }

  return {
    paseoHome,
    workspacesFile,
    allWorkspaces,
    activeWorkspaces,
    archivedWorkspaces,
    activeWorkspaceIds,
    archivedWorkspaceIds,
    archivedAgentFiles,
    activeAgentIds,
  };
}

export async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `${path.basename(filePath)}.${randomUUID()}.tmp`);
  const content = `${JSON.stringify(data, null, 2)}\n`;
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tmpPath, "w");
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/** Keeps a single rolling backup of `projects/` before modifying `workspaces.vN.json`. */
export async function saveRollingProjectsBackup(
  paseoHome: string,
  workspacesFile: string,
): Promise<string> {
  const backupRoot = `${paseoHome}-backups`;
  const latestDir = path.join(backupRoot, "archive-trash-latest");
  const stagingDir = path.join(backupRoot, `archive-trash-staging-${Date.now()}`);
  const prevDir = path.join(backupRoot, `archive-trash-prev-${Date.now()}`);

  await fs.mkdir(backupRoot, { recursive: true });
  await fs.cp(path.join(paseoHome, "projects"), path.join(stagingDir, "projects"), {
    recursive: true,
  });

  const copiedWs = path.join(stagingDir, "projects", path.basename(workspacesFile));
  const stat = await fs.stat(copiedWs);
  if (stat.size === 0) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw new Error("Backup verification failed: workspace backup file is empty");
  }

  let hadLatest = false;
  try {
    await fs.rename(latestDir, prevDir);
    hadLatest = true;
  } catch {
    hadLatest = false;
  }

  try {
    await fs.rename(stagingDir, latestDir);
  } catch (error) {
    if (hadLatest) {
      await fs.rename(prevDir, latestDir).catch(() => {});
    }
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  if (hadLatest) {
    await fs.rm(prevDir, { recursive: true, force: true }).catch(() => {});
  }
  return latestDir;
}

export async function restoreProjectsBackup(paseoHome: string, backupDir: string): Promise<void> {
  const srcProjects = path.join(backupDir, "projects");
  const dstProjects = path.join(paseoHome, "projects");
  const entries = await fs.readdir(srcProjects, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile()) {
      await fs.copyFile(path.join(srcProjects, entry.name), path.join(dstProjects, entry.name));
    }
  }
}

export async function rewriteWorkspacesWithoutArchived(
  state: ArchiveScanState,
): Promise<{ backupDir: string; deletedWorkspaces: number }> {
  const backupDir = await saveRollingProjectsBackup(state.paseoHome, state.workspacesFile);

  const cleanedActive = state.activeWorkspaces.map((ws) => {
    const copy: WorkspaceRecord = { ...ws };
    if (copy.parentWorkspaceId && state.archivedWorkspaceIds.has(copy.parentWorkspaceId)) {
      delete copy.parentWorkspaceId;
    }
    return copy;
  });

  try {
    await atomicWriteJson(state.workspacesFile, cleanedActive);

    // Read-back invariant verification
    const after = await scanArchiveState(state.paseoHome);
    if (after.archivedWorkspaces.length !== 0) {
      throw new Error(
        `Read-back verification failed: ${pluralize(after.archivedWorkspaces.length, "archived workspace")} still remain`,
      );
    }
    if (after.activeWorkspaceIds.size !== state.activeWorkspaceIds.size) {
      throw new Error("Read-back verification failed: active workspace count changed");
    }
    for (const id of state.activeWorkspaceIds) {
      if (!after.activeWorkspaceIds.has(id)) {
        throw new Error(`Read-back verification failed: active workspace ${id} is missing`);
      }
    }
  } catch (error) {
    await restoreProjectsBackup(state.paseoHome, backupDir).catch(() => {});
    throw error;
  }

  return { backupDir, deletedWorkspaces: state.archivedWorkspaces.length };
}

async function resolveLocalDaemonEndpoint(
  paseoHome: string,
): Promise<{ wsUrl: string; credential: string | null }> {
  let listen = "127.0.0.1:6767";
  try {
    const pidRaw = await fs.readFile(path.join(paseoHome, "paseo.pid"), "utf8");
    const pidObj = JSON.parse(pidRaw) as { listen?: unknown };
    if (typeof pidObj.listen === "string" && pidObj.listen.trim()) {
      listen = pidObj.listen.trim();
    }
  } catch {
    // Fall back to default local listen address.
  }
  let credential: string | null = null;
  try {
    const rawCred = (await fs.readFile(path.join(paseoHome, "local-credential"), "utf8")).trim();
    if (rawCred) credential = rawCred;
  } catch {
    // Standalone daemons without local-credential allow unauthenticated loopback connections.
  }
  return { wsUrl: `ws://${listen}/ws`, credential };
}

interface DaemonWsSession {
  request(
    message: Record<string, unknown>,
    matchResponse: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

interface MinimalWebSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}

type MinimalWebSocketCtor = new (url: string, protocols?: string | string[]) => MinimalWebSocket;

async function openDaemonWsSession(paseoHome: string): Promise<DaemonWsSession> {
  const { wsUrl, credential } = await resolveLocalDaemonEndpoint(paseoHome);
  const WsCtor = (globalThis as { WebSocket?: MinimalWebSocketCtor }).WebSocket;
  if (typeof WsCtor !== "function") {
    throw new Error("Built-in WebSocket is not available in this runtime");
  }

  return new Promise<DaemonWsSession>((resolve, reject) => {
    const ws = credential
      ? new WsCtor(wsUrl, [`paseo.bearer.${credential}`])
      : new WsCtor(wsUrl);
    let ready = false;
    const pending: Array<{
      match: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];

    const failAll = (err: Error) => {
      while (pending.length > 0) {
        const item = pending.shift()!;
        clearTimeout(item.timer);
        item.reject(err);
      }
    };

    const connectTimer = setTimeout(() => {
      if (!ready) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error("Timed out connecting to local Paseo daemon"));
      }
    }, 6000);

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: "hello",
          protocolVersion: 1,
          clientId: `plugin-archive-trash-${randomUUID().slice(0, 8)}`,
          clientType: "cli",
          capabilities: {},
        }),
      );
    };

    ws.onmessage = (event) => {
      let envelope: Record<string, unknown>;
      try {
        envelope = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (envelope.type === "hello.rejected") {
        clearTimeout(connectTimer);
        reject(new Error(`Local daemon rejected connection: ${String(envelope.reason ?? "rejected")}`));
        return;
      }
      if (envelope.type !== "session" || typeof envelope.message !== "object" || !envelope.message) {
        return;
      }
      const inner = envelope.message as Record<string, unknown>;

      if (!ready && inner.type === "status") {
        ready = true;
        clearTimeout(connectTimer);
        resolve({
          request(message, matchResponse, timeoutMs = 15000) {
            return new Promise<Record<string, unknown>>((reqResolve, reqReject) => {
              const timer = setTimeout(() => {
                const idx = pending.findIndex((p) => p.resolve === reqResolve);
                if (idx >= 0) pending.splice(idx, 1);
                reqReject(new Error(`Local daemon request timed out: ${String(message.type)}`));
              }, timeoutMs);
              pending.push({ match: matchResponse, resolve: reqResolve, reject: reqReject, timer });
              ws.send(JSON.stringify({ type: "session", message }));
            });
          },
          close() {
            try {
              ws.close();
            } catch {
              // ignore
            }
          },
        });
        return;
      }

      for (let i = 0; i < pending.length; i++) {
        if (pending[i].match(inner)) {
          const item = pending.splice(i, 1)[0];
          clearTimeout(item.timer);
          item.resolve(inner);
          break;
        }
      }
    };

    ws.onerror = () => {
      const err = new Error("Local Paseo daemon WebSocket error");
      clearTimeout(connectTimer);
      if (!ready) reject(err);
      else failAll(err);
    };

    ws.onclose = () => {
      clearTimeout(connectTimer);
      const err = new Error("Local Paseo daemon connection closed");
      if (!ready) reject(err);
      else failAll(err);
    };
  });
}

export function createLocalDaemonTransport(paseoHome: string): DaemonTransport {
  let sessionPromise: Promise<DaemonWsSession> | null = null;
  const getSession = () => {
    if (!sessionPromise) {
      sessionPromise = openDaemonWsSession(paseoHome);
    }
    return sessionPromise;
  };

  return {
    async deleteAgent(agentId: string): Promise<"deleted" | "not_found"> {
      const session = await getSession();
      const requestId = `del-${randomUUID()}`;
      const res = await session.request(
        { type: "delete_agent_request", agentId, requestId },
        (msg) => {
          const payload = msg.payload as Record<string, unknown> | undefined;
          return (
            payload?.requestId === requestId &&
            (msg.type === "agent_deleted" ||
              msg.type === "delete_agent_failed" ||
              msg.type === "rpc_error" ||
              msg.type === "error")
          );
        },
        20000,
      );
      if (res.type === "agent_deleted") {
        return "deleted";
      }
      const payload = res.payload as Record<string, unknown> | undefined;
      const errText = String(payload?.error ?? payload?.message ?? "delete_agent_failed");
      if (/not\s*found|does\s*not\s*exist|unknown\s*agent/i.test(errText)) {
        return "not_found";
      }
      throw new Error(`Failed to delete archived agent ${agentId}: ${errText}`);
    },
    async scheduleRestart(reason: string): Promise<void> {
      setTimeout(() => {
        void (async () => {
          let session: DaemonWsSession | null = null;
          try {
            session = await getSession();
            const requestId = `rst-${randomUUID()}`;
            await session
              .request(
                { type: "restart_server_request", reason, requestId, killTerminals: false },
                (msg) => {
                  const payload = msg.payload as Record<string, unknown> | undefined;
                  return (
                    msg.type === "status" &&
                    payload?.status === "restart_requested" &&
                    payload?.requestId === requestId
                  );
                },
                5000,
              )
              .catch(() => {});
          } catch (error) {
            console.error("[paseo-archive-trash] scheduled daemon restart failed:", error);
          } finally {
            session?.close();
          }
        })();
      }, 150);
    },
    close(): void {
      if (sessionPromise) {
        const pending = sessionPromise;
        sessionPromise = null;
        void pending.then((s) => s.close()).catch(() => {});
      }
    },
  };
}

async function listRunningActiveAgents(
  paseo: PluginHandlerContext["paseo"],
  archivedWorkspaceIds: Set<string>,
): Promise<string[]> {
  try {
    const res = await paseo.agents.list({ includeBackground: true });
    const running: string[] = [];
    for (const entry of res.entries) {
      const a = entry.agent;
      if (a.archivedAt) continue;
      if (a.workspaceId && archivedWorkspaceIds.has(a.workspaceId)) continue;
      if (a.status === "running" || a.status === "initializing") {
        running.push(a.title?.trim() || a.id.slice(0, 8));
      }
    }
    return running;
  } catch {
    return [];
  }
}

export async function getArchiveSummary(
  context: PluginHandlerContext,
  paseoHome: string = resolvePaseoHome(),
): Promise<RpcOutput<typeof archiveSummaryRpc>> {
  const state = await scanArchiveState(paseoHome);
  const runningActiveAgents = await listRunningActiveAgents(
    context.paseo,
    state.archivedWorkspaceIds,
  );
  return {
    archivedWorkspaces: state.archivedWorkspaces.length,
    archivedAgents: state.archivedAgentFiles.length,
    activeWorkspaces: state.activeWorkspaces.length,
    workspacesFile: path.basename(state.workspacesFile),
    runningActiveAgents,
    serverBootId: SERVER_BOOT_ID,
  };
}

export async function emptyArchiveTrashCore(options: {
  paseoHome: string;
  runningActiveAgents: string[];
  transport: DaemonTransport;
  bootId?: string;
}): Promise<RpcOutput<typeof emptyArchiveRpc>> {
  const { paseoHome, runningActiveAgents, transport, bootId = SERVER_BOOT_ID } = options;
  const state = await scanArchiveState(paseoHome);

  if (state.archivedWorkspaces.length === 0 && state.archivedAgentFiles.length === 0) {
    return {
      status: "empty",
      deletedWorkspaces: 0,
      deletedAgents: 0,
      restarting: false,
      runningAgents: [],
      backupDir: null,
      message: "Archive trash is already empty.",
      serverBootId: bootId,
    };
  }

  // Only block on active running agents when archived workspaces require a daemon worker reload.
  if (state.archivedWorkspaces.length > 0 && runningActiveAgents.length > 0) {
    return {
      status: "blocked_running",
      deletedWorkspaces: 0,
      deletedAgents: 0,
      restarting: false,
      runningAgents: runningActiveAgents,
      backupDir: null,
      message: `Active agent(s) still running (${runningActiveAgents.join(", ")}). Wait for them to finish before emptying archived workspaces.`,
      serverBootId: bootId,
    };
  }

  // 1. Delete all archived agents via Paseo native delete_agent_request (cleans JSON + paseo.db safely).
  let deletedAgents = 0;
  let deletedWorkspaces = 0;
  let backupDir: string | null = null;
  let restarting = false;

  try {
    for (const item of state.archivedAgentFiles) {
      const outcome = await transport.deleteAgent(item.agentId);
      if (outcome === "not_found") {
        // Orphan archived JSON file no longer tracked in daemon memory
        await fs.unlink(item.filePath).catch(() => {});
      }
      deletedAgents++;
    }

    // Clean up any empty subfolders under ~/.paseo/agents
    const agentsDir = path.join(paseoHome, "agents");
    try {
      const subdirs = await fs.readdir(agentsDir, { withFileTypes: true });
      for (const d of subdirs) {
        if (!d.isDirectory()) continue;
        const full = path.join(agentsDir, d.name);
        const children = await fs.readdir(full);
        if (children.length === 0) {
          await fs.rmdir(full).catch(() => {});
        }
      }
    } catch {
      // ignore cleanup error
    }

    // 2. If there are archived workspaces, backup + atomically strip from workspaces.vN.json + schedule daemon worker restart.
    if (state.archivedWorkspaces.length > 0) {
      const wsRes = await rewriteWorkspacesWithoutArchived(state);
      deletedWorkspaces = wsRes.deletedWorkspaces;
      backupDir = wsRes.backupDir;
      restarting = true;
      await transport.scheduleRestart("archive_trash_empty");
    }
  } finally {
    if (!restarting) {
      transport.close();
    }
  }

  const parts: string[] = [];
  if (deletedWorkspaces > 0) parts.push(pluralize(deletedWorkspaces, "workspace"));
  if (deletedAgents > 0) parts.push(pluralize(deletedAgents, "agent"));
  const summaryText = parts.join(" and ");

  return {
    status: "ok",
    deletedWorkspaces,
    deletedAgents,
    restarting,
    runningAgents: [],
    backupDir,
    message: restarting
      ? `Permanently deleted ${summaryText}. Reconnecting to refresh...`
      : `Permanently deleted ${summaryText}.`,
    serverBootId: bootId,
  };
}

export async function emptyArchiveTrash(
  context: PluginHandlerContext,
  paseoHome: string = resolvePaseoHome(),
): Promise<RpcOutput<typeof emptyArchiveRpc>> {
  if (inFlightEmpty) return inFlightEmpty;
  inFlightEmpty = (async () => {
    const state = await scanArchiveState(paseoHome);
    const runningActiveAgents = await listRunningActiveAgents(
      context.paseo,
      state.archivedWorkspaceIds,
    );
    const transport = createLocalDaemonTransport(paseoHome);
    return emptyArchiveTrashCore({ paseoHome, runningActiveAgents, transport });
  })().finally(() => {
    inFlightEmpty = null;
  });
  return inFlightEmpty;
}

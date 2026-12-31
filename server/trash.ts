import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext, PluginNotifications } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  archiveSummaryRpc,
  cancelScheduledEmptyRpc,
  emptyArchiveRpc,
  lastScheduledEventSchema,
  scheduledEmptySchema,
} from "../shared/trash";
import type { z } from "zod";

const WORKSPACES_VERSIONED_RE = /^workspaces\.v(\d+)\.json$/i;
export const SERVER_BOOT_ID = randomUUID();
export const DEFAULT_IDLE_GRACE_MS = 8_000;
export const DEFAULT_IDLE_POLL_MS = 10_000;
export const DEFAULT_IDLE_MAX_WAIT_MS = 2 * 60 * 60 * 1000;

export type ScheduledEmptySnapshot = z.infer<typeof scheduledEmptySchema>;
export type LastScheduledEvent = z.infer<typeof lastScheduledEventSchema>;
export type EmptyArchiveMode = NonNullable<RpcInput<typeof emptyArchiveRpc>["mode"]>;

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

export type ArchiveStorageKind = "json" | "sqlite";

export interface ArchiveScanState {
  paseoHome: string;
  storageKind: ArchiveStorageKind;
  workspacesFile: string;
  allWorkspaces: WorkspaceRecord[];
  activeWorkspaces: WorkspaceRecord[];
  archivedWorkspaces: WorkspaceRecord[];
  activeWorkspaceIds: Set<string>;
  archivedWorkspaceIds: Set<string>;
  archivedAgentFiles: ArchivedAgentFile[];
  activeAgentIds: Set<string>;
}

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): { changes: number | bigint };
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean; timeout?: number },
  ) => SqliteDatabase;
}

interface SqliteWorkspaceRow {
  workspace_id: string;
  project_id: string | null;
  background: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  record_json: string;
}

interface SqliteWorkspacesBackup {
  version: 1;
  dbPath: string;
  backedUpAt: string;
  deletedRows: SqliteWorkspaceRow[];
  modifiedActiveRows: Array<{ workspace_id: string; record_json: string }>;
}

function loadNodeSqlite(): NodeSqliteModule {
  const getBuiltin = (
    process as unknown as { getBuiltinModule?: (id: string) => unknown }
  ).getBuiltinModule;
  const mod = typeof getBuiltin === "function" ? getBuiltin("node:sqlite") : undefined;
  if (mod && typeof (mod as NodeSqliteModule).DatabaseSync === "function") {
    return mod as NodeSqliteModule;
  }
  throw new Error(
    "Built-in node:sqlite is unavailable in this Node.js runtime (Paseo 0.23+ requires Node 22.5+)",
  );
}

function openSqliteDb(dbPath: string, readOnly: boolean): SqliteDatabase {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbPath, { readOnly, timeout: 5000 });
  if (!readOnly) {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  }
  return db;
}

function sqliteHasTable(db: SqliteDatabase, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return row !== undefined;
}

function sqliteHasLegacyImportMarker(db: SqliteDatabase): boolean {
  if (!sqliteHasTable(db, "workspace_registry_meta")) return false;
  const row = db
    .prepare("SELECT value FROM workspace_registry_meta WHERE key = 'legacy_json_import_v1'")
    .get();
  return typeof row?.value === "string" && row.value.length > 0;
}

export interface DaemonTransport {
  deleteAgent(agentId: string): Promise<"deleted" | "not_found">;
  scheduleRestart(reason: string): Promise<void>;
  close(): void;
}

export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PASEO_HOME?.trim();
  if (!raw) return path.join(os.homedir(), ".paseo");
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

export function formatRunningAgentsEn(runningAgents: string[]): string {
  if (runningAgents.length === 0) return "active tasks";
  if (runningAgents.length === 1) return `"${runningAgents[0]}"`;
  if (runningAgents.length === 2) return `"${runningAgents[0]}" and "${runningAgents[1]}"`;
  return `"${runningAgents[0]}", "${runningAgents[1]}", and ${runningAgents.length - 2} more`;
}

export function formatCountEn(workspaces: number, agents: number): string {
  const parts: string[] = [];
  if (workspaces > 0) parts.push(`${plural(workspaces, "archived workspace")}`);
  if (agents > 0) parts.push(`${plural(agents, "archived agent")}`);
  return parts.join(" and ") || "0 archived items";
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

async function tryResolveJsonWorkspacesFile(paseoHome: string): Promise<string | null> {
  try {
    return await resolveWorkspacesFile(paseoHome);
  } catch {
    return null;
  }
}

export async function resolveArchiveStorage(
  paseoHome: string,
): Promise<{ kind: ArchiveStorageKind; filePath: string }> {
  const dbPath = path.join(paseoHome, "paseo.db");
  let hasDb = false;
  try {
    await fs.access(dbPath);
    hasDb = true;
  } catch {
    hasDb = false;
  }

  const jsonPath = await tryResolveJsonWorkspacesFile(paseoHome);

  if (hasDb) {
    let db: SqliteDatabase | null = null;
    try {
      db = openSqliteDb(dbPath, true);
      if (sqliteHasTable(db, "workspaces") && (!jsonPath || sqliteHasLegacyImportMarker(db))) {
        return { kind: "sqlite", filePath: dbPath };
      }
    } finally {
      db?.close();
    }
  }

  if (jsonPath) {
    return { kind: "json", filePath: jsonPath };
  }

  throw new Error(
    `Workspace registry (paseo.db or workspaces.v*.json) not found in ${paseoHome}`,
  );
}

function scanSqliteArchiveState(paseoHome: string, dbPath: string): ArchiveScanState {
  const db = openSqliteDb(dbPath, true);
  try {
    const wsRows = db
      .prepare("SELECT workspace_id, archived_at, record_json FROM workspaces ORDER BY rowid")
      .all();

    const allWorkspaces: WorkspaceRecord[] = [];
    const activeWorkspaces: WorkspaceRecord[] = [];
    const archivedWorkspaces: WorkspaceRecord[] = [];
    const activeWorkspaceIds = new Set<string>();
    const archivedWorkspaceIds = new Set<string>();

    for (const row of wsRows) {
      const workspaceId = typeof row.workspace_id === "string" ? row.workspace_id : "";
      if (!workspaceId) {
        throw new Error("paseo.db workspaces table contains a record missing workspace_id");
      }
      let parsed: WorkspaceRecord = { workspaceId };
      if (typeof row.record_json === "string" && row.record_json.length > 0) {
        try {
          const obj = JSON.parse(row.record_json) as Record<string, unknown>;
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed = { ...obj, workspaceId };
          }
        } catch {
          parsed = { workspaceId };
        }
      }
      const archivedAt =
        typeof row.archived_at === "string" && row.archived_at.trim().length > 0
          ? row.archived_at
          : null;
      parsed.archivedAt = archivedAt;
      allWorkspaces.push(parsed);

      if (archivedAt !== null) {
        archivedWorkspaces.push(parsed);
        archivedWorkspaceIds.add(workspaceId);
      } else {
        activeWorkspaces.push(parsed);
        activeWorkspaceIds.add(workspaceId);
      }
    }

    const archivedAgentFiles: ArchivedAgentFile[] = [];
    const activeAgentIds = new Set<string>();

    if (sqliteHasTable(db, "agents")) {
      const agentRows = db
        .prepare("SELECT id, workspace_id, archived_at, internal FROM agents")
        .all();
      for (const row of agentRows) {
        const agentId = typeof row.id === "string" ? row.id : "";
        if (!agentId) continue;
        const workspaceId = typeof row.workspace_id === "string" ? row.workspace_id : null;
        const isInternal = Number(row.internal ?? 0) === 1;
        const isSelfArchived =
          typeof row.archived_at === "string" && row.archived_at.trim().length > 0;
        const inArchivedWorkspace = workspaceId !== null && archivedWorkspaceIds.has(workspaceId);

        if (inArchivedWorkspace || (isSelfArchived && !isInternal)) {
          archivedAgentFiles.push({
            filePath: "",
            agentId,
            workspaceId,
            inArchivedWorkspace,
          });
        } else if (!isInternal && workspaceId !== null && activeWorkspaceIds.has(workspaceId)) {
          activeAgentIds.add(agentId);
        }
      }
    }

    return {
      paseoHome,
      storageKind: "sqlite",
      workspacesFile: dbPath,
      allWorkspaces,
      activeWorkspaces,
      archivedWorkspaces,
      activeWorkspaceIds,
      archivedWorkspaceIds,
      archivedAgentFiles,
      activeAgentIds,
    };
  } finally {
    db.close();
  }
}

export async function scanArchiveState(paseoHome: string): Promise<ArchiveScanState> {
  const storage = await resolveArchiveStorage(paseoHome);
  if (storage.kind === "sqlite") {
    return scanSqliteArchiveState(paseoHome, storage.filePath);
  }

  const workspacesFile = storage.filePath;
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
    storageKind: "json",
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

async function saveRollingSqliteBackup(
  paseoHome: string,
  payload: SqliteWorkspacesBackup,
): Promise<string> {
  const backupRoot = `${paseoHome}-backups`;
  const latestDir = path.join(backupRoot, "archive-trash-latest");
  const stagingDir = path.join(backupRoot, `archive-trash-staging-${Date.now()}`);
  const prevDir = path.join(backupRoot, `archive-trash-prev-${Date.now()}`);

  await fs.mkdir(stagingDir, { recursive: true });
  const backupFile = path.join(stagingDir, "sqlite-workspaces-backup.json");
  await atomicWriteJson(backupFile, payload);

  const stat = await fs.stat(backupFile);
  if (stat.size === 0) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw new Error("Backup verification failed: SQLite workspace backup file is empty");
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

function restoreSqliteWorkspacesBackup(dbPath: string, backup: SqliteWorkspacesBackup): void {
  const db = openSqliteDb(dbPath, false);
  try {
    db.exec("BEGIN IMMEDIATE");
    const insertRow = db.prepare(
      "INSERT OR REPLACE INTO workspaces (workspace_id, project_id, background, created_at, updated_at, archived_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const row of backup.deletedRows) {
      insertRow.run(
        row.workspace_id,
        row.project_id,
        row.background,
        row.created_at,
        row.updated_at,
        row.archived_at,
        row.record_json,
      );
    }
    const restoreActive = db.prepare(
      "UPDATE workspaces SET record_json = ? WHERE workspace_id = ? AND archived_at IS NULL",
    );
    for (const row of backup.modifiedActiveRows) {
      restoreActive.run(row.record_json, row.workspace_id);
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback error
    }
    throw error;
  } finally {
    db.close();
  }
}

async function verifyWorkspaceDeletionInvariants(
  state: ArchiveScanState,
  idsToDelete: Set<string>,
  keptArchivedIds: Set<string>,
): Promise<void> {
  const after = await scanArchiveState(state.paseoHome);
  for (const deletedId of idsToDelete) {
    if (after.activeWorkspaceIds.has(deletedId) || after.archivedWorkspaceIds.has(deletedId)) {
      throw new Error(`Read-back verification failed: deleted workspace ${deletedId} still exists`);
    }
  }
  if (after.activeWorkspaceIds.size !== state.activeWorkspaceIds.size) {
    throw new Error("Read-back verification failed: active workspace count changed");
  }
  for (const id of state.activeWorkspaceIds) {
    if (!after.activeWorkspaceIds.has(id)) {
      throw new Error(`Read-back verification failed: active workspace ${id} is missing`);
    }
  }
  if (after.archivedWorkspaceIds.size !== keptArchivedIds.size) {
    throw new Error("Read-back verification failed: retained archived workspace count mismatch");
  }
  for (const id of keptArchivedIds) {
    if (!after.archivedWorkspaceIds.has(id)) {
      throw new Error(`Read-back verification failed: unconfirmed archived workspace ${id} is missing`);
    }
  }
}

async function rewriteSqliteWorkspacesWithoutArchived(
  state: ArchiveScanState,
  idsToDelete: Set<string>,
  keptArchivedIds: Set<string>,
): Promise<{ backupDir: string | null; deletedWorkspaces: number }> {
  const dbPath = state.workspacesFile;
  const deletedRows: SqliteWorkspaceRow[] = [];
  const modifiedActiveRows: Array<{ workspace_id: string; record_json: string }> = [];
  const updatedActiveRows: Array<{ workspace_id: string; record_json: string }> = [];

  const readDb = openSqliteDb(dbPath, true);
  try {
    const selectArchived = readDb.prepare(
      "SELECT workspace_id, project_id, background, created_at, updated_at, archived_at, record_json FROM workspaces WHERE workspace_id = ? AND archived_at IS NOT NULL",
    );
    for (const id of idsToDelete) {
      const row = selectArchived.get(id);
      if (row) {
        deletedRows.push({
          workspace_id: String(row.workspace_id),
          project_id: typeof row.project_id === "string" ? row.project_id : null,
          background: Number(row.background ?? 0),
          created_at: String(row.created_at ?? ""),
          updated_at: String(row.updated_at ?? ""),
          archived_at: typeof row.archived_at === "string" ? row.archived_at : null,
          record_json: String(row.record_json ?? "{}"),
        });
      }
    }

    if (deletedRows.length === 0) {
      return { backupDir: null, deletedWorkspaces: 0 };
    }

    const activeRows = readDb
      .prepare("SELECT workspace_id, record_json FROM workspaces WHERE archived_at IS NULL")
      .all();
    for (const row of activeRows) {
      const wsId = typeof row.workspace_id === "string" ? row.workspace_id : "";
      const rawJson = typeof row.record_json === "string" ? row.record_json : "";
      if (!wsId || !rawJson) continue;
      try {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        if (
          typeof parsed.parentWorkspaceId === "string" &&
          idsToDelete.has(parsed.parentWorkspaceId)
        ) {
          modifiedActiveRows.push({ workspace_id: wsId, record_json: rawJson });
          const next = { ...parsed };
          delete next.parentWorkspaceId;
          updatedActiveRows.push({ workspace_id: wsId, record_json: JSON.stringify(next) });
        }
      } catch {
        // leave unparseable active record_json untouched
      }
    }
  } finally {
    readDb.close();
  }

  const backupPayload: SqliteWorkspacesBackup = {
    version: 1,
    dbPath,
    backedUpAt: new Date().toISOString(),
    deletedRows,
    modifiedActiveRows,
  };
  const backupDir = await saveRollingSqliteBackup(state.paseoHome, backupPayload);

  let deletedWorkspaces = 0;
  const writeDb = openSqliteDb(dbPath, false);
  try {
    writeDb.exec("BEGIN IMMEDIATE");
    const deleteStmt = writeDb.prepare(
      "DELETE FROM workspaces WHERE workspace_id = ? AND archived_at IS NOT NULL",
    );
    for (const row of deletedRows) {
      const res = deleteStmt.run(row.workspace_id);
      deletedWorkspaces += Number(res.changes ?? 0);
    }
    const updateActiveStmt = writeDb.prepare(
      "UPDATE workspaces SET record_json = ? WHERE workspace_id = ? AND archived_at IS NULL",
    );
    for (const row of updatedActiveRows) {
      updateActiveStmt.run(row.record_json, row.workspace_id);
    }
    writeDb.exec("COMMIT");
  } catch (error) {
    try {
      writeDb.exec("ROLLBACK");
    } catch {
      // ignore rollback error
    }
    throw error;
  } finally {
    writeDb.close();
  }

  try {
    await verifyWorkspaceDeletionInvariants(state, idsToDelete, keptArchivedIds);
  } catch (error) {
    try {
      restoreSqliteWorkspacesBackup(dbPath, backupPayload);
    } catch {
      // ignore secondary restore error
    }
    throw error;
  }

  return { backupDir, deletedWorkspaces };
}

export async function rewriteWorkspacesWithoutArchived(
  state: ArchiveScanState,
  allowedWorkspaceIds?: Set<string>,
): Promise<{ backupDir: string | null; deletedWorkspaces: number }> {
  const idsToDelete = new Set<string>();
  for (const id of state.archivedWorkspaceIds) {
    if (!allowedWorkspaceIds || allowedWorkspaceIds.has(id)) {
      idsToDelete.add(id);
    }
  }
  if (idsToDelete.size === 0) {
    return { backupDir: null, deletedWorkspaces: 0 };
  }

  const keptArchivedIds = new Set<string>();
  for (const id of state.archivedWorkspaceIds) {
    if (!idsToDelete.has(id)) {
      keptArchivedIds.add(id);
    }
  }

  if (state.storageKind === "sqlite") {
    return rewriteSqliteWorkspacesWithoutArchived(state, idsToDelete, keptArchivedIds);
  }

  const backupDir = await saveRollingProjectsBackup(state.paseoHome, state.workspacesFile);

  const keptRecords: WorkspaceRecord[] = [];
  for (const ws of state.allWorkspaces) {
    if (idsToDelete.has(ws.workspaceId)) continue;
    const copy: WorkspaceRecord = { ...ws };
    if (copy.parentWorkspaceId && idsToDelete.has(copy.parentWorkspaceId)) {
      delete copy.parentWorkspaceId;
    }
    keptRecords.push(copy);
  }

  try {
    await atomicWriteJson(state.workspacesFile, keptRecords);
    await verifyWorkspaceDeletionInvariants(state, idsToDelete, keptArchivedIds);
  } catch (error) {
    await restoreProjectsBackup(state.paseoHome, backupDir).catch(() => {});
    throw error;
  }

  return { backupDir, deletedWorkspaces: idsToDelete.size };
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

async function listRunningActiveAgentsStrict(
  paseo: PluginHandlerContext["paseo"],
  archivedWorkspaceIds: Set<string>,
): Promise<string[]> {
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
}

async function listRunningActiveAgentsSafe(
  paseo: PluginHandlerContext["paseo"],
  archivedWorkspaceIds: Set<string>,
): Promise<string[]> {
  try {
    return await listRunningActiveAgentsStrict(paseo, archivedWorkspaceIds);
  } catch {
    return [];
  }
}

function deleteOrphanSqliteAgent(dbPath: string, agentId: string): void {
  const db = openSqliteDb(dbPath, false);
  try {
    if (!sqliteHasTable(db, "agents")) return;
    db.exec("BEGIN IMMEDIATE");
    const row = db
      .prepare(
        "SELECT a.id FROM agents a LEFT JOIN workspaces w ON a.workspace_id = w.workspace_id WHERE a.id = ? AND (a.archived_at IS NOT NULL OR w.archived_at IS NOT NULL)",
      )
      .get(agentId);
    if (row) {
      if (sqliteHasTable(db, "timeline_scopes")) {
        db.prepare("DELETE FROM timeline_scopes WHERE agent_id = ?").run(agentId);
      }
      if (sqliteHasTable(db, "agent_message_queue_recipients")) {
        db.prepare("DELETE FROM agent_message_queue_recipients WHERE recipient_id = ?").run(agentId);
      }
      if (sqliteHasTable(db, "agent_subscriptions")) {
        db.prepare(
          "DELETE FROM agent_subscriptions WHERE subscriber_agent_id = ? OR target_agent_id = ?",
        ).run(agentId, agentId);
      }
      if (sqliteHasTable(db, "message_receipts")) {
        db.prepare("DELETE FROM message_receipts WHERE agent_id = ?").run(agentId);
      }
      db.prepare("DELETE FROM agents WHERE id = ?").run(agentId);
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback error
    }
    throw error;
  } finally {
    db.close();
  }
}

async function deleteArchivedAgentFiles(
  state: ArchiveScanState,
  agentFiles: ArchivedAgentFile[],
  transport: DaemonTransport,
): Promise<number> {
  let deletedAgents = 0;
  for (const item of agentFiles) {
    const outcome = await transport.deleteAgent(item.agentId);
    if (outcome === "not_found") {
      if (state.storageKind === "sqlite") {
        deleteOrphanSqliteAgent(state.workspacesFile, item.agentId);
      } else if (item.filePath) {
        // Orphan archived JSON file no longer tracked in daemon memory
        await fs.unlink(item.filePath).catch(() => {});
      }
    }
    deletedAgents++;
  }

  if (deletedAgents > 0 && state.storageKind === "json") {
    const agentsDir = path.join(state.paseoHome, "agents");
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
  }

  return deletedAgents;
}

export async function emptyArchiveTrashCore(options: {
  paseoHome: string;
  runningActiveAgents: string[];
  transport: DaemonTransport;
  mode?: "all" | "agents_only";
  allowedWorkspaceIds?: Set<string>;
  allowedAgentIds?: Set<string>;
  beforeRestart?: (summary: { deletedWorkspaces: number; deletedAgents: number }) => Promise<void>;
  bootId?: string;
}): Promise<RpcOutput<typeof emptyArchiveRpc>> {
  const {
    paseoHome,
    runningActiveAgents,
    transport,
    mode = "all",
    allowedWorkspaceIds,
    allowedAgentIds,
    beforeRestart,
    bootId = SERVER_BOOT_ID,
  } = options;
  const state = await scanArchiveState(paseoHome);

  if (mode === "agents_only") {
    const targetAgents = allowedAgentIds
      ? state.archivedAgentFiles.filter((a) => allowedAgentIds.has(a.agentId))
      : state.archivedAgentFiles;
    const remainingWorkspaces = state.archivedWorkspaces.length;

    if (targetAgents.length === 0) {
      transport.close();
      return {
        status: "empty",
        deletedWorkspaces: 0,
        deletedAgents: 0,
        remainingWorkspaces,
        restarting: false,
        runningAgents: runningActiveAgents,
        backupDir: null,
        message:
          remainingWorkspaces > 0
            ? `No archived agents left to clear; ${plural(remainingWorkspaces, "archived workspace")} will remain until active tasks finish.`
            : "Archive is already empty.",
        serverBootId: bootId,
        scheduledEmpty: null,
      };
    }

    let deletedAgents = 0;
    try {
      deletedAgents = await deleteArchivedAgentFiles(state, targetAgents, transport);
    } finally {
      transport.close();
    }

    return {
      status: "ok",
      deletedWorkspaces: 0,
      deletedAgents,
      remainingWorkspaces,
      restarting: false,
      runningAgents: runningActiveAgents,
      backupDir: null,
      message:
        remainingWorkspaces > 0
          ? `Permanently removed ${plural(deletedAgents, "archived agent")} without restarting the daemon; ${plural(remainingWorkspaces, "archived workspace")} remaining.`
          : `Permanently removed ${plural(deletedAgents, "archived agent")}. Archive is empty.`,
      serverBootId: bootId,
      scheduledEmpty: null,
    };
  }

  const targetWorkspaceIds = new Set<string>();
  for (const id of state.archivedWorkspaceIds) {
    if (!allowedWorkspaceIds || allowedWorkspaceIds.has(id)) {
      targetWorkspaceIds.add(id);
    }
  }

  const targetAgents = allowedAgentIds
    ? state.archivedAgentFiles.filter(
        (a) =>
          allowedAgentIds.has(a.agentId) ||
          (a.workspaceId !== null && targetWorkspaceIds.has(a.workspaceId)),
      )
    : allowedWorkspaceIds
      ? state.archivedAgentFiles.filter(
          (a) => a.workspaceId !== null && targetWorkspaceIds.has(a.workspaceId),
        )
      : state.archivedAgentFiles;

  if (targetWorkspaceIds.size === 0 && targetAgents.length === 0) {
    transport.close();
    return {
      status: "empty",
      deletedWorkspaces: 0,
      deletedAgents: 0,
      remainingWorkspaces: state.archivedWorkspaces.length,
      restarting: false,
      runningAgents: [],
      backupDir: null,
      message: "Archive is already empty.",
      serverBootId: bootId,
      scheduledEmpty: null,
    };
  }

  // Only block on active running agents when archived workspaces require a daemon worker reload.
  if (targetWorkspaceIds.size > 0 && runningActiveAgents.length > 0) {
    transport.close();
    return {
      status: "blocked_running",
      deletedWorkspaces: 0,
      deletedAgents: 0,
      remainingWorkspaces: state.archivedWorkspaces.length,
      restarting: false,
      runningAgents: runningActiveAgents,
      backupDir: null,
      message: `Removing ${plural(targetWorkspaceIds.size, "archived workspace")} requires a Paseo daemon reload, paused to avoid interrupting ${formatRunningAgentsEn(runningActiveAgents)}. Clear archived agents now or schedule auto-empty when idle.`,
      serverBootId: bootId,
      scheduledEmpty: null,
    };
  }

  let deletedAgents = 0;
  let deletedWorkspaces = 0;
  let backupDir: string | null = null;
  let restarting = false;

  try {
    deletedAgents = await deleteArchivedAgentFiles(state, targetAgents, transport);

    if (targetWorkspaceIds.size > 0) {
      const wsRes = await rewriteWorkspacesWithoutArchived(state, targetWorkspaceIds);
      deletedWorkspaces = wsRes.deletedWorkspaces;
      backupDir = wsRes.backupDir;
      if (deletedWorkspaces > 0) {
        restarting = true;
        if (beforeRestart) {
          await beforeRestart({ deletedWorkspaces, deletedAgents }).catch(() => {});
        }
        await transport.scheduleRestart("archive_trash_empty");
      }
    }
  } finally {
    if (!restarting) {
      transport.close();
    }
  }

  const summaryText = formatCountEn(deletedWorkspaces, deletedAgents);
  const remainingWorkspaces = Math.max(0, state.archivedWorkspaces.length - deletedWorkspaces);

  return {
    status: "ok",
    deletedWorkspaces,
    deletedAgents,
    remainingWorkspaces,
    restarting,
    runningAgents: [],
    backupDir,
    message: restarting
      ? `Permanently removed ${summaryText}. Reloading Paseo daemon...`
      : `Permanently removed ${summaryText}.`,
    serverBootId: bootId,
    scheduledEmpty: null,
  };
}

export interface IdleEmptySchedulerOptions {
  paseoHome: string;
  listRunningAgents: (archivedWorkspaceIds: Set<string>) => Promise<string[]>;
  createTransport: () => DaemonTransport;
  notify?: (input: { title: string; body: string; key?: string }) => Promise<unknown>;
  runExclusive?: <T>(fn: () => Promise<T>) => Promise<T>;
  gracePeriodMs?: number;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  bootId?: string;
  now?: () => number;
}

interface PendingSchedule {
  queuedAtMs: number;
  expiresAtMs: number;
  targetWorkspaceIds: Set<string>;
  targetAgentIds: Set<string>;
  liveWorkspaceCount: number;
  liveAgentCount: number;
  lastRunningAgents: string[];
  graceTimer: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  expireTimer: ReturnType<typeof setTimeout> | null;
  evaluating: boolean;
  executing: boolean;
}

export class IdleEmptyScheduler {
  private readonly paseoHome: string;
  private readonly listRunningAgents: (archivedWorkspaceIds: Set<string>) => Promise<string[]>;
  private readonly createTransport: () => DaemonTransport;
  private readonly notify?: (input: { title: string; body: string; key?: string }) => Promise<unknown>;
  private readonly runExclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly gracePeriodMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxWaitMs: number;
  private readonly bootId: string;
  private readonly now: () => number;

  private pending: PendingSchedule | null = null;
  private lastEvent: LastScheduledEvent | null = null;

  constructor(options: IdleEmptySchedulerOptions) {
    this.paseoHome = options.paseoHome;
    this.listRunningAgents = options.listRunningAgents;
    this.createTransport = options.createTransport;
    this.notify = options.notify;
    this.runExclusive = options.runExclusive ?? ((fn) => fn());
    this.gracePeriodMs = options.gracePeriodMs ?? DEFAULT_IDLE_GRACE_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_IDLE_POLL_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_IDLE_MAX_WAIT_MS;
    this.bootId = options.bootId ?? SERVER_BOOT_ID;
    this.now = options.now ?? (() => Date.now());
  }

  getSnapshot(): ScheduledEmptySnapshot | null {
    if (!this.pending) return null;
    return {
      queuedAt: new Date(this.pending.queuedAtMs).toISOString(),
      expiresAt: new Date(this.pending.expiresAtMs).toISOString(),
      targetWorkspaceCount: this.pending.liveWorkspaceCount,
      targetAgentCount: this.pending.liveAgentCount,
      gracePending: this.pending.graceTimer !== null,
      runningAgents: [...this.pending.lastRunningAgents],
    };
  }

  getLastEvent(): LastScheduledEvent | null {
    return this.lastEvent;
  }

  clearLastEvent(): void {
    this.lastEvent = null;
  }

  isExecuting(): boolean {
    return Boolean(this.pending?.executing);
  }

  updateRunningAgentsDisplay(runningAgents: string[]): void {
    if (this.pending && !this.pending.executing) {
      this.pending.lastRunningAgents = [...runningAgents];
    }
  }

  schedule(params: {
    targetWorkspaceIds: Iterable<string>;
    targetAgentIds?: Iterable<string>;
    runningAgents: string[];
  }): ScheduledEmptySnapshot {
    this.lastEvent = null;
    if (this.pending) {
      if (!this.pending.executing) {
        this.pending.lastRunningAgents = [...params.runningAgents];
      }
      return this.getSnapshot()!;
    }

    const nowMs = this.now();
    const wsSet = new Set(params.targetWorkspaceIds);
    const agentSet = new Set(params.targetAgentIds ?? []);
    const pending: PendingSchedule = {
      queuedAtMs: nowMs,
      expiresAtMs: nowMs + this.maxWaitMs,
      targetWorkspaceIds: wsSet,
      targetAgentIds: agentSet,
      liveWorkspaceCount: wsSet.size,
      liveAgentCount: agentSet.size,
      lastRunningAgents: [...params.runningAgents],
      graceTimer: null,
      pollTimer: null,
      expireTimer: null,
      evaluating: false,
      executing: false,
    };

    pending.expireTimer = setTimeout(() => {
      void this.handleExpire(pending);
    }, this.maxWaitMs);

    pending.pollTimer = setInterval(() => {
      void this.checkNow();
    }, this.pollIntervalMs);

    this.pending = pending;

    if (params.runningAgents.length === 0) {
      this.armGraceTimer(pending);
    }

    return this.getSnapshot()!;
  }

  onAgentActivity(): void {
    if (!this.pending || this.pending.executing) return;
    if (this.pending.graceTimer !== null) {
      clearTimeout(this.pending.graceTimer);
      this.pending.graceTimer = null;
    }
  }

  onAgentSettled(): void {
    if (!this.pending || this.pending.executing) return;
    void this.checkNow();
  }

  cancel(): boolean {
    if (!this.pending || this.pending.executing) return false;
    this.clearTimers(this.pending);
    this.pending = null;
    return true;
  }

  dispose(): void {
    if (this.pending) {
      this.clearTimers(this.pending);
      this.pending = null;
    }
  }

  async checkNow(): Promise<void> {
    const current = this.pending;
    if (!current || current.evaluating || current.executing) return;
    if (this.now() >= current.expiresAtMs) {
      await this.handleExpire(current);
      return;
    }

    current.evaluating = true;
    try {
      const state = await scanArchiveState(this.paseoHome);
      if (this.pending !== current || current.executing) return;

      const { remainingWsIds, remainingAgentCount } = this.computeRemainingTargets(current, state);
      current.liveWorkspaceCount = remainingWsIds.size;
      current.liveAgentCount = remainingAgentCount;

      if (remainingWsIds.size === 0 && remainingAgentCount === 0) {
        this.clearTimers(current);
        this.pending = null;
        this.lastEvent = {
          kind: "noop",
          message: "Auto-empty finished with no changes: the selected archived workspaces were already restored or removed.",
          at: new Date(this.now()).toISOString(),
        };
        await this.safeNotify({
          title: "Archive auto-empty finished",
          body: this.lastEvent.message,
          key: "archive-trash-auto-empty-noop",
        });
        return;
      }

      let running: string[];
      try {
        // Fail closed: if we cannot confirm running agents, never assume idle.
        running = await this.listRunningAgents(state.archivedWorkspaceIds);
      } catch (error) {
        console.error("[paseo-archive-trash] failed to list running agents during idle check:", error);
        if (current.graceTimer !== null) {
          clearTimeout(current.graceTimer);
          current.graceTimer = null;
        }
        return;
      }

      if (this.pending !== current || current.executing) return;
      current.lastRunningAgents = running;

      if (running.length > 0) {
        if (current.graceTimer !== null) {
          clearTimeout(current.graceTimer);
          current.graceTimer = null;
        }
      } else if (current.graceTimer === null) {
        this.armGraceTimer(current);
      }
    } catch (error) {
      console.error("[paseo-archive-trash] idle check error:", error);
    } finally {
      current.evaluating = false;
    }
  }

  private armGraceTimer(current: PendingSchedule): void {
    if (current.graceTimer !== null || current.executing) return;
    current.graceTimer = setTimeout(() => {
      void this.confirmGraceAndExecute(current);
    }, this.gracePeriodMs);
  }

  private async confirmGraceAndExecute(expected: PendingSchedule): Promise<void> {
    if (this.pending !== expected || expected.executing) return;
    expected.graceTimer = null;

    if (this.now() >= expected.expiresAtMs) {
      await this.handleExpire(expected);
      return;
    }

    await this.runExclusive(async () => {
      if (this.pending !== expected || expected.executing) return;

      let state: ArchiveScanState;
      let running: string[];
      try {
        state = await scanArchiveState(this.paseoHome);
        running = await this.listRunningAgents(state.archivedWorkspaceIds);
      } catch (error) {
        console.error("[paseo-archive-trash] failed to confirm idle state before auto-empty:", error);
        return;
      }

      if (this.pending !== expected || expected.executing) return;
      expected.lastRunningAgents = running;

      if (running.length > 0) {
        return;
      }

      const { remainingWsIds, remainingAgentCount } = this.computeRemainingTargets(expected, state);
      expected.liveWorkspaceCount = remainingWsIds.size;
      expected.liveAgentCount = remainingAgentCount;

      if (remainingWsIds.size === 0 && remainingAgentCount === 0) {
        this.clearTimers(expected);
        this.pending = null;
        this.lastEvent = {
          kind: "noop",
          message: "Auto-empty finished with no changes: the selected archived workspaces were already restored or removed.",
          at: new Date(this.now()).toISOString(),
        };
        await this.safeNotify({
          title: "Archive auto-empty finished",
          body: this.lastEvent.message,
          key: "archive-trash-auto-empty-noop",
        });
        return;
      }

      expected.executing = true;
      this.clearTimers(expected);

      const transport = this.createTransport();
      try {
        const res = await emptyArchiveTrashCore({
          paseoHome: this.paseoHome,
          runningActiveAgents: [],
          transport,
          mode: "all",
          allowedWorkspaceIds: remainingWsIds,
          allowedAgentIds: expected.targetAgentIds,
          bootId: this.bootId,
          beforeRestart: async ({ deletedWorkspaces, deletedAgents }) => {
            await this.safeNotify({
              title: "Archive auto-emptied",
              body: `Permanently removed ${formatCountEn(deletedWorkspaces, deletedAgents)}. Reloading Paseo daemon.`,
              key: "archive-trash-auto-empty-done",
            });
          },
        });
        if (!res.restarting && res.status === "ok") {
          await this.safeNotify({
            title: "Archive auto-emptied",
            body: res.message,
            key: "archive-trash-auto-empty-done",
          });
        }
        if (this.pending === expected) {
          this.pending = null;
        }
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        if (this.pending === expected) {
          this.pending = null;
        }
        this.lastEvent = {
          kind: "failed",
          message: `Auto-empty failed and left data untouched: ${errMsg}`,
          at: new Date(this.now()).toISOString(),
        };
        await this.safeNotify({
          title: "Archive auto-empty failed",
          body: this.lastEvent.message,
          key: "archive-trash-auto-empty-failed",
        });
      }
    });
  }

  private async handleExpire(expected: PendingSchedule): Promise<void> {
    if (this.pending !== expected || expected.executing) return;
    const running = [...expected.lastRunningAgents];
    this.clearTimers(expected);
    this.pending = null;

    const reason = running.length > 0 ? ` (${formatRunningAgentsEn(running)} still running)` : "";
    this.lastEvent = {
      kind: "expired",
      message: `Auto-empty expired after waiting over 2 hours${reason} and was cancelled to avoid an unexpected daemon reload.`,
      at: new Date(this.now()).toISOString(),
    };
    await this.safeNotify({
      title: "Archive auto-empty expired",
      body: this.lastEvent.message,
      key: "archive-trash-auto-empty-expired",
    });
  }

  private computeRemainingTargets(
    pending: PendingSchedule,
    state: ArchiveScanState,
  ): { remainingWsIds: Set<string>; remainingAgentCount: number } {
    const remainingWsIds = new Set<string>();
    for (const id of pending.targetWorkspaceIds) {
      if (state.archivedWorkspaceIds.has(id)) {
        remainingWsIds.add(id);
      }
    }
    let remainingAgentCount = 0;
    for (const a of state.archivedAgentFiles) {
      if (
        pending.targetAgentIds.has(a.agentId) ||
        (a.workspaceId !== null && remainingWsIds.has(a.workspaceId))
      ) {
        remainingAgentCount++;
      }
    }
    return { remainingWsIds, remainingAgentCount };
  }

  private clearTimers(pending: PendingSchedule): void {
    if (pending.graceTimer !== null) {
      clearTimeout(pending.graceTimer);
      pending.graceTimer = null;
    }
    if (pending.pollTimer !== null) {
      clearInterval(pending.pollTimer);
      pending.pollTimer = null;
    }
    if (pending.expireTimer !== null) {
      clearTimeout(pending.expireTimer);
      pending.expireTimer = null;
    }
  }

  private async safeNotify(input: { title: string; body: string; key?: string }): Promise<void> {
    if (!this.notify) return;
    try {
      await this.notify(input);
    } catch (error) {
      console.error("[paseo-archive-trash] notification send failed:", error);
    }
  }
}

export interface TrashService {
  setPaseo(paseo: PluginHandlerContext["paseo"]): void;
  onAgentActivity(): void;
  onAgentSettled(): void;
  getSummary(context: PluginHandlerContext): Promise<RpcOutput<typeof archiveSummaryRpc>>;
  empty(
    input: RpcInput<typeof emptyArchiveRpc>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof emptyArchiveRpc>>;
  cancelSchedule(context: PluginHandlerContext): Promise<RpcOutput<typeof cancelScheduledEmptyRpc>>;
  dispose(): void;
}

export function createTrashService(options?: {
  paseoHome?: string;
  notifications?: PluginNotifications;
  gracePeriodMs?: number;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  createTransport?: (paseoHome: string) => DaemonTransport;
  bootId?: string;
}): TrashService {
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const bootId = options?.bootId ?? SERVER_BOOT_ID;
  const makeTransport = options?.createTransport ?? createLocalDaemonTransport;
  let latestPaseo: PluginHandlerContext["paseo"] | null = null;
  let mutexTail: Promise<void> = Promise.resolve();

  const runExclusive = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = mutexTail;
    let release!: () => void;
    mutexTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const scheduler = new IdleEmptyScheduler({
    paseoHome,
    bootId,
    gracePeriodMs: options?.gracePeriodMs,
    pollIntervalMs: options?.pollIntervalMs,
    maxWaitMs: options?.maxWaitMs,
    runExclusive,
    createTransport: () => makeTransport(paseoHome),
    listRunningAgents: async (archivedWorkspaceIds) => {
      if (!latestPaseo) {
        throw new Error("Paseo API client not yet initialized");
      }
      return listRunningActiveAgentsStrict(latestPaseo, archivedWorkspaceIds);
    },
    notify: options?.notifications
      ? (input) =>
          options.notifications!.send({
            title: input.title,
            body: input.body,
            key: input.key,
          })
      : undefined,
  });

  return {
    setPaseo(paseo) {
      latestPaseo = paseo;
    },
    onAgentActivity() {
      scheduler.onAgentActivity();
    },
    onAgentSettled() {
      scheduler.onAgentSettled();
    },
    async getSummary(context) {
      latestPaseo = context.paseo;
      const state = await scanArchiveState(paseoHome);
      const runningActiveAgents = await listRunningActiveAgentsSafe(
        context.paseo,
        state.archivedWorkspaceIds,
      );
      scheduler.updateRunningAgentsDisplay(runningActiveAgents);
      if (scheduler.getSnapshot() && runningActiveAgents.length === 0) {
        void scheduler.checkNow();
      }
      return {
        archivedWorkspaces: state.archivedWorkspaces.length,
        archivedAgents: state.archivedAgentFiles.length,
        activeWorkspaces: state.activeWorkspaces.length,
        workspacesFile: path.basename(state.workspacesFile),
        runningActiveAgents,
        serverBootId: bootId,
        scheduledEmpty: scheduler.getSnapshot(),
        lastScheduledEvent: scheduler.getLastEvent(),
      };
    },
    async empty(input, context) {
      latestPaseo = context.paseo;
      const mode: EmptyArchiveMode = input?.mode ?? "all";
      return runExclusive(async () => {
        if (mode === "schedule_on_idle") {
          const existing = scheduler.getSnapshot();
          if (existing) {
            const state = await scanArchiveState(paseoHome);
            return {
              status: "scheduled",
              deletedWorkspaces: 0,
              deletedAgents: 0,
              remainingWorkspaces: state.archivedWorkspaces.length,
              restarting: false,
              runningAgents: existing.runningAgents,
              backupDir: null,
              message: "Auto-empty is already scheduled and waiting for active tasks to finish.",
              serverBootId: bootId,
              scheduledEmpty: existing,
            };
          }

          scheduler.clearLastEvent();
          const state = await scanArchiveState(paseoHome);
          if (state.archivedWorkspaces.length === 0 && state.archivedAgentFiles.length === 0) {
            return {
              status: "empty",
              deletedWorkspaces: 0,
              deletedAgents: 0,
              remainingWorkspaces: 0,
              restarting: false,
              runningAgents: [],
              backupDir: null,
              message: "Archive is already empty.",
              serverBootId: bootId,
              scheduledEmpty: null,
            };
          }

          // Immediately clear archived agents (no restart) first.
          let deletedAgents = 0;
          if (state.archivedAgentFiles.length > 0) {
            const agentRes = await emptyArchiveTrashCore({
              paseoHome,
              runningActiveAgents: [],
              transport: makeTransport(paseoHome),
              mode: "agents_only",
              bootId,
            });
            deletedAgents = agentRes.deletedAgents;
          }

          const afterAgents = await scanArchiveState(paseoHome);
          if (afterAgents.archivedWorkspaces.length === 0) {
            return {
              status: "ok",
              deletedWorkspaces: 0,
              deletedAgents,
              remainingWorkspaces: 0,
              restarting: false,
              runningAgents: [],
              backupDir: null,
              message: `Permanently removed ${plural(deletedAgents, "archived agent")}. Archive is empty (no daemon restart required).`,
              serverBootId: bootId,
              scheduledEmpty: null,
            };
          }

          const runningActiveAgents = await listRunningActiveAgentsStrict(
            context.paseo,
            afterAgents.archivedWorkspaceIds,
          );
          const scheduled = scheduler.schedule({
            targetWorkspaceIds: afterAgents.archivedWorkspaceIds,
            targetAgentIds: new Set<string>(),
            runningAgents: runningActiveAgents,
          });
          const remainingWorkspaces = afterAgents.archivedWorkspaces.length;
          const prefix =
            deletedAgents > 0 ? `Cleared ${plural(deletedAgents, "archived agent")} now. ` : "";
          const waitHint =
            runningActiveAgents.length > 0
              ? `waiting for ${formatRunningAgentsEn(runningActiveAgents)} to finish plus an 8s idle check`
              : "all tasks are idle; running 8s confirmation before emptying";

          return {
            status: "scheduled",
            deletedWorkspaces: 0,
            deletedAgents,
            remainingWorkspaces,
            restarting: false,
            runningAgents: runningActiveAgents,
            backupDir: null,
            message: `${prefix}Scheduled auto-empty for ${plural(remainingWorkspaces, "archived workspace")} (${waitHint}).`,
            serverBootId: bootId,
            scheduledEmpty: scheduled,
          };
        }

        scheduler.clearLastEvent();
        const state = await scanArchiveState(paseoHome);
        if (mode === "agents_only") {
          const runningActiveAgents = await listRunningActiveAgentsSafe(
            context.paseo,
            state.archivedWorkspaceIds,
          );
          return emptyArchiveTrashCore({
            paseoHome,
            runningActiveAgents,
            transport: makeTransport(paseoHome),
            mode: "agents_only",
            bootId,
          });
        }

        // mode === "all": fail closed if archived workspaces exist and running state cannot be confirmed.
        const runningActiveAgents =
          state.archivedWorkspaces.length > 0
            ? await listRunningActiveAgentsStrict(context.paseo, state.archivedWorkspaceIds)
            : await listRunningActiveAgentsSafe(context.paseo, state.archivedWorkspaceIds);

        if (state.archivedWorkspaces.length > 0 && runningActiveAgents.length === 0) {
          scheduler.cancel();
        }

        return emptyArchiveTrashCore({
          paseoHome,
          runningActiveAgents,
          transport: makeTransport(paseoHome),
          mode: "all",
          bootId,
        });
      });
    },
    async cancelSchedule(context) {
      latestPaseo = context.paseo;
      const cancelled = scheduler.cancel();
      return {
        cancelled,
        message: cancelled
          ? "Cancelled scheduled auto-empty."
          : "No scheduled auto-empty is active.",
        serverBootId: bootId,
      };
    },
    dispose() {
      scheduler.dispose();
    },
  };
}


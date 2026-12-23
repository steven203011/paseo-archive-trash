const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  resolveWorkspacesFile,
  scanArchiveState,
  emptyArchiveTrashCore,
} = require("../.test-build/server/trash.js");

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

async function makeTempFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-archive-trash-test-"));
  const home = path.join(root, ".paseo");
  return { root, home };
}

test("resolveWorkspacesFile prefers highest versioned vN file over stale legacy workspaces.json", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await writeJson(path.join(home, "projects", "workspaces.json"), [{ workspaceId: "v1" }]);
    await writeJson(path.join(home, "projects", "workspaces.v2.json"), [{ workspaceId: "v2" }]);
    assert.equal(path.basename(await resolveWorkspacesFile(home)), "workspaces.v2.json");

    await writeJson(path.join(home, "projects", "workspaces.v3.json"), [{ workspaceId: "v3" }]);
    assert.equal(path.basename(await resolveWorkspacesFile(home)), "workspaces.v3.json");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("blocks emptying when archived workspaces exist and an active agent is running", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
      { workspaceId: "ws_live", title: "Live", archivedAt: null },
      { workspaceId: "ws_arch", title: "Archived", archivedAt: "2026-12-20T00:00:00Z" },
    ]);
    await writeJson(path.join(home, "agents", "d1", "a_live.json"), {
      id: "a_live",
      workspaceId: "ws_live",
      archivedAt: null,
    });
    await writeJson(path.join(home, "agents", "d1", "a_arch.json"), {
      id: "a_arch",
      workspaceId: "ws_arch",
      archivedAt: "2026-12-20T00:00:00Z",
    });

    const calls = { deleted: [], restarted: 0, closed: 0 };
    const transport = {
      async deleteAgent(id) {
        calls.deleted.push(id);
        return "deleted";
      },
      async scheduleRestart() {
        calls.restarted++;
      },
      close() {
        calls.closed++;
      },
    };

    const res = await emptyArchiveTrashCore({
      paseoHome: home,
      runningActiveAgents: ["Task A"],
      transport,
    });

    assert.equal(res.status, "blocked_running");
    assert.equal(res.deletedWorkspaces, 0);
    assert.equal(res.deletedAgents, 0);
    assert.equal(res.restarting, false);
    assert.deepEqual(res.runningAgents, ["Task A"]);
    assert.equal(calls.deleted.length, 0);
    assert.equal(calls.restarted, 0);

    // Nothing on disk was modified
    const after = await scanArchiveState(home);
    assert.equal(after.archivedWorkspaces.length, 1);
    assert.equal(after.archivedAgentFiles.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("empties archived agents only without daemon restart even when another agent is running", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
      { workspaceId: "ws_live", title: "Live", archivedAt: null },
    ]);
    await writeJson(path.join(home, "agents", "d1", "a_live.json"), {
      id: "a_live",
      workspaceId: "ws_live",
      archivedAt: null,
    });
    await writeJson(path.join(home, "agents", "d1", "a_self_arch.json"), {
      id: "a_self_arch",
      workspaceId: "ws_live",
      archivedAt: "2026-12-20T00:00:00Z",
    });

    const calls = { deleted: [], restarted: 0, closed: 0 };
    const transport = {
      async deleteAgent(id) {
        calls.deleted.push(id);
        await fs.unlink(path.join(home, "agents", "d1", `${id}.json`));
        return "deleted";
      },
      async scheduleRestart() {
        calls.restarted++;
      },
      close() {
        calls.closed++;
      },
    };

    const res = await emptyArchiveTrashCore({
      paseoHome: home,
      runningActiveAgents: ["Task A"],
      transport,
    });

    assert.equal(res.status, "ok");
    assert.equal(res.deletedWorkspaces, 0);
    assert.equal(res.deletedAgents, 1);
    assert.equal(res.restarting, false);
    assert.deepEqual(calls.deleted, ["a_self_arch"]);
    assert.equal(calls.restarted, 0);
    assert.equal(calls.closed, 1);

    const after = await scanArchiveState(home);
    assert.equal(after.archivedAgentFiles.length, 0);
    assert.deepEqual([...after.activeAgentIds], ["a_live"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("empties both archived workspaces and agents, preserves active records, clears dangling parents, and is idempotent", async () => {
  const { root, home } = await makeTempFixture();
  try {
    // Stale v1 marks ws_live as archived; authoritative v2 keeps ws_live active
    await writeJson(path.join(home, "projects", "workspaces.json"), [
      { workspaceId: "ws_live", title: "Live", archivedAt: "2026-12-18T00:00:00Z" },
    ]);
    await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
      { workspaceId: "ws_live", title: "Live", archivedAt: null, parentWorkspaceId: "ws_arch" },
      { workspaceId: "ws_arch", title: "Archived", archivedAt: "2026-12-20T00:00:00Z" },
    ]);
    await writeJson(path.join(home, "agents", "live-dir", "a_live.json"), {
      id: "a_live",
      workspaceId: "ws_live",
      archivedAt: null,
    });
    await writeJson(path.join(home, "agents", "live-dir", "a_self_arch.json"), {
      id: "a_self_arch",
      workspaceId: "ws_live",
      archivedAt: "2026-12-19T00:00:00Z",
    });
    await writeJson(path.join(home, "agents", "arch-dir", "a_orphan.json"), {
      id: "a_orphan",
      workspaceId: "ws_arch",
      archivedAt: "2026-12-20T00:00:00Z",
    });

    const calls = { deleted: [], restarted: 0, closed: 0 };
    const transport = {
      async deleteAgent(id) {
        calls.deleted.push(id);
        if (id === "a_self_arch") {
          await fs.unlink(path.join(home, "agents", "live-dir", "a_self_arch.json"));
          return "deleted";
        }
        return "not_found";
      },
      async scheduleRestart() {
        calls.restarted++;
      },
      close() {
        calls.closed++;
      },
    };

    const res = await emptyArchiveTrashCore({
      paseoHome: home,
      runningActiveAgents: [],
      transport,
    });

    assert.equal(res.status, "ok");
    assert.equal(res.deletedWorkspaces, 1);
    assert.equal(res.deletedAgents, 2);
    assert.equal(res.restarting, true);
    assert.equal(calls.restarted, 1);
    assert.ok(res.backupDir);

    // Active workspace and active agent are 100% preserved, dangling parent cleared, empty arch-dir removed
    const wsAfter = JSON.parse(await fs.readFile(path.join(home, "projects", "workspaces.v2.json"), "utf8"));
    assert.equal(wsAfter.length, 1);
    assert.equal(wsAfter[0].workspaceId, "ws_live");
    assert.equal("parentWorkspaceId" in wsAfter[0], false);

    const afterState = await scanArchiveState(home);
    assert.equal(afterState.archivedWorkspaces.length, 0);
    assert.equal(afterState.archivedAgentFiles.length, 0);
    assert.deepEqual([...afterState.activeAgentIds], ["a_live"]);

    await assert.rejects(fs.access(path.join(home, "agents", "arch-dir")));

    // Second pass is idempotent
    const res2 = await emptyArchiveTrashCore({
      paseoHome: home,
      runningActiveAgents: [],
      transport,
    });
    assert.equal(res2.status, "empty");
    assert.equal(res2.restarting, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

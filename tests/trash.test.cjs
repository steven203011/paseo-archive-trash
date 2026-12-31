const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  resolveWorkspacesFile,
  scanArchiveState,
  emptyArchiveTrashCore,
  IdleEmptyScheduler,
  createTrashService,
} = require("../.test-build/server/trash.js");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

async function makeTempFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-archive-trash-test-"));
  const home = path.join(root, ".paseo");
  return { root, home };
}

function makeFakeTransport(home, opts = {}) {
  const calls = { deleted: [], restarted: 0, closed: 0 };
  const transport = {
    async deleteAgent(id) {
      calls.deleted.push(id);
      if (opts.onDelete) return opts.onDelete(id);
      const agentsRoot = path.join(home, "agents");
      try {
        const subdirs = await fs.readdir(agentsRoot, { withFileTypes: true });
        for (const d of subdirs) {
          if (!d.isDirectory()) continue;
          const candidate = path.join(agentsRoot, d.name, `${id}.json`);
          try {
            await fs.unlink(candidate);
            return "deleted";
          } catch {
            // continue searching
          }
        }
      } catch {
        // ignore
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
  return { transport, calls };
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

test("blocks emptying when archived workspaces exist and an active agent is running, with clear restart explanation", async () => {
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

    const { transport, calls } = makeFakeTransport(home);
    const res = await emptyArchiveTrashCore({
      paseoHome: home,
      runningActiveAgents: ["Long Running Task"],
      transport,
    });

    assert.equal(res.status, "blocked_running");
    assert.equal(res.deletedWorkspaces, 0);
    assert.equal(res.deletedAgents, 0);
    assert.equal(res.remainingWorkspaces, 1);
    assert.equal(res.restarting, false);
    assert.deepEqual(res.runningAgents, ["Long Running Task"]);
    assert.match(res.message, /daemon reload/i);
    assert.match(res.message, /Long Running Task/);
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

test("mode=agents_only deletes archived agents immediately without daemon restart even when workspaces and running agents exist", async () => {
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
    await writeJson(path.join(home, "agents", "d1", "a_self_arch.json"), {
      id: "a_self_arch",
      workspaceId: "ws_live",
      archivedAt: "2026-12-20T00:00:00Z",
    });
    await writeJson(path.join(home, "agents", "d2", "a_ws_arch.json"), {
      id: "a_ws_arch",
      workspaceId: "ws_arch",
      archivedAt: "2026-12-20T00:00:00Z",
    });

    const { transport, calls } = makeFakeTransport(home);
    const res = await emptyArchiveTrashCore({
      paseoHome: home,
      runningActiveAgents: ["长任务A"],
      transport,
      mode: "agents_only",
    });

    assert.equal(res.status, "ok");
    assert.equal(res.deletedWorkspaces, 0);
    assert.equal(res.deletedAgents, 2);
    assert.equal(res.remainingWorkspaces, 1);
    assert.equal(res.restarting, false);
    assert.equal(calls.restarted, 0);
    assert.equal(calls.closed, 1);

    const after = await scanArchiveState(home);
    assert.equal(after.archivedAgentFiles.length, 0);
    assert.equal(after.archivedWorkspaces.length, 1);
    assert.deepEqual([...after.activeAgentIds], ["a_live"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("empties archived agents only without daemon restart even when another agent is running (no archived workspaces)", async () => {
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

    const { transport, calls } = makeFakeTransport(home);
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

    const { transport, calls } = makeFakeTransport(home, {
      async onDelete(id) {
        if (id === "a_self_arch") {
          await fs.unlink(path.join(home, "agents", "live-dir", "a_self_arch.json"));
          return "deleted";
        }
        return "not_found";
      },
    });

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

    const wsAfter = JSON.parse(await fs.readFile(path.join(home, "projects", "workspaces.v2.json"), "utf8"));
    assert.equal(wsAfter.length, 1);
    assert.equal(wsAfter[0].workspaceId, "ws_live");
    assert.equal("parentWorkspaceId" in wsAfter[0], false);

    const afterState = await scanArchiveState(home);
    assert.equal(afterState.archivedWorkspaces.length, 0);
    assert.equal(afterState.archivedAgentFiles.length, 0);
    assert.deepEqual([...afterState.activeAgentIds], ["a_live"]);

    await assert.rejects(fs.access(path.join(home, "agents", "arch-dir")));

    const res2 = await emptyArchiveTrashCore({
      paseoHome: home,
      runningActiveAgents: [],
      transport: makeFakeTransport(home).transport,
    });
    assert.equal(res2.status, "empty");
    assert.equal(res2.restarting, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Invariant 1: IdleEmptyScheduler waits through grace window, resets if a new task starts during grace, then notifies before restarting", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
      { workspaceId: "ws_live", title: "Live", archivedAt: null },
      { workspaceId: "ws_arch", title: "Archived", archivedAt: "2026-12-20T00:00:00Z" },
    ]);

    let running = ["Task A"];
    const events = [];
    const { transport, calls } = makeFakeTransport(home);
    const wrappedTransport = {
      ...transport,
      async scheduleRestart(reason) {
        events.push("restart");
        await transport.scheduleRestart(reason);
      },
    };

    const scheduler = new IdleEmptyScheduler({
      paseoHome: home,
      gracePeriodMs: 60,
      pollIntervalMs: 30,
      maxWaitMs: 5000,
      listRunningAgents: async () => [...running],
      createTransport: () => wrappedTransport,
      notify: async (n) => {
        events.push(`notify:${n.title}`);
      },
    });

    try {
      scheduler.schedule({ targetWorkspaceIds: ["ws_arch"], runningAgents: ["Task A"] });
      await wait(80);
      assert.equal(calls.restarted, 0, "must never restart while Task A is running");

      // Task A finishes -> grace period arms
      running = [];
      scheduler.onAgentSettled();
      await wait(25);
      assert.equal(scheduler.getSnapshot()?.gracePending, true, "grace window should be armed");

      // A handoff task starts mid-grace!
      running = ["Task B"];
      scheduler.onAgentActivity();
      assert.equal(scheduler.getSnapshot()?.gracePending, false, "grace window must reset on new activity");
      await wait(90);
      assert.equal(calls.restarted, 0, "must NOT restart while Task B is running");

      // Now Task B finishes and stays quiet through grace period
      running = [];
      scheduler.onAgentSettled();
      await wait(140);

      assert.equal(calls.restarted, 1, "should execute and restart once idle + grace confirmed");
      assert.equal(scheduler.getSnapshot(), null, "reservation should clear after execution");
      assert.deepEqual(events, ["notify:Archive auto-emptied", "restart"], "must notify before scheduling restart");

      const after = await scanArchiveState(home);
      assert.equal(after.archivedWorkspaces.length, 0);
      assert.deepEqual([...after.activeWorkspaceIds], ["ws_live"]);
    } finally {
      scheduler.dispose();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Invariant 1b: IdleEmptyScheduler fails closed when listing running agents throws", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
      { workspaceId: "ws_live", title: "Live", archivedAt: null },
      { workspaceId: "ws_arch", title: "Archived", archivedAt: "2026-12-20T00:00:00Z" },
    ]);

    const { transport, calls } = makeFakeTransport(home);
    const scheduler = new IdleEmptyScheduler({
      paseoHome: home,
      gracePeriodMs: 30,
      pollIntervalMs: 25,
      maxWaitMs: 5000,
      listRunningAgents: async () => {
        throw new Error("transient RPC error");
      },
      createTransport: () => transport,
    });

    try {
      scheduler.schedule({ targetWorkspaceIds: ["ws_arch"], runningAgents: ["Task A"] });
      await wait(120);
      assert.equal(calls.restarted, 0, "must fail closed and never assume idle on API error");
      assert.ok(scheduler.getSnapshot(), "reservation should stay active waiting for healthy check");
    } finally {
      scheduler.dispose();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Invariant 2: snapshot protects both unarchived workspaces and newly archived workspaces added after confirmation", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
      { workspaceId: "ws_live", title: "Live", archivedAt: null },
      { workspaceId: "ws_a", title: "Confirmed A", archivedAt: "2026-12-20T00:00:00Z" },
      { workspaceId: "ws_b", title: "Confirmed B", archivedAt: "2026-12-20T00:00:00Z" },
    ]);

    let running = ["Task A"];
    const { transport, calls } = makeFakeTransport(home);
    const scheduler = new IdleEmptyScheduler({
      paseoHome: home,
      gracePeriodMs: 40,
      pollIntervalMs: 25,
      maxWaitMs: 5000,
      listRunningAgents: async () => [...running],
      createTransport: () => transport,
    });

    try {
      scheduler.schedule({ targetWorkspaceIds: ["ws_a", "ws_b"], runningAgents: ["Task A"] });

      // While waiting: user unarchives ws_b AND newly archives ws_c (not confirmed for deletion!)
      await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
        { workspaceId: "ws_live", title: "Live", archivedAt: null },
        { workspaceId: "ws_a", title: "Confirmed A", archivedAt: "2026-12-20T00:00:00Z" },
        { workspaceId: "ws_b", title: "Restored B", archivedAt: null },
        { workspaceId: "ws_c", title: "Newly Archived C", archivedAt: "2026-12-29T00:00:00Z" },
      ]);

      running = [];
      scheduler.onAgentSettled();
      await wait(130);

      assert.equal(calls.restarted, 1);
      const after = await scanArchiveState(home);
      assert.deepEqual([...after.activeWorkspaceIds].sort(), ["ws_b", "ws_live"]);
      assert.deepEqual([...after.archivedWorkspaceIds], ["ws_c"], "newly archived ws_c must NOT be deleted");
    } finally {
      scheduler.dispose();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Invariant 2b: if user unarchives all snapshotted workspaces while waiting, scheduler completes cleanly with zero daemon restart", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
      { workspaceId: "ws_live", title: "Live", archivedAt: null },
      { workspaceId: "ws_a", title: "Archived A", archivedAt: "2026-12-20T00:00:00Z" },
    ]);

    const { transport, calls } = makeFakeTransport(home);
    const notices = [];
    const scheduler = new IdleEmptyScheduler({
      paseoHome: home,
      gracePeriodMs: 30,
      pollIntervalMs: 25,
      maxWaitMs: 5000,
      listRunningAgents: async () => ["Task A"],
      createTransport: () => transport,
      notify: async (n) => notices.push(n),
    });

    try {
      scheduler.schedule({ targetWorkspaceIds: ["ws_a"], runningAgents: ["Task A"] });

      // User restores ws_a
      await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
        { workspaceId: "ws_live", title: "Live", archivedAt: null },
        { workspaceId: "ws_a", title: "Restored A", archivedAt: null },
      ]);

      await scheduler.checkNow();
      assert.equal(scheduler.getSnapshot(), null);
      assert.equal(calls.restarted, 0, "must not restart daemon when no confirmed targets remain");
      assert.equal(scheduler.getLastEvent()?.kind, "noop");
      assert.equal(notices.length, 1);
    } finally {
      scheduler.dispose();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Invariant 4: cancel, double-click idempotency, and max-wait timeout behave cleanly", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
      { workspaceId: "ws_live", title: "Live", archivedAt: null },
      { workspaceId: "ws_a", title: "Archived A", archivedAt: "2026-12-20T00:00:00Z" },
    ]);

    // 1. Cancel during grace window prevents execution
    const t1 = makeFakeTransport(home);
    const s1 = new IdleEmptyScheduler({
      paseoHome: home,
      gracePeriodMs: 80,
      pollIntervalMs: 25,
      maxWaitMs: 5000,
      listRunningAgents: async () => [],
      createTransport: () => t1.transport,
    });
    try {
      const first = s1.schedule({ targetWorkspaceIds: ["ws_a"], runningAgents: [] });
      const second = s1.schedule({ targetWorkspaceIds: ["ws_a"], runningAgents: [] });
      assert.equal(first.queuedAt, second.queuedAt, "duplicate schedule calls must be idempotent");
      assert.equal(s1.cancel(), true);
      assert.equal(s1.cancel(), false);
      await wait(130);
      assert.equal(t1.calls.restarted, 0, "cancelled reservation must never restart");
    } finally {
      s1.dispose();
    }

    // 2. Max wait timeout cancels cleanly and notifies
    const t2 = makeFakeTransport(home);
    const notices = [];
    const s2 = new IdleEmptyScheduler({
      paseoHome: home,
      gracePeriodMs: 40,
      pollIntervalMs: 25,
      maxWaitMs: 90,
      listRunningAgents: async () => ["超长任务"],
      createTransport: () => t2.transport,
      notify: async (n) => notices.push(n),
    });
    try {
      s2.schedule({ targetWorkspaceIds: ["ws_a"], runningAgents: ["超长任务"] });
      await wait(160);
      assert.equal(s2.getSnapshot(), null, "expired reservation must clear");
      assert.equal(t2.calls.restarted, 0, "expired reservation must never restart");
      assert.equal(s2.getLastEvent()?.kind, "expired");
      assert.match(s2.getLastEvent()?.message ?? "", /2 hours/i);
      assert.equal(notices.length, 1);
    } finally {
      s2.dispose();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("TrashService schedule_on_idle clears archived agents immediately, then auto-empties remaining workspaces when idle", async () => {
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
    await writeJson(path.join(home, "agents", "d1", "a_self_arch.json"), {
      id: "a_self_arch",
      workspaceId: "ws_live",
      archivedAt: "2026-12-20T00:00:00Z",
    });

    let runningStatus = "running";
    const fakePaseo = {
      agents: {
        async list() {
          return {
            entries: [
              {
                agent: {
                  id: "a_live",
                  title: "长任务",
                  workspaceId: "ws_live",
                  status: runningStatus,
                  archivedAt: null,
                },
              },
            ],
          };
        },
      },
    };

    const transportCalls = { deleted: [], restarted: 0 };
    const service = createTrashService({
      paseoHome: home,
      gracePeriodMs: 45,
      pollIntervalMs: 25,
      maxWaitMs: 5000,
      createTransport: (h) => {
        const { transport } = makeFakeTransport(h);
        return {
          async deleteAgent(id) {
            transportCalls.deleted.push(id);
            return transport.deleteAgent(id);
          },
          async scheduleRestart(reason) {
            transportCalls.restarted++;
            return transport.scheduleRestart(reason);
          },
          close() {
            transport.close();
          },
        };
      },
    });

    try {
      const res = await service.empty({ mode: "schedule_on_idle" }, { paseo: fakePaseo });
      assert.equal(res.status, "scheduled");
      assert.equal(res.deletedAgents, 1, "should clear archived agents immediately without restart");
      assert.equal(res.remainingWorkspaces, 1);
      assert.equal(res.restarting, false);
      assert.equal(transportCalls.restarted, 0);
      assert.ok(res.scheduledEmpty);

      // Double-click idempotency
      const dup = await service.empty({ mode: "schedule_on_idle" }, { paseo: fakePaseo });
      assert.equal(dup.status, "scheduled");
      assert.equal(dup.deletedAgents, 0);

      // Summary reflects active reservation
      const sum = await service.getSummary({ paseo: fakePaseo });
      assert.equal(sum.archivedAgents, 0);
      assert.equal(sum.archivedWorkspaces, 1);
      assert.ok(sum.scheduledEmpty);

      // Finish active task -> grace period -> auto-empty triggers
      runningStatus = "idle";
      service.onAgentSettled();
      await wait(140);

      assert.equal(transportCalls.restarted, 1);
      const after = await scanArchiveState(home);
      assert.equal(after.archivedWorkspaces.length, 0);
      assert.equal(after.archivedAgentFiles.length, 0);
    } finally {
      service.dispose();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Invariant 3: if auto-empty fails mid-execution, disk state stays intact, reservation clears, and failure notice is recorded", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await writeJson(path.join(home, "projects", "workspaces.v2.json"), [
      { workspaceId: "ws_live", title: "Live", archivedAt: null },
      { workspaceId: "ws_arch", title: "Archived", archivedAt: "2026-12-20T00:00:00Z" },
    ]);
    await writeJson(path.join(home, "agents", "d1", "a_arch.json"), {
      id: "a_arch",
      workspaceId: "ws_arch",
      archivedAt: "2026-12-20T00:00:00Z",
    });

    const notices = [];
    const failingTransport = {
      async deleteAgent() {
        throw new Error("simulated daemon delete failure");
      },
      async scheduleRestart() {
        throw new Error("must not restart on failure");
      },
      close() {},
    };

    const scheduler = new IdleEmptyScheduler({
      paseoHome: home,
      gracePeriodMs: 35,
      pollIntervalMs: 25,
      maxWaitMs: 5000,
      listRunningAgents: async () => [],
      createTransport: () => failingTransport,
      notify: async (n) => notices.push(n),
    });

    try {
      scheduler.schedule({
        targetWorkspaceIds: ["ws_arch"],
        targetAgentIds: ["a_arch"],
        runningAgents: [],
      });
      await wait(120);

      assert.equal(scheduler.getSnapshot(), null, "failed reservation must clear instead of hanging");
      assert.equal(scheduler.getLastEvent()?.kind, "failed");
      assert.match(scheduler.getLastEvent()?.message ?? "", /simulated daemon delete failure/);
      assert.equal(notices.length, 1);
      assert.match(notices[0].title, /failed/i);

      const after = await scanArchiveState(home);
      assert.equal(after.archivedWorkspaces.length, 1, "workspaces file must remain untouched on failure");
      assert.equal(after.activeWorkspaces.length, 1);
    } finally {
      scheduler.dispose();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

function createSqliteFixtureDb(dbPath, { workspaces = [], agents = [], legacyImported = true } = {}) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY,
        project_id TEXT,
        background INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        record_json TEXT NOT NULL
      );
      CREATE TABLE workspace_registry_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        cwd TEXT NOT NULL,
        workspace_id TEXT,
        title TEXT,
        last_status TEXT NOT NULL,
        internal INTEGER NOT NULL DEFAULT 0,
        background INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        record_json TEXT NOT NULL
      );
      CREATE TABLE timeline_scopes (
        id INTEGER PRIMARY KEY,
        agent_id TEXT NOT NULL
      );
    `);
    if (legacyImported) {
      db.prepare("INSERT INTO workspace_registry_meta (key, value) VALUES (?, ?)").run(
        "legacy_json_import_v1",
        JSON.stringify({ importedCount: workspaces.length, legacyFiles: "retired" }),
      );
    }
    const insertWs = db.prepare(
      "INSERT INTO workspaces (workspace_id, project_id, background, created_at, updated_at, archived_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const ws of workspaces) {
      insertWs.run(
        ws.workspaceId,
        ws.projectId ?? "prj_1",
        ws.background ? 1 : 0,
        ws.createdAt ?? "2026-12-20T00:00:00Z",
        ws.updatedAt ?? "2026-12-20T00:00:00Z",
        ws.archivedAt ?? null,
        JSON.stringify(ws),
      );
    }
    const insertAgent = db.prepare(
      "INSERT INTO agents (id, provider, cwd, workspace_id, title, last_status, internal, background, created_at, updated_at, archived_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertScope = db.prepare("INSERT INTO timeline_scopes (agent_id) VALUES (?)");
    for (const ag of agents) {
      insertAgent.run(
        ag.id,
        ag.provider ?? "copilot",
        ag.cwd ?? "/tmp",
        ag.workspaceId ?? null,
        ag.title ?? ag.id,
        ag.lastStatus ?? "closed",
        ag.internal ? 1 : 0,
        ag.background ? 1 : 0,
        "2026-12-20T00:00:00Z",
        "2026-12-20T00:00:00Z",
        ag.archivedAt ?? null,
        JSON.stringify(ag),
      );
      insertScope.run(ag.id);
    }
  } finally {
    db.close();
  }
}

test("SQLite mode (Paseo 0.23+): scans and empties paseo.db when workspaces.v2.json is migrated, cleans orphans & dangling parents, and protects active rows", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await fs.mkdir(path.join(home, "projects"), { recursive: true });
    await fs.writeFile(
      path.join(home, "projects", "workspaces.v2.json.migrated"),
      "[]",
      "utf8",
    );
    const dbPath = path.join(home, "paseo.db");
    createSqliteFixtureDb(dbPath, {
      workspaces: [
        { workspaceId: "ws_live", title: "Live", archivedAt: null, parentWorkspaceId: "ws_arch" },
        { workspaceId: "ws_arch", title: "Archived A", archivedAt: "2026-12-30T08:00:00Z" },
        { workspaceId: "ws_arch_keep", title: "Archived Keep", archivedAt: "2026-12-30T09:00:00Z" },
      ],
      agents: [
        { id: "a_live", workspaceId: "ws_live", archivedAt: null },
        { id: "a_internal", workspaceId: "ws_live", archivedAt: "2026-12-30T08:00:00Z", internal: true },
        { id: "a_self_arch", workspaceId: "ws_live", archivedAt: "2026-12-30T08:00:00Z" },
        { id: "a_orphan_arch", workspaceId: "ws_arch", archivedAt: "2026-12-30T08:00:00Z" },
      ],
    });

    const initial = await scanArchiveState(home);
    assert.equal(initial.storageKind, "sqlite");
    assert.equal(path.basename(initial.workspacesFile), "paseo.db");
    assert.deepEqual([...initial.activeWorkspaceIds], ["ws_live"]);
    assert.deepEqual([...initial.archivedWorkspaceIds].sort(), ["ws_arch", "ws_arch_keep"]);
    assert.deepEqual(initial.archivedAgentFiles.map((a) => a.agentId).sort(), ["a_orphan_arch", "a_self_arch"]);
    assert.deepEqual([...initial.activeAgentIds], ["a_live"]);

    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const calls = { deleted: [], restarted: 0, closed: 0 };
    const transport = {
      async deleteAgent(id) {
        calls.deleted.push(id);
        if (id === "a_self_arch") {
          const db = new DatabaseSync(dbPath);
          try {
            db.prepare("DELETE FROM agents WHERE id = ?").run(id);
            db.prepare("DELETE FROM timeline_scopes WHERE agent_id = ?").run(id);
          } finally {
            db.close();
          }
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
      allowedWorkspaceIds: new Set(["ws_arch"]),
      allowedAgentIds: new Set(["a_self_arch", "a_orphan_arch"]),
    });

    assert.equal(res.status, "ok");
    assert.equal(res.deletedWorkspaces, 1);
    assert.equal(res.deletedAgents, 2);
    assert.equal(res.remainingWorkspaces, 1);
    assert.equal(res.restarting, true);
    assert.equal(calls.restarted, 1);
    assert.ok(res.backupDir);

    const backupFile = path.join(res.backupDir, "sqlite-workspaces-backup.json");
    const backupData = JSON.parse(await fs.readFile(backupFile, "utf8"));
    assert.equal(backupData.deletedRows.length, 1);
    assert.equal(backupData.deletedRows[0].workspace_id, "ws_arch");

    const after = await scanArchiveState(home);
    assert.deepEqual([...after.activeWorkspaceIds], ["ws_live"]);
    assert.deepEqual([...after.archivedWorkspaceIds], ["ws_arch_keep"], "unconfirmed archived workspace must stay");
    assert.equal(after.archivedAgentFiles.length, 0, "both daemon-deleted and orphan SQLite agents must be removed");
    assert.deepEqual([...after.activeAgentIds], ["a_live"]);
    assert.equal("parentWorkspaceId" in after.activeWorkspaces[0], false, "dangling parentWorkspaceId must be cleared");

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const orphanScopes = checkDb
        .prepare("SELECT COUNT(*) AS cnt FROM timeline_scopes WHERE agent_id = 'a_orphan_arch'")
        .get();
      assert.equal(Number(orphanScopes.cnt), 0, "orphan agent timeline scopes should be cleaned up");
      const internalRow = checkDb.prepare("SELECT id FROM agents WHERE id = 'a_internal'").get();
      assert.ok(internalRow, "internal agent must not be touched");
    } finally {
      checkDb.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("SQLite mode wins over stale legacy workspaces.json when paseo.db has legacy_json_import_v1 marker", async () => {
  const { root, home } = await makeTempFixture();
  try {
    await writeJson(path.join(home, "projects", "workspaces.json"), [
      { workspaceId: "ws_stale_json", archivedAt: "2026-12-01T00:00:00Z" },
    ]);
    createSqliteFixtureDb(path.join(home, "paseo.db"), {
      workspaces: [{ workspaceId: "ws_live_db", archivedAt: null }],
      legacyImported: true,
    });

    const state = await scanArchiveState(home);
    assert.equal(state.storageKind, "sqlite");
    assert.deepEqual([...state.activeWorkspaceIds], ["ws_live_db"]);
    assert.equal(state.archivedWorkspaces.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});



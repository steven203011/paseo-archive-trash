const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.attrs = new Map();
    this.style = {};
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this._textContent = "";
    this.clickCount = 0;
    this.eventsDispatched = [];
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur.tag === "body") return true;
      cur = cur.parentElement;
    }
    return false;
  }
  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this._textContent = v == null ? "" : String(v);
    this.children = [];
  }
  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this._textContent = "";
    for (const n of nodes) this.appendChild(n);
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  matches(selector) {
    const m = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(selector);
    if (!m) return false;
    return this.getAttribute(m[1]) === m[2];
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector) {
    const out = [];
    for (const child of this.children) {
      if (child.matches(selector)) out.push(child);
      out.push(...child.querySelectorAll(selector));
    }
    return out;
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatchEvent(ev) {
    this.eventsDispatched.push(ev.type ?? "event");
    const list = this.listeners.get(ev.type) ?? [];
    for (const fn of list) fn(ev);
    return true;
  }
  click() {
    this.clickCount++;
    const ev = { type: "click", preventDefault() {}, stopPropagation() {} };
    this.dispatchEvent(ev);
  }
}

function setupFakeDom() {
  const body = new FakeElement("body");
  const panel = new FakeElement("div");
  panel.setAttribute("data-testid", "command-center-panel");
  const allTab = new FakeElement("div");
  allTab.setAttribute("data-testid", "command-center-tab-all");
  allTab.setAttribute("aria-selected", "false");
  const archivedTab = new FakeElement("div");
  archivedTab.setAttribute("data-testid", "command-center-tab-archived");
  archivedTab.setAttribute("aria-selected", "true");
  const rowBtn = new FakeElement("div");
  rowBtn.setAttribute("role", "button");
  rowBtn.textContent = "Unarchive";

  const tabSwitches = [];
  allTab.addEventListener("click", () => {
    tabSwitches.push("all");
    allTab.setAttribute("aria-selected", "true");
    archivedTab.setAttribute("aria-selected", "false");
  });
  archivedTab.addEventListener("click", () => {
    tabSwitches.push("archived");
    allTab.setAttribute("aria-selected", "false");
    archivedTab.setAttribute("aria-selected", "true");
    // Simulate Paseo re-querying fresh empty list on tab re-entry
    if (rowBtn.isConnected) rowBtn.remove();
  });

  panel.appendChild(allTab);
  panel.appendChild(archivedTab);
  panel.appendChild(rowBtn);
  body.appendChild(panel);

  const storage = new Map();
  let visibilityEvents = 0;

  globalThis.document = {
    body,
    visibilityState: "visible",
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    querySelector: (sel) => body.querySelector(sel),
    dispatchEvent: (ev) => {
      if (ev.type === "visibilitychange") visibilityEvents++;
      return true;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = {
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (h) => clearTimeout(h),
    sessionStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.Event = class {
    constructor(type) {
      this.type = type;
    }
  };

  return {
    body,
    panel,
    allTab,
    archivedTab,
    rowBtn,
    tabSwitches,
    getVisibilityEvents: () => visibilityEvents,
  };
}

function loadWebModule() {
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "react-native") return { Platform: { OS: "web" } };
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve("../.test-build/client/web.js")];
    return require("../.test-build/client/web.js");
  } finally {
    Module._load = origLoad;
  }
}

function findBarButton(panel, label) {
  const bar = panel.querySelector('[data-testid="paseo-archive-trash-bar"]');
  if (!bar) return null;
  for (const btn of bar.querySelectorAll('[role="button"]')) {
    if (btn.textContent.trim() === label) return btn;
  }
  return null;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("waits for new serverBootId after workspace restart, then bounces Archived tab to refresh rows cleanly", async () => {
  const dom = setupFakeDom();
  const { installArchivedTabTrash } = loadWebModule();

  let summaryCalls = 0;
  const cleanup = installArchivedTabTrash({
    reconnectTimeoutMs: 5000,
    pollIntervalMs: 30,
    rpcAttemptTimeoutMs: 200,
    async fetchSummary() {
      summaryCalls++;
      if (summaryCalls === 1) {
        return {
          archivedWorkspaces: 2,
          archivedAgents: 1,
          activeWorkspaces: 5,
          workspacesFile: "workspaces.v2.json",
          runningActiveAgents: [],
          serverBootId: "boot-old",
          scheduledEmpty: null,
          lastScheduledEvent: null,
        };
      }
      // First post-restart poll still sees old boot ID (must NOT prematurely succeed)
      if (summaryCalls === 2) {
        return {
          archivedWorkspaces: 0,
          archivedAgents: 0,
          activeWorkspaces: 5,
          workspacesFile: "workspaces.v2.json",
          runningActiveAgents: [],
          serverBootId: "boot-old",
          scheduledEmpty: null,
          lastScheduledEvent: null,
        };
      }
      // Second post-restart poll fails while daemon is down
      if (summaryCalls === 3) {
        throw new Error("disconnected");
      }
      // Third post-restart poll sees NEW boot ID
      return {
        archivedWorkspaces: 0,
        archivedAgents: 0,
        activeWorkspaces: 5,
        workspacesFile: "workspaces.v2.json",
        runningActiveAgents: [],
        serverBootId: "boot-new",
        scheduledEmpty: null,
        lastScheduledEvent: null,
      };
    },
    async emptyTrash() {
      return {
        status: "ok",
        deletedWorkspaces: 2,
        deletedAgents: 1,
        remainingWorkspaces: 0,
        restarting: true,
        runningAgents: [],
        backupDir: "/tmp/bk",
        message: "已永久清空 2 个已归档工作区和 1 个已归档对话，正在重连刷新后台...",
        serverBootId: "boot-old",
        scheduledEmpty: null,
      };
    },
  });

  try {
    await wait(20);
    const openBtn = findBarButton(dom.panel, "Empty Archive");
    assert.ok(openBtn, "expected Empty Archive button");
    openBtn.click();

    const confirmBtn = findBarButton(dom.panel, "Confirm Empty");
    assert.ok(confirmBtn, "expected Confirm Empty button");
    confirmBtn.click();

    await wait(600);
    assert.ok(summaryCalls >= 4, `expected polling until boot-new, got ${summaryCalls} calls`);
    assert.deepEqual(dom.tabSwitches, ["all", "archived"]);
    assert.equal(dom.rowBtn.isConnected, false, "archived row should be cleared after tab bounce");
    assert.ok(findBarButton(dom.panel, "Archive Empty"), "bar should transition cleanly to Archive Empty");
    assert.ok(dom.getVisibilityEvents() >= 1, "should nudge host reconnect via visibilitychange");
  } finally {
    cleanup();
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.MutationObserver;
    delete globalThis.Event;
  }
});

test("reconnect timeout transitions cleanly out of busy state to retry button instead of hanging forever", async () => {
  const dom = setupFakeDom();
  const { installArchivedTabTrash } = loadWebModule();

  let call = 0;
  const cleanup = installArchivedTabTrash({
    reconnectTimeoutMs: 120,
    pollIntervalMs: 25,
    rpcAttemptTimeoutMs: 40,
    async fetchSummary() {
      call++;
      if (call === 1) {
        return {
          archivedWorkspaces: 1,
          archivedAgents: 0,
          activeWorkspaces: 3,
          workspacesFile: "workspaces.v2.json",
          runningActiveAgents: [],
          serverBootId: "boot-old",
          scheduledEmpty: null,
          lastScheduledEvent: null,
        };
      }
      throw new Error("still offline");
    },
    async emptyTrash() {
      return {
        status: "ok",
        deletedWorkspaces: 1,
        deletedAgents: 0,
        remainingWorkspaces: 0,
        restarting: true,
        runningAgents: [],
        backupDir: "/tmp/bk",
        message: "正在重连刷新...",
        serverBootId: "boot-old",
        scheduledEmpty: null,
      };
    },
  });

  try {
    await wait(20);
    findBarButton(dom.panel, "Empty Archive").click();
    findBarButton(dom.panel, "Confirm Empty").click();
    await wait(260);

    assert.equal(findBarButton(dom.panel, "Working..."), null, "must never remain stuck at Working...");
    assert.ok(findBarButton(dom.panel, "Refresh"), "should expose Refresh recovery button on timeout");
  } finally {
    cleanup();
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.MutationObserver;
    delete globalThis.Event;
  }
});

test("when active agent is running, clicking Empty Archive offers non-blocking agents-only and auto-empty-on-idle choices", async () => {
  const dom = setupFakeDom();
  const { installArchivedTabTrash } = loadWebModule();

  const receivedModes = [];
  let archivedAgents = 3;
  let scheduled = null;
  let cancelCalls = 0;

  const cleanup = installArchivedTabTrash({
    schedulePollIntervalMs: 40,
    async fetchSummary() {
      return {
        archivedWorkspaces: 2,
        archivedAgents,
        activeWorkspaces: 4,
        workspacesFile: "paseo.db",
        runningActiveAgents: ["Build Pipeline"],
        serverBootId: "boot-1",
        scheduledEmpty: scheduled,
        lastScheduledEvent: null,
      };
    },
    async emptyTrash(mode) {
      receivedModes.push(mode);
      if (mode === "agents_only") {
        archivedAgents = 0;
        return {
          status: "ok",
          deletedWorkspaces: 0,
          deletedAgents: 3,
          remainingWorkspaces: 2,
          restarting: false,
          runningAgents: ["Build Pipeline"],
          backupDir: null,
          message: "Permanently removed 3 archived agents without restarting the daemon; 2 archived workspaces remaining.",
          serverBootId: "boot-1",
          scheduledEmpty: null,
        };
      }
      if (mode === "schedule_on_idle") {
        scheduled = {
          queuedAt: "2026-12-29T07:00:00.000Z",
          expiresAt: "2026-12-29T09:00:00.000Z",
          targetWorkspaceCount: 2,
          targetAgentCount: 0,
          gracePending: false,
          runningAgents: ["Build Pipeline"],
        };
        return {
          status: "scheduled",
          deletedWorkspaces: 0,
          deletedAgents: 0,
          remainingWorkspaces: 2,
          restarting: false,
          runningAgents: ["Build Pipeline"],
          backupDir: null,
          message: "Scheduled auto-empty for 2 archived workspaces.",
          serverBootId: "boot-1",
          scheduledEmpty: scheduled,
        };
      }
      throw new Error(`unexpected mode: ${mode}`);
    },
    async cancelSchedule() {
      cancelCalls++;
      scheduled = null;
      return {
        cancelled: true,
        message: "Cancelled scheduled auto-empty.",
        serverBootId: "boot-1",
      };
    },
  });

  try {
    await wait(25);
    findBarButton(dom.panel, "Empty Archive").click();

    // Immediately shows non-blocking choices with clear explanation
    const bar = dom.panel.querySelector('[data-testid="paseo-archive-trash-bar"]');
    assert.match(bar.textContent, /daemon reload/i);
    assert.match(bar.textContent, /Build Pipeline/);

    const agentsOnlyBtn = findBarButton(dom.panel, "Clear 3 Agents");
    assert.ok(agentsOnlyBtn, "should offer Clear 3 Agents");
    assert.ok(findBarButton(dom.panel, "Auto-Empty When Idle"), "should offer Auto-Empty When Idle");
    assert.ok(findBarButton(dom.panel, "Not Now"), "should offer Not Now");

    // Step 1: Clear agents only without restart
    agentsOnlyBtn.click();
    await wait(40);
    assert.deepEqual(receivedModes, ["agents_only"]);

    // Now archivedAgents is 0, so clicking Empty Archive again should hide the agents-only button
    findBarButton(dom.panel, "Empty Archive").click();
    assert.equal(findBarButton(dom.panel, "Clear 3 Agents"), null);
    const scheduleBtn = findBarButton(dom.panel, "Auto-Empty When Idle");
    assert.ok(scheduleBtn);

    // Step 2: Schedule auto-empty on idle
    scheduleBtn.click();
    await wait(30);
    assert.deepEqual(receivedModes, ["agents_only", "schedule_on_idle"]);
    const cancelBtn = findBarButton(dom.panel, "Cancel Schedule");
    assert.ok(cancelBtn, "should transition into scheduled waiting state with Cancel Schedule button");

    // Step 3: Cancel reservation
    cancelBtn.click();
    await wait(30);
    assert.equal(cancelCalls, 1);
    assert.ok(findBarButton(dom.panel, "Empty Archive"), "should return to idle state after cancelling");
  } finally {
    cleanup();
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.MutationObserver;
    delete globalThis.Event;
  }
});

test("while viewing Archived tab in scheduled mode, detects background auto-empty restart and refreshes list automatically", async () => {
  const dom = setupFakeDom();
  const { installArchivedTabTrash } = loadWebModule();

  let pollCount = 0;
  const cleanup = installArchivedTabTrash({
    schedulePollIntervalMs: 30,
    pollIntervalMs: 25,
    reconnectTimeoutMs: 2000,
    rpcAttemptTimeoutMs: 100,
    async fetchSummary() {
      pollCount++;
      if (pollCount === 1) {
        return {
          archivedWorkspaces: 1,
          archivedAgents: 0,
          activeWorkspaces: 2,
          workspacesFile: "workspaces.v2.json",
          runningActiveAgents: [],
          serverBootId: "boot-old",
          scheduledEmpty: {
            queuedAt: "2026-12-29T07:00:00.000Z",
            expiresAt: "2026-12-29T09:00:00.000Z",
            targetWorkspaceCount: 1,
            targetAgentCount: 0,
            gracePending: true,
            runningAgents: [],
          },
          lastScheduledEvent: null,
        };
      }
      // Daemon restarted in background and came back with new boot ID + empty archive
      return {
        archivedWorkspaces: 0,
        archivedAgents: 0,
        activeWorkspaces: 2,
        workspacesFile: "workspaces.v2.json",
        runningActiveAgents: [],
        serverBootId: "boot-new",
        scheduledEmpty: null,
        lastScheduledEvent: null,
      };
    },
    async emptyTrash() {
      throw new Error("should not call emptyTrash");
    },
  });

  try {
    await wait(500);
    assert.ok(pollCount >= 2);
    assert.deepEqual(dom.tabSwitches, ["all", "archived"]);
    assert.equal(dom.rowBtn.isConnected, false, "archived rows should refresh after background auto-empty");
    assert.ok(findBarButton(dom.panel, "Archive Empty"));
  } finally {
    cleanup();
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.MutationObserver;
    delete globalThis.Event;
  }
});

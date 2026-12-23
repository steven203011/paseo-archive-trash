import type { RpcOutput } from "@getpaseo/plugin";
import { Platform } from "react-native";
import type { archiveSummaryRpc, emptyArchiveRpc } from "../shared/trash";

// This plugin typechecks without the DOM library. Declare only what this module uses.
interface DomEvent {
  readonly key?: string;
  preventDefault(): void;
  stopPropagation(): void;
}
interface DomNode {
  readonly parentElement: DomElement | null;
}
interface DomElement extends DomNode {
  readonly style: Record<string, string>;
  textContent: string | null;
  readonly isConnected: boolean;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  contains(node: unknown): boolean;
  appendChild(child: DomElement): void;
  replaceChildren(...nodes: DomElement[]): void;
  remove(): void;
  click?(): void;
  dispatchEvent?(event: unknown): boolean;
  addEventListener(type: string, listener: (event: DomEvent) => void): void;
}
interface DomMutationRecord {
  readonly target: unknown;
}
interface DomMutationObserver {
  observe(target: DomElement, options: Record<string, unknown>): void;
  disconnect(): void;
}
interface DomDocument {
  readonly body: DomElement;
  readonly visibilityState?: string;
  createElement(tag: string): DomElement;
  createElementNS(ns: string, tag: string): DomElement;
  querySelector(selector: string): DomElement | null;
  dispatchEvent?(event: unknown): boolean;
  addEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: DomEvent) => void, capture?: boolean): void;
}
interface DomWindow {
  requestAnimationFrame(cb: () => void): number;
  cancelAnimationFrame(handle: number): void;
  sessionStorage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
}

declare const document: DomDocument;
declare const window: DomWindow;
declare const MutationObserver: new (cb: (records: DomMutationRecord[]) => void) => DomMutationObserver;
declare const Event: new (type: string, init?: { bubbles?: boolean; cancelable?: boolean }) => unknown;
declare const MouseEvent:
  | (new (type: string, init?: { bubbles?: boolean; cancelable?: boolean; button?: number }) => unknown)
  | undefined;
declare const PointerEvent:
  | (new (type: string, init?: { bubbles?: boolean; cancelable?: boolean; button?: number; pointerType?: string }) => unknown)
  | undefined;

const PANEL_SELECTOR = '[data-testid="command-center-panel"]';
const ARCHIVED_TAB_SELECTOR = '[data-testid="command-center-tab-archived"]';
const FALLBACK_BOUNCE_TAB_SELECTORS = [
  '[data-testid="command-center-tab-all"]',
  '[data-testid="command-center-tab-workspaces"]',
  '[data-testid="command-center-tab-actions"]',
];
const BAR_TEST_ID = "paseo-archive-trash-bar";
const PENDING_REFRESH_KEY = "paseo-archive-trash:pending-refresh";
const SVG_NS = "http://www.w3.org/2000/svg";

export type ArchiveSummary = RpcOutput<typeof archiveSummaryRpc>;
export type EmptyArchiveResult = RpcOutput<typeof emptyArchiveRpc>;

export interface ArchiveTrashHandlers {
  fetchSummary(): Promise<ArchiveSummary>;
  emptyTrash(): Promise<EmptyArchiveResult>;
  reconnectTimeoutMs?: number;
  pollIntervalMs?: number;
  rpcAttemptTimeoutMs?: number;
}

type BarMode = "loading" | "idle" | "confirm" | "busy" | "blocked" | "done" | "error";

function createTrashSvg(size = 14): DomElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  Object.assign(svg.style, { display: "block", flexShrink: "0" });

  const shapes: Array<[string, Record<string, string>]> = [
    ["path", { d: "M3 6h18" }],
    ["path", { d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" }],
    ["path", { d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" }],
    ["line", { x1: "10", x2: "10", y1: "11", y2: "17" }],
    ["line", { x1: "14", x2: "14", y1: "11", y2: "17" }],
  ];
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
  }
  return svg;
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatCount(summary: ArchiveSummary): string {
  const total = summary.archivedWorkspaces + summary.archivedAgents;
  if (total === 0) return "Archive is empty";
  const parts: string[] = [];
  if (summary.archivedWorkspaces > 0) parts.push(pluralize(summary.archivedWorkspaces, "workspace"));
  if (summary.archivedAgents > 0) parts.push(pluralize(summary.archivedAgents, "agent"));
  return `Archived: ${parts.join(" · ")}`;
}

let toastEl: DomElement | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

function showToast(message: string, tone: "normal" | "danger" = "normal"): void {
  toastEl?.remove();
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  const el = document.createElement("div");
  el.setAttribute("role", "status");
  el.textContent = message;
  Object.assign(el.style, {
    position: "fixed",
    zIndex: "2147483001",
    left: "50%",
    top: "56px",
    transform: "translateX(-50%)",
    padding: "8px 14px",
    borderRadius: "8px",
    border:
      tone === "danger"
        ? "1px solid var(--colors-status-danger, #dc2626)"
        : "1px solid var(--colors-border-accent, var(--colors-border))",
    background: "var(--colors-popover, var(--colors-surface0))",
    color:
      tone === "danger"
        ? "var(--colors-status-danger, #dc2626)"
        : "var(--colors-foreground)",
    boxShadow: "0 6px 18px rgba(0, 0, 0, 0.16)",
    font: "13px/1.4 system-ui, -apple-system, sans-serif",
    pointerEvents: "none",
  });
  document.body.appendChild(el);
  toastEl = el;
  toastTimer = setTimeout(() => {
    el.remove();
    if (toastEl === el) toastEl = null;
  }, 3000);
}

function makeButton(options: {
  label: string;
  title?: string;
  icon?: DomElement;
  variant: "subtle" | "danger" | "danger-solid" | "disabled";
  onClick?: () => void;
}): DomElement {
  const btn = document.createElement("div");
  btn.setAttribute("role", "button");
  btn.setAttribute("tabindex", options.variant === "disabled" ? "-1" : "0");
  btn.setAttribute("aria-label", options.title ?? options.label);
  if (options.title) btn.setAttribute("title", options.title);
  if (options.variant === "disabled") btn.setAttribute("aria-disabled", "true");

  const baseBg =
    options.variant === "danger-solid"
      ? "var(--colors-status-danger, #dc2626)"
      : options.variant === "subtle"
        ? "var(--colors-surface1, transparent)"
        : "transparent";
  const baseColor =
    options.variant === "danger-solid"
      ? "#ffffff"
      : options.variant === "danger"
        ? "var(--colors-status-danger, #dc2626)"
        : options.variant === "disabled"
          ? "var(--colors-foreground-muted)"
          : "var(--colors-foreground)";
  const borderColor =
    options.variant === "danger-solid"
      ? "var(--colors-status-danger, #dc2626)"
      : options.variant === "danger"
        ? "var(--colors-border)"
        : "var(--colors-border)";

  Object.assign(btn.style, {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "6px",
    height: "28px",
    padding: "0 10px",
    borderRadius: "9999px",
    border: `1px solid ${borderColor}`,
    background: baseBg,
    color: baseColor,
    font: "500 12px/1 system-ui, -apple-system, sans-serif",
    cursor: options.variant === "disabled" ? "default" : "pointer",
    opacity: options.variant === "disabled" ? "0.45" : "1",
    userSelect: "none",
    whiteSpace: "nowrap",
    transition: "background-color 120ms ease, border-color 120ms ease, opacity 120ms ease",
  });

  if (options.icon) btn.appendChild(options.icon);
  const textNode = document.createElement("span");
  textNode.textContent = options.label;
  btn.appendChild(textNode);

  if (options.variant !== "disabled") {
    btn.addEventListener("mouseenter", () => {
      if (options.variant === "danger-solid") {
        btn.style.opacity = "0.9";
      } else if (options.variant === "danger") {
        btn.style.background = "var(--colors-interaction-highlight, rgba(220,38,38,0.08))";
        btn.style.borderColor = "var(--colors-status-danger, #dc2626)";
      } else {
        btn.style.background = "var(--colors-interaction-highlight, rgba(128,128,128,0.12))";
      }
    });
    btn.addEventListener("mouseleave", () => {
      btn.style.opacity = "1";
      btn.style.background = baseBg;
      btn.style.borderColor = borderColor;
    });
    btn.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      options.onClick?.();
    });
    btn.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        ev.stopPropagation();
        options.onClick?.();
      }
    });
  }

  return btn;
}

function pressElement(el: DomElement): void {
  const init = { bubbles: true, cancelable: true, button: 0 };
  if (typeof PointerEvent === "function" && el.dispatchEvent) {
    el.dispatchEvent(new PointerEvent("pointerdown", { ...init, pointerType: "mouse" }));
  }
  if (typeof MouseEvent === "function" && el.dispatchEvent) {
    el.dispatchEvent(new MouseEvent("mousedown", init));
  }
  if (typeof PointerEvent === "function" && el.dispatchEvent) {
    el.dispatchEvent(new PointerEvent("pointerup", { ...init, pointerType: "mouse" }));
  }
  if (typeof MouseEvent === "function" && el.dispatchEvent) {
    el.dispatchEvent(new MouseEvent("mouseup", init));
  }
  if (typeof el.click === "function") {
    el.click();
  } else if (typeof MouseEvent === "function" && el.dispatchEvent) {
    el.dispatchEvent(new MouseEvent("click", init));
  }
}

function nudgeHostReconnect(): void {
  try {
    if (document.visibilityState !== "hidden" && typeof Event === "function" && document.dispatchEvent) {
      document.dispatchEvent(new Event("visibilitychange", { bubbles: false }));
    }
  } catch {
    // Best-effort hint only.
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function savePendingRefresh(oldBootId: string): void {
  try {
    window.sessionStorage?.setItem(
      PENDING_REFRESH_KEY,
      JSON.stringify({ oldBootId, expiresAt: Date.now() + 60_000 }),
    );
  } catch {
    // ignore storage errors
  }
}

function consumePendingRefresh(currentBootId: string): boolean {
  try {
    const raw = window.sessionStorage?.getItem(PENDING_REFRESH_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { oldBootId?: string; expiresAt?: number };
    if (!parsed.expiresAt || Date.now() > parsed.expiresAt) {
      window.sessionStorage?.removeItem(PENDING_REFRESH_KEY);
      return false;
    }
    if (parsed.oldBootId && parsed.oldBootId !== currentBootId) {
      window.sessionStorage?.removeItem(PENDING_REFRESH_KEY);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function clearPendingRefresh(): void {
  try {
    window.sessionStorage?.removeItem(PENDING_REFRESH_KEY);
  } catch {
    // ignore
  }
}

function panelStillShowsArchivedRows(panel: DomElement | null): boolean {
  if (!panel) return false;
  const buttons = panel.querySelectorAll('[role="button"]');
  for (let i = 0; i < buttons.length; i++) {
    const txt = (buttons[i].textContent ?? "").trim().toLowerCase();
    if (txt === "unarchive" || txt === "取消归档" || txt === "恢复") {
      return true;
    }
  }
  return false;
}

/**
 * Desktop & web: watches Paseo's Command Center modal and mounts a bottom-right Trash footer bar
 * whenever the Archived tab is active. No-op on iOS/Android.
 */
export function installArchivedTabTrash(handlers: ArchiveTrashHandlers): () => void {
  if (Platform.OS !== "web" || typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }

  const reconnectTimeoutMs = handlers.reconnectTimeoutMs ?? 45_000;
  const pollIntervalMs = handlers.pollIntervalMs ?? 1_500;
  const rpcAttemptTimeoutMs = handlers.rpcAttemptTimeoutMs ?? 2_500;

  let disposed = false;
  let bar: DomElement | null = null;
  let attachedPanel: DomElement | null = null;
  let rafHandle: number | null = null;
  let mode: BarMode = "loading";
  let summary: ArchiveSummary | null = null;
  let statusText = "";
  let loadSeq = 0;
  let suppressDetach = false;

  const isArchivedTabActive = (panel: DomElement | null): boolean => {
    if (!panel) return false;
    const tab = panel.querySelector(ARCHIVED_TAB_SELECTOR);
    return tab?.getAttribute("aria-selected") === "true";
  };

  /**
   * Paseo's `useCommandCenterArchiveSearch` caches the current tab/query and does not re-query when
   * an existing host's archived list empties. A 1-frame tab bounce resets that internal cache and
   * reloads the Archived tab cleanly in place.
   */
  const refreshArchivedTabView = async (): Promise<void> => {
    const panel = document.querySelector(PANEL_SELECTOR);
    if (!panel || !isArchivedTabActive(panel)) return;

    let otherTab: DomElement | null = null;
    for (const sel of FALLBACK_BOUNCE_TAB_SELECTORS) {
      const candidate = panel.querySelector(sel);
      if (candidate) {
        otherTab = candidate;
        break;
      }
    }
    if (!otherTab) return;

    suppressDetach = true;
    try {
      pressElement(otherTab);
      await new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve());
      });
      if (disposed) return;
      const latestPanel = document.querySelector(PANEL_SELECTOR);
      const archivedTab = latestPanel?.querySelector(ARCHIVED_TAB_SELECTOR);
      if (archivedTab) {
        pressElement(archivedTab);
      }
      await new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve());
      });
    } finally {
      suppressDetach = false;
    }
  };

  const triggerArchivedListRefreshWithRetry = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (disposed) return;
    await refreshArchivedTabView();
    await new Promise((resolve) => setTimeout(resolve, 900));
    if (disposed) return;
    const panel = document.querySelector(PANEL_SELECTOR);
    if (panel && isArchivedTabActive(panel) && panelStillShowsArchivedRows(panel)) {
      await refreshArchivedTabView();
    }
  };

  const renderBar = () => {
    if (!bar) return;

    const left = document.createElement("div");
    Object.assign(left.style, {
      flex: "1 1 auto",
      minWidth: "0",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      font: "12px/1.4 system-ui, -apple-system, sans-serif",
      color:
        mode === "confirm" || mode === "error" || mode === "blocked"
          ? "var(--colors-status-danger, #dc2626)"
          : "var(--colors-foreground-muted)",
    });

    const right = document.createElement("div");
    Object.assign(right.style, {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      flexShrink: "0",
    });

    const total = (summary?.archivedWorkspaces ?? 0) + (summary?.archivedAgents ?? 0);

    if (mode === "loading") {
      left.textContent = "Loading archived items...";
      right.appendChild(
        makeButton({
          label: "Empty Archive",
          icon: createTrashSvg(14),
          variant: "disabled",
        }),
      );
    } else if (mode === "busy") {
      left.textContent = statusText || "Emptying archive...";
      right.appendChild(
        makeButton({
          label: "Emptying...",
          icon: createTrashSvg(14),
          variant: "disabled",
        }),
      );
    } else if (mode === "confirm") {
      left.textContent = `Permanently delete all ${pluralize(total, "archived item")}? This cannot be undone.`;
      right.appendChild(
        makeButton({
          label: "Cancel",
          variant: "subtle",
          onClick: () => {
            mode = "idle";
            statusText = "";
            renderBar();
          },
        }),
      );
      right.appendChild(
        makeButton({
          label: "Confirm Empty",
          title: "Permanently delete all archived workspaces and agents",
          icon: createTrashSvg(14),
          variant: "danger-solid",
          onClick: () => {
            void runEmpty();
          },
        }),
      );
    } else if (mode === "blocked" || mode === "error") {
      left.textContent = statusText;
      left.setAttribute("title", statusText);
      right.appendChild(
        makeButton({
          label: mode === "error" ? "Refresh" : "Dismiss",
          variant: "subtle",
          onClick: () => {
            mode = "idle";
            statusText = "";
            void refreshSummary();
          },
        }),
      );
    } else if (mode === "done") {
      left.textContent = statusText || "Archive is empty";
      right.appendChild(
        makeButton({
          label: "Emptied",
          icon: createTrashSvg(14),
          variant: "disabled",
        }),
      );
    } else {
      left.textContent = summary ? formatCount(summary) : "Archive Trash";
      if (total > 0) {
        right.appendChild(
          makeButton({
            label: "Empty Archive",
            title: "Permanently delete all archived workspaces and agents",
            icon: createTrashSvg(14),
            variant: "danger",
            onClick: () => {
              mode = "confirm";
              renderBar();
            },
          }),
        );
      } else {
        right.appendChild(
          makeButton({
            label: "Emptied",
            title: "No archived items to delete",
            icon: createTrashSvg(14),
            variant: "disabled",
          }),
        );
      }
    }

    bar.replaceChildren(left, right);
  };

  const refreshSummary = async () => {
    const seq = ++loadSeq;
    mode = "loading";
    renderBar();
    try {
      const next = await handlers.fetchSummary();
      if (disposed || seq !== loadSeq) return;
      summary = next;
      mode = "idle";
      statusText = "";
      renderBar();
      if (consumePendingRefresh(next.serverBootId)) {
        void triggerArchivedListRefreshWithRetry();
      }
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      mode = "error";
      statusText = `Failed to load archived items: ${error instanceof Error ? error.message : String(error)}`;
      renderBar();
    }
  };

  const waitReconnectAndRefresh = async (oldBootId: string, clearedSummary: string) => {
    const startedAt = Date.now();
    const deadline = startedAt + reconnectTimeoutMs;
    let attempt = 0;

    // Wait briefly so the old daemon worker actually begins shutting down before probing.
    await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, pollIntervalMs)));

    while (!disposed && Date.now() < deadline) {
      attempt++;
      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      statusText = `${clearedSummary} — reconnecting to refresh (${elapsedSec}s)...`;
      renderBar();

      // Nudge Paseo's host runtime to skip exponential backoff as soon as the new worker is listening.
      if (attempt >= 2 && attempt % 2 === 0) {
        nudgeHostReconnect();
      }

      try {
        const next = await withTimeout(handlers.fetchSummary(), rpcAttemptTimeoutMs);
        if (disposed) return;
        if (next.serverBootId !== oldBootId) {
          clearPendingRefresh();
          summary = next;
          mode = "done";
          statusText = "Archive is empty";
          renderBar();
          showToast("Archive trash emptied");
          await triggerArchivedListRefreshWithRetry();
          return;
        }
      } catch {
        // Still reconnecting; continue polling until deadline.
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    if (disposed) return;
    clearPendingRefresh();
    mode = "error";
    statusText = "Archive emptied, but reconnect timed out. Click Refresh or press Ctrl+R.";
    renderBar();
    showToast("Archive emptied — click Refresh to update the list", "danger");
  };

  const runEmpty = async () => {
    if (mode === "busy") return;
    mode = "busy";
    statusText = "Emptying archive...";
    renderBar();
    try {
      const result = await handlers.emptyTrash();
      if (disposed) return;
      if (result.status === "blocked_running") {
        mode = "blocked";
        statusText = result.message;
        renderBar();
        showToast(result.message, "danger");
        return;
      }
      if (result.status === "empty") {
        summary = {
          archivedWorkspaces: 0,
          archivedAgents: 0,
          activeWorkspaces: summary?.activeWorkspaces ?? 0,
          workspacesFile: summary?.workspacesFile ?? "workspaces.v2.json",
          runningActiveAgents: [],
          serverBootId: result.serverBootId,
        };
        mode = "done";
        statusText = result.message;
        renderBar();
        return;
      }
      if (result.restarting) {
        savePendingRefresh(result.serverBootId);
        mode = "busy";
        const parts: string[] = [];
        if (result.deletedWorkspaces > 0) parts.push(pluralize(result.deletedWorkspaces, "workspace"));
        if (result.deletedAgents > 0) parts.push(pluralize(result.deletedAgents, "agent"));
        const clearedSummary = `Emptied ${parts.join(" and ")}`;
        statusText = `${clearedSummary} — reconnecting to refresh...`;
        renderBar();
        showToast(`${clearedSummary}. Refreshing list after reconnect...`);
        void waitReconnectAndRefresh(result.serverBootId, clearedSummary);
        return;
      }
      summary = {
        archivedWorkspaces: 0,
        archivedAgents: 0,
        activeWorkspaces: summary?.activeWorkspaces ?? 0,
        workspacesFile: summary?.workspacesFile ?? "workspaces.v2.json",
        runningActiveAgents: [],
        serverBootId: result.serverBootId,
      };
      mode = "done";
      statusText = result.message;
      renderBar();
      showToast(result.message);
      await triggerArchivedListRefreshWithRetry();
    } catch (error) {
      if (disposed) return;
      mode = "error";
      statusText = `Failed to empty archive: ${error instanceof Error ? error.message : String(error)}`;
      renderBar();
      showToast(statusText, "danger");
    }
  };

  const detachBar = () => {
    bar?.remove();
    bar = null;
    attachedPanel = null;
    mode = "loading";
    statusText = "";
  };

  const ensureBar = (panel: DomElement) => {
    if (bar && attachedPanel === panel && bar.isConnected) return;
    detachBar();
    const el = document.createElement("div");
    el.setAttribute("data-testid", BAR_TEST_ID);
    Object.assign(el.style, {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "12px",
      padding: "10px 16px",
      flexShrink: "0",
      borderTop: "1px solid var(--colors-border)",
      background: "var(--colors-surface0)",
    });
    el.addEventListener("mousedown", (ev) => ev.stopPropagation());
    el.addEventListener("click", (ev) => ev.stopPropagation());
    panel.appendChild(el);
    bar = el;
    attachedPanel = panel;
    void refreshSummary();
  };

  const sync = () => {
    rafHandle = null;
    if (disposed || suppressDetach) return;
    const panel = document.querySelector(PANEL_SELECTOR);
    if (panel && isArchivedTabActive(panel)) {
      ensureBar(panel);
    } else if (bar) {
      detachBar();
    }
  };

  const scheduleSync = () => {
    if (disposed || rafHandle !== null) return;
    rafHandle = window.requestAnimationFrame(sync);
  };

  const onKeyDown = (ev: DomEvent) => {
    if (ev.key === "Escape" && bar && mode === "confirm") {
      ev.preventDefault();
      ev.stopPropagation();
      mode = "idle";
      statusText = "";
      renderBar();
    }
  };

  const observer = new MutationObserver((records) => {
    if (bar && records.every((rec) => rec.target === bar || bar?.contains(rec.target))) {
      return;
    }
    scheduleSync();
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-selected"],
  });
  document.addEventListener("keydown", onKeyDown, true);
  sync();

  return () => {
    disposed = true;
    observer.disconnect();
    document.removeEventListener("keydown", onKeyDown, true);
    if (rafHandle !== null) window.cancelAnimationFrame(rafHandle);
    detachBar();
  };
}


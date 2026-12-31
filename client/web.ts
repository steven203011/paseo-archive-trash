import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { Platform } from "react-native";
import type { archiveSummaryRpc, cancelScheduledEmptyRpc, emptyArchiveRpc } from "../shared/trash";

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
export type CancelScheduleResult = RpcOutput<typeof cancelScheduledEmptyRpc>;
export type EmptyArchiveMode = NonNullable<RpcInput<typeof emptyArchiveRpc>["mode"]>;

export interface ArchiveTrashHandlers {
  fetchSummary(): Promise<ArchiveSummary>;
  emptyTrash(mode?: EmptyArchiveMode): Promise<EmptyArchiveResult>;
  cancelSchedule?(): Promise<CancelScheduleResult>;
  reconnectTimeoutMs?: number;
  pollIntervalMs?: number;
  schedulePollIntervalMs?: number;
  rpcAttemptTimeoutMs?: number;
}

type BarMode =
  | "loading"
  | "idle"
  | "confirm"
  | "busy"
  | "blocked"
  | "scheduled"
  | "done"
  | "error";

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

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

function formatRunningNames(names: string[]): string {
  if (names.length === 0) return "active tasks";
  if (names.length === 1) return `"${names[0]}"`;
  if (names.length === 2) return `"${names[0]}" and "${names[1]}"`;
  return `"${names[0]}", "${names[1]}", and ${names.length - 2} more`;
}

function formatCountEn(workspaces: number, agents: number): string {
  const parts: string[] = [];
  if (workspaces > 0) parts.push(plural(workspaces, "archived workspace"));
  if (agents > 0) parts.push(plural(agents, "archived agent"));
  return parts.join(" and ") || "0 archived items";
}

function formatSummaryLine(summary: ArchiveSummary): string {
  const total = summary.archivedWorkspaces + summary.archivedAgents;
  if (total === 0) return "Archive is empty";
  const parts: string[] = [];
  if (summary.archivedWorkspaces > 0) parts.push(plural(summary.archivedWorkspaces, "workspace"));
  if (summary.archivedAgents > 0) parts.push(plural(summary.archivedAgents, "agent"));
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
    maxWidth: "min(560px, calc(100vw - 32px))",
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
    font: "13px/1.45 system-ui, -apple-system, sans-serif",
    pointerEvents: "none",
  });
  document.body.appendChild(el);
  toastEl = el;
  toastTimer = setTimeout(() => {
    el.remove();
    if (toastEl === el) toastEl = null;
  }, 4000);
}

function makeButton(options: {
  label: string;
  title?: string;
  icon?: DomElement;
  variant: "subtle" | "primary" | "danger" | "danger-solid" | "disabled";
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
      : options.variant === "primary"
        ? "var(--colors-accent, #2563eb)"
        : options.variant === "subtle"
          ? "var(--colors-surface1, transparent)"
          : "transparent";
  const baseColor =
    options.variant === "danger-solid" || options.variant === "primary"
      ? "#ffffff"
      : options.variant === "danger"
        ? "var(--colors-status-danger, #dc2626)"
        : options.variant === "disabled"
          ? "var(--colors-foreground-muted)"
          : "var(--colors-foreground)";
  const borderColor =
    options.variant === "danger-solid"
      ? "var(--colors-status-danger, #dc2626)"
      : options.variant === "primary"
        ? "var(--colors-accent, #2563eb)"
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
      if (options.variant === "danger-solid" || options.variant === "primary") {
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
  const schedulePollIntervalMs = handlers.schedulePollIntervalMs ?? 3_000;
  const rpcAttemptTimeoutMs = handlers.rpcAttemptTimeoutMs ?? 2_500;

  let disposed = false;
  let bar: DomElement | null = null;
  let attachedPanel: DomElement | null = null;
  let rafHandle: number | null = null;
  let schedulePollTimer: ReturnType<typeof setInterval> | null = null;
  let schedulePollInFlight = false;
  let mode: BarMode = "loading";
  let summary: ArchiveSummary | null = null;
  let statusText = "";
  let dismissedEventAt: string | null = null;
  let loadSeq = 0;
  let suppressDetach = false;

  const stopSchedulePoll = () => {
    if (schedulePollTimer !== null) {
      clearInterval(schedulePollTimer);
      schedulePollTimer = null;
    }
    schedulePollInFlight = false;
  };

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

  const startSchedulePoll = () => {
    if (schedulePollTimer !== null || disposed) return;
    schedulePollTimer = setInterval(() => {
      void pollScheduledStatus();
    }, schedulePollIntervalMs);
  };

  const pollScheduledStatus = async () => {
    if (disposed || mode !== "scheduled" || schedulePollInFlight || !bar) return;
    const knownBootId = summary?.serverBootId;
    schedulePollInFlight = true;
    try {
      const next = await withTimeout(handlers.fetchSummary(), rpcAttemptTimeoutMs);
      if (disposed || mode !== "scheduled") return;
      if (knownBootId && next.serverBootId !== knownBootId) {
        stopSchedulePoll();
        clearPendingRefresh();
        summary = next;
        mode = "done";
        statusText = "Archive auto-emptied";
        renderBar();
        showToast("Archive auto-emptied");
        await triggerArchivedListRefreshWithRetry();
        return;
      }
      summary = next;
      if (!next.scheduledEmpty) {
        stopSchedulePoll();
        mode = "idle";
        statusText = "";
        renderBar();
        if (next.lastScheduledEvent) {
          showToast(
            next.lastScheduledEvent.message,
            next.lastScheduledEvent.kind === "failed" ? "danger" : "normal",
          );
        }
        return;
      }
      renderBar();
    } catch {
      if (disposed || mode !== "scheduled") return;
      if (knownBootId) {
        // Daemon is likely restarting to finish the scheduled empty — hand off to reconnect loop.
        stopSchedulePoll();
        savePendingRefresh(knownBootId);
        mode = "busy";
        statusText = "Finishing auto-empty, reconnecting...";
        renderBar();
        void waitReconnectAndRefresh(knownBootId, "Auto-empty finished");
      }
    } finally {
      schedulePollInFlight = false;
    }
  };

  const buildBlockedMessage = (s: ArchiveSummary): string => {
    return `Removing ${plural(s.archivedWorkspaces, "archived workspace")} requires a Paseo daemon reload, paused to avoid interrupting ${formatRunningNames(s.runningActiveAgents)}.`;
  };

  const renderBar = () => {
    if (!bar) return;

    const scheduled = summary?.scheduledEmpty ?? null;
    const visibleNotice =
      mode === "idle" &&
      summary?.lastScheduledEvent &&
      summary.lastScheduledEvent.at !== dismissedEventAt
        ? summary.lastScheduledEvent
        : null;
    const stacked = mode === "blocked" || mode === "scheduled" || visibleNotice !== null;

    Object.assign(bar.style, {
      display: "flex",
      flexDirection: stacked ? "column" : "row",
      alignItems: stacked ? "stretch" : "center",
      justifyContent: "space-between",
      gap: stacked ? "8px" : "12px",
      padding: "10px 16px",
      flexShrink: "0",
      borderTop: "1px solid var(--colors-border)",
      background: "var(--colors-surface0)",
    });

    const left = document.createElement("div");
    Object.assign(left.style, {
      flex: stacked ? "0 0 auto" : "1 1 auto",
      minWidth: "0",
      overflow: stacked ? "visible" : "hidden",
      textOverflow: stacked ? "clip" : "ellipsis",
      whiteSpace: stacked ? "normal" : "nowrap",
      wordBreak: stacked ? "break-word" : "normal",
      font: "12px/1.45 system-ui, -apple-system, sans-serif",
      color:
        mode === "confirm" || mode === "error" || mode === "blocked"
          ? "var(--colors-status-danger, #dc2626)"
          : mode === "scheduled"
            ? "var(--colors-accent, var(--colors-foreground))"
            : "var(--colors-foreground-muted)",
    });

    const right = document.createElement("div");
    Object.assign(right.style, {
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-end",
      flexWrap: "wrap",
      gap: "8px",
      flexShrink: "0",
    });

    const archivedWorkspaces = summary?.archivedWorkspaces ?? 0;
    const archivedAgents = summary?.archivedAgents ?? 0;
    const total = archivedWorkspaces + archivedAgents;

    if (mode === "loading") {
      left.textContent = "Scanning archive...";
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
          label: "Working...",
          icon: createTrashSvg(14),
          variant: "disabled",
        }),
      );
    } else if (mode === "confirm") {
      left.textContent = `Permanently delete ${formatCountEn(archivedWorkspaces, archivedAgents)}? This cannot be undone.`;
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
            void runEmpty("all");
          },
        }),
      );
    } else if (mode === "blocked") {
      const msg = statusText || (summary ? buildBlockedMessage(summary) : "Active tasks are running. Paused to avoid interrupting them.");
      left.textContent = msg;
      left.setAttribute("title", msg);
      right.appendChild(
        makeButton({
          label: "Not Now",
          variant: "subtle",
          onClick: () => {
            mode = "idle";
            statusText = "";
            void refreshSummary();
          },
        }),
      );
      if (archivedAgents > 0) {
        right.appendChild(
          makeButton({
            label: `Clear ${plural(archivedAgents, "Agent")}`,
            title: "Remove archived agents immediately without restarting the Paseo daemon",
            variant: "subtle",
            onClick: () => {
              void runEmpty("agents_only");
            },
          }),
        );
      }
      right.appendChild(
        makeButton({
          label: "Auto-Empty When Idle",
          title: "Clear archived agents now, then automatically remove archived workspaces 8s after active tasks finish",
          variant: "primary",
          onClick: () => {
            void runEmpty("schedule_on_idle");
          },
        }),
      );
    } else if (mode === "scheduled" && scheduled) {
      const msg = scheduled.gracePending
        ? `All active tasks are idle. Running 8s confirmation before removing ${plural(scheduled.targetWorkspaceCount, "archived workspace")}...`
        : `Scheduled auto-empty for ${plural(scheduled.targetWorkspaceCount, "archived workspace")} (waiting for ${formatRunningNames(scheduled.runningAgents)} to finish, max 2h)`;
      left.textContent = msg;
      left.setAttribute("title", msg);
      right.appendChild(
        makeButton({
          label: "Cancel Schedule",
          title: "Cancel scheduled auto-empty",
          variant: "subtle",
          onClick: () => {
            void runCancelSchedule();
          },
        }),
      );
    } else if (mode === "error") {
      left.textContent = statusText;
      left.setAttribute("title", statusText);
      right.appendChild(
        makeButton({
          label: "Refresh",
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
          label: "Archive Empty",
          icon: createTrashSvg(14),
          variant: "disabled",
        }),
      );
    } else {
      if (visibleNotice) {
        const noticeEl = document.createElement("div");
        noticeEl.textContent = visibleNotice.message;
        Object.assign(noticeEl.style, {
          font: "12px/1.45 system-ui, -apple-system, sans-serif",
          color:
            visibleNotice.kind === "failed"
              ? "var(--colors-status-danger, #dc2626)"
              : "var(--colors-foreground-muted)",
          whiteSpace: "normal",
          wordBreak: "break-word",
        });

        const bottomRow = document.createElement("div");
        Object.assign(bottomRow.style, {
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
        });
        left.textContent = summary ? formatSummaryLine(summary) : "Archive";
        Object.assign(left.style, {
          flex: "1 1 auto",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        });

        right.appendChild(
          makeButton({
            label: "Dismiss",
            variant: "subtle",
            onClick: () => {
              dismissedEventAt = visibleNotice.at;
              renderBar();
            },
          }),
        );
        if (total > 0) {
          right.appendChild(
            makeButton({
              label: "Empty Archive",
              title: "Permanently delete all archived workspaces and agents",
              icon: createTrashSvg(14),
              variant: "danger",
              onClick: () => {
                if (summary && summary.archivedWorkspaces > 0 && summary.runningActiveAgents.length > 0) {
                  mode = "blocked";
                  statusText = buildBlockedMessage(summary);
                } else {
                  mode = "confirm";
                }
                renderBar();
              },
            }),
          );
        } else {
          right.appendChild(
            makeButton({
              label: "Archive Empty",
              title: "No archived items to remove",
              icon: createTrashSvg(14),
              variant: "disabled",
            }),
          );
        }
        bottomRow.appendChild(left);
        bottomRow.appendChild(right);
        bar.replaceChildren(noticeEl, bottomRow);
        return;
      }

      left.textContent = summary ? formatSummaryLine(summary) : "Archive";
      if (total > 0) {
        right.appendChild(
          makeButton({
            label: "Empty Archive",
            title: "Permanently delete all archived workspaces and agents",
            icon: createTrashSvg(14),
            variant: "danger",
            onClick: () => {
              if (summary && summary.archivedWorkspaces > 0 && summary.runningActiveAgents.length > 0) {
                mode = "blocked";
                statusText = buildBlockedMessage(summary);
              } else {
                mode = "confirm";
              }
              renderBar();
            },
          }),
        );
      } else {
        right.appendChild(
          makeButton({
            label: "Archive Empty",
            title: "No archived items to remove",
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
    stopSchedulePoll();
    mode = "loading";
    renderBar();
    try {
      const next = await handlers.fetchSummary();
      if (disposed || seq !== loadSeq) return;
      summary = next;
      if (next.scheduledEmpty) {
        mode = "scheduled";
        statusText = "";
        renderBar();
        startSchedulePoll();
      } else {
        mode = "idle";
        statusText = "";
        renderBar();
      }
      if (consumePendingRefresh(next.serverBootId)) {
        void triggerArchivedListRefreshWithRetry();
      }
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      mode = "error";
      statusText = `Failed to read archive: ${error instanceof Error ? error.message : String(error)}`;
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
      statusText = `${clearedSummary} — reconnecting (${elapsedSec}s)...`;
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
          showToast("Archive emptied");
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
    statusText = "Archive emptied, but reconnect timed out. Click Refresh or reload the app.";
    renderBar();
    showToast("Archive emptied — click Refresh to update the list", "danger");
  };

  const runCancelSchedule = async () => {
    if (mode === "busy" || !handlers.cancelSchedule) return;
    stopSchedulePoll();
    mode = "busy";
    statusText = "Cancelling schedule...";
    renderBar();
    try {
      const res = await handlers.cancelSchedule();
      if (disposed) return;
      showToast(res.message);
      await refreshSummary();
    } catch (error) {
      if (disposed) return;
      mode = "error";
      statusText = `Failed to cancel schedule: ${error instanceof Error ? error.message : String(error)}`;
      renderBar();
      showToast(statusText, "danger");
    }
  };

  const runEmpty = async (emptyMode: EmptyArchiveMode = "all") => {
    if (mode === "busy") return;
    stopSchedulePoll();
    mode = "busy";
    statusText =
      emptyMode === "agents_only"
        ? "Clearing archived agents..."
        : emptyMode === "schedule_on_idle"
          ? "Clearing archived agents and scheduling auto-empty..."
          : "Emptying archive...";
    renderBar();
    try {
      const result = await handlers.emptyTrash(emptyMode);
      if (disposed) return;

      if (result.status === "blocked_running") {
        if (summary) {
          summary = {
            ...summary,
            runningActiveAgents: result.runningAgents,
          };
        }
        mode = "blocked";
        statusText = result.message;
        renderBar();
        showToast(result.message, "danger");
        return;
      }

      if (result.status === "scheduled" && result.scheduledEmpty) {
        summary = {
          archivedWorkspaces: result.remainingWorkspaces,
          archivedAgents: 0,
          activeWorkspaces: summary?.activeWorkspaces ?? 0,
          workspacesFile: summary?.workspacesFile ?? "workspaces.v2.json",
          runningActiveAgents: result.runningAgents,
          serverBootId: result.serverBootId,
          scheduledEmpty: result.scheduledEmpty,
          lastScheduledEvent: null,
        };
        mode = "scheduled";
        statusText = "";
        renderBar();
        showToast(result.message);
        startSchedulePoll();
        if (result.deletedAgents > 0) {
          void triggerArchivedListRefreshWithRetry();
        }
        return;
      }

      if (result.status === "empty") {
        if (result.remainingWorkspaces > 0) {
          showToast(result.message);
          await refreshSummary();
          return;
        }
        summary = {
          archivedWorkspaces: 0,
          archivedAgents: 0,
          activeWorkspaces: summary?.activeWorkspaces ?? 0,
          workspacesFile: summary?.workspacesFile ?? "workspaces.v2.json",
          runningActiveAgents: [],
          serverBootId: result.serverBootId,
          scheduledEmpty: null,
          lastScheduledEvent: null,
        };
        mode = "done";
        statusText = result.message;
        renderBar();
        return;
      }

      if (result.restarting) {
        savePendingRefresh(result.serverBootId);
        mode = "busy";
        const clearedSummary = `Removed ${formatCountEn(result.deletedWorkspaces, result.deletedAgents)}`;
        statusText = `${clearedSummary} — reconnecting...`;
        renderBar();
        showToast(`${clearedSummary}. Reconnecting to refresh...`);
        void waitReconnectAndRefresh(result.serverBootId, clearedSummary);
        return;
      }

      if (result.remainingWorkspaces > 0) {
        showToast(result.message);
        await refreshSummary();
        await triggerArchivedListRefreshWithRetry();
        return;
      }

      summary = {
        archivedWorkspaces: 0,
        archivedAgents: 0,
        activeWorkspaces: summary?.activeWorkspaces ?? 0,
        workspacesFile: summary?.workspacesFile ?? "workspaces.v2.json",
        runningActiveAgents: [],
        serverBootId: result.serverBootId,
        scheduledEmpty: null,
        lastScheduledEvent: null,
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
    stopSchedulePoll();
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
    if (ev.key === "Escape" && bar && (mode === "confirm" || mode === "blocked")) {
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
    stopSchedulePoll();
    observer.disconnect();
    document.removeEventListener("keydown", onKeyDown, true);
    if (rafHandle !== null) window.cancelAnimationFrame(rafHandle);
    detachBar();
  };
}


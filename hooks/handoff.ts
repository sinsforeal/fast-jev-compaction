/**
 * 0.5.0 handoff state machine. Pure of the engine: it is driven with a small host
 * (`$` subset), keeps one record per session id in `$.store`, and never clears a
 * session without a complete handoff file that names this session.
 */

import { carryColor, resolveColor, type AgentColorRecord } from './color-carry.js';
import { isStoppedRefusal, type ConsoleClearResult } from './console-clear.js';
import { detectWindows, nativeWindowsPath } from './platform.js';

export type HandoffConfig = {
  handoffAt: number;
  handoffForceAt: number;
  /** 0.5.38: NOW goes out at handoffForceAt minus this many tokens; absent or 0 = at handoffForceAt. */
  orderRoomTokens?: number;
  handoffDir?: string;
  handoffSkillPath?: string;
  /** 0.5.10: where handoffAt/handoffForceAt came from, e.g. `options` or `window.json (arm B)`. Logged with each order. */
  windowSource?: string;
};

export type HandoffHost = {
  session: { id: () => Promise<string> };
  clock: { now: () => Promise<number>; sleep: (ms: number) => Promise<void> };
  fs: {
    exists: (path: string) => Promise<boolean>;
    read: (path: string) => Promise<string>;
    write: (path: string, text: string) => Promise<void>;
    stat: (path: string) => Promise<{ kind: string; size: number; mtimeMs: number }>;
  };
  store: {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: unknown) => Promise<void>;
    delete: (key: string) => Promise<void>;
  };
  prompt: { submit: (input: { text: string }) => Promise<unknown> };
  command: {
    run: (input: { command: string; args?: string }) => Promise<unknown>;
    list: () => Promise<readonly { name: string }[]>;
  };
  /** 0.5.5: `$.process.run`, used only to rename and delete the order marker (`$.fs` has neither). */
  process: { run: (argv: readonly string[], init?: { timeoutMs?: number; env?: Record<string, string> }) => Promise<{ exitCode: number; stdout?: string }> };
  /** 0.5.31: `$.env.get`, read for the Windows check only (hooks/platform.ts). A host without it answers from paths. */
  env?: { get: (name: string) => Promise<string | undefined> };
};

/** Per-session record under `handoff:<sessionId>` in `$.store`. */
export type HandoffState = {
  /** Visible size at the last HANDOFF SOON order. */
  lastSoonAt?: number;
  /** Time (clock.now) of the latest order of either kind, a repeat included. Since 0.5.29 only the repeat grace reads it. */
  orderAt?: number;
  /**
   * 0.5.29: time of the order that opened this cycle (the SOON, the first NOW, or a stale-file refresh). The file
   * must be newer than THIS. A repeat never moves it: in 0.5.28 each repeat moved `orderAt`, so a file the session
   * finished between two repeats read "older than the order" and after 4 orders the clear was given up
   * (eve c68f35dd, 2026-11-19T00:42:03Z to 00:43:05Z). Absent in a record from an older version: `orderAt` is used.
   */
  firstOrderAt?: number;
  /** Forced (NOW) orders sent, the first included. */
  forcedOrders: number;
  /** "handoff not written" was logged; no more orders, pruning goes on. */
  gaveUp?: boolean;
  /** SOON orders sent (the marker's attempt number for a SOON). */
  soonOrders?: number;
  /** Clear or resume attempts that failed; capped. */
  clearFailures: number;
  /** 0.5.16: clock.now of the latest failed clear; after MAX_CLEAR_FAILURES a new burst starts once the cooldown has passed. */
  lastClearFailAt?: number;
  /** The clear is not available on this host (logged once). */
  clearBlocked?: boolean;
  /** A ratio miss forces NOW independently of context size and launcher ENV. */
  forceReason?: string;
};

export const SOON_STEP_TOKENS = 50_000;
export const MAX_FORCED_REPEATS = 3;
/**
 * 0.5.29: a forced order is repeated only when this long has passed with no sign of work on it: counted from the
 * latest order or the handoff file's last write, whichever is later. A turn end inside it repeats nothing. Turn
 * ends come seconds apart while a session writes its handover (a Stop hook that blocks the stop ends a turn, so
 * does a queued prompt), and 0.5.28 repeated on each: eve got the order 4 times in 56 s while it was writing.
 */
export const ORDER_REPEAT_GRACE_MS = 5 * 60_000;
/** The time a handoff file must be newer than: the order that opened the cycle. */
export function fileMustBeAfter(state: Pick<HandoffState, 'orderAt' | 'firstOrderAt'>): number | undefined {
  return state.firstOrderAt ?? state.orderAt;
}
/**
 * 0.5.35: when this plugin process first ran a handoff step for a session (clock.now). The floor of a session that
 * was never cleared or resumed: a handover newer than this was written while the plugin watched the session.
 * In memory only: a reload moves it later, which can only make the plugin more careful.
 */
const firstSeen = new Map<string, number>();
/** Tests only: a session id reused by the next case must be seen afresh. */
export function resetFirstSeen(): void { firstSeen.clear(); }

/**
 * 0.5.35: the time of the session's last clear or resume, from `<dir>/<sid>/resumed.json`. Three writers: the plugin's
 * own clear `{by, file, mtime, at}`, the SessionStart hook `{files: [{file, mtime_ns, at, source}]}` and standing.ts
 * `{by, standing, file, at}`. The newest `at` or consumed-file mtime wins; undefined = no marker, never resumed.
 */
export function lastResumeAt(raw: string): number | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  const rows = parsed && typeof parsed === 'object' && Array.isArray((parsed as { files?: unknown }).files) ? (parsed as { files: unknown[] }).files : [parsed];
  let newest: number | undefined;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as { at?: unknown; mtime?: unknown; mtime_ns?: unknown };
    const times: number[] = [];
    if (typeof r.at === 'string') times.push(Date.parse(r.at));
    if (typeof r.mtime === 'number') times.push(r.mtime);
    if (typeof r.mtime_ns === 'number') times.push(r.mtime_ns / 1e6);
    for (const t of times) if (Number.isFinite(t) && (newest === undefined || t > newest)) newest = t;
  }
  return newest;
}
export const MAX_CLEAR_FAILURES = 3;
/** 0.5.16: after a burst of failed clears, the next burst waits this long; retries never stop for good. */
export const CLEAR_RETRY_COOLDOWN_MS = 10 * 60_000;
/** Delay before a detached host call, so its hook has returned first. */
export const DETACH_DELAY_MS = 250;
// Only live work is in memory. A module reload cannot strand a persisted in-flight flag.
const pendingClears = new Set<string>();
/** 0.5.29: one "no repeat yet" log line per session and order count. */
const graceLogged = new Set<string>();
/** 0.5.41: one re-check timer per session, armed when a refusal waits out the repeat grace; cleared by the next step. */
type Timers = { setTimeout: (fn: () => void, ms: number) => { unref?: () => void }; clearTimeout: (t: unknown) => void };
const timers = (): Timers => globalThis as unknown as Timers; // lib has no DOM/node timer types (see disk-log.ts)
const recheckTimers = new Map<string, unknown>();
export function clearRecheckTimers(): void { for (const t of recheckTimers.values()) timers().clearTimeout(t); recheckTimers.clear(); }
export function recheckArmed(sessionId: string): boolean { return recheckTimers.has(sessionId); }
/**
 * 0.5.14: the text of the SOON/NOW order that is out for a session and whose file is not complete yet.
 * `$.prompt.submit` can end without the order ever reaching the model (21687c6d, 2026-10-20: four orders,
 * no enqueue, no error, no log). The prompt.submit hook in fast-jev.ts reads this and attaches the text
 * as `context` to the next prompt that enters, whatever its origin. Cleared with the order marker.
 */
export const pendingOrders = new Map<string, string>();
/**
 * 0.5.33: the order text that has reached the session by some route: carried as context on a prompt (fast-jev.ts),
 * or delivered by the console or peer route after a dropped submit. The fallback never delivers an order twice,
 * and a prompt never carries one a route already delivered. Reset when a new order is queued.
 */
export const deliveredOrders = new Map<string, string>();

export const stateKey = (sessionId: string): string => `handoff:${sessionId}`;

/** A relative path joins the session working directory; an absolute path, or no cwd, stays as given. */
export function resolveAgainstCwd(cwd: string | undefined, path: string): string {
  if (/^([a-zA-Z]:[\\/]|[\\/])/.test(path) || !cwd) return path;
  return `${cwd.replace(/[\\/]+$/, '')}${cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/'}${path.replace(/^[.][\\/]/, '')}`;
}

/**
 * 0.5.15: a handoff root never sits inside `<x>/var/handoffs`. A cwd (or stored root) at any depth
 * under that folder is cut back to `<x>`; a path that starts with it is cut to the drive/root separator.
 * Session 15635d41 (Mechanism_Analyst, 2026-10-22) captured `...\var\handoffs` and then expected
 * `...\var\handoffs\var/handoffs\<sid>\latest.md`. Pure string work, never throws.
 */
export function normalizeRoot(root: string): string;
export function normalizeRoot(root: string | undefined): string | undefined;
export function normalizeRoot(root: string | undefined): string | undefined {
  if (!root) return root;
  const hit = /[\\/]var[\\/]+handoffs(?:[\\/]|$)/i.exec(root);
  if (!hit) return root;
  const cut = root.slice(0, hit.index);
  if (cut === '' || /^[a-zA-Z]:$/.test(cut)) return root.slice(0, hit.index + 1);
  return cut;
}

/** Same as normalizeRoot for a resolved handoff dir: the `<x>` of `<x>/var/handoffs...`, or undefined. */
export function treeOfHandoffDir(dir: string): string | undefined {
  const root = normalizeRoot(dir);
  return root !== dir ? root : undefined;
}

/**
 * 0.5.15: the tree root for a raw cwd. Normalised first, then the nearest ancestor (the cwd itself
 * included) that holds `var/handoffs` or `.git` wins; none found = the normalised cwd. Never throws.
 */
export async function findTreeRoot(cwd: string, exists: (path: string) => Promise<boolean>): Promise<string> {
  const start = normalizeRoot(cwd).replace(/[\\/]+$/, '');
  const sep = start.includes('\\') && !start.includes('/') ? '\\' : '/';
  let dir = start;
  for (let depth = 0; depth < 16 && dir; depth++) {
    try {
      if (await exists(`${dir}${sep}var${sep}handoffs`) || await exists(`${dir}${sep}.git`)) return dir;
    } catch { return start; }
    const cut = Math.max(dir.lastIndexOf('\\'), dir.lastIndexOf('/'));
    if (cut <= 0 || /^[a-zA-Z]:$/.test(dir.slice(0, cut))) return start;
    dir = dir.slice(0, cut);
  }
  return start;
}

/** `<handoffDir>/<sessionId>/<name>`, with the separator the configured directory uses. */
export function sessionFile(dir: string, sessionId: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${sep}${sessionId}${sep}${name}`;
}

/**
 * 0.5.31: the argv that moves `from` over `to` and the one that deletes `path`, per platform.
 * `$.fs` has no rename and no delete, so both go through `$.process.run`. Windows: `cmd /c move /Y` and
 * `cmd /c del /F /Q` (cmd ships with Windows; no `mv`, no `rm`). Elsewhere `mv -f` and `rm -f`.
 */
export const moveArgv = (windows: boolean, from: string, to: string): string[] =>
  (windows ? ['cmd', '/c', 'move', '/Y', nativeWindowsPath(from), nativeWindowsPath(to)] : ['mv', '-f', from, to]);
export const deleteArgv = (windows: boolean, path: string): string[] =>
  (windows ? ['cmd', '/c', 'del', '/F', '/Q', nativeWindowsPath(path)] : ['rm', '-f', path]);

/** Runs one process step; true when it exited 0. No `$.process` or a throw counts as false. */
async function runStep(host: HandoffHost, argv: string[]): Promise<boolean> {
  try { return (await host.process.run(argv, { timeoutMs: 5000 })).exitCode === 0; } catch { return false; }
}

/**
 * 0.5.5: `<handoffDir>/<sid>/order.json` { order, ts, tokens, limit, attempt } while a SOON or NOW
 * order is pending, so a Stop hook has something on disk to read before latest.md exists.
 * Written to a temp file, then renamed over order.json (`$.process.run`; `$.fs` has no rename).
 * Without a process the marker is written in place. Never throws.
 */
export async function writeOrderMarker(
  host: HandoffHost, dir: string, sessionId: string,
  marker: { order: 'soon' | 'now'; tokens: number | undefined; limit: number; attempt: number; reason?: string; window?: string },
): Promise<string> {
  const path = sessionFile(dir, sessionId, 'order.json');
  try {
    const body = JSON.stringify({ order: marker.order, ts: new Date().toISOString(), tokens: marker.tokens ?? null, limit: marker.limit, attempt: marker.attempt, ...(marker.reason ? { reason: marker.reason } : {}), ...(marker.window ? { window: marker.window } : {}) });
    const tmp = `${path}.tmp`;
    await host.fs.write(tmp, body);
    const moved = await runStep(host, moveArgv(await detectWindows(host, [path, dir]), tmp, path));
    if (!moved) await host.fs.write(path, body);
  } catch { /* the marker is a convenience; the order goes on */ }
  return path;
}

/** Removes order.json of one session folder. If the delete cannot run, the file is rewritten as {"order":"none"}. */
export async function clearOrderMarker(host: HandoffHost, dir: string, sessionId: string, log?: (text: string) => Promise<void>): Promise<void> {
  pendingOrders.delete(sessionId);
  deliveredOrders.delete(sessionId);
  const path = sessionFile(dir, sessionId, 'order.json');
  try {
    if (!(await host.fs.exists(path))) return;
    const gone = await runStep(host, deleteArgv(await detectWindows(host, [path, dir]), path));
    if (!gone) {
      await host.fs.write(path, JSON.stringify({ order: 'none', ts: new Date().toISOString() }));
      await log?.(`handoff: could not delete ${path}; rewrote it as order none`);
    }
  } catch { /* leave it */ }
}

/** `200000/250000 from window.json (arm B)` or `250000/300000 from options`; goes into order logs and the marker. */
export function windowNote(config: HandoffConfig): string {
  return `${config.handoffAt}/${config.handoffForceAt} from ${config.windowSource ?? 'options'}`;
}

/** 0.5.38: the context size at which HANDOFF NOW goes out: the limit minus the room a session needs for its smallest task. */
export function orderLine(config: HandoffConfig): number {
  return Math.max(1, config.handoffForceAt - Math.max(0, config.orderRoomTokens ?? 0));
}

export function soonOrder(visible: number, config: HandoffConfig, latest: string): string {
  return `HANDOFF SOON: unprunable context is ${visible} tokens (limit ${config.handoffForceAt}). Finish the current step, then follow ${config.handoffSkillPath ?? 'the handoff skill'} section Handoff and write ${latest} ending with the line COMPLETE. Do not start new work.`;
}

/** What a repeated NOW order tells the session about the file it refused (0.5.34). */
export type OrderRefusal = { reason: string; mtimeMs?: number; orderAt?: number; sessionId: string };

/** Local 24 h time, `HH:MM:SS`, for the stale-file sentence. */
export function clockText(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/**
 * 0.5.34: why the plugin is repeating the order, in plain words. eve (tk-klq6rk, 12-04) had written latest.md
 * before the first order, read its own old COMPLETE on each repeat and answered with a side file; the log said
 * "older than the order" but the order text did not.
 */
export function refusalSentence(latest: string, refusal: OrderRefusal): string {
  const rewrite = `Rewrite ${latest} in full now with the Write tool (header \`session: ${refusal.sessionId}\`, last line COMPLETE), start no new work, end the turn.`;
  const lead = 'This order is repeated because the plugin checked the file and refused it:';
  switch (refusal.reason) {
    case 'older than the order': {
      // orderAt is the FIRST order of this cycle: the time the file had to beat.
      const written = `${refusal.mtimeMs === undefined ? '' : `at ${clockText(refusal.mtimeMs)}, `}before this order${refusal.orderAt === undefined ? '' : ` at ${clockText(refusal.orderAt)}`},`;
      return `${lead} ${latest} was written ${written} so it does not count. An earlier handover, an old COMPLETE line or a side file (addendum) does not count either. ${rewrite}`;
    }
    case 'missing':
      return `${lead} ${latest} does not exist. A handover in another file does not count. ${rewrite}`;
    case 'header does not name this session':
      return `${lead} the first 10 lines of ${latest} do not name session ${refusal.sessionId}. ${rewrite}`;
    case 'last line is not COMPLETE':
      return `${lead} the last non-empty line of ${latest} is not COMPLETE, so it looks unfinished. ${rewrite}`;
    case 'changed while reading':
      return `${lead} ${latest} was still changing while it was read. Finish the write, make the last line COMPLETE, touch it no more, end the turn.`;
    case 'not a file':
      return `${lead} ${latest} is not a regular file. ${rewrite}`;
    default:
      return `${lead} ${latest} could not be read (${refusal.reason}). ${rewrite}`;
  }
}

export function nowOrder(visible: number | undefined, config: HandoffConfig, latest: string, sessionId: string, reason?: string, refusal?: OrderRefusal): string {
  const cause = reason
    ? `${reason}; current context ${visible === undefined ? 'token count unavailable' : `is ${visible} tokens`} (token limit ${config.handoffForceAt} does not delay this order)`
    : `unprunable context is ${visible} tokens${config.orderRoomTokens ? ` (order line ${orderLine(config)} = limit ${config.handoffForceAt} minus room ${config.orderRoomTokens})` : ` (limit ${config.handoffForceAt})`}`;
  const base = `HANDOFF NOW: ${cause}. Follow ${config.handoffSkillPath ?? 'the handoff skill'} section Handoff and write ${latest} with the first line: session: ${sessionId}, ending with the line COMPLETE now, then end your turn; the session will be cleared and resumed by the plugin.`;
  return refusal ? `${base} ${refusalSentence(latest, refusal)}` : base;
}

export function resumeOrder(latest: string, config: HandoffConfig): string {
  return `HANDOFF RESUME: read ${latest} and follow ${config.handoffSkillPath ?? 'the handoff skill'} section Resume.`;
}

/** A failing check carries the file's mtime when the file could be stat'ed: it shows the session is still writing it. */
export type FileCheck = { ok: true; mtimeMs: number; size: number } | { ok: false; reason: string; mtimeMs?: number };

/**
 * A handoff file counts only when it exists, was written after the order, its
 * header (first 10 lines) names this session id and its last non-empty line is COMPLETE.
 */
export async function checkLatest(
  host: Pick<HandoffHost, 'fs'>,
  path: string,
  sessionId: string,
  orderAt: number,
): Promise<FileCheck> {
  try {
    if (!(await host.fs.exists(path))) return { ok: false, reason: 'missing' };
    const stat = await host.fs.stat(path);
    if (stat.kind !== 'file') return { ok: false, reason: 'not a file' };
    if (!(stat.mtimeMs > orderAt)) return { ok: false, reason: 'older than the order', mtimeMs: stat.mtimeMs };
    const lines = (await host.fs.read(path)).split(/\r?\n/);
    const after = await host.fs.stat(path);
    if (after.kind !== 'file' || after.mtimeMs !== stat.mtimeMs || after.size !== stat.size) return { ok: false, reason: 'changed while reading', mtimeMs: after.mtimeMs };
    const escapedId = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sessionName = new RegExp(`(^|[^A-Za-z0-9_-])${escapedId}($|[^A-Za-z0-9_-])`);
    if (!lines.slice(0, 10).some(line => sessionName.test(line))) return { ok: false, reason: 'header does not name this session' };
    const last = [...lines].reverse().find(line => line.trim().length > 0);
    if (last?.trim() !== 'COMPLETE') return { ok: false, reason: 'last line is not COMPLETE', mtimeMs: stat.mtimeMs };
    return { ok: true, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

export type StepContext = {
  host: HandoffHost;
  sessionId: string;
  /** The post-cut estimate when a prune ran this turn, else context.tokens. Never a synthetic threshold. */
  visible: number | undefined;
  /** Request a forced written handoff now, independent of token thresholds. Persisted until the cycle ends. */
  forceReason?: string;
  /** A compaction hook may request an order, but must never clear or repeat an existing order. */
  requestOnly?: boolean;
  /** 0.5.42: a tool result inside a running turn. May issue the first order, left in `pendingOrders` for the caller
   *  to put on that result ($.prompt.submit waits for idle). Never clears, repeats or submits. */
  midTurn?: boolean;
  /** Legacy sessions do not get token-triggered orders, but still finish a forced ratio handoff. */
  thresholdsEnabled?: boolean;
  /** Do not repeat NOW at the end of the turn that first requested it. File validation still runs. */
  repeatForced?: boolean;
  /** 0.5.29: see ORDER_REPEAT_GRACE_MS (the default when absent); 0 = repeat at the next turn end, as before. */
  repeatGraceMs?: number;
  config: HandoffConfig;
  log: (text: string) => Promise<void>;
  /** Runs work after the hook has returned; errors are the work's own to log. */
  detach: (work: () => Promise<void>) => void;
  /** Called when the clear changed the session id, before the files are copied (0.5.4: seeds the new id's handoff root). */
  onIdChanged?: (previous: string, id: string) => void;
  /** 0.5.15: the session's tree root (captured, normalised); the fallback looks for `<treeRoot>/var/handoffs/<sid>/latest.md`. */
  treeRoot?: string;
  /** 0.5.9: the transcript file of a session id, for the color carry; absent or undefined = no carry. */
  transcriptPathFor?: (sessionId: string) => Promise<string | undefined>;
  /**
   * 0.5.17: Windows only. Types `/clear` + Enter into the session's own console when the host refuses the plugin's
   * clear with the "session was stopped" family. Absent (other platforms, tests) = today's retry behaviour.
   */
  consoleClear?: (input: { sessionId: string; dir: string }) => Promise<ConsoleClearResult>;
  /** 0.5.33: types one line (the order) into the idle console after a dropped submit; same checks as consoleClear. */
  consoleType?: (input: { sessionId: string; dir: string; text: string }) => Promise<ConsoleClearResult>;
  /** 0.5.33: sends the order through the meta peer channel (starts the turn) when the console route could not. `cwd` = the tree root. */
  peerSend?: (input: { dir: string; cwd: string; text: string }) => Promise<{ ok: true; detail: string } | { ok: false; error: string }>;
};

/** 0.5.17: after typing `/clear`, how long the session id gets to change, and how often it is read. */
export const CONSOLE_CONFIRM_MS = 30_000;
export const CONSOLE_CONFIRM_POLL_MS = 500;

async function load(host: HandoffHost, sessionId: string): Promise<HandoffState> {
  const raw = await host.store.get(stateKey(sessionId));
  if (raw && typeof raw === 'object') return { forcedOrders: 0, clearFailures: 0, ...(raw as Partial<HandoffState>) };
  return { forcedOrders: 0, clearFailures: 0 };
}

async function save(host: HandoffHost, sessionId: string, state: HandoffState): Promise<void> {
  await host.store.set(stateKey(sessionId), state);
}

/** 0.5.16: a person's prompt lifts a host guard on plugin-origin input, so the failure count starts over. */
export async function resetClearFailures(host: HandoffHost, sessionId: string): Promise<boolean> {
  const state = await load(host, sessionId);
  if (state.clearFailures === 0) return false;
  state.clearFailures = 0;
  delete state.lastClearFailAt;
  await save(host, sessionId, state);
  return true;
}

/** 0.5.17: true once the session id differs from `sessionId`; false after CONSOLE_CONFIRM_MS or when the id cannot be read. */
export async function waitForNewId(host: HandoffHost, sessionId: string): Promise<boolean> {
  const polls = Math.ceil(CONSOLE_CONFIRM_MS / CONSOLE_CONFIRM_POLL_MS);
  for (let i = 0; i < polls; i++) {
    try { if (await host.session.id() !== sessionId) return true; } catch { return false; }
    try { await host.clock.sleep(CONSOLE_CONFIRM_POLL_MS); } catch { return false; }
  }
  return false;
}

/** Waits before a detached call; a host without a clock sleep just goes on. */
async function pause(host: HandoffHost): Promise<void> {
  try { await host.clock.sleep(DETACH_DELAY_MS); } catch { /* no sleep: go on */ }
}

/** Only a host that lists a runnable `clear` may clear. An unknown capability is not permission. */
export async function clearAvailable(host: Pick<HandoffHost, 'command'>): Promise<boolean> {
  try {
    return (await host.command.list()).some(c => c.name === 'clear');
  } catch {
    return false;
  }
}

/**
 * 0.5.19: why a standing clear must wait, or undefined. A handoff clear in flight, an order out (SOON/NOW sent,
 * file not yet taken) or an unreadable record all hold it back. A given-up or clear-blocked cycle does not.
 */
export async function handoffBlocking(host: Pick<HandoffHost, 'store'>, sessionId: string): Promise<string | undefined> {
  if (pendingClears.has(sessionId)) return 'a handoff clear is in flight';
  if (pendingOrders.has(sessionId)) return 'a handoff order is pending';
  try {
    const state = await load(host as HandoffHost, sessionId);
    if (state.orderAt !== undefined && !state.gaveUp && !state.clearBlocked) return 'a handoff order is outstanding';
  } catch { return 'the handoff record is unreadable'; }
  return undefined;
}

/**
 * 0.5.40: the session id `<dir>/current_session.json` records (field `id`, or `session_id`), from the first dir that
 * has a readable record; undefined when none does. Never throws.
 */
async function recordedSessionId(host: HandoffHost, dirs: string[]): Promise<string | undefined> {
  for (const d of dirs) {
    try {
      const file = `${d.replace(/[\\/]+$/, '')}${d.includes('\\') && !d.includes('/') ? '\\' : '/'}current_session.json`;
      if (!await host.fs.exists(file)) continue;
      const rec = JSON.parse(await host.fs.read(file)) as { id?: unknown; session_id?: unknown };
      const id = typeof rec.id === 'string' ? rec.id : typeof rec.session_id === 'string' ? rec.session_id : undefined;
      if (id) return id;
    } catch { /* an unreadable record is no record */ }
  }
  return undefined;
}

/**
 * After the clear: read the session id again. Unchanged, nothing moves. Changed, copy
 * latest.md and resumed.json under the new id. Either way write
 * `<handoffDir>/current_session.json` { id, previous_id, at } for the launcher pin and
 * the SessionStart hook, and log which case happened.
 */
async function followSessionId(
  host: HandoffHost, dir: string, previous: string, latest: string, log: (text: string) => Promise<void>,
  onIdChanged?: (previous: string, id: string) => void,
): Promise<string | undefined> {
  try {
    const id = await host.session.id();
    if (id !== previous) {
      try { onIdChanged?.(previous, id); } catch { /* the seed is a convenience; the copy goes on */ }
      for (const name of ['latest.md', 'resumed.json']) {
        const from = sessionFile(dir, previous, name);
        try { await host.fs.write(sessionFile(dir, id, name), await host.fs.read(from)); }
        catch { await log(`handoff: could not copy ${name} to the new session folder ${id.slice(0, 8)}`); }
      }
      await log(`handoff: session id CHANGED at the clear (${previous.slice(0, 8)} -> ${id.slice(0, 8)}); files copied to ${sessionFile(dir, id, '')}`);
    } else {
      await log(`handoff: session id UNCHANGED at the clear (${previous.slice(0, 8)}); ${latest} stays the resume file`);
    }
    await host.fs.write(`${dir.replace(/[\\/]+$/, '')}${dir.includes('\\') && !dir.includes('/') ? '\\' : '/'}current_session.json`,
      JSON.stringify({ id, previous_id: previous, at: new Date().toISOString() }));
    return id;
  } catch {
    await log('handoff: session id could not be read after the clear');
    return undefined;
  }
}

/** A compaction may request NOW immediately. Only later, non-aborted turn completions may clear. */
export async function handoffStep(host: HandoffHost, ctx: Omit<StepContext, 'host'>): Promise<void> {
  const { sessionId, visible, config, log, detach } = ctx;
  const dir = config.handoffDir;
  if (!dir) return;
  const armed = recheckTimers.get(sessionId);
  if (armed && !ctx.midTurn) { timers().clearTimeout(armed); recheckTimers.delete(sessionId); }
  const expected = sessionFile(dir, sessionId, 'latest.md');
  let latest = expected;
  let activeDir = dir;
  /** 0.5.15: the expected file is missing or stale; a complete `<treeRoot>/var/handoffs/<sid>/latest.md` is accepted. */
  const altDirs: string[] = [];
  for (const tree of [treeOfHandoffDir(dir), ctx.treeRoot ? normalizeRoot(ctx.treeRoot) : undefined]) {
    if (!tree) continue;
    const alt = `${tree.replace(/[\\/]+$/, '')}${tree.includes('\\') && !tree.includes('/') ? '\\' : '/'}var${tree.includes('\\') && !tree.includes('/') ? '\\' : '/'}handoffs`;
    if (alt !== dir && !altDirs.includes(alt)) altDirs.push(alt);
  }
  if (!firstSeen.has(sessionId)) {
    try { firstSeen.set(sessionId, await host.clock.now()); } catch { /* a host without a readable clock: the order alone is the floor */ }
  }
  /**
   * 0.5.35: the time a handover file must be newer than. After a clear or resume: that moment (resumed.json). Never
   * resumed: the older of the order and the first time this plugin saw the session, so a handover the session wrote
   * on its own before the order counts. Read once per directory per step: the clear itself writes resumed.json
   * before its last check, and the file it is clearing for must not be refused by that marker.
   */
  const resumes = new Map<string, number | undefined>();
  const thresholdFor = async (d: string, orderAt: number | undefined): Promise<number> => {
    if (!resumes.has(d)) {
      let at: number | undefined;
      try {
        const marker = sessionFile(d, sessionId, 'resumed.json');
        if (await host.fs.exists(marker)) at = lastResumeAt(await host.fs.read(marker));
      } catch { at = undefined; }
      resumes.set(d, at);
    }
    const resumed = resumes.get(d);
    if (resumed !== undefined) return resumed;
    return Math.min(orderAt ?? Infinity, firstSeen.get(sessionId) ?? Infinity);
  };
  /** `orderAt` undefined = no order is out (the session's own handover): only the resume/first-seen floor applies. */
  const checkAny = async (orderAt: number | undefined): Promise<FileCheck> => {
    const first = await checkLatest(host, latest, sessionId, await thresholdFor(activeDir, orderAt));
    if (first.ok || (first.reason !== 'missing' && first.reason !== 'older than the order')) return first;
    for (const alt of altDirs) {
      const path = sessionFile(alt, sessionId, 'latest.md');
      if (path === latest) continue;
      const found = await checkLatest(host, path, sessionId, await thresholdFor(alt, orderAt));
      if (!found.ok) continue;
      await log(`handoff: expected ${latest} is ${first.reason}; accepting the complete ${path} (session ${sessionId.slice(0, 8)}) from the tree root`);
      latest = path; activeDir = alt;
      return found;
    }
    return first;
  };
  const state = await load(host, sessionId);
  if (ctx.forceReason !== undefined && state.forceReason === undefined) {
    state.forceReason = ctx.forceReason;
    await save(host, sessionId, state);
  }
  // Repeated compact requests neither reset the repeat budget nor clear a session.
  if (pendingClears.has(sessionId) || (ctx.requestOnly && state.forcedOrders > 0) || (ctx.midTurn && state.forcedOrders > 0)) return;
  /**
   * 0.5.33: a dropped (or failed) submit falls through to delivery, never to waiting for a person: first the
   * console route (types the line into the idle console), then the meta peer channel (wakes the session). The
   * order marker guards it: a route runs only while this order is still the pending one and no prompt has carried
   * it (`deliveredOrders`); the first route that delivers ends it. DROPPED is logged only when every route failed.
   */
  const deliverByFallback = async (text: string, first: string): Promise<void> => {
    const failures = [first];
    const stopReason = async (): Promise<string | undefined> => {
      if (pendingOrders.get(sessionId) !== text) return 'the order is no longer pending (cleared or replaced)';
      if (deliveredOrders.get(sessionId) === text) return 'a prompt already carried the order';
      try { if (await host.session.id() !== sessionId) return 'the session id changed'; } catch { return 'the session id is unreadable'; }
      return undefined;
    };
    const routes: [string, () => Promise<{ ok: true; detail: string } | { ok: false; error: string }>][] = [
      ['console', async () => {
        if (!ctx.consoleType) return { ok: false, error: 'not wired' };
        const typed = await ctx.consoleType({ sessionId, dir, text });
        return typed.ok ? { ok: true, detail: `typed into the console, pid ${typed.pid}` } : typed;
      }],
      ['peer', async () => {
        if (!ctx.peerSend) return { ok: false, error: 'not wired' };
        // 0.5.40: the peer channel is addressed to the tree, and the tree's live session takes the text. Send only
        // when the tree's recorded session is this one; a headless/API-lane session (no console) is never the
        // recorded one, so its order is dropped here with a logged reason instead of landing in another session.
        const recorded = await recordedSessionId(host, ctx.treeRoot ? [`${normalizeRoot(ctx.treeRoot)}/var/handoffs`, dir] : [dir]);
        if (recorded !== sessionId) {
          return { ok: false, error: recorded === undefined
            ? 'peer send skipped: no current_session.json records this tree\'s live session, so the tree could hand the order to another session'
            : `peer send skipped: the tree's live session is ${recorded.slice(0, 8)}, this order is for ${sessionId.slice(0, 8)}` };
        }
        return ctx.peerSend({ dir, cwd: ctx.treeRoot ?? dir, text });
      }],
    ];
    for (const [name, run] of routes) {
      const stop = await stopReason();
      if (stop) { await log(`handoff order fallback stopped before the ${name} route: ${stop}`); return; }
      try {
        const res = await run();
        if (res.ok) {
          deliveredOrders.set(sessionId, text);
          await log(`handoff order DELIVERED by the ${name} route after the submit was not accepted (${res.detail}); tried: ${failures.join('; ')}`);
          return;
        }
        failures.push(`${name} route: ${res.error}`);
      } catch (error) {
        failures.push(`${name} route threw: ${String((error as { message?: unknown } | undefined)?.message ?? error).replace(/\s+/g, ' ').slice(0, 160)}`);
      }
    }
    await log(`handoff order submit DROPPED, every route failed (${failures.join('; ')}); the next prompt that enters carries the order`);
  };
  const queueOrder = (text: string): void => {
    pendingOrders.set(sessionId, text);
    deliveredOrders.delete(sessionId);
    if (ctx.midTurn) return;
    detach(async () => {
      await pause(host);
      let failed: string | undefined;
      try {
        const current = await host.session.id();
        if (current !== sessionId) {
          await log(`handoff order not submitted: session id is ${current.slice(0, 8)}, order was for ${sessionId.slice(0, 8)}`);
          return;
        }
        const startedAt = Date.now();
        const result = await host.prompt.submit({ text }) as { drop?: unknown } | undefined;
        const took = Date.now() - startedAt;
        if (result && typeof result === 'object' && result.drop !== undefined) {
          failed = `submit dropped after ${took} ms (${String(result.drop).replace(/\s+/g, ' ').slice(0, 200)})`;
        } else {
          await log(`handoff order submit returned after ${took} ms (entered or queued)`);
        }
      } catch (error) {
        failed = `submit failed (${String((error as { message?: unknown } | undefined)?.message ?? error).replace(/\s+/g, ' ').slice(0, 160)})`;
      }
      if (failed === undefined) return;
      try { await deliverByFallback(text, failed); }
      catch { await log('handoff order fallback failed (details omitted); the next prompt that enters carries the order'); }
    });
  };

  // 0.5.16: a spent burst of failed clears is retried after the cooldown, forever.
  if (state.clearFailures >= MAX_CLEAR_FAILURES && state.lastClearFailAt !== undefined
      && await host.clock.now() - state.lastClearFailAt >= CLEAR_RETRY_COOLDOWN_MS) {
    state.clearFailures = 0;
    await save(host, sessionId, state);
  }
  /**
   * The file `checkAny` just accepted starts the clear and the resume. `orderAt` undefined = 0.5.35 own handover,
   * no order out. Every later check in the detached work asks the same question again.
   */
  const startClear = async (orderAt: number | undefined): Promise<void> => {
      const canClear = await clearAvailable(host);
      // Another completion can schedule a clear while capability lookup is awaiting.
      if (pendingClears.has(sessionId)) return;
      if (!canClear) {
        state.clearBlocked = true;
        await save(host, sessionId, state);
        await log('handoff complete but the host lists no runnable "clear" command; session left as it is (live check owed)');
        await clearOrderMarker(host, dir, sessionId, log);
        return;
      }
      pendingClears.add(sessionId);
      detach(async () => {
        /** 0.5.35: the marker is a resume time now; a clear that did not happen puts back what it overwrote. */
        let undoMarker: (() => Promise<void>) | undefined;
        try {
          await pause(host);
          if (await host.session.id() !== sessionId) return;
          // The file may have changed since the hook queued this work. Revalidate
          // after the detached delay; a stale/incomplete/missing file never clears.
          const fresh = await checkAny(orderAt);
          if (!fresh.ok) {
            await log(`handoff changed before clear (${fresh.reason}); context retained`);
            return;
          }
          // resumed.json first: the SessionStart hook skips a file this names.
          const markerPath = sessionFile(activeDir, sessionId, 'resumed.json');
          let prior = '{}';
          try { if (await host.fs.exists(markerPath)) prior = await host.fs.read(markerPath); } catch { prior = '{}'; }
          undoMarker = async () => { try { await host.fs.write(markerPath, prior); } catch { /* the marker stays; the next clear rewrites it */ } };
          await host.fs.write(markerPath, JSON.stringify({
            by: 'plugin', file: latest, mtime: fresh.mtimeMs, at: new Date().toISOString(),
          }));
          if (await host.session.id() !== sessionId) return;
          await log(`handoff complete${orderAt === undefined ? ' on its own' : ''} (${latest}); clearing the session and resuming from the file`);
          if (await host.session.id() !== sessionId) return;
          // Marker writes and logs await host calls too. Nothing may clear a file
          // replaced during those awaits, or resume from a marker for another version.
          const final = await checkAny(orderAt);
          if (!final.ok || final.mtimeMs !== fresh.mtimeMs || final.size !== fresh.size) {
            await log(`handoff changed immediately before clear (${final.ok ? 'file replaced' : final.reason}); context retained`);
            return;
          }
          if (await host.session.id() !== sessionId) return;
          // 0.5.9: the clear drops the `/color` record with the old transcript; read it first.
          // 0.5.13: walk the chain of previous sessions, then the color.json cache.
          let color: AgentColorRecord | undefined;
          let consoleCleared = false;
          try {
            const pathFor = ctx.transcriptPathFor;
            if (pathFor) color = await resolveColor(host, dir, sessionId, pathFor, log);
          } catch { await log('handoff: could not read the session color from the transcript; carrying on without it'); }
          try {
            await host.command.run({ command: 'clear' });
          } catch (error) {
            const reason = String((error as { message?: unknown } | undefined)?.message ?? error).replace(/\s+/g, ' ').slice(0, 200);
            // 0.5.17: the host refuses a plugin command after a stop until a person types. Type /clear into the console.
            let fallbackNote = '';
            if (ctx.consoleClear && isStoppedRefusal(reason)) {
              const typed = await ctx.consoleClear({ sessionId, dir });
              if (typed.ok) {
                if (await waitForNewId(host, sessionId)) {
                  consoleCleared = true;
                  await log(`handoff clear via console fallback (pid ${typed.pid})`);
                } else {
                  fallbackNote = `; console fallback typed /clear (pid ${typed.pid}) but the session id did not change within ${CONSOLE_CONFIRM_MS / 1000} s`;
                }
              } else {
                fallbackNote = `; console fallback: ${typed.error}`;
              }
            }
            if (!consoleCleared) {
              const again = await load(host, sessionId);
              again.clearFailures += 1;
              again.lastClearFailAt = await host.clock.now();
              await save(host, sessionId, again);
              await log(`handoff clear failed (attempt ${again.clearFailures} of ${MAX_CLEAR_FAILURES}): ${reason}${fallbackNote}; ${again.clearFailures < MAX_CLEAR_FAILURES ? 'will retry on the next turn' : 'context retained, retrying after a 10 minute cooldown'}`);
              // The order marker stays: the clear is still pending.
              return;
            }
          }
          undoMarker = undefined; // the clear went through: the marker is true from here on
          const newId = await followSessionId(host, activeDir, sessionId, latest, log, ctx.onIdChanged);
          await clearOrderMarker(host, dir, sessionId, log);
          if (newId && newId !== sessionId) await clearOrderMarker(host, dir, newId, log);
          if (color) {
            let target: string | undefined;
            try { target = newId ? await ctx.transcriptPathFor?.(newId) : undefined; } catch { target = undefined; }
            await carryColor(host, color, newId ?? sessionId, target, log);
          }
          await log('handoff cleared the session; submitting the resume order');
          try {
            await host.prompt.submit({ text: resumeOrder(latest, config) });
          } catch {
            await log('handoff resume submit failed after the clear');
          }
          await host.store.delete(stateKey(sessionId));
        } finally {
          if (undoMarker) await undoMarker();
          pendingClears.delete(sessionId);
        }
      });
  };

  // 1. An order is out: is the file complete and newer than it (or than the last resume, 0.5.35)?
  if (!ctx.requestOnly && !ctx.midTurn && state.orderAt !== undefined && !state.clearBlocked && state.clearFailures < MAX_CLEAR_FAILURES) {
    const check = await checkAny(fileMustBeAfter(state));
    if (check.ok) {
      await startClear(fileMustBeAfter(state));
      return;
    }
    // 2. Outstanding forced order, file not complete: repeat once per turn, capped.
    if (state.forcedOrders > 0 && !state.gaveUp) {
      if (ctx.repeatForced === false) return;
      // 0.5.29: no repeat while the order is young or the file is still being written (ORDER_REPEAT_GRACE_MS).
      const grace = ctx.repeatGraceMs ?? ORDER_REPEAT_GRACE_MS;
      const at = await host.clock.now();
      const lastSign = Math.max(state.orderAt ?? 0, check.ok ? 0 : (check.mtimeMs ?? 0));
      if (grace > 0 && at - lastSign < grace) {
        const key = `${sessionId}:${state.forcedOrders}`;
        if (!graceLogged.has(key)) {
          graceLogged.add(key);
          await log(`handoff order outstanding (${check.reason}); no repeat before ${Math.round(grace / 60_000 * 10) / 10} min pass with no order and no write to the file`);
        }
        // 0.5.41: an idle session ends no turn, so nothing would look again. Re-check once when the grace ends.
        const wait = Math.max(1, lastSign + grace - at);
        const timer = timers().setTimeout(() => {
          recheckTimers.delete(sessionId);
          detach(async () => {
            await log(`handoff re-check after the ${Math.round(grace / 60_000 * 10) / 10} min grace (${check.reason})`);
            await handoffStep(host, ctx);
          });
        }, wait);
        timer.unref?.();
        recheckTimers.set(sessionId, timer);
        return;
      }
      if (state.forcedOrders - 1 < MAX_FORCED_REPEATS) {
        state.forcedOrders += 1;
        state.orderAt = at; // firstOrderAt stays: a file written since the first order still counts
        await save(host, sessionId, state);
        await log(`handoff order repeated (${state.forcedOrders - 1} of ${MAX_FORCED_REPEATS}); file not complete: ${check.reason}`);
        const marker = await writeOrderMarker(host, dir, sessionId, { order: 'now', tokens: visible, limit: config.handoffForceAt, attempt: state.forcedOrders, reason: state.forceReason, window: windowNote(config) });
        await log(`handoff order marker rewritten: ${marker} (now, attempt ${state.forcedOrders}, ${visible ?? 'unknown'}/${config.handoffForceAt}; window ${windowNote(config)})`);
        queueOrder(nowOrder(visible, config, latest, sessionId, state.forceReason, check.ok ? undefined : { reason: check.reason, mtimeMs: check.mtimeMs, orderAt: fileMustBeAfter(state), sessionId }));
      } else {
        state.gaveUp = true;
        await save(host, sessionId, state);
        await clearOrderMarker(host, dir, sessionId, log);
        await log(`handoff not written (${latest}: ${check.reason}) after ${state.forcedOrders} forced orders; pruning goes on, no clear`);
      }
      return;
    }
    if (state.gaveUp) return;
  }
  if (state.gaveUp || state.clearBlocked) return;

  // 0.5.35: no order is out, but the session wrote its complete handover on its own (tk-d3d737: it carried on, the order
  // fired later and the older file was refused). A complete file of this session newer than its last clear or resume is
  // the handoff. Never for an incomplete, missing or other-session file (checkLatest), nor a compaction's request.
  if (!ctx.requestOnly && state.orderAt === undefined && state.clearFailures < MAX_CLEAR_FAILURES) {
    const own = await checkAny(undefined);
    if (own.ok) {
      if (!ctx.midTurn) await startClear(undefined);
      return;
    }
  }

  // 3. A ratio failure is a real reason, not a fabricated 300k token count.
  const thresholdForce = ctx.thresholdsEnabled !== false && visible !== undefined && visible >= orderLine(config);
  if (state.forceReason !== undefined || thresholdForce) {
    if (state.forcedOrders === 0) {
      state.forcedOrders = 1;
      state.orderAt = await host.clock.now();
      state.firstOrderAt = state.orderAt;
      await save(host, sessionId, state);
      const marker = await writeOrderMarker(host, dir, sessionId, { order: 'now', tokens: visible, limit: config.handoffForceAt, attempt: state.forcedOrders, reason: state.forceReason, window: windowNote(config) });
      const cause = state.forceReason ? `forced by ${state.forceReason}; actual context tokens ${visible ?? 'unavailable'}` : `at ~${visible} tokens (order line ${orderLine(config)} = limit ${config.handoffForceAt} minus room ${config.orderRoomTokens ?? 0})`;
      await log(`handoff order NOW ${cause}; window ${windowNote(config)}; marker ${marker} (order now); expecting ${latest}`);
      queueOrder(nowOrder(visible, config, latest, sessionId, state.forceReason));
    }
    return;
  }
  if (ctx.thresholdsEnabled !== false && visible !== undefined && visible >= config.handoffAt && state.forcedOrders === 0 &&
      (state.lastSoonAt === undefined || visible >= state.lastSoonAt + SOON_STEP_TOKENS)) {
    state.lastSoonAt = visible;
    state.orderAt = await host.clock.now();
    state.firstOrderAt = state.orderAt;
    state.soonOrders = (state.soonOrders ?? 0) + 1;
    await save(host, sessionId, state);
    const marker = await writeOrderMarker(host, dir, sessionId, { order: 'soon', tokens: visible, limit: config.handoffAt, attempt: state.soonOrders, window: windowNote(config) });
    await log(`handoff order SOON at ~${visible} tokens (write at ${config.handoffAt}, force at ${config.handoffForceAt}; window ${config.windowSource ?? 'options'}); marker ${marker} (order soon); expecting ${latest}`);
    queueOrder(soonOrder(visible, config, latest));
  }
}

import type {
  On,
  PluginOptions,
  Register,
  SessionMessage,
  ToolResultSummary,
  ToolUseSummary,
  TurnCompleteInput,
} from 'claude-code';

import { applyDecisions, compact, decideCall, fitTarget, messageChars, reductionRatio, resolveOptions, type TargetFit } from '../src/compact.js';
import { deliveredOrders, findTreeRoot, handoffStep, normalizeRoot, orderLine, pendingOrders, resetClearFailures, resolveAgainstCwd, sessionFile, type HandoffHost } from './handoff.js';
import { transcriptPath } from './color-carry.js';
import { appendDiskLine } from './disk-log.js';
import { consoleClear, consoleType } from './console-clear.js';
import { peerSend } from './deliver-order.js';
import { createWarmState, warmEpoch, warmIdle, warmSubmit, warmTouch, type WarmHost, type WarmState } from './idle-warm.js';
import { makeStandingArm, parseStandingOptions, standingNoteUser, standingPersistUser, standingResumeContext, standingResumeDone, type StandingArm, type StandingOptions } from './standing.js';
import { collectToolCalls, estimateTokens } from '../src/state.js';
import type { DeliveryOn } from './runtime-contract.js';
import { FidelityLedger } from './fidelity.js';
import { recoverApiHistory, type RuntimeMessages } from './api-history.js';
import { readPinProvenance, appendPinProvenance, pinProvenanceTexts, collectPins,
  pinStoreKey, readPinRecord, mergePins, type Pin } from './pin-provenance.js';
import {
  buildJevRequest,
  DEFAULT_MODEL,
  isRetryableStatus,
  parseJevResponse,
  JevHttpError,
  JevResultError,
} from '../src/request.js';
import type {
  CompactOptions,
  CompactResult,
  JevAsker,
  Message,
  ToolResult,
  ToolUse,
} from '../src/types.js';

const HOOK_DEFAULTS = {
  compactAtPercent: 60,
  compactAtTokens: 160_000,
  targetVisibleTokens: 64_000,
  handoffAt: 250_000,
  handoffForceAt: 300_000,
  /** 0.5.38: HANDOFF NOW goes out this many tokens before handoffForceAt (a session needs room for its smallest task). 0 = at the limit, as before. */
  orderRoomTokens: 20_000,
  handoffSkillPath: 'docs/HANDOFF_SKILL.md',
  handoffDir: 'var/handoffs',
  minReductionRatio: 0.25,
  model: DEFAULT_MODEL,
  logDecisions: false,
  maxPostCompactTokens: 0,
  idleWarmMinutes: 0,
  idleWarmMax: 6,
  orderRepeatGraceMs: 300_000,
};

/** After a prune or a skip, the next trigger needs this much growth past the post-cut (or skipped) size. */
const PRUNE_HYSTERESIS_TOKENS = 32_000;

// Keep the source identity in failure receipts: an old loaded module can outlive a cache update.
const HOOK_ID = 'fast-jev-compaction@0.5.42/forced-handoff-floor';
type EnvHost = { env: { get(name: string): Promise<string | undefined> } };
async function autoCompactFlag($: EnvHost): Promise<'1' | 'unset' | 'other' | 'unreadable'> {
  try {
    const value = await $.env.get('DISABLE_AUTO_COMPACT');
    return value === '1' ? '1' : value === undefined ? 'unset' : 'other';
  } catch { return 'unreadable'; }
}
/** ENV selects token triggers/target fitting only. It can never authorize a summary fallback. */
async function hybridSession($: EnvHost): Promise<boolean> {
  return await autoCompactFlag($) === '1';
}

export type HookFetchInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};

export type HookFetchResponse = {
  status: number;
  ok: boolean;
  text: string;
};

/** The shape of `$.http.fetch`, so the hook can be driven without an engine. */
export type HookFetch = (url: string, init?: HookFetchInit) => Promise<HookFetchResponse>;

export type HookConfig = CompactOptions & {
  apiKey?: string;
  compactAtPercent: number;
  /** 0 = off (percent trigger); otherwise turn.complete compares context.tokens against it. */
  compactAtTokens: number;
  /** 0 = no target; otherwise a prune is re-run with a rising keepThreshold until under it. */
  targetVisibleTokens: number;
  handoffAt: number;
  handoffForceAt: number;
  orderRoomTokens: number;
  handoffDir?: string;
  handoffSkillPath: string;
  minReductionRatio: number;
  model: string;
  logDecisions: boolean;
  maxPostCompactTokens: number;
  /** 0 = off. Otherwise a cache-warming fork this many minutes after each turn ends. */
  idleWarmMinutes: number;
  /** Warms per idle gap before the session counts as abandoned. */
  idleWarmMax: number;
  /** 0.5.29: a forced handoff order is repeated only after this long (ms) with no order and no write to the file; 0 = at the next turn end. */
  orderRepeatGraceMs: number;
};

class JevRequestError extends Error {}

function optionNumber(options: PluginOptions, key: string, fallback: number): number {
  const value = options[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function positive(value: number, fallback: number): number {
  return value > 0 ? Math.floor(value) : fallback;
}

function optionString(options: PluginOptions, key: string): string | undefined {
  const value = options[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Reads the plugin's `userConfig` values; anything missing takes the defaults. */
export function resolveHookConfig(options: PluginOptions): HookConfig {
  const numbers: Partial<Omit<CompactOptions, 'goal'>> = {};
  for (const key of [
    'keepThreshold',
    'preserveRecentMessages',
    'maxStateTokens',
    'maxRequestTokens',
    'truncateHeadChars',
    'injectedMinChars',
    'replyMinChars',
  ] as const) {
    const value = options[key];
    if (typeof value === 'number' && Number.isFinite(value)) numbers[key] = value;
  }
  const config: HookConfig = {
    ...numbers,
    compactAtPercent: optionNumber(options, 'compactAtPercent', HOOK_DEFAULTS.compactAtPercent),
    compactAtTokens: Math.max(0, Math.floor(optionNumber(options, 'compactAtTokens', HOOK_DEFAULTS.compactAtTokens))),
    targetVisibleTokens: Math.max(0, Math.floor(optionNumber(options, 'targetVisibleTokens', HOOK_DEFAULTS.targetVisibleTokens))),
    handoffAt: positive(optionNumber(options, 'handoffAt', HOOK_DEFAULTS.handoffAt), HOOK_DEFAULTS.handoffAt),
    handoffForceAt: positive(optionNumber(options, 'handoffForceAt', HOOK_DEFAULTS.handoffForceAt), HOOK_DEFAULTS.handoffForceAt),
    orderRoomTokens: Math.max(0, Math.floor(optionNumber(options, 'orderRoomTokens', HOOK_DEFAULTS.orderRoomTokens))),
    handoffSkillPath: optionString(options, 'handoffSkillPath') ?? HOOK_DEFAULTS.handoffSkillPath,
    minReductionRatio: optionNumber(
      options,
      'minReductionRatio',
      HOOK_DEFAULTS.minReductionRatio,
    ),
    model: optionString(options, 'model') ?? HOOK_DEFAULTS.model,
    logDecisions: typeof options.logDecisions === 'boolean' ? options.logDecisions : HOOK_DEFAULTS.logDecisions,
    maxPostCompactTokens: Math.max(0, Math.floor(optionNumber(options, 'maxPostCompactTokens', HOOK_DEFAULTS.maxPostCompactTokens))),
    idleWarmMinutes: Math.max(0, optionNumber(options, 'idleWarmMinutes', HOOK_DEFAULTS.idleWarmMinutes)),
    idleWarmMax: positive(optionNumber(options, 'idleWarmMax', HOOK_DEFAULTS.idleWarmMax), HOOK_DEFAULTS.idleWarmMax),
    orderRepeatGraceMs: Math.max(0, Math.floor(optionNumber(options, 'orderRepeatGraceMs', HOOK_DEFAULTS.orderRepeatGraceMs))),
  };
  const apiKey = optionString(options, 'apiKey');
  if (apiKey) config.apiKey = apiKey;
  config.handoffDir = optionString(options, 'handoffDir') ?? HOOK_DEFAULTS.handoffDir;
  // The forced limit can never sit under the write limit.
  if (config.handoffForceAt < config.handoffAt) config.handoffForceAt = config.handoffAt;
  const goal = optionString(options, 'goal');
  if (goal) config.goal = goal;
  return config;
}

/**
 * A `JevAsker` over the engine's `$.http.fetch`; one jittered retry after a 403, 429 or 5xx.
 * The hook runtime has no `setTimeout`, so the wait is the engine's `$.clock.sleep`, passed
 * in; without one the retry is immediate.
 */
export function jevAsker(
  fetchFn: HookFetch,
  apiKey: string,
  model: string,
  sleep?: (ms: number) => Promise<void>,
  retries = 1,
  retryDelayMs = 1500,
): JevAsker {
  return {
    async ask(state, questions) {
      const request = buildJevRequest({ apiKey, model }, state, questions);
      for (let attempt = 0; ; attempt++) {
        let response: HookFetchResponse;
        try {
          response = await fetchFn(request.url, {
            method: request.method, headers: request.headers, body: request.body,
          });
        } catch {
          if (attempt < retries) {
            if (sleep) await sleep(retryDelayMs * (attempt + 1));
            continue;
          }
          throw new JevRequestError('Jev transport failed after retry; details omitted');
        }
        if (!response.ok && attempt < retries && isRetryableStatus(response.status)) {
          if (sleep) await sleep(retryDelayMs * (attempt + 1) * (0.75 + Math.random() * 0.5));
          continue;
        }
        return parseJevResponse(response.status, response.ok, response.text);
      }
    },
  };
}

function toolUseSummary(tool: ToolUse): ToolUseSummary {
  const summary: ToolUseSummary = {
    tool_use_id: tool.tool_use_id,
    tool: tool.tool,
    input: tool.input,
  };
  if (tool.text !== undefined) summary.text = tool.text;
  if (tool.isError) summary.isError = true;
  return summary;
}

function toolResultSummary(result: ToolResult): ToolResultSummary {
  return {
    tool_use_id: result.tool_use_id,
    text: result.text,
    isError: result.isError ?? false,
  };
}

/**
 * Maps the library's output back onto session messages. Whatever came back
 * Every returned row is fresh and handleless. A reused handle retains the host's
 * message.id and stale parentUuid, multiplying text and bypassing the new compact
 * boundary on resume. Consecutive assistant rows are rebuilt together so a
 * parallel response cannot be split between old and new identities.
 */
export function toSessionMessages(
  input: readonly SessionMessage[],
  output: readonly Message[],
  pinned?: Set<number>,
  policies?: Map<number, Message['notificationText']>,
): SessionMessage[] {
  const rebuiltMessages: SessionMessage[] = [];
  for (const message of output) {
    const rebuilt: SessionMessage = {
      role: message.role,
      text: message.text,
      toolUses: message.toolUses.map(toolUseSummary),
    };
    if (message.toolResults && message.toolResults.length > 0) {
      rebuilt.toolResults = message.toolResults.map(
        (result) => ({ ...toolResultSummary(result), text: result.text || NON_TEXT_NOTE }),
      );
    }
    if (!rebuilt.text && !rebuilt.toolUses.length && !rebuilt.toolResults?.length) {
      if (rebuilt.role === 'assistant') continue; // unprojected thinking-only row
      rebuilt.text = NON_TEXT_NOTE;
    }
    const last = rebuiltMessages[rebuiltMessages.length - 1];
    // Keep independent user prompts separate; combine only adjacent result rows.
    const merge = last?.role === rebuilt.role && (rebuilt.role === 'assistant' ||
      (!last.text && !rebuilt.text && !!last.toolResults?.length && !!rebuilt.toolResults?.length));
    if (merge && last) {
      last.text = [last.text, rebuilt.text].filter(Boolean).join('\n\n');
      last.toolUses.push(...rebuilt.toolUses);
      if (rebuilt.toolResults?.length) last.toolResults = [...(last.toolResults ?? []), ...rebuilt.toolResults];
    } else rebuiltMessages.push(rebuilt);
    if (message.pinned && message.role === 'user') {
      pinned?.add(rebuiltMessages.length - 1);
      if (message.notificationText) policies?.set(rebuiltMessages.length - 1, message.notificationText);
    }
  }
  return rebuiltMessages;
}

const NON_TEXT_NOTE = '[fast-jev-compaction: non-text content was present here; it was removed from the projected history]';

/** Visible conversation estimate; excludes system/tool-schema prefix and hidden blocks. */
export function estimateSessionTokens(messages: readonly Message[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(JSON.stringify({
    role: message.role, text: message.text,
    toolUses: message.toolUses.map(tool => ({ id: tool.tool_use_id, name: tool.tool, input: tool.input })),
    toolResults: (message.toolResults ?? []).map(result => ({ id: result.tool_use_id, text: result.text })),
  })) + 4, 0);
}

export type SessionCompaction = {
  result: CompactResult;
  messages: SessionMessage[];
  pins?: Pin[];
};

/** Offline recovery uses only the transcript: preserve every call and text,
 * truncate eligible old results using the existing evidence-marker policy.
 * No invented probabilities, network request or summary. */
function compactTranscript(messages: readonly Message[], config: HookConfig): CompactResult {
  const resolved = resolveOptions(config);
  const calls = collectToolCalls(messages, resolved.preserveRecentMessages);
  const decisions = calls.map(call => decideCall(call, { keepCall: 1, keepResult: 0 }, { keepThreshold: 0.5 }));
  const kept = applyDecisions(messages, decisions, calls, resolved.truncateHeadChars);
  return { messages: kept, decisions: [], textDecisions: [], stats: {
    messagesBefore: messages.length, messagesAfter: kept.length,
    charsBefore: messages.reduce((n, m) => n + messageChars(m), 0),
    charsAfter: kept.reduce((n, m) => n + messageChars(m), 0),
    calls: calls.length, kept: 0, resultsDropped: decisions.filter(d => d.action === 'drop_result').length,
    callsDropped: 0, pinned: calls.filter(c => c.pinned).length,
    texts: 0, textsRemoved: 0, duplicatesRemoved: 0, repliesAbridged: 0, textsUnrepresented: 0,
    stateTokens: 0, stateStage: 'transcript recovery (unscored)', requests: 0, ms: 0,
  } };
}

function recoveryReason(error: unknown): string {
  if (error instanceof JevHttpError) return `Jev HTTP ${error.status}; retry policy exhausted`;
  if (error instanceof JevRequestError) return error.message;
  if (error instanceof JevResultError) return 'invalid or out-of-range Jev engine result';
  // Arbitrary transport messages may contain secrets or output. Keep the error
  // class and a fixed diagnostic reason; never echo their bodies.
  return 'local transcript preparation or scoring failed';
}

/** Runs the library over a session transcript; throws when the key is missing or Jev fails. */
export async function compactSession(
  messages: readonly SessionMessage[],
  config: HookConfig,
  fetchFn: HookFetch,
  sleep?: (ms: number) => Promise<void>,
): Promise<SessionCompaction> {
  if (!config.apiKey) throw new JevRequestError('TYPESAFE_API_KEY is not configured');
  const asker = jevAsker(fetchFn, config.apiKey, config.model, sleep);
  const result = await compact(messages, asker, config);
  return { result, messages: toSessionMessages(messages, result.messages) };
}

function percent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

export function summarize(result: CompactResult, visiblePost = estimateSessionTokens(result.messages)): string {
  const { stats } = result;
  const parts = [
    stats.kept > 0 ? `${stats.kept} kept` : '',
    stats.resultsDropped > 0 ? `${stats.resultsDropped} results truncated` : '',
    stats.callsDropped > 0 ? `${stats.callsDropped} call_dropped` : '',
    stats.pinned > 0 ? `${stats.pinned} pinned` : '',
    stats.textsRemoved > 0 ? `${stats.textsRemoved} text blocks removed` : '',
    stats.duplicatesRemoved > 0 ? `${stats.duplicatesRemoved} duplicates removed` : '',
    stats.repliesAbridged > 0 ? `${stats.repliesAbridged} replies abridged` : '',
  ].filter(Boolean);
  return `${percent(reductionRatio(result))} reduction; ${
    parts.join(', ') || 'no tool calls'
  }; estimated visible post-cut ~${visiblePost} tokens; state ~${stats.stateTokens} tokens (${stats.stateStage}) in ${stats.requests} request(s)`;
}

const UI_LOG_MAX_CHARS = 4096;

export function decisionLog(result: CompactResult): string {
  const calls = result.decisions
    .filter((d) => d.reason !== 'pinned')
    .map(
      (d) =>
        `${d.id}:${d.tool}:${d.action}/call=${d.keepCall.toFixed(2)}/result=${d.keepResult.toFixed(2)}`,
    );
  const texts = (result.textDecisions ?? []).filter(d => d.reason !== 'pinned' && d.reason !== 'small')
    .map(d => `${d.id}:${d.kind}:${d.action}/${d.reason}/keep=${d.reason === 'unrepresented' ? 'unscored' : d.keep.toFixed(2)}`);
  return [...calls, ...texts].join(' ');
}

export function decisionLogLines(
  result: CompactResult,
  maxChars: number = UI_LOG_MAX_CHARS,
): string[] {
  const entries = decisionLog(result).split(' ').filter(Boolean);
  if (entries.length === 0) return ['decisions: (none)'];
  const chunks: string[] = [];
  let current = '';
  for (const entry of entries) {
    const next = current ? `${current} ${entry}` : entry;
    if (current && next.length > maxChars - 24) {
      chunks.push(current);
      current = entry;
    } else current = next;
  }
  chunks.push(current);
  return chunks.map((chunk, index) =>
    chunks.length === 1
      ? `decisions: ${chunk}`
      : `decisions (${index + 1}/${chunks.length}): ${chunk}`,
  );
}

async function getApiKey(
  $: {
    env: { get: (name: string) => Promise<string | undefined> };
    settings: { read: () => Promise<Readonly<Record<string, unknown>>> };
  },
  config: HookConfig,
): Promise<string | undefined> {
  if (config.apiKey) return config.apiKey;
  const fromEnv = await $.env.get('TYPESAFE_API_KEY');
  if (fromEnv) return fromEnv;
  const settings = await $.settings.read();
  const env = settings['env'];
  if (env && typeof env === 'object') {
    const value = (env as Record<string, unknown>)['TYPESAFE_API_KEY'];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

type LogHost = {
  session: { id: () => Promise<string> };
  ui: { log: (text: string) => void; toast: (text: string, options?: { timeoutMs?: number }) => void };
  env: { get: (name: string) => Promise<string | undefined> };
  fs: {
    exists: (path: string) => Promise<boolean>;
    read: (path: string) => Promise<string>;
    write: (path: string, text: string) => Promise<void>;
  };
};
const LOG_FILE = '.claude/fast-jev-compaction.log';

/** 0.4.2: every toast and log line also lands on disk, under the user's home
 * (`~/.claude/fast-jev-compaction.log`), so a fallback reason or a kept cut can be
 * read back after the toast is gone. The host exposes `fs.write` only (no append):
 * read, trim to the newest half once over the cap, write. 0.5.24: the write is
 * checked by reading back and redone when another session's write replaced our
 * line (hooks/disk-log.ts). Never throws, never changes a cut. */
async function appendLog($: LogHost, text: string): Promise<void> {
  try {
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'));
    if (!home) return;
    const path = `${home.replace(/[\\/]+$/, '')}/${LOG_FILE}`;
    await appendDiskLine({
      exists: file => $.fs.exists(file),
      read: file => $.fs.read(file),
      write: (file, body) => $.fs.write(file, body),
    }, path, `${new Date().toISOString()} ${text}\n`);
  } catch { /* a log that cannot be written never changes a cut */ }
}

/** 0.5.0: every log and notify line starts with the first 8 characters of the session id
 * (`[1ef048ab] ...`), so three sessions' lines in one disk log can be told apart.
 * No id (a host without `session.id`) leaves the line as it is. */
async function tag($: { session: { id: () => Promise<string> } }, text: string): Promise<string> {
  try {
    const id = await $.session.id();
    if (typeof id === 'string' && id.length > 0) return `[${id.slice(0, 8)}] ${text}`;
  } catch { /* an id that cannot be read never blocks a line */ }
  return text;
}

async function log($: LogHost, text: string): Promise<void> {
  const line = await tag($, text);
  await appendLog($, line);
  try { $.ui.log(line); } catch { /* UI failure cannot change compaction. */ }
}

// Routine opaque-block receipts belong on disk. ui.log is not model context,
// but still fills the visible transcript. Missing-content/chronology warnings
// remain visible because they describe a gap rather than an expected projection.
async function logFidelity($: LogHost, note: string): Promise<void> {
  if (!note.includes('not carried handleless')) return log($, `fidelity: ${note}`);
  await appendLog($, await tag($, `fidelity: ${note}`));
}

async function notify($: LogHost, text: string): Promise<void> {
  const line = await tag($, text);
  await appendLog($, line);
  try { $.ui.log(line); } catch { /* UI failure cannot change compaction. */ }
  try { $.ui.toast(line, { timeoutMs: 15_000 }); } catch { /* Disk receipt already written. */ }
}

async function countFallback(
  $: LogHost,
  counts: Map<string, number>, reason: string, enabled: boolean,
): Promise<void> {
  counts.set(reason, (counts.get(reason) ?? 0) + 1);
  if (enabled) try { $.ui.log(await tag($, `skip counts: ${Array.from(counts, ([r, n]) => `${r}=${n}`).join(' ')}`)); } catch { /* diagnostic only */ }
}

type SkipHost = LogHost & {
  session: { id: () => Promise<string>; cwd: () => Promise<string>; usage: () => Promise<{ context: { tokens?: number } }> };
};

/** `<handoffDir>/<sessionId>/prune_skipped.json`: { at, reason, tokens, estimate }. Never throws. */
async function writeSkipMarker($: SkipHost, roots: HandoffRoots, config: HookConfig, reason: string, estimate: number, actualTokens?: number): Promise<void> {
  if (!config.handoffDir) return;
  try {
    const id = await $.session.id();
    if (!id) return;
    let tokens: number | undefined = actualTokens;
    if (tokens === undefined) try { tokens = (await $.session.usage()).context.tokens; } catch { tokens = undefined; }
    const dir = await roots.resolve(await resolvedCwd($), id, config.handoffDir, text => log($, text));
    await $.fs.write(sessionFile(dir, id, 'prune_skipped.json'),
      JSON.stringify({ at: new Date().toISOString(), reason, tokens: tokens ?? null, estimate }));
  } catch { /* a marker that cannot be written never changes a cut */ }
}

/**
 * The one place the handoffDir/handoffSkillPath options become paths: relative = per tree, absolute = shared.
 * 0.5.4: a relative path joins the cwd seen on the FIRST event of the session id (the launch cwd);
 * that root is cached per session id and a later `cd` by the model never moves it.
 */
type CwdHost = { session: { cwd: () => Promise<string> } };
type HandoffRoots = {
  /** `now` is the session cwd read by the caller this turn; `warn` logs the one drift line. */
  resolve: (now: string | undefined, sid: string, path: string, warn: (text: string) => Promise<void>) => Promise<string>;
  /**
   * After a clear changed the id: the new id takes the old id's root, even if it already captured a
   * (drifted) one at its own first event (0.5.15; before, an existing root won).
   */
  seed: (from: string, to: string) => void;
  /** 0.5.15: the stored root of a session, normalised, or undefined. */
  rootOf: (sid: string) => string | undefined;
  /** 0.5.15: lets a first capture look for the tree root (nearest ancestor with var/handoffs or .git). */
  useProbe: (exists: (path: string) => Promise<boolean>) => void;
};
function createHandoffRoots(initial: Iterable<[string, string]> = []): HandoffRoots {
  const roots = new Map<string, string>(initial);
  const warned = new Set<string>();
  let probe: ((path: string) => Promise<boolean>) | undefined;
  /** 0.5.15: heals a stored root that sits inside var/handoffs (the 15635d41 incident) on every read. */
  const stored = (sid: string): string | undefined => {
    const raw = roots.get(sid);
    if (raw === undefined) return undefined;
    const healed = normalizeRoot(raw);
    if (healed !== raw) roots.set(sid, healed);
    return healed;
  };
  return {
    seed(from, to) {
      const root = stored(from);
      if (root !== undefined) roots.set(to, root);
    },
    rootOf: stored,
    useProbe(exists) { probe = exists; },
    async resolve(now, sid, path, warn) {
      const captured = stored(sid);
      if (captured === undefined) {
        if (now === undefined) return resolveAgainstCwd(now, path);
        const root = probe ? await findTreeRoot(now, probe) : normalizeRoot(now);
        roots.set(sid, root);
        return resolveAgainstCwd(root, path);
      }
      if (now !== undefined && normalizeRoot(now) !== captured && !warned.has(sid)) {
        warned.add(sid);
        await warn(`handoff root stays at the captured cwd ${captured} (session cwd is now ${now})`);
      }
      return resolveAgainstCwd(captured, path);
    },
  };
}

async function resolvedCwd($: CwdHost): Promise<string | undefined> {
  try { return await $.session.cwd(); } catch { return undefined; }
}

/**
 * 0.5.10: per-tree handoff window. `<resolved handoffDir>/window.json` =
 * { "handoffAt": 200000, "handoffForceAt": 250000, "orderRoomTokens": 20000, "arm": "B", "until": "..." } overrides the options
 * for that tree and is re-read on every use, cached by mtime (an unchanged file costs one stat).
 * Missing: options win, silent. Bad JSON, non-numbers or handoffAt under 50000: options win, one warning per mtime.
 */
const WINDOW_FILE = 'window.json';
const WINDOW_MIN_AT = 50_000;
/** standing: StandingOptions = on; null = `{enabled:false}`; standingError = the key is bad (the file's other keys stay in force, 0.5.19). */
type WindowFile = { handoffAt?: number; handoffForceAt?: number; orderRoomTokens?: number; idleWarmMinutes?: number; idleWarmMax?: number; arm?: string; until?: string; standing?: StandingOptions | null; standingError?: string };
type WindowState = {
  /** path -> parse result of the file at that mtime (value undefined = rejected). */
  cache: Map<string, { mtimeMs: number; value?: WindowFile }>;
  /** path -> mtime of the last warning, so a rejected file warns once. */
  warned: Map<string, number>;
  /** path -> last effective `source at/force`, to log a change once. Absent = options. */
  last: Map<string, string>;
};
type WindowHost = LogHost & CwdHost & {
  fs: { stat: (path: string) => Promise<{ kind: string; size: number; mtimeMs: number }> };
};
/** idleWarm*: the effective per-tree warm (0.5.12). `warmFromFile` = window.json carries a warm key (log only). */
type EffectiveWindow = {
  handoffAt: number; handoffForceAt: number; orderRoomTokens: number; windowSource: string;
  idleWarmMinutes: number; idleWarmMax: number; warmFromFile: boolean;
  /** 0.5.19: the tree's standing options when window.json has `standing.enabled`; absent = 0.5.18 behaviour. */
  standing?: StandingOptions;
};

function optionsWindow(configured: HookConfig): EffectiveWindow {
  return {
    handoffAt: configured.handoffAt, handoffForceAt: configured.handoffForceAt, orderRoomTokens: configured.orderRoomTokens, windowSource: 'options',
    idleWarmMinutes: configured.idleWarmMinutes, idleWarmMax: configured.idleWarmMax, warmFromFile: false,
  };
}

function createWindowState(): WindowState {
  return { cache: new Map(), warned: new Map(), last: new Map() };
}

/** A usable file, or the reason it is rejected. */
function parseWindowFile(text: string): WindowFile | string {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return 'not valid JSON'; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'not a JSON object';
  const rec = raw as Record<string, unknown>;
  const out: WindowFile = {};
  for (const key of ['handoffAt', 'handoffForceAt'] as const) {
    if (rec[key] === undefined) continue;
    const v = rec[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) return `${key} is not a number`;
    out[key] = Math.floor(v);
  }
  // 0.5.12: same rule as handoffAt: a non-number or negative value rejects the whole file.
  for (const key of ['idleWarmMinutes', 'idleWarmMax', 'orderRoomTokens'] as const) {
    if (rec[key] === undefined) continue;
    const v = rec[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) return `${key} is not a number`;
    if (v < 0) return `${key} ${v} is negative`;
    out[key] = Math.floor(v);
  }
  const standing = parseStandingOptions(rec.standing);
  if (typeof standing === 'string') out.standingError = standing;
  else if (standing !== undefined) out.standing = standing;
  if (out.handoffAt === undefined && out.handoffForceAt === undefined && out.idleWarmMinutes === undefined && out.idleWarmMax === undefined && out.orderRoomTokens === undefined) {
    if (out.standingError !== undefined) return out.standingError;
    if (out.standing === undefined) return 'no handoffAt, handoffForceAt, orderRoomTokens, idleWarmMinutes or idleWarmMax';
  }
  if (out.handoffAt !== undefined && out.handoffAt < WINDOW_MIN_AT) return `handoffAt ${out.handoffAt} is below ${WINDOW_MIN_AT}`;
  if (out.handoffForceAt !== undefined && out.handoffForceAt <= 0) return `handoffForceAt ${out.handoffForceAt} is not positive`;
  if (typeof rec.arm === 'string' && rec.arm) out.arm = rec.arm;
  if (typeof rec.until === 'string' && rec.until) out.until = rec.until;
  return out;
}

/** Never throws; any host failure leaves the options in force. */
async function effectiveWindow($: WindowHost, configured: HookConfig, dir: string, state: WindowState): Promise<EffectiveWindow> {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  const path = `${dir.replace(/[\\/]+$/, '')}${sep}${WINDOW_FILE}`;
  const options = optionsWindow(configured);
  let result = options;
  try {
    let mtimeMs: number | undefined;
    try {
      const stat = await $.fs.stat(path);
      if (stat.kind === 'file') mtimeMs = stat.mtimeMs;
    } catch { mtimeMs = undefined; }
    if (mtimeMs === undefined) state.cache.delete(path);
    else {
      let entry = state.cache.get(path);
      if (!entry || entry.mtimeMs !== mtimeMs) {
        let parsed: WindowFile | string;
        try { parsed = parseWindowFile(await $.fs.read(path)); } catch { parsed = 'unreadable'; }
        entry = { mtimeMs, ...(typeof parsed === 'string' ? {} : { value: parsed }) };
        state.cache.set(path, entry);
        if (typeof parsed === 'string' && state.warned.get(path) !== mtimeMs) {
          state.warned.set(path, mtimeMs);
          await appendLog($, await tag($, `warn: ${path} ignored (${parsed}); the options stay in force`));
        }
        if (typeof parsed !== 'string' && parsed.standingError !== undefined) {
          await appendLog($, await tag($, `warn: ${path} standing ignored (${parsed.standingError}); the rest of the file stays in force`));
        }
      }
      if (entry.value) {
        const at = entry.value.handoffAt ?? configured.handoffAt;
        const force = Math.max(entry.value.handoffForceAt ?? configured.handoffForceAt, at);
        const warmMax = entry.value.idleWarmMax && entry.value.idleWarmMax > 0 ? entry.value.idleWarmMax : configured.idleWarmMax; // 0 = option, as for the option itself
        result = {
          handoffAt: at, handoffForceAt: force, orderRoomTokens: entry.value.orderRoomTokens ?? configured.orderRoomTokens,
          windowSource: entry.value.arm ? `window.json (arm ${entry.value.arm})` : 'window.json',
          idleWarmMinutes: entry.value.idleWarmMinutes ?? configured.idleWarmMinutes, idleWarmMax: warmMax,
          warmFromFile: entry.value.idleWarmMinutes !== undefined || entry.value.idleWarmMax !== undefined,
          ...(entry.value.standing ? { standing: entry.value.standing } : {}),
        };
      }
    }
    const warmText = result.warmFromFile
      ? `, idle warm ${result.idleWarmMinutes > 0 ? `${result.idleWarmMinutes} min x${result.idleWarmMax}` : 'off'}`
      : '';
    const roomText = result.orderRoomTokens !== configured.orderRoomTokens ? `, order room ${result.orderRoomTokens}` : '';
    const standingText = result.standing
      ? `, standing on (min ${result.standing.minTokens} tokens, User quiet ${result.standing.userQuietMinutes} min, cold margin ${result.standing.coldMarginMinutes} min)`
      : '';
    const key = `${result.windowSource} ${result.handoffAt}/${result.handoffForceAt}${roomText}${warmText}${standingText}`;
    const before = state.last.get(path) ?? `options ${options.handoffAt}/${options.handoffForceAt}`;
    if (key !== before) {
      state.last.set(path, key);
      await appendLog($, await tag($, result.windowSource === 'options'
        ? `handoff window back to options ${result.handoffAt}/${result.handoffForceAt}`
        : `handoff window ${result.handoffAt}/${result.handoffForceAt}${roomText}${warmText}${standingText} from ${result.windowSource}${state.cache.get(path)?.value?.until ? ` until ${state.cache.get(path)!.value!.until}` : ''}`));
    }
  } catch { result = options; }
  return result;
}

/** Resolves the session's handoff dir and returns the config pieces every handoff decision uses. */
async function windowFor($: WindowHost, configured: HookConfig, roots: HandoffRoots, sid: string, cwd: string | undefined, state: WindowState): Promise<EffectiveWindow> {
  if (!configured.handoffDir || !sid) return optionsWindow(configured);
  try {
    const dir = await roots.resolve(cwd, sid, configured.handoffDir, text => log($, text));
    return await effectiveWindow($, configured, dir, state);
  } catch {
    return optionsWindow(configured);
  }
}

/** Arms (or clears) the idle warm for a session with the per-tree config in force right now. Never throws. */
async function armIdleWarm($: WindowHost & WarmHost, configured: HookConfig, roots: HandoffRoots, sid: string, state: WindowState, warm: WarmState, epoch?: number): Promise<void> {
  try {
    const cwd = await resolvedCwd($);
    const win = await windowFor($, configured, roots, sid, cwd, state);
    // 0.5.19: a standing tree gets its arm: the resolved handoff dir, the options, the User-quiet time persisted.
    let arm: StandingArm | undefined;
    if (win.standing && configured.handoffDir) {
      try {
        const dir = await roots.resolve(cwd, sid, configured.handoffDir, text => log($, text));
        arm = makeStandingArm(win.standing, dir, (previous, id) => roots.seed(previous, id));
        await standingPersistUser($ as unknown as { store: { get: (k: string) => Promise<unknown>; set: (k: string, v: unknown) => Promise<void> } }, warm.standing, sid);
      } catch { arm = undefined; }
    }
    // 0.5.18: `epoch` was read before the awaits above; a prompt that came meanwhile owns the next arm.
    warmIdle($, warm, sid, win.idleWarmMinutes, win.idleWarmMax, epoch, arm);
  } catch { /* the warm never blocks a turn */ }
}

/** A callback receipt, not a manifest/cache assertion. Disk only, once per session. */
async function loadedReceipt($: LogHost, loadedSessions: Set<string>): Promise<void> {
  let sid: string;
  try { sid = await $.session.id(); } catch { return; }
  if (!sid || loadedSessions.has(sid)) return;
  loadedSessions.add(sid);
  const flag = await autoCompactFlag($);
  await appendLog($, `[${sid.slice(0, 8)}] module-loaded hook=${HOOK_ID}; session=${sid}; DISABLE_AUTO_COMPACT=${flag}`);
}

type RatioMissState = {
  fallbackCounts: Map<string, number>;
  handoffRoots: HandoffRoots;
  forcedThisTurn: Set<string>;
  notBefore: Map<string, number>;
  forceNotices: Set<string>;
  windows: WindowState;
};

// Host-taking helpers must stay module-local for the native hooks loader.
// The mutable state still belongs to each registration, never to this module.
async function ratioMiss(
  $: SkipHost & HandoffHost, configured: HookConfig, state: RatioMissState,
  sid: string, reason: string, estimate: number, fitNote = '',
) {
  const { fallbackCounts, handoffRoots, forcedThisTurn, notBefore, forceNotices, windows } = state;
  let visible: number | undefined;
  try {
    const tokens = (await $.session.usage()).context.tokens;
    if (tokens !== undefined && Number.isFinite(tokens) && tokens >= 0) visible = tokens;
  } catch { /* Force is reason-driven even when actual usage is unavailable. */ }
  await countFallback($, fallbackCounts, 'reduction_ratio', configured.logDecisions);
  await writeSkipMarker($, handoffRoots, configured, reason, estimate, visible);
  let forced = false;
  if (sid && configured.handoffDir) {
    forcedThisTurn.add(sid);
    if (visible !== undefined) notBefore.set(sid, visible + PRUNE_HYSTERESIS_TOKENS);
    try {
      const cwd = await resolvedCwd($);
      const win = await windowFor($ as unknown as WindowHost, configured, handoffRoots, sid, cwd, windows);
      await handoffStep($, {
        sessionId: sid, visible, forceReason: reason, requestOnly: true,
        config: { ...win,
          handoffDir: await handoffRoots.resolve(cwd, sid, configured.handoffDir, text => log($, text)),
          handoffSkillPath: await handoffRoots.resolve(cwd, sid, configured.handoffSkillPath, text => log($, text)) },
        log: text => log($, text),
        detach: work => { void work().catch(() => { /* The context remains intact on a host failure. */ }); },
        // 0.5.33: the first forced order is queued here; its dropped submit needs the same routes as the turn-end path.
        consoleType: input => consoleType($, input),
        peerSend: input => peerSend($, input),
        treeRoot: handoffRoots.rootOf(sid),
      });
      forced = true;
    } catch { /* A failed store/capability cannot authorize a summary or clear. */ }
  }
  if (!forceNotices.has(sid)) {
    forceNotices.add(sid);
    const flag = await autoCompactFlag($);
    await notify($, `prune skipped (${reason}); context left as it is, built-in summary not requested; ${forced ? 'written handoff forced' : 'forced handoff could not be queued, context retained'}${fitNote}; hook=${HOOK_ID}; DISABLE_AUTO_COMPACT=${flag}`);
  }
  return { skip: `Jev ${reason}; context left as it is, built-in summary not requested; written handoff required` };
}

export const register: Register = (on: On, options: PluginOptions) => {
  const configured = resolveHookConfig(options);
  let compacting = false;
  const ledgers = new Map<string, FidelityLedger>();
  const ledgerFor = (sid: string): FidelityLedger => {
    let ledger = ledgers.get(sid);
    if (!ledger) { ledger = new FidelityLedger(); ledgers.set(sid, ledger); }
    return ledger;
  };
  const fallbackCounts = new Map<string, number>();
  const handoffRoots = createHandoffRoots();
  const loadedSessions = new Set<string>();
  const carriedOrders = deliveredOrders; // 0.5.33: shared with the handoff fallback (one delivery per order)
  // 0.5.11 idle cache warm. 0.5.12: interval and cap come from the per-tree config at each arm, so the
  // state is always live and armIdleWarm decides on or off. Logs go to the disk log only.
  const idleWarm = createWarmState();
  try {
    (on as unknown as DeliveryOn)('session.append', async ($, event, next) => {
      await loadedReceipt($ as unknown as LogHost, loadedSessions);
      handoffRoots.useProbe(path => ($ as unknown as { fs: { exists: (p: string) => Promise<boolean> } }).fs.exists(path));
      let sid = '';
      try { sid = await $.session.id(); } catch { /* legacy host */ }
      // 0.5.18: a main-thread append is activity; it resets the idle warm clock (a child's append is not).
      if (sid && event.agentId === undefined) warmTouch(idleWarm, sid);
      const ledger = ledgerFor(sid);
      // All doors supply UUID chronology; only deliveries become pinned rows.
      // $.session.messages is main-only: never use it to place a child's row.
      let snapshot: SessionMessage[] = [];
      try {
        if (event.agentId === undefined && event.door === 'delivery') snapshot = await $.session.messages();
      } catch { /* Observation must never block an append. UUID anchors remain usable. */ }
      const result = await next(event);
      if (!('deny' in result)) ledger.append({ ...event, ...result }, snapshot);
      return result;
    });
  } catch {
    // Observer absence alone is not evidence that a particular cut is unsafe.
  }

  on('prompt.submit', async ($, event, next) => {
    await loadedReceipt($, loadedSessions);
    let sid = '';
    try { sid = await $.session.id(); } catch { /* legacy host */ }
    if (sid) { warmSubmit(idleWarm, sid); }
    // 0.5.19: the User's own messages (composer, bridge, feed / pick-assist channel) set the User-quiet clock.
    if (sid) standingNoteUser(idleWarm.standing, sid, event.origin, event.text);
    // 0.5.16: a typed or bridge prompt is a person; it lifts the host guard that refused the plugin's clear.
    const originKind = (event.origin as { kind?: string } | undefined)?.kind;
    if (sid && (originKind === 'composer' || originKind === 'bridge')) {
      try {
        if (await resetClearFailures($ as unknown as HandoffHost, sid)) await log($, 'handoff clear failures reset by a person prompt');
      } catch { /* a store error never blocks the prompt */ }
    }
    const ledger = ledgerFor(sid);
    let snapshot: SessionMessage[] = [];
    try { snapshot = await $.session.messages(); } catch { /* Keep submission flowing. */ }
    const position = ledger.position();
    // 0.5.14: an order whose own $.prompt.submit never reached the model rides on the next prompt that enters.
    const pending = sid ? pendingOrders.get(sid) : undefined;
    if (pending && sid && (event.origin as { kind?: string } | undefined)?.kind !== 'plugin' && carriedOrders.get(sid) !== pending) {
      // 0.5.33: a prompt that IS the order (typed by the console route, or the peer channel's message) carries it already.
      const seen = event.text.includes(pending) || snapshot.some(row => row.role === 'user' && row.text.includes(pending));
      carriedOrders.set(sid, pending);
      if (!seen) {
        event = { ...event, context: [...(event.context ?? []), `The fast-jev-compaction plugin sent a message:\n${pending}`] };
        await log($, `handoff order carried as context on the next prompt (${String((event.origin as { kind?: string } | undefined)?.kind ?? 'unknown')}); own submit had not reached the model`);
      }
    }
    // 0.5.19: the first prompt (any origin) in a session made by a standing clear is told to read the old standing.md.
    type StandingStore = { store: { get: (k: string) => Promise<unknown>; set: (k: string, v: unknown) => Promise<void>; delete: (k: string) => Promise<void> } };
    const standingCtx = sid ? await standingResumeContext($ as unknown as StandingStore, idleWarm.standing, sid) : undefined;
    if (standingCtx) {
      event = { ...event, context: [...(event.context ?? []), standingCtx] };
      await log($, `standing: resume line carried as context on the next prompt (${String((event.origin as { kind?: string } | undefined)?.kind ?? 'unknown')})`);
    }
    const result = await next(event);
    if (standingCtx && sid && result.drop === undefined) await standingResumeDone($ as unknown as StandingStore, idleWarm.standing, sid);
    // A dropped submission runs no turn, so no turn.complete would re-arm the warm.
    if (sid && result.drop !== undefined) await armIdleWarm($ as unknown as WindowHost & WarmHost, configured, handoffRoots, sid, windows, idleWarm, warmEpoch(idleWarm, sid));
    if (result.drop === undefined) {
      ledger.prompt(result.text, result.context ?? [], !!event.attachments?.length, snapshot, position, result.origin ?? event.origin);
    }
    return result;
  });

  let supportsCompaction = false;
  let lastPostCut: number | undefined;
  const notBefore = new Map<string, number>();
  const forcedThisTurn = new Set<string>();
  const forceNotices = new Set<string>();
  const windows = createWindowState();
  const ratioMissState: RatioMissState = { fallbackCounts, handoffRoots, forcedThisTurn, notBefore, forceNotices, windows };
  try { on('session.compact', async ($, event) => {
    await loadedReceipt($, loadedSessions);
    // Precompute is speculative: no history is installed here. A success toast
    // was both misleading and a paid Jev call whose result could be discarded.
    if (event.trigger === 'precompute') return { skip: 'Jev runs when compaction is applied, not speculatively' };
    let sid = '';
    try { sid = await $.session.id(); } catch { /* legacy host: inline provenance */ }
    const ledger = ledgerFor(sid);
    // First event of a session id may be this one: capture the handoff root now (launch cwd).
    try {
      handoffRoots.useProbe(path => $.fs.exists(path));
      if (sid) await handoffRoots.resolve(await resolvedCwd($), sid, '.', text => log($, text));
    } catch { /* capture only */ }
    let prepared: SessionCompaction;
    let preparedCheckpoint = ledger.checkpoint();
    let fit: TargetFit | undefined;
    const storeKey = sid ? pinStoreKey(sid, event.agentId) : undefined;
    let storedPins: Pin[] = [];
    let externalPins = false;
    let pinReadFailed = false;
    if (storeKey) {
      try {
        const record = await $.store.get(storeKey);
        storedPins = readPinRecord(record);
        externalPins = true;
        // Absent means either a first migration or a lost external store. Legacy
        // inline pins are authoritative; without them protect user rows once.
        pinReadFailed = record === undefined && pinProvenanceTexts(event.messages).length === 0;
      } catch {
        // A prior cut may have moved its metadata off-transcript. Do not guess
        // which user rows were protected while that store is unreadable.
        pinReadFailed = true;
        await log($, 'pin storage unavailable; user rows protected, inline provenance retained');
      }
    }
    const projection = readPinProvenance(event.messages, storedPins).map(m =>
      pinReadFailed && m.role === 'user' && m.text.trim() ? { ...m, pinned: true } : m);
    const inputPins = collectPins(projection, new Set(projection.flatMap((m, i) => m.pinned ? [i] : [])));
    const originalChars = event.messages.reduce((n, m) => n + messageChars(m), 0);
    const projectedChars = projection.reduce((n, m) => n + messageChars(m), 0);
    // Include the bookkeeping actually being removed, plus net recovered text.
    const charsBefore = (rows: readonly Message[]): number => originalChars + Math.max(0,
      rows.reduce((n, m) => n + messageChars(m), 0) - projectedChars);
    let input: Message[] = projection;
    try {
      const config = { ...configured, apiKey: await getApiKey($, configured) };
      // The actual host exposes rendered queued rows in its API-tail view. It
      // also accepts agentId; $.session.messages() without it is main-only.
      // Feature-detect by shape so older hosts/visible-only fixtures still use
      // the observer path, never a blanket startup summary.
      let apiHistory: unknown;
      try { apiHistory = await ($.session.messages as unknown as RuntimeMessages)({ as: 'api', agentId: event.agentId }); }
      catch { await log($, 'fidelity: API history unavailable; observable transcript order used'); }
      recoverApiHistory(apiHistory, projection, ledger, event.agentId, pinProvenanceTexts(event.messages));
      input = ledger.prepare(projection, event.agentId);
      for (const note of ledger.takeNotes()) await logFidelity($, note);
      if (!config.apiKey) throw new JevRequestError('TYPESAFE_API_KEY is not configured');
      const asker = jevAsker(async (url, init) => {
          const response = await $.http.fetch(url, init);
          return { status: response.status, ok: response.ok, text: response.text };
        }, config.apiKey, config.model, async ms => { await $.clock.sleep(ms); });
      const first = await compact(input, asker, config);
      const refreshed = ledger.prepare(projection, event.agentId);
      const refreshedCheckpoint = ledger.checkpoint();
      // Turns a scored result into the actual replacement: late deliveries restored,
      // fresh handleless rows, with inline pins only on storage failure.
      const finalize = (scored: CompactResult): SessionCompaction => {
        const restored = ledger.restore(refreshed, scored.messages);
        const pins = new Set<number>();
        const policies = new Map<number, Message['notificationText']>();
        const rebuilt = toSessionMessages(event.messages, restored, pins, policies);
        const entries = collectPins(rebuilt, pins, policies);
        const rows = externalPins ? rebuilt : appendPinProvenance(rebuilt, entries);
        return {
          result: { ...scored, messages: restored, stats: { ...scored.stats, messagesBefore: refreshed.length,
            messagesAfter: restored.length, charsBefore: charsBefore(refreshed), charsAfter: rows.reduce((n, m) => n + messageChars(m), 0) } },
          messages: rows,
          pins: entries,
        };
      };
      let chosen = first;
      // The target loop is part of the hybrid; other sessions keep the 0.4.4 cut at keepThreshold.
      if (configured.targetVisibleTokens > 0 && await hybridSession($)) {
        fit = fitTarget(input, first, config, configured.targetVisibleTokens, scored => estimateSessionTokens(finalize(scored).messages));
        chosen = fit.result;
      }
      prepared = finalize(chosen);
      preparedCheckpoint = refreshedCheckpoint;
    } catch (error) {
      if (await hybridSession($)) {
        // The User, 2026-10-14 18:59: with Jev unavailable the hybrid never cuts blind; it skips,
        // marks the reason, and the handoff machine (system B) takes over at handoffAt/handoffForceAt.
        const reason = `Jev unavailable (${recoveryReason(error)})`;
        const win = await windowFor($ as unknown as WindowHost, configured, handoffRoots, sid, await resolvedCwd($), windows);
        await notify($, `prune skipped (${reason}); no blind cut, the handoff takes over at ${win.handoffAt}/${win.handoffForceAt} tokens (${win.windowSource})`);
        await countFallback($, fallbackCounts, 'jev_unavailable', configured.logDecisions);
        await writeSkipMarker($, handoffRoots, configured, reason, estimateSessionTokens(projection));
        return { skip: `${reason}; context left as it is, handoff takes over` };
      }
      await log($, `Jev transcript recovery (${recoveryReason(error)})`);
      // Include deliveries that arrived while a failed request was in flight.
      input = ledger.prepare(projection, event.agentId);
      const recoveryCheckpoint = ledger.checkpoint();
      for (const note of ledger.takeNotes()) await logFidelity($, note);
      const result = compactTranscript(input, configured);
      result.stats.charsBefore = charsBefore(input);
      const pins = new Set<number>();
      const policies = new Map<number, Message['notificationText']>();
      const rebuilt = toSessionMessages(event.messages, result.messages, pins, policies);
      const entries = collectPins(rebuilt, pins, policies);
      prepared = { result, messages: externalPins ? rebuilt : appendPinProvenance(rebuilt, entries), pins: entries };
      preparedCheckpoint = recoveryCheckpoint;
    }
    const { result } = prepared;
    let messages = prepared.messages;
    // Save before returning a handleless history. Keep old fingerprints until the
    // session is retired so rejection of a prepared cut cannot erase old pins.
    // A failed write/read-back retains legacy metadata in the returned history.
    result.stats.charsAfter = messages.reduce((n, m) => n + messageChars(m), 0);
    if (externalPins && storeKey && reductionRatio(result) >= configured.minReductionRatio) {
      const pins = mergePins(storedPins, inputPins, prepared.pins ?? []);
      if (pins.length) {
        try {
          await $.store.set(storeKey, { version: 2, pins });
          const verified = readPinRecord(await $.store.get(storeKey));
          if (JSON.stringify(verified) !== JSON.stringify(pins)) throw new Error('Pin write verification failed');
        } catch {
          messages = appendPinProvenance(messages, prepared.pins ?? []);
          await log($, 'pin storage write failed; inline provenance retained for this cut');
        }
      }
    }
    // The gate measures the actual replacement, including pin provenance.
    result.stats.charsAfter = messages.reduce((n, m) => n + messageChars(m), 0);
    if (configured.logDecisions) for (const line of decisionLogLines(result)) await log($, line);
    const post = estimateSessionTokens(messages);
    if (configured.maxPostCompactTokens > 0 && post > configured.maxPostCompactTokens) {
      await log($, `warn: estimated visible post-cut ~${post} tokens exceeds target ${configured.maxPostCompactTokens}; Jev replacement retained`);
    }
    const fitNote = fit
      ? `; target fit ~${fit.achieved} vs ${configured.targetVisibleTokens} tokens at keepThreshold ${fit.threshold}${fit.floorStage ? ' with lowered reply/injected minimums' : ''}, ${fit.reached ? 'reached' : 'NOT reached (floor above target)'} in ${fit.passes} re-pass(es)`
      : '';
    if (fit && !fit.reached) {
      await log($, `warn: unprunable floor ~${fit.achieved} tokens is above targetVisibleTokens ${configured.targetVisibleTokens}; best cut kept`);
    }
    // A ratio miss always forces a written handoff. ENV and token thresholds
    // cannot turn this into a built-in summary or delay the forced state.
    if (reductionRatio(result) < configured.minReductionRatio) {
      const reason = `reduction ${reductionRatio(result) * 100}% below ${configured.minReductionRatio * 100}% minimum`;
      return ratioMiss($ as unknown as SkipHost & HandoffHost, configured, ratioMissState, sid, reason, estimateSessionTokens(input), fitNote);
    }
    await notify($, `kept ${messages.length}/${event.messages.length} messages, no summary (${summarize(result, post)}; visible target ${configured.maxPostCompactTokens || 'disabled'}${fitNote}; replacement prepared for ${event.trigger})`);
    // Persistence and diagnostics await host calls. A delivery accepted during
    // those awaits must be restored too. Finish synchronously with inline pins
    // rather than opening another persistence/arrival race; the next cut migrates them.
    if (ledger.checkpoint() !== preparedCheckpoint) {
      const refreshed = ledger.prepare(projection, event.agentId);
      const restored = ledger.restore(refreshed, result.messages);
      const pins = new Set<number>();
      const policies = new Map<number, Message['notificationText']>();
      const rebuilt = toSessionMessages(event.messages, restored, pins, policies);
      const lateMessages = appendPinProvenance(rebuilt, collectPins(rebuilt, pins, policies));
      const lateStats = { ...result.stats, charsBefore: charsBefore(refreshed),
        charsAfter: lateMessages.reduce((n, m) => n + messageChars(m), 0) };
      if (reductionRatio({ stats: lateStats }) < configured.minReductionRatio) {
        // Keep live history and late-arrival pins intact; never fall through to core.
        const reason = `late deliveries: reduction ${reductionRatio({ stats: lateStats }) * 100}% below ${configured.minReductionRatio * 100}% minimum`;
        return ratioMiss($ as unknown as SkipHost & HandoffHost, configured, ratioMissState, sid, reason, estimateSessionTokens(refreshed));
      }
      ledger.rebase(restored, event.agentId);
      if (event.agentId === undefined) lastPostCut = estimateSessionTokens(lateMessages);
      return { messages: lateMessages };
    }
    ledger.rebase(result.messages, event.agentId);
    if (event.agentId === undefined) lastPostCut = post;
    return { messages };
  }); supportsCompaction = true; } catch {
    // No supported installation surface exists without this event. Never call
    // the host compactor here: it would invoke the forbidden built-in summary.
  }

  /**
   * 0.5.42: the turn-end measure alone is late. Peer messages and task notices join a running turn, so one turn can run
   * for an hour past the line (trading 00d0725f, 12-22: 230k at 07:48, turn end 08:31 at 374k, no order). The order
   * goes on the first main-loop tool result at or past the order line.
   */
  on('tool.call', async ($, event, next) => {
    const out = await next(event);
    if (event.agentId !== undefined || out.deny !== undefined || !configured.handoffDir) return out;
    try {
      const sid = await $.session.id();
      const visible = (await $.session.usage()).context.tokens;
      if (!sid || visible === undefined || !await hybridSession($)) return out;
      const cwd = await resolvedCwd($);
      const win = await windowFor($ as unknown as WindowHost, configured, handoffRoots, sid, cwd, windows);
      if (visible < Math.min(win.handoffAt, orderLine(win))) return out;
      handoffRoots.useProbe(path => $.fs.exists(path));
      await handoffStep($ as unknown as HandoffHost, {
        sessionId: sid, visible, midTurn: true,
        config: { ...win,
          handoffDir: await handoffRoots.resolve(cwd, sid, configured.handoffDir, text => log($, text)),
          handoffSkillPath: await handoffRoots.resolve(cwd, sid, configured.handoffSkillPath, text => log($, text)) },
        log: text => log($, text),
        detach: work => { void work().catch(() => { /* the work logs its own failures */ }); },
      });
      const order = pendingOrders.get(sid);
      if (!order || deliveredOrders.get(sid) === order) return out;
      deliveredOrders.set(sid, order);
      await log($, `handoff order put on a ${String(event.tool)} result inside the running turn`);
      return { ...out, context: [...(out.context ?? []), `The fast-jev-compaction plugin sent a message:\n${order}`] };
    } catch { return out; /* the turn-end path still orders */ }
  });

  on('turn.complete', async ($, event: TurnCompleteInput, next) => {
    await loadedReceipt($, loadedSessions);
    if (event.agentId === undefined) {
      try {
        const warmSid = await $.session.id();
        if (warmSid) {
          const epoch = warmEpoch(idleWarm, warmSid); // before the arm's awaits: a prompt in between wins
          await armIdleWarm($ as unknown as WindowHost & WarmHost, configured, handoffRoots, warmSid, windows, idleWarm, epoch);
        }
      } catch { /* the warm never blocks a turn */ }
    }
    if (compacting || event.agentId !== undefined) return next(event);
    let ownsCompaction = false;
    let hybrid = false;
    let visible: number | undefined;
    let sid: string | undefined;
    try { sid = await $.session.id(); } catch { sid = undefined; }
    hybrid = await hybridSession($);
    try {
      const { context } = await $.session.usage();
      const tokens = context.tokens;
      visible = tokens;
      const hold = sid ? notBefore.get(sid) : undefined;
      // Hybrid session with compactAtTokens > 0: compare context.tokens. Any other session, an
      // unset trigger (0) or an unreadable count: the 0.4.4 percent path.
      const due = hybrid && configured.compactAtTokens > 0 && tokens !== undefined
        ? tokens >= configured.compactAtTokens
        : (context.percent ?? 0) >= configured.compactAtPercent;
      if (compacting || !due || (sid && forcedThisTurn.has(sid)) || (hold !== undefined && (tokens ?? 0) < hold)) { /* no prune this turn */ }
      else {
        compacting = true;
        ownsCompaction = true;
        if (!supportsCompaction) {
          await notify($, 'Jev cannot install replacement: host has no session.compact event; built-in summary not requested');
        } else {
          lastPostCut = undefined;
          const outcome = await $.session.compact();
          if (outcome.skip === undefined) {
            const post = lastPostCut ?? outcome.tokensAfter;
            if (post !== undefined) { visible = post; if (sid) notBefore.set(sid, post + PRUNE_HYSTERESIS_TOKENS); }
            if (outcome.tokensAfter !== undefined) {
              await log($, `applied compaction: ${outcome.tokensBefore ?? '?'} -> ${outcome.tokensAfter} tokens (engine measurement)`);
            }
          } else if (sid) notBefore.set(sid, (tokens ?? 0) + PRUNE_HYSTERESIS_TOKENS);
        }
      }
    } catch (error) {
      await log($, 'auto-compact skipped (engine rejected the request; details omitted)');
    } finally {
      if (ownsCompaction) compacting = false;
    }
    // Token-threshold orders remain opt-in. A ratio-forced cycle always continues,
    // including when ENV or usage is unreadable. Interrupts never inject another order.
    const justForced = sid ? forcedThisTurn.delete(sid) : false;
    if (configured.handoffDir && sid && event.isAborted !== true) {
      try {
        handoffRoots.useProbe(path => $.fs.exists(path));
        const cwdNow = await resolvedCwd($);
        const win = await windowFor($ as unknown as WindowHost, configured, handoffRoots, sid, cwdNow, windows);
        await handoffStep($ as unknown as HandoffHost, {
          sessionId: sid, visible, thresholdsEnabled: hybrid, repeatForced: !justForced,
          repeatGraceMs: configured.orderRepeatGraceMs,
          config: { ...win,
            handoffDir: await handoffRoots.resolve(cwdNow, sid, configured.handoffDir, text => log($, text)),
            handoffSkillPath: await handoffRoots.resolve(cwdNow, sid, configured.handoffSkillPath, text => log($, text)) },
          log: text => log($, text),
          detach: work => { void work().catch(() => { /* the work logs its own failures */ }); },
          onIdChanged: (previous, id) => handoffRoots.seed(previous, id),
          // 0.5.17: a clear the host refuses after a stop is typed into the session's own console. 0.5.31: always
          // wired; consoleClear itself refuses on a non-Windows host (the host never showed process.platform, so
          // the old `onWindows() ? ... : undefined` left it undefined on the Windows PC).
          consoleClear: input => consoleClear($, input),
          // 0.5.33: routes for an order whose submit the host dropped (a stopped session): the console, then the peer channel.
          consoleType: input => consoleType($, input),
          peerSend: input => peerSend($, input),
          treeRoot: handoffRoots.rootOf(sid),
          transcriptPathFor: async id => {
            const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'));
            const cwd = await resolvedCwd($);
            return home && cwd ? transcriptPath(home, cwd, id) : undefined;
          },
        });
      } catch { await log($, 'handoff step failed (details omitted); pruning goes on'); }
    }
    return next(event);
  });
};

export { resolveOptions, createHandoffRoots };

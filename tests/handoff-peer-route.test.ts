import { describe, expect, it, vi } from 'vitest';
import { register, toSessionMessages } from '../hooks/fast-jev.ts';
import { applyDecisions, decideCall, messageChars } from '../src/compact.js';
import { collectToolCalls } from '../src/state.js';
import { peerRouteBlock } from '../hooks/handoff.ts';
import type { Message } from '../src/types.js';

// tk-b5ccjw: a HANDOFF NOW for headless API-lane session ee82c1e5 fell back to a peer send to its tree and landed in
// the tree's live session 795b0f5c (tk-n281u9). The peer route now runs only when the tree's recorded session
// (<treeRoot>/var/handoffs/current_session.json, session_id) is this session; otherwise the drop is logged.

const m = (role: Message['role'], text: string, extra = {}): Message => ({ role, text, toolUses: [], ...extra });
const chars = (rows: readonly Message[]) => rows.reduce((n, row) => n + messageChars(row), 0);

/** Real scoring/rebuild, exactly 10,000 incoming characters (as in forced-handoff.test.ts). */
function ratioRows(savings: number): Message[] {
  const rows = [m('user', 'task'), m('assistant', '', {
    toolUses: [{ tool_use_id: 'old', tool: 'Read', input: {} }],
  }), m('user', '', { toolResults: [{ tool_use_id: 'old', text: 'z'.repeat(3000) }] }), m('assistant', 'done')];
  const calls = collectToolCalls(rows, 1);
  const decisions = calls.map(call => decideCall(call, { keepCall: 0, keepResult: 0 }, { keepThreshold: 0.5 }));
  const currentSavings = chars(rows) - chars(toSessionMessages(rows, applyDecisions(rows, decisions, calls, 300)));
  rows[2]!.toolResults![0]!.text = 'z'.repeat(3000 + savings - currentSavings);
  rows[0]!.text += 'x'.repeat(10_000 - chars(rows));
  return rows;
}

const TREE = 'F:/tree';
const RECORD = `${TREE}/var/handoffs/current_session.json`;
const STOPPED = 'the session was stopped and nobody has sent input since';
const busy = ['x', 'working... esc to interrupt', '\u2500'.repeat(40), '\u276f', '\u2500'.repeat(40)];

let sequence = 0;
/** Submit dropped, console busy, peer helper answers ok: the peer route is the only one that could deliver. */
function harness() {
  const sid = `peer-route-session-${++sequence}`;
  let now = 1000;
  const rows = ratioRows(2490);
  const files = new Map<string, string>();
  const mtimes = new Map<string, number>();
  const store = new Map<string, unknown>();
  const logs: string[] = [];
  const pauses: (() => void)[] = [];
  const handlers: Record<string, Function> = {};
  const calls: { argv: string[]; env: Record<string, string> | undefined }[] = [];
  register(((name: string, ...args: any[]) => { handlers[name] = args.at(-1); }) as any,
    { apiKey: 'fixture', preserveRecentMessages: 1, targetVisibleTokens: 0, handoffDir: 'F:/h', orderRepeatGraceMs: 0 });
  const put = (path: string, text: string, at = ++now) => { files.set(path, text); mtimes.set(path, at); };
  const $: any = {
    env: { get: vi.fn(async (name: string) => (name === 'USERPROFILE' ? 'F:/temp/jev-peer' : undefined)) },
    settings: { read: async () => ({}) },
    fs: {
      exists: async (path: string) => files.has(path),
      read: vi.fn(async (path: string) => { if (!files.has(path)) throw new Error('missing'); return files.get(path)!; }),
      write: vi.fn(async (path: string, text: string) => { put(path, text); }),
      stat: vi.fn(async (path: string) => ({ kind: 'file', size: files.get(path)?.length ?? 0, mtimeMs: mtimes.get(path) ?? 0 })),
    },
    store: {
      get: vi.fn(async (key: string) => store.get(key)),
      set: vi.fn(async (key: string, value: unknown) => { store.set(key, JSON.parse(JSON.stringify(value))); }),
      delete: vi.fn(async (key: string) => { store.delete(key); }),
    },
    clock: { now: async () => now, sleep: vi.fn(() => new Promise<void>(resolve => pauses.push(resolve))) },
    http: { fetch: vi.fn(async (_url: string, init: any) => ({ status: 200, ok: true,
      text: JSON.stringify({ answers: Object.fromEntries(Object.keys(JSON.parse(init.body).questions).map(key => [key, { noul: 0 }])) }) })) },
    ui: { log: vi.fn((text: string) => { logs.push(text); }), toast: vi.fn() },
    session: {
      id: async () => sid, cwd: async () => TREE, messages: async () => rows,
      usage: vi.fn(async () => ({ context: { tokens: 1234, percent: 0 } })),
      compact: vi.fn(async () => ({ skip: 'fixture not due' })),
    },
    prompt: { submit: vi.fn(async () => ({ drop: STOPPED })) },
    command: { list: vi.fn(async () => [{ name: 'clear' }]), run: vi.fn(async () => ({})) },
    process: { run: vi.fn(async (argv: string[], init: any) => {
      const norm = (path: string) => path.replace(/\\/g, '/');
      if (argv[0] === 'powershell') {
        calls.push({ argv, env: init?.env });
        return { exitCode: 0, stdout: JSON.stringify({ pid: 4242, rows: busy }) };
      }
      if (argv[0] === 'python') {
        calls.push({ argv, env: init?.env });
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, detail: 'peer to trading: queued; session started' }) };
      }
      if (argv.some(arg => arg === 'move' || arg === 'mv')) {
        const [from, to] = argv.slice(-2).map(norm);
        if (!files.has(from!)) return { exitCode: 1 };
        put(to!, files.get(from!)!); files.delete(from!);
      } else if (argv.some(arg => arg === 'del' || arg === 'rm')) files.delete(norm(argv.at(-1)!));
      else return { exitCode: 1 };
      return { exitCode: 0 };
    }) },
  };
  const core = vi.fn(async () => ({ messages: [m('user', 'forbidden summary')] }));
  const force = async () => {
    expect((await handlers['session.compact']!($, { trigger: 'manual', messages: rows }, core)).skip).toContain('written handoff required');
    for (const resume of pauses.splice(0)) resume();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(core).not.toHaveBeenCalled();
  };
  const peer = () => calls.filter(c => c.argv[0] === 'python');
  return { $, sid, files, logs, put, force, peer };
}

describe('tk-b5ccjw the peer fallback reaches only the tree\'s recorded session', () => {
  it('session id equals the recorded one: the peer send happens', async () => {
    const h = harness();
    h.put(RECORD, JSON.stringify({ session_id: h.sid, at: '2026-12-14T00:00:00Z' }));
    await h.force();
    expect(h.peer()).toHaveLength(1);
    const line = h.logs.find(l => l.includes('handoff order DELIVERED'))!;
    expect(line).toContain('by the peer route');
    expect(h.logs.some(l => l.includes('peer route DROPPED'))).toBe(false);
  });

  it('the recorded session differs: no peer send, the drop is logged', async () => {
    const h = harness();
    h.put(RECORD, JSON.stringify({ session_id: '795b0f5c-live-session', at: '2026-12-14T00:00:00Z' }));
    await h.force();
    expect(h.peer()).toHaveLength(0);
    const drop = h.logs.find(l => l.includes('peer route DROPPED'))!;
    expect(drop).toContain(h.sid.slice(0, 8));
    expect(drop).toContain('795b0f5c');
    expect(h.logs.find(l => l.includes('handoff order submit DROPPED'))).toContain('peer send skipped');
    expect(h.logs.some(l => l.includes('DELIVERED'))).toBe(false);
  });

  it('no current_session.json under the tree root: no peer send', async () => {
    const h = harness();
    await h.force();
    expect(h.peer()).toHaveLength(0);
    expect(h.logs.find(l => l.includes('peer route DROPPED'))).toContain('no recorded session');
    expect(h.logs.some(l => l.includes('DELIVERED'))).toBe(false);
  });
});

describe('peerRouteBlock', () => {
  const host = (files: Record<string, string>) => ({ fs: {
    exists: async (p: string) => p in files,
    read: async (p: string) => { if (!(p in files)) throw new Error('missing'); return files[p]!; },
    write: async () => {}, stat: async () => ({ kind: 'file', size: 0, mtimeMs: 0 }),
  } });

  it('allows only the recorded session with a console', async () => {
    const files = { [RECORD]: JSON.stringify({ session_id: 'ee82c1e5-api' }) };
    expect(await peerRouteBlock(host(files), { sessionId: 'ee82c1e5-api', treeRoot: TREE, dir: 'F:/h' })).toBeUndefined();
    expect(await peerRouteBlock(host(files), { sessionId: 'ee82c1e5-api', treeRoot: TREE, dir: 'F:/h', headless: true })).toContain('headless');
    expect(await peerRouteBlock(host(files), { sessionId: '795b0f5c-live', treeRoot: TREE, dir: 'F:/h' })).toContain('ee82c1e5');
  });

  it('finds the tree from the handoff dir, and blocks an unreadable record', async () => {
    const files = { [RECORD]: '{not json' };
    expect(await peerRouteBlock(host(files), { sessionId: 's', dir: `${TREE}/var/handoffs` })).toContain('unreadable');
    expect(await peerRouteBlock(host({}), { sessionId: 's', dir: 'F:/h' })).toContain('tree root is unknown');
  });
});

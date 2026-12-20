import { describe, expect, it, vi } from 'vitest';
import { register, resolveHookConfig, estimateSessionTokens, compactSession } from '../hooks/fast-jev.ts';
import { handoffStep, checkLatest, recheckArmed, clearRecheckTimers, type HandoffHost, type StepContext } from '../hooks/handoff.ts';
import { compact, fitTarget, messageChars, thresholdLadder, type JevAsker, type Message } from '../src/index.js';

const m = (role: Message['role'], text: string, extra = {}): Message => ({ role, text, toolUses: [], ...extra });

// ---- target loop -------------------------------------------------------------
function longSession(): Message[] {
  const rows: Message[] = [m('user', 'task')];
  for (let i = 0; i < 10; i++) {
    rows.push(m('assistant', '', { toolUses: [{ tool_use_id: `u${i}`, tool: 'Read', input: { i } }] }));
    rows.push(m('user', '', { toolResults: [{ tool_use_id: `u${i}`, text: `row${i} `.repeat(2000) }] }));
  }
  rows.push(m('assistant', 'long reply '.repeat(300)), m('user', 'go'), m('assistant', 'end'));
  return rows;
}
// call i is kept with probability 0.5 + 0.045 * i (result), so a rising threshold drops them oldest first.
const graded: JevAsker = { async ask(_s, q) {
  const answers: Record<string, { noul: number }> = {};
  for (const key of Object.keys(q)) {
    const n = Number(/(\d+)$/.exec(key)?.[1] ?? 1);
    answers[key] = { noul: key.startsWith('text') ? 0.6 : key.startsWith('call') ? 0.99 : 0.5 + 0.045 * n };
  }
  return { answers } as any;
} };

describe('target loop', () => {
  const est = (r: { messages: Message[] }) => estimateSessionTokens(r.messages);
  it('raises the threshold over cached answers until the target is met, with no new request', async () => {
    const rows = longSession();
    const ask = vi.spyOn(graded, 'ask');
    const first = await compact(rows, graded, { preserveRecentMessages: 2, keepThreshold: 0.5 });
    const calls = ask.mock.calls.length;
    const target = Math.floor(est(first) * 0.6);
    const fit = fitTarget(rows, first, { preserveRecentMessages: 2, keepThreshold: 0.5 }, target, est);
    expect(fit.reached).toBe(true);
    expect(fit.achieved).toBeLessThanOrEqual(target);
    expect(fit.threshold).toBeGreaterThan(0.5);
    expect(fit.floorStage).toBe(false);
    expect(ask.mock.calls.length).toBe(calls);
  });
  it('stops at the floor when the target is below it, after lowering the minimums once', async () => {
    const rows = longSession();
    const first = await compact(rows, graded, { preserveRecentMessages: 2 });
    const fit = fitTarget(rows, first, { preserveRecentMessages: 2 }, 10, est);
    expect(fit.reached).toBe(false);
    expect(fit.floorStage).toBe(true);
    expect(fit.threshold).toBe(1.0001);
    expect(fit.achieved).toBeGreaterThan(10);
  });
  it('ladder ends just past 1', () => { expect(thresholdLadder(0.9)).toEqual([0.95, 1, 1.0001]); });
});

// ---- options -----------------------------------------------------------------
describe('options', () => {
  it('parses the 0.5.0 options and raises force to at', () => {
    const c = resolveHookConfig({ compactAtTokens: 100000, targetVisibleTokens: 50000, handoffAt: 200000, handoffForceAt: 100, handoffDir: 'F:\\h', handoffSkillPath: 'S.md' });
    expect(c).toMatchObject({ compactAtTokens: 100000, targetVisibleTokens: 50000, handoffAt: 200000, handoffForceAt: 200000, handoffDir: 'F:\\h', handoffSkillPath: 'S.md' });
    expect(resolveHookConfig({ compactAtTokens: 0 }).compactAtTokens).toBe(0);
  });
});

// ---- hook: skip path, log prefix, trigger precedence --------------------------
const SID = 'abcdef12-0000-4000-8000-000000000000';
/** Fake `$.process.run` over a file map: mv/move renames, rm/del deletes (the two calls the marker makes). */
function fakeProcess(files: Map<string, string>, log: string[][] = []) {
  const norm = (p: string) => p.replace(/\\/g, '/');
  return { run: async (argv: readonly string[]) => {
    log.push([...argv]);
    const verb = argv.find(a => ['mv', 'move', 'rm', 'del'].includes(a));
    if (verb === 'mv' || verb === 'move') {
      const [from, to] = argv.slice(-2).map(norm);
      if (!files.has(from)) return { exitCode: 1 };
      files.set(to, files.get(from)!); files.delete(from);
    } else if (verb === 'rm' || verb === 'del') files.delete(norm(argv.at(-1)!));
    else return { exitCode: 1 };
    return { exitCode: 0 };
  } };
}
function harness(options = {}, tokens: number | undefined = 200000, hybrid = true, cwd?: string | (() => string), sid = SID) {
  const handlers: Record<string, Function> = {};
  register(((name: string, ...a: any[]) => { handlers[name] = a.at(-1); }) as any, { apiKey: 'f', preserveRecentMessages: 1, orderRepeatGraceMs: 0, ...options }); // 0.5.29 grace off: these drive a repeat per turn end
  const files = new Map<string, string>(); const logs: string[] = []; const store = new Map<string, unknown>();
  const rows = [m('user', 'task', { handle: 'u' }), m('assistant', 'fact'), m('user', 'continue')];
  const $: any = { env: { get: async (k: string) => k === 'DISABLE_AUTO_COMPACT' ? (hybrid ? '1' : undefined) : 'F:/temp/x' }, settings: { read: async () => ({}) },
    fs: { exists: async (p: string) => files.has(p), read: async (p: string) => files.get(p) ?? '', write: async (p: string, t: string) => { files.set(p, t); } },
    http: { fetch: vi.fn(async (_u: string, init: any) => ({ status: 200, ok: true, text: JSON.stringify({ answers: Object.fromEntries(Object.keys(JSON.parse(init.body).questions).map(k => [k, { noul: 1 }])) }) })) },
    clock: { sleep: async () => {}, now: async () => 1000 }, ui: { log: (s: string) => logs.push(s), toast: vi.fn() },
    store: { get: async (k: string) => store.get(k), set: async (k: string, v: unknown) => { store.set(k, v); }, delete: async (k: string) => { store.delete(k); } },
    prompt: { submit: vi.fn(async () => ({})) }, command: { run: vi.fn(async () => ({})), list: async () => [{ name: 'clear' }] },
    session: { id: async () => (typeof sid === 'function' ? (sid as () => string)() : sid), cwd: async () => { if (cwd === undefined) throw new Error('no cwd'); return typeof cwd === 'function' ? cwd() : cwd; }, usage: vi.fn(async () => ({ context: { tokens, percent: 1 } })), messages: async () => rows, compact: vi.fn(async () => ({ messages: [] })) } };
  $.process = fakeProcess(files);
  return { handlers, files, logs, $, rows };
}
describe('handoffDir resolution', () => {
  it('a relative handoffDir lands under the session cwd (per tree)', async () => {
    const h = harness({ minReductionRatio: 1, handoffDir: 'var/handoffs' }, 200000, true, 'F:/tree_a');
    await h.handlers['session.compact'](h.$, { trigger: 'plugin', messages: h.rows }, vi.fn());
    expect([...h.files.keys()]).toContain(`F:/tree_a/var/handoffs/${SID}/prune_skipped.json`);
  });
  it('the default handoffDir is var/handoffs, per tree', async () => {
    const h = harness({ minReductionRatio: 1 }, 200000, true, 'F:/tree_b');
    await h.handlers['session.compact'](h.$, { trigger: 'plugin', messages: h.rows }, vi.fn());
    expect([...h.files.keys()]).toContain(`F:/tree_b/var/handoffs/${SID}/prune_skipped.json`);
  });
  it('an absolute handoffDir stays as given whatever the cwd', async () => {
    const h = harness({ minReductionRatio: 1, handoffDir: 'F:/handoffs' }, 200000, true, 'F:/tree_a');
    await h.handlers['session.compact'](h.$, { trigger: 'plugin', messages: h.rows }, vi.fn());
    expect([...h.files.keys()]).toContain(`F:/handoffs/${SID}/prune_skipped.json`);
    expect([...h.files.keys()].some(k => k.startsWith('F:/tree_a'))).toBe(false);
  });
});
describe('pending-order marker order.json (0.5.5)', () => {
  const OLD = 'a0a0a0a0-0000-4000-8000-0000000000a0'; const NEW = 'b1b1b1b1-0000-4000-8000-0000000000b1';
  const turn = async (h: ReturnType<typeof harness>) => { await h.handlers['turn.complete'](h.$, {}, async (e: any) => e); await new Promise(r => setTimeout(r, 5)); };
  const read = (h: ReturnType<typeof harness>, path: string) => JSON.parse(h.files.get(path)!);
  const marker = (root: string, id: string) => `${root}/${id}/order.json`;
  it('SOON writes the marker with order, ts, tokens, limit and attempt; no temp file is left', async () => {
    const h = harness({ handoffAt: 150000, handoffForceAt: 300000, handoffDir: 'F:/h' }, 200000, true, 'F:/t', OLD);
    await turn(h);
    expect(read(h, marker('F:/h', OLD))).toMatchObject({ order: 'soon', tokens: 200000, limit: 150000, attempt: 1 });
    expect(Number.isNaN(Date.parse(read(h, marker('F:/h', OLD)).ts))).toBe(false);
    expect([...h.files.keys()].some(k => k.endsWith('.tmp'))).toBe(false);
    expect(h.logs.some(l => l.includes('handoff order SOON') && l.includes(`marker ${marker('F:/h', OLD)} (order soon)`))).toBe(true);
  });
  it('NOW writes the marker, a repeated order rewrites it with the next attempt', async () => {
    const h = harness({ handoffAt: 90000, handoffForceAt: 100000, handoffDir: 'F:/h' }, 200000, true, 'F:/t', OLD);
    await turn(h);
    expect(read(h, marker('F:/h', OLD))).toMatchObject({ order: 'now', tokens: 200000, limit: 100000, attempt: 1 });
    h.files.set(marker('F:/h', OLD), 'stale');
    await turn(h);
    expect(read(h, marker('F:/h', OLD))).toMatchObject({ order: 'now', limit: 100000, attempt: 2 });
    expect(h.logs.some(l => l.includes('order marker rewritten') && l.includes('attempt 2'))).toBe(true);
  });
  it('after the clear neither the old nor the new id folder holds a marker, also when the resume goes out', async () => {
    let id = OLD;
    const h = harness({ handoffAt: 90000, handoffForceAt: 100000 }, 200000, true, 'F:/tree_a', (() => id) as any);
    h.$.fs.stat = async () => ({ kind: 'file', size: 1, mtimeMs: 5000 });
    let atResume: string[] = [];
    h.$.command.run = vi.fn(async () => { id = NEW; return {}; });
    h.$.prompt.submit = vi.fn(async ({ text }: any) => { if (text.startsWith('HANDOFF RESUME')) atResume = [...h.files.keys()].filter(k => k.endsWith('order.json')); return {}; });
    await turn(h);
    const root = 'F:/tree_a/var/handoffs';
    expect(h.files.has(marker(root, OLD))).toBe(true);
    h.files.set(marker(root, NEW), '{"order":"now"}'); // even a stray one under the new id goes
    h.files.set(`${root}/${OLD}/latest.md`, `# Handoff for session ${OLD}\nbody\nCOMPLETE\n`);
    await turn(h);
    expect(h.$.command.run).toHaveBeenCalledTimes(1);
    expect(atResume).toEqual([]);
    expect([...h.files.keys()].filter(k => k.endsWith('order.json'))).toEqual([]);
  });
  it('a handoff given up after the forced repeats removes the marker', async () => {
    const h = harness({ handoffAt: 90000, handoffForceAt: 100000, handoffDir: 'F:/h' }, 200000, true, 'F:/t', OLD);
    for (let i = 0; i < 6; i++) await turn(h);
    expect(h.logs.some(l => l.includes('handoff not written'))).toBe(true);
    expect(h.files.has(marker('F:/h', OLD))).toBe(false);
  });
  it('no marker without the hybrid gate (DISABLE_AUTO_COMPACT unset)', async () => {
    const h = harness({ handoffAt: 90000, handoffForceAt: 100000, handoffDir: 'F:/h' }, 200000, false, 'F:/t', OLD);
    await turn(h);
    expect([...h.files.keys()].some(k => k.endsWith('order.json'))).toBe(false);
  });
  it('a cwd that drifted still gets the marker under the captured root', async () => {
    let cwd = 'F:/tree_a';
    const h = harness({ handoffAt: 90000, handoffForceAt: 100000 }, 200000, true, () => cwd, OLD);
    await turn(h);
    cwd = 'F:/tree_a/var/handoffs';
    await turn(h);
    const keys = [...h.files.keys()].filter(k => k.endsWith('order.json'));
    expect(keys).toEqual([marker('F:/tree_a/var/handoffs', OLD)]);
    expect(read(h, keys[0])).toMatchObject({ order: 'now', attempt: 2 });
  });
  it('without $.process the marker is still written in place and removal leaves {"order":"none"}', async () => {
    const t = machine(); (t as any).dropProcess();
    await t.step(310000);
    expect(JSON.parse(t.files.get(`${DIR}/${SID}/order.json`)!)).toMatchObject({ order: 'now', attempt: 1 });
    t.write(good); await t.step(310000);
    expect(JSON.parse(t.files.get(`${DIR}/${SID}/order.json`)!)).toMatchObject({ order: 'none' });
  });
});
describe('handoff root is captured once per session (0.5.4)', () => {
  const OPTS = { minReductionRatio: 1, handoffForceAt: 100000, handoffAt: 90000 };
  const compactOnce = (h: ReturnType<typeof harness>) => h.handlers['session.compact'](h.$, { trigger: 'plugin', messages: h.rows }, vi.fn());
  const turn = async (h: ReturnType<typeof harness>) => { await h.handlers['turn.complete'](h.$, {}, async (e: any) => e); await new Promise(r => setTimeout(r, 5)); };
  it('a cd between turns does not move the expected latest.md or the skip marker', async () => {
    let cwd = 'F:/tree_a';
    const h = harness(OPTS, 200000, true, () => cwd, 'aaaaaaaa-0000-4000-8000-00000000000a');
    await turn(h);
    cwd = 'F:/tree_a/var/handoffs';
    await turn(h);
    await compactOnce(h);
    const want = 'F:/tree_a/var/handoffs/aaaaaaaa-0000-4000-8000-00000000000a/latest.md';
    expect(h.logs.some(l => l.includes('handoff order NOW') && l.includes(`expecting ${want}`))).toBe(true);
    expect(h.logs.some(l => l.includes('var/handoffs/var/handoffs'))).toBe(false);
    const keys = [...h.files.keys()];
    expect(keys).toContain('F:/tree_a/var/handoffs/aaaaaaaa-0000-4000-8000-00000000000a/prune_skipped.json');
    expect(keys.some(k => k.includes('var/handoffs/var/handoffs'))).toBe(false);
  });
  it('the skill path stays on the captured root in the order text', async () => {
    let cwd = 'F:/tree_s';
    const h = harness(OPTS, 200000, true, () => cwd, 'bbbbbbbb-0000-4000-8000-00000000000b');
    await turn(h);
    cwd = 'F:/tree_s/docs';
    await turn(h);
    const texts = h.$.prompt.submit.mock.calls.map((c: any[]) => c[0].text);
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.every((t: string) => t.includes('F:/tree_s/docs/HANDOFF_SKILL.md') && !t.includes('F:/tree_s/docs/docs'))).toBe(true);
  });
  it('a cwd that differs later logs one line, once per session', async () => {
    let cwd = 'F:/tree_l';
    const h = harness(OPTS, 200000, true, () => cwd, 'cccccccc-0000-4000-8000-00000000000c');
    await turn(h);
    cwd = 'F:/elsewhere';
    await turn(h); await turn(h); await compactOnce(h);
    const lines = h.logs.filter(l => l.includes('handoff root stays at the captured cwd'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('F:/tree_l');
    expect(lines[0]).toContain('F:/elsewhere');
  });
  it('a new session id re-captures from its own first event', async () => {
    let cwd = 'F:/tree_one'; let id = 'dddddddd-0000-4000-8000-00000000000d';
    const h = harness(OPTS, 200000, true, () => cwd, (() => id) as any);
    await turn(h);
    id = 'eeeeeeee-0000-4000-8000-00000000000e'; cwd = 'F:/tree_two';
    await turn(h);
    const expects = h.logs.filter(l => l.includes('handoff order NOW')).map(l => /expecting (\S+)/.exec(l)![1]);
    expect(expects).toEqual([
      'F:/tree_one/var/handoffs/dddddddd-0000-4000-8000-00000000000d/latest.md',
      'F:/tree_two/var/handoffs/eeeeeeee-0000-4000-8000-00000000000e/latest.md',
    ]);
  });
  it('after the clear changes the id, the new id keeps the old id root even if the cwd drifted', async () => {
    const OLD = 'a0a0a0a0-0000-4000-8000-0000000000a0'; const NEW = 'b1b1b1b1-0000-4000-8000-0000000000b1';
    let cwd = 'F:/tree_a'; let id = OLD;
    const h = harness(OPTS, 200000, true, () => cwd, (() => id) as any);
    h.$.fs.stat = async () => ({ kind: 'file', size: 1, mtimeMs: 5000 });
    h.$.command.run = vi.fn(async () => { id = NEW; cwd = 'F:/tree_b/drift'; return {}; });
    await turn(h); // first event of OLD: root captured at A, NOW order sent
    h.files.set(`F:/tree_a/var/handoffs/${OLD}/latest.md`, `# Handoff for session ${OLD}\nbody\nCOMPLETE\n`);
    await turn(h); // complete file: clear, id changes, cwd drifts to B
    expect(h.$.command.run).toHaveBeenCalledTimes(1);
    const cur = JSON.parse(h.files.get('F:/tree_a/var/handoffs/current_session.json')!);
    expect(cur).toMatchObject({ id: NEW, previous_id: OLD });
    expect(h.files.has(`F:/tree_a/var/handoffs/${NEW}/latest.md`)).toBe(true);
    await turn(h); // first turn of NEW, cwd still B
    const expects = h.logs.filter(l => l.includes('handoff order NOW')).map(l => /expecting (\S+)/.exec(l)![1]);
    expect(expects.at(-1)).toBe(`F:/tree_a/var/handoffs/${NEW}/latest.md`);
    expect([...h.files.keys()].some(k => k.startsWith('F:/tree_b'))).toBe(false);
  });
  it('an absolute handoffDir is untouched and logs no drift line for itself', async () => {
    let cwd = 'F:/tree_x';
    const h = harness({ ...OPTS, handoffDir: 'F:/abs' }, 200000, true, () => cwd, 'ffffffff-0000-4000-8000-00000000000f');
    await turn(h); cwd = 'F:/tree_y'; await turn(h);
    expect(h.logs.some(l => l.includes('expecting F:/abs/ffffffff-0000-4000-8000-00000000000f/latest.md'))).toBe(true);
  });
});
describe('hook', () => {
  it('a ratio miss returns skip, writes prune_skipped.json, never calls next, prefixes the log', async () => {
    const h = harness({ minReductionRatio: 1, handoffDir: 'F:/handoffs' });
    const next = vi.fn();
    const out = await h.handlers['session.compact'](h.$, { trigger: 'plugin', messages: h.rows }, next);
    expect(out.skip).toContain('built-in summary not requested');
    expect(next).not.toHaveBeenCalled();
    const marker = JSON.parse(h.files.get(`F:/handoffs/${SID}/prune_skipped.json`)!);
    expect(marker).toMatchObject({ tokens: 200000 });
    expect(marker.reason).toContain('below 100% minimum');
    expect(typeof marker.estimate).toBe('number');
    expect(h.logs.length).toBeGreaterThan(0);
    expect(h.logs.every(l => l.startsWith('[abcdef12] '))).toBe(true);
  });
  it('session.compact with targetVisibleTokens returns a replacement at or under the target and never calls next', async () => {
    const target = 6000;
    const h = harness({ targetVisibleTokens: target, preserveRecentMessages: 2, keepThreshold: 0.5 });
    const rows: Message[] = [m('user', 'task', { handle: 'u0' })];
    for (let i = 0; i < 10; i++) {
      rows.push(m('assistant', '', { handle: `c${i}`, toolUses: [{ tool_use_id: `u${i}`, tool: 'Read', input: { i } }] }));
      rows.push(m('user', '', { handle: `r${i}`, toolResults: [{ tool_use_id: `u${i}`, text: `row${i} `.repeat(2000) }] }));
    }
    rows.push(m('assistant', 'end', { handle: 'a' }), m('user', 'go', { handle: 'u1' }));
    // every answer keeps its item at the base threshold, so only the target loop can shrink the cut
    h.$.http.fetch = vi.fn(async (_u: string, init: any) => ({ status: 200, ok: true, text: JSON.stringify({ answers: Object.fromEntries(
      Object.keys(JSON.parse(init.body).questions).map(k => [k, { noul: k.startsWith('call') ? 0.99 : 0.5 + 0.045 * Number(/(\d+)$/.exec(k)?.[1] ?? 1) }])) }) }));
    expect(estimateSessionTokens(rows)).toBeGreaterThan(target);
    const next = vi.fn();
    const out = await h.handlers['session.compact'](h.$, { trigger: 'plugin', messages: rows }, next);
    expect(next).not.toHaveBeenCalled();
    expect(out.skip).toBeUndefined();
    expect(estimateSessionTokens(out.messages)).toBeLessThanOrEqual(target);
    expect(h.$.http.fetch).toHaveBeenCalledTimes(1);
    expect(h.logs.some(l => l.includes('target fit') && l.includes('reached'))).toBe(true);
  });
  it('compactAtTokens replaces the percent trigger; percent path when it is 0', async () => {
    const a = harness({ compactAtTokens: 150000 }, 120000); await a.handlers['turn.complete'](a.$, {}, async (e: any) => e);
    expect(a.$.session.compact).not.toHaveBeenCalled();
    const b = harness({ compactAtTokens: 150000 }, 160000); await b.handlers['turn.complete'](b.$, {}, async (e: any) => e);
    expect(b.$.session.compact).toHaveBeenCalledTimes(1);
    const c = harness({ compactAtTokens: 0, compactAtPercent: 50 }, 900000); c.$.session.usage = async () => ({ context: { tokens: 900000, percent: 90 } });
    await c.handlers['turn.complete'](c.$, {}, async (e: any) => e);
    expect(c.$.session.compact).toHaveBeenCalledTimes(1);
  });
  it('without DISABLE_AUTO_COMPACT=1 the percent trigger stays, but a ratio miss forces handoff without next', async () => {
    const a = harness({ compactAtTokens: 150000, handoffDir: 'F:/handoffs' }, 300000, false);
    await a.handlers['turn.complete'](a.$, {}, async (e: any) => e);
    expect(a.$.session.compact).not.toHaveBeenCalled();
    expect([...a.files.keys()].some(k => k.startsWith('F:/handoffs/'))).toBe(false);
    const b = harness({ minReductionRatio: 1, handoffDir: 'F:/handoffs', targetVisibleTokens: 6000 }, 200000, false);
    const next = vi.fn(async () => ({ summary: true }));
    const out = await b.handlers['session.compact'](b.$, { trigger: 'auto', messages: b.rows }, next);
    expect(next).not.toHaveBeenCalled();
    expect(out.skip).toContain('written handoff required');
    expect(b.files.has(`F:/handoffs/${SID}/prune_skipped.json`)).toBe(true);
    expect(JSON.parse(b.files.get(`F:/handoffs/${SID}/order.json`)!)).toMatchObject({ order: 'now', tokens: 200000 });
    expect(b.logs.some(l => l.includes('fallback to built-in summary'))).toBe(false);
    expect(b.logs.some(l => l.includes('target fit'))).toBe(false);
  });
  it('Jev unavailable: a hybrid session skips with a marker and leaves the cut to the handoff; another session keeps the recovery cut', async () => {
    // tool calls are needed, else no Jev question is asked and the transport is never touched
    const toolRows = (): Message[] => {
      const rows: Message[] = [m('user', 'task', { handle: 'u0' })];
      for (let i = 0; i < 3; i++) {
        rows.push(m('assistant', '', { handle: `c${i}`, toolUses: [{ tool_use_id: `u${i}`, tool: 'Read', input: { i } }] }));
        rows.push(m('user', '', { handle: `r${i}`, toolResults: [{ tool_use_id: `u${i}`, text: `row${i} `.repeat(500) }] }));
      }
      rows.push(m('assistant', 'end', { handle: 'a' }), m('user', 'go', { handle: 'u1' }));
      return rows;
    };
    const h = harness({ handoffDir: 'F:/handoffs' });
    (h.$.http.fetch as any).mockImplementation(async () => { throw new Error('ECONNREFUSED'); });
    const next = vi.fn();
    const out = await h.handlers['session.compact'](h.$, { trigger: 'plugin', messages: toolRows() }, next);
    expect(out.skip).toContain('Jev unavailable');
    expect(next).not.toHaveBeenCalled();
    const marker = JSON.parse(h.files.get(`F:/handoffs/${SID}/prune_skipped.json`)!);
    expect(marker.reason).toContain('Jev unavailable');
    expect(h.logs.some(l => l.includes('handoff takes over'))).toBe(true);
    const o = harness({}, 200000, false);
    (o.$.http.fetch as any).mockImplementation(async () => { throw new Error('ECONNREFUSED'); });
    const cut = await o.handlers['session.compact'](o.$, { trigger: 'auto', messages: toolRows() }, vi.fn());
    expect(cut.skip).toBeUndefined();
    expect(Array.isArray(cut.messages)).toBe(true);
    expect(o.logs.some(l => l.includes('transcript recovery'))).toBe(true);
  });
});

// ---- handoff state machine ---------------------------------------------------
const DIR = 'F:/handoffs';
const LATEST = `${DIR}/${SID}/latest.md`;
function machine(graceMs = 0) {
  const files = new Map<string, string>(); const mtimes = new Map<string, number>(); const store = new Map<string, unknown>();
  const submits: string[] = []; const runs: string[] = []; const logs: string[] = []; let now = 1000; let id = SID; let clearFails = false;
  const host: HandoffHost = {
    session: { id: async () => id },
    clock: { now: async () => now, sleep: async () => {} },
    fs: { exists: async p => files.has(p), read: async p => files.get(p)!, write: async (p, t) => { files.set(p, t); mtimes.set(p, now); },
      stat: async p => ({ kind: 'file', size: 1, mtimeMs: mtimes.get(p)! }) },
    store: { get: async k => store.get(k), set: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, delete: async k => { store.delete(k); } },
    prompt: { submit: async ({ text }) => { submits.push(text); } },
    command: { list: async () => [{ name: 'clear' }], run: async ({ command }) => { if (clearFails) throw new Error('no'); runs.push(command); id = 'new-session-id'; } },
  };
  host.process = fakeProcess(files);
  const pending: Promise<void>[] = [];
  const step = async (visible: number) => {
    const ctx: StepContext = { host, sessionId: SID, visible, repeatGraceMs: graceMs, log: async t => { logs.push(t); }, detach: w => { pending.push(w()); },
      config: { handoffAt: 250000, handoffForceAt: 300000, handoffDir: DIR, handoffSkillPath: 'docs/HANDOFF_SKILL.md' } };
    await handoffStep(ctx.host, ctx); await Promise.all(pending.splice(0));
  };
  const write = (body: string) => { now += 10; files.set(LATEST, body); mtimes.set(LATEST, now); };
  return { step, files, submits, runs, logs, store, write, dropProcess: () => { delete (host as Partial<HandoffHost>).process; }, tick: (n: number) => { now += n; }, failClear: (v: boolean) => { clearFails = v; } };
}
const good = `# Handoff for session ${SID}\nbody\nCOMPLETE\n`;

describe('handoff state machine', () => {
  it('0.5.41 the NOW order tells the session its header line with the real sid', async () => {
    const t = machine(); await t.step(310000);
    expect(t.submits.at(-1)).toContain(`with the first line: session: ${SID}, ending with the line COMPLETE`);
  });
  it('0.5.41 a refusal inside the repeat grace arms one re-check that runs with no further turn', async () => {
    vi.useFakeTimers();
    try {
      const t = machine(300_000); await t.step(310000);
      t.write(`# Handoff\nbody\nCOMPLETE\n`); // no header naming the session: refused
      await t.step(310000); await t.step(310000);
      expect(recheckArmed(SID)).toBe(true);
      expect(t.runs).toEqual([]);
      t.write(`session: ${SID}\nbody\nCOMPLETE\n`); // the session fixes the header, then goes idle
      t.tick(300_000);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(t.runs).toEqual(['clear']);
      expect(recheckArmed(SID)).toBe(false);
    } finally { clearRecheckTimers(); vi.useRealTimers(); }
  });

  it('soon once per 50k of growth, then force', async () => {
    const t = machine();
    await t.step(240000); expect(t.submits).toEqual([]);
    await t.step(250000); expect(t.submits).toHaveLength(1);
    expect(t.submits[0]).toContain(`HANDOFF SOON: unprunable context is 250000 tokens (limit 300000)`);
    expect(t.submits[0]).toContain(`write ${LATEST} ending with the line COMPLETE. Do not start new work.`);
    await t.step(280000); expect(t.submits).toHaveLength(1);
    await t.step(300000); expect(t.submits).toHaveLength(2);
    expect(t.submits[1]).toContain('HANDOFF NOW');
    expect(t.submits[1]).toContain('cleared and resumed by the plugin');
  });
  it('a complete file for this session clears, writes resumed.json first, then submits the resume', async () => {
    const t = machine();
    await t.step(310000); t.write(good);
    await t.step(310000);
    expect(t.runs).toEqual(['clear']);
    const resumed = JSON.parse(t.files.get(`${DIR}/${SID}/resumed.json`)!);
    expect(resumed).toMatchObject({ by: 'plugin', file: LATEST });
    expect(typeof resumed.mtime).toBe('number');
    expect(t.submits.at(-1)).toBe(`HANDOFF RESUME: read ${LATEST} and follow docs/HANDOFF_SKILL.md section Resume.`);
    expect(JSON.parse(t.files.get(`${DIR}/current_session.json`)!)).toMatchObject({ id: 'new-session-id', previous_id: SID });
    expect(t.files.get(`${DIR}/new-session-id/latest.md`)).toBe(good);
    expect(t.logs.join('\n')).toContain('session id CHANGED');
    expect(t.store.has(`handoff:${SID}`)).toBe(false);
  });
  it('wrong session, missing COMPLETE, or older file never clears; the order repeats at most 3 times', async () => {
    const t = machine();
    await t.step(310000);
    t.write(`# Handoff for session other-id\nCOMPLETE\n`); await t.step(310000);
    t.write(`# Handoff for session ${SID}\nbody\n`); await t.step(310000);
    await t.step(310000); await t.step(310000); await t.step(310000);
    expect(t.runs).toEqual([]);
    expect(t.submits.filter(s => s.startsWith('HANDOFF NOW'))).toHaveLength(4); // 1 + 3 repeats
    expect(t.logs.join('\n')).toContain('handoff not written');
    const before = t.submits.length; await t.step(310000); expect(t.submits.length).toBe(before);
  });
  it('a stale complete file older than the order does not count', async () => {
    const t = machine(); t.write(good); t.tick(100);
    await t.step(310000); await t.step(310000);
    expect(t.runs).toEqual([]);
    expect((await checkLatest({ fs: { exists: async () => true, stat: async () => ({ kind: 'file', size: 1, mtimeMs: 5 }), read: async () => good, write: async () => {} } }, LATEST, SID, 5)).ok).toBe(false);
  });
  it('a failed clear is retried on later turns without a resume submit', async () => {
    const t = machine(); await t.step(310000); t.write(good); t.failClear(true);
    await t.step(310000); expect(t.submits.some(s => s.startsWith('HANDOFF RESUME'))).toBe(false);
    t.failClear(false); await t.step(310000); expect(t.runs).toEqual(['clear']);
  });
});

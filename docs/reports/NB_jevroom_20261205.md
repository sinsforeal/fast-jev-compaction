# NB jevroom 2026-12-05

Stage: done: orderRoomTokens option + window.json key, NOW at force minus room, 0.5.38 bump, tests, vitest green (457). next: nothing. open: install and live load (meta, tools/jev_install.py).

## Findings
- `visible` in handoffStep is `$.session.usage().context.tokens` (hooks/fast-jev.ts turn.complete), or the post-cut estimate after a prune this turn. That figure is already the last response's whole input side (types/claude-code.d.ts SessionContextUsage), so no larger "full context" exists in ctx; the max-of-both step has one input and uses `visible`.
- SOON (handoffAt) unchanged. With handoffAt == handoffForceAt in a tree, NOW at F-R fires before SOON can; that is the wanted effect.
- Marker `limit` stays handoffForceAt; the log line and the order text name the order line.
- node_modules in the worktree: `npm ci` (trees/ symlink target was gone).

## Tried
- tsc via npx fails until npm ci; after it `npx tsc --noEmit -p tsconfig.hooks.json` clean.
- First full run: tests/hook.test.ts pinned the resolved config with toEqual; added orderRoomTokens: 20000 to its expected object.

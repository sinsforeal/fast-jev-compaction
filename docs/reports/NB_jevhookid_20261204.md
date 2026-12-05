# NB jevhookid 2026-12-04 (fast-jev-compaction 0.5.36)

Stage: done: HOOK_ID version read from plugin.json (dynamic JSON import, literal fallback + hook-id-fallback log), 0.5.36 bump, test; 453 tests green, typecheck clean. next: nothing. open: not proven under the real host; merge + jev_install owed.

- Hooks env has no Node/fs (types/claude-code.d.ts), so node:fs read is impossible; used `import('../.claude-plugin/plugin.json')` inside an async IIFE with try/catch (a failure cannot stop module load).
- `claude --version` blocked by agent_boundary hook, so no live host check.

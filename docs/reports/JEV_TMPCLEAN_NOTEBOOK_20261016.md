# Jev tmpclean notebook 2026-10-16

Agent: Sonnet 5.5, worktree tmp/wt_jev_tmpclean, branch fix/test-temp-cleanup-20261016.

## Findings 17:47

- The fork (all of src, hooks, tests, tools, every local branch) has no `jev-native-*` creator. git grep for jev-native, mkdtemp, tmpdir, tempfile, TemporaryDirectory finds nothing. `git log --all -S` for the same strings finds only 31677a2 (an old hook commit, mkdtemp/tmpdir text, no leftover dirs).
- The fork's vitest tests are pure mocks: `F:/temp/jev-floor`, `jev-window`, `jev-treewarm`, `jev-fixture` are fake USERPROFILE strings held in an in-memory file map. Nothing touches disk. No fix needed.
- tools/jev_044_gates.py only sets TEMP/TMP env to F:/temp and scratches under the repo's own tmp/044. Not a leak source.
- The real creators are in the META repo, not the fork:
  - tests/test_jev_native_smoke.py:27-31, fixture `workspace` makes `F:/temp/jev-native-source-tests-<uuid32>` and returns it, never removes it. That is the 2,478 dirs.
  - tools/jev_native_smoke.py:807, default output `F:/temp/jev-native-interactive-<stamp>-<hex>`; by design it keeps receipts (owned_output refuses reuse), so only an explicit cleanup step or --output in a scratch tree fits.
  - The `jev-native-hook-tests-*`, `jev-native-hooks-*`, `jev-native-notice-tests`, `jev-native-buil*`, `jev-native-review*` names have no source anywhere in the meta repo or fork (grep over py/ts/mjs/js/json/cmd/ps1). They were one-off Codex run dirs of 10-15.

## Stage

Outside my write scope (meta repo files). No code changed in the fork. Proposed fix handed to the orchestrator:
change the fixture to `yield base` then remove it, e.g.

    @pytest.fixture
    def workspace():
        base = Path('F:/temp') / ('jev-native-source-tests-' + uuid.uuid4().hex)
        base.mkdir(parents=True, exist_ok=False)
        try:
            yield base
        finally:
            if not os.environ.get('JEV_KEEP_TEMP'):
                safe_delete(base)   # tools/safe_delete.py, allowlist covers F:\temp

Or use pytest's `tmp_path_factory` with `--basetemp` under F:\temp.

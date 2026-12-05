import { beforeEach } from 'vitest';
import { setLogSettleMs } from '../hooks/disk-log.ts';
import { resetFirstSeen } from '../hooks/handoff.ts';

// 0.5.35: the plugin remembers when it first saw a session id (handoff.ts); cases that reuse an id start clean.
beforeEach(() => resetFirstSeen());

// 0.5.24: the disk log waits a few ms before its read-back in production. Tests drive detached work
// with setImmediate and would see that wait as lateness, so the suite runs with no wait.
// tests/forced-handoff.test.ts (concurrent writers) sets it back for its own cases.
setLogSettleMs(0);

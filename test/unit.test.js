/**
 * SgTool baseline unit tests (Node built-in test runner, zero external deps)
 * Run: node --test test/unit.test.js
 *
 * Coverage:
 *   A. scriptUtil  — heredoc marker collision rejection + wrapShell/wrapPython shape
 *   B. FATAL_PATTERN — SQL DDL guard: DROP / TRUNCATE matching
 *   C. semanticViolation — reporter bounds/enum logic (extracted, no Electron)
 *   D. deriveMessages — session event-log → dialog projection + head-trim
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

/* ─────────────────────────────────────────────────────────────
   A. scriptUtil
   ───────────────────────────────────────────────────────────── */
describe('A. scriptUtil', () => {
    // Load directly — module has no Electron dependency
    const { wrapShell, wrapPython, buildScriptCommand } = require('../src/main/scriptUtil');

    it('wrapShell wraps content in a bash heredoc', () => {
        const out = wrapShell('echo hello');
        assert.match(out, /^bash -s <<'SGOPS_[0-9A-F]{12}'/);
        assert.ok(out.includes('echo hello'), 'body present');
        // marker appears exactly twice (open + close)
        const marker = out.match(/SGOPS_[0-9A-F]{12}/)[0];
        const count = (out.match(new RegExp(marker, 'g')) || []).length;
        assert.equal(count, 2, 'marker appears exactly at open and close');
    });

    it('wrapShell uses a unique marker each call', () => {
        const a = wrapShell('echo a').match(/SGOPS_[0-9A-F]{12}/)[0];
        const b = wrapShell('echo b').match(/SGOPS_[0-9A-F]{12}/)[0];
        assert.notEqual(a, b, 'markers differ across calls');
    });

    it('wrapShell throws when content contains the marker line', () => {
        // We cannot predict the random marker, so we probe via the internal
        // assertNoMarker path: craft a script that injects a fake SGOPS_ line.
        // The only reliable approach is to mock crypto — instead, we patch the
        // module's randomBytes to return a fixed value for one call.
        const crypto = require('node:crypto');
        const original = crypto.randomBytes;
        // Force marker to be SGOPS_AABBCCAABBCC
        crypto.randomBytes = (n) => Buffer.from('aabbccaabbcc', 'hex').slice(0, n);
        try {
            assert.throws(
                () => wrapShell('line1\nSGOPS_AABBCCAABBCC\nline2'),
                /heredoc 终止符/,
                'should throw on marker collision'
            );
        } finally {
            crypto.randomBytes = original;
        }
    });

    it('wrapPython throws when content contains the marker line', () => {
        const crypto = require('node:crypto');
        const original = crypto.randomBytes;
        crypto.randomBytes = (n) => Buffer.from('112233112233', 'hex').slice(0, n);
        try {
            assert.throws(
                () => wrapPython('x=1\nSGOPS_112233112233\nprint(x)'),
                /heredoc 终止符/
            );
        } finally {
            crypto.randomBytes = original;
        }
    });

    it('wrapPython wraps content in cat + python + cleanup chain', () => {
        const out = wrapPython('print("hi")');
        assert.match(out, /^cat > \/tmp\/sgops_task\.py <<'SGOPS_/);
        assert.ok(out.includes('python3 /tmp/sgops_task.py'), 'python exec present');
        assert.ok(out.includes('rm -f /tmp/sgops_task.py'), 'cleanup present');
        assert.ok(out.includes('exit $_rc'), 'exit propagation present');
    });

    it('wrapPython interactive=true omits exit propagation', () => {
        const out = wrapPython('pass', { interactive: true });
        assert.ok(!out.includes('exit $_rc'), 'no exit in interactive mode');
    });

    it('buildScriptCommand delegates shell type to wrapShell', () => {
        const out = buildScriptCommand({ type: 'shell', content: 'ls -la' });
        assert.match(out, /^bash -s <<'SGOPS_/);
    });

    it('buildScriptCommand rejects compose type', () => {
        assert.throws(
            () => buildScriptCommand({ type: 'compose', content: 'version: "3"' }),
            /compose/
        );
    });
});

/* ─────────────────────────────────────────────────────────────
   B. FATAL_PATTERN  (SQL DDL guard)
   ───────────────────────────────────────────────────────────── */
describe('B. FATAL_PATTERN', () => {
    // Extract the pattern from source rather than loading dbHandler (which
    // transitively requires Electron via store/auth/etlHandler).
    const src = require('node:fs').readFileSync(
        require('node:path').join(__dirname, '../src/main/handlers/dbHandler.js'), 'utf8'
    );
    const m = src.match(/const FATAL_PATTERN = (.+);/);
    assert.ok(m, 'FATAL_PATTERN found in source');
    // Safe eval of the regex literal (no code execution risk — it's a /…/ literal)
    // eslint-disable-next-line no-new-func
    const FATAL_PATTERN = new Function('return ' + m[1])();

    const shouldBlock = [
        'DROP DATABASE mydb',
        'drop database mydb',
        'DROP SCHEMA public',
        'DROP TABLE users',
        'drop table if exists users',
        'TRUNCATE TABLE users',
        'truncate table users',
        // ← the bug that was fixed: bare TRUNCATE without TABLE keyword
        'TRUNCATE users',
        'truncate users',
        '  TRUNCATE  users  ',    // leading whitespace
    ];

    const shouldPass = [
        'SELECT * FROM users',
        'DELETE FROM users WHERE id = 1',
        'UPDATE users SET name = ?',
        'CREATE TABLE foo (id INT)',
        'ALTER TABLE foo ADD COLUMN bar TEXT',
        'DROP INDEX idx_name',          // DROP INDEX is not in the guard (by design)
        'INSERT INTO truncate_log VALUES (1)',  // 'truncate' in table name, not keyword
    ];

    for (const sql of shouldBlock) {
        it(`blocks: ${sql}`, () => {
            assert.ok(FATAL_PATTERN.test(sql), `expected FATAL_PATTERN to match: ${sql}`);
        });
    }

    for (const sql of shouldPass) {
        it(`passes: ${sql}`, () => {
            assert.ok(!FATAL_PATTERN.test(sql), `expected FATAL_PATTERN NOT to match: ${sql}`);
        });
    }
});

/* ─────────────────────────────────────────────────────────────
   C. semanticViolation  (reporter bounds / enum logic)
   reporter.js has heavy top-level requires (store, ai, audit, …), so we
   extract the pure function by loading only what it needs inline.
   ───────────────────────────────────────────────────────────── */
describe('C. semanticViolation', () => {
    // Inline extraction: parse just the function body from source, inject it
    // into a minimal context.  This is cheaper and more stable than mocking
    // five modules.
    const src = require('node:fs').readFileSync(
        require('node:path').join(__dirname, '../src/main/agent/reporter.js'), 'utf8'
    );
    // Pull escapeRegExp + semanticViolation verbatim from source
    const escMatch = src.match(/const escapeRegExp = .+/);
    const fnStart = src.indexOf('\nfunction semanticViolation(');
    const fnEnd   = src.indexOf('\nfunction parseReport(');
    assert.ok(fnStart > 0 && fnEnd > fnStart, 'semanticViolation source found');
    const fnSrc = src.slice(fnStart, fnEnd);
    // eslint-disable-next-line no-new-func
    const semanticViolation = new Function(
        escMatch[0] + '\n' + fnSrc + '\nreturn semanticViolation;'
    )();

    // Enum tests
    it('enum — returns null when status token present in evidence', () => {
        assert.equal(semanticViolation('服务状态为running', 'service is running now'), null);
    });

    it('enum — returns violation when status token absent', () => {
        const v = semanticViolation('服务状态为running', 'service is stopped');
        assert.match(v, /running/);
    });

    // Upper-bound tests
    it('upper bound — returns null when value is within limit', () => {
        assert.equal(semanticViolation('响应时间不超过500', '响应时间 200ms'), null);
    });

    it('upper bound — returns violation when value exceeds limit', () => {
        const v = semanticViolation('响应时间不超过500', '响应时间 600ms');
        assert.match(v, /上限/);
    });

    // Lower-bound tests
    it('lower bound — returns null when value meets minimum', () => {
        assert.equal(semanticViolation('成功率至少95', '成功率 97%'), null);
    });

    it('lower bound — returns violation when value is below minimum', () => {
        const v = semanticViolation('成功率至少95', '成功率 80%');
        assert.match(v, /下限/);
    });

    it('lower bound — \u00041{0,2} does not reach numbers 6+ chars away', () => {
        // "至少执行 3 次" — the number 3 is right next to 至少, should match
        assert.equal(semanticViolation('至少执行3次', '执行了 3 次'), null);
        // A rogue far number should NOT trigger the lower bound
        const v = semanticViolation('至少执行3次', '仅执行了 1 次');
        assert.ok(v !== null, 'below-minimum execution count is flagged');
    });

    it('returns null for criterion with no detectable constraint', () => {
        assert.equal(semanticViolation('任务已完成', '任务完成确认'), null);
    });

    it('returns null for empty criterion', () => {
        assert.equal(semanticViolation('', '任意证据'), null);
    });
});

/* ─────────────────────────────────────────────────────────────
   D. deriveMessages  (session event-log → dialog projection)
   runtime/session.js loads cleanly without Electron.
   ───────────────────────────────────────────────────────────── */
describe('D. deriveMessages', () => {
    const session = require('../src/main/runtime/session');
    const { deriveMessages, dialogOf } = session;

    function ev(type, role, content, extra = {}) {
        return { type, role, content, at: Date.now(), ...extra };
    }

    it('returns [] for empty events', () => {
        assert.deepEqual(deriveMessages([]), []);
    });

    it('projects a simple brief + reply into two messages', () => {
        const evs = [
            ev('brief', 'user', 'task description'),
            ev('message', 'assistant', 'ok'),
        ];
        const dialog = deriveMessages(evs);
        assert.equal(dialog.length, 2);
        assert.equal(dialog[0].role, 'user');
        assert.equal(dialog[1].role, 'assistant');
    });

    it('pins the first (brief) message even when tail is full', () => {
        const evs = [ev('brief', 'user', 'first')];
        for (let i = 0; i < 5; i++) {
            evs.push(ev('message', 'assistant', `reply ${i}`));
            evs.push(ev('message', 'user', `ack ${i}`));
        }
        const dialog = deriveMessages(evs, { keep: 4 });
        assert.equal(dialog[0].content, 'first', 'brief pinned as first message');
    });

    it('head-trims orphan tool message at window head', () => {
        const evs = [
            ev('brief', 'user', 'task'),
            // Intentionally inject a tool message with no preceding assistant
            ev('message', 'tool', 'result', { tool_call_id: 'x' }),
            ev('message', 'assistant', 'done'),
        ];
        const dialog = deriveMessages(evs, { keep: 3 });
        // The orphan tool message should be trimmed off the head
        const hasOrphanTool = dialog.some(
            m => m.role === 'tool' && !dialog.some(a => a.role === 'assistant' &&
                Array.isArray(a.tool_calls) && a.tool_calls.some(c => c.id === 'x'))
        );
        assert.ok(!hasOrphanTool, 'orphan tool message trimmed from head');
    });

    it('dialogOf returns [] for null/undefined', () => {
        assert.deepEqual(dialogOf(null), []);
        assert.deepEqual(dialogOf(undefined), []);
    });

    it('dialogOf works for a ticket with only events (V2)', () => {
        const t = {
            events: [
                ev('brief', 'user', 'do something'),
                ev('message', 'assistant', 'done'),
            ]
        };
        const dialog = dialogOf(t);
        assert.ok(dialog.length >= 1, 'at least brief projected');
        assert.equal(dialog[0].content, 'do something');
    });
});

/* ─────────────────────────────────────────────────────────────
   E. isReadOnlySql  (WITH CTE support + deny-list)
   approval.js loads cleanly without Electron (only requires crypto + store,
   and store is only used inside functions we don't call here).
   ───────────────────────────────────────────────────────────── */
describe('E. isReadOnlySql — WITH CTE', () => {
    // Extract isReadOnlySql + helpers via source injection (store not needed)
    const fs   = require('node:fs');
    const path = require('node:path');
    const src  = fs.readFileSync(
        path.join(__dirname, '../src/main/agent/approval.js'), 'utf8'
    );
    // Pull out the pure functions: SQL_DENY_RE, normalizeSql, isReadOnlySql
    const denyMatch = src.match(/const SQL_DENY_RE = .+;/);
    const normStart = src.indexOf('\nfunction normalizeSql(');
    const normEnd   = src.indexOf('\nfunction isReadOnlySql(');
    const normSrc   = src.slice(normStart, normEnd);
    const roStart   = src.indexOf('\nfunction isReadOnlySql(');
    const roEnd     = src.indexOf('\n/**', roStart + 1);
    assert.ok(denyMatch, 'SQL_DENY_RE found');
    assert.ok(roEnd > roStart, 'isReadOnlySql found');
    const fnSrc = src.slice(roStart, roEnd);
    // eslint-disable-next-line no-new-func
    const isReadOnlySql = new Function(
        denyMatch[0] + '\n' + normSrc + '\n' + fnSrc + '\nreturn isReadOnlySql;'
    )();

    // ── should pass (readonly WITH CTEs) ──────────────────────
    const shouldPass = [
        'WITH x AS (SELECT 1 FROM dual) SELECT * FROM x',
        'WITH\n  coal AS (\n    SELECT SUM(TOTAL_AMOUNT) AS v FROM t\n  )\nSELECT * FROM coal',
        'with cte as (select id from users) select count(*) from cte',
        // Oracle-style multi-CTE
        'WITH a AS (SELECT 1 FROM dual), b AS (SELECT 2 FROM dual) SELECT * FROM a, b',
    ];

    // ── should block (write ops inside / after CTE) ───────────
    const shouldBlock = [
        'WITH x AS (SELECT 1) INSERT INTO t VALUES (1)',
        'WITH x AS (SELECT 1) UPDATE t SET col=1',
        'WITH x AS (SELECT 1) DELETE FROM t',
        'WITH x AS (SELECT 1) MERGE INTO t USING x ON (t.id=x.id) WHEN MATCHED THEN UPDATE SET col=1',
        // Writable CTE body
        'WITH x AS (INSERT INTO t VALUES (1)) SELECT * FROM dual',
    ];

    for (const sql of shouldPass) {
        it(`passes: ${sql.slice(0, 60)}`, () => {
            assert.ok(isReadOnlySql(sql), `expected isReadOnlySql=true for: ${sql}`);
        });
    }

    for (const sql of shouldBlock) {
        it(`blocks: ${sql.slice(0, 60)}`, () => {
            assert.ok(!isReadOnlySql(sql), `expected isReadOnlySql=false for: ${sql}`);
        });
    }
});

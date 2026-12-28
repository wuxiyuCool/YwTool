/**
 * 审批唯一实现（P1）
 * ------------------------------------------------------------------
 * 面板（aiHandler.requestApproval）与工作台（dispatcher approve 闭包）两条路径的审批
 * **决策、四值结果、payload 组装、审计、失效** 全部收敛到本文件，两条路径只剩「适配器」：
 *   适配器职责 = 把 payload 送到人面前，并把人的答复（或超时/销毁/中止）回传。
 *
 * 决策链（固定顺序，先命中先返回）：
 *   ① needsApproval=false            → allow
 *   ② execMode=observe              → dry-run（保留演练语义 + 黑名单校验，由工具层执行）
 *   ③ execMode=auto                 → allow
 *   ④ 只读（命令/SQL 白名单）        → allow + 审计「读了什么」
 *   ⑤ 中危且本单同 hash 在 approvedCalls → allow
 *   ⑥ 本单同 hash 已有 open 条目     → 复用不新建（由 dispatcher 适配器实现）
 *   ⑦ ask                            → allowed-once
 *   ⑧ 无 approver / 通道异常 / 窗口销毁 / 超时 → unavailable（fail-closed）
 *
 * 四值：allowed-once / rejected / cancelled / unavailable；文案按值区分。
 * hash：sha256(name + '\0' + canonicalJson(args))，canonicalJson 键排序（嵌套同样排序）。
 *
 * 循环依赖约束：本文件**不得**顶层 require ./shared / ../ai / ./dispatcher / ./attention
 * （ai.js 顶层依赖 agentTools.NODE_TOOL_POLICY，shared.js 顶层 require ai）。
 * 因此：配置直接读 store，广播惰性 require ../scheduler，等人结算走注册回调（settler）。
 */
const crypto = require('crypto');
const store = require('../store');
const audit = require('../auditLogger');

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

/* ------------------------------------------------------------------
 * flag：approvalV2 默认开；SGOPS_APPROVAL_V2=0（或配置 approvalV2=false）回退旧路径
 * ------------------------------------------------------------------ */
function isEnabled() {
    const env = process.env.SGOPS_APPROVAL_V2;
    if (env === '0' || env === 'false' || env === 'off') return false;
    try {
        const raw = store.get('aiAgent');
        if (raw && raw.approvalV2 === false) return false;
    } catch { /* store 不可用时按默认开 */ }
    return true;
}

/* ------------------------------------------------------------------
 * canonical hash
 * ------------------------------------------------------------------ */
function canonicalJson(v) {
    if (v === undefined) return 'null';
    if (v === null) return 'null';
    if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
    if (typeof v === 'object') {
        const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
        return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
    }
    return JSON.stringify(v);
}

function hash(name, args) {
    return sha256(String(name) + '\u0000' + canonicalJson(args || {}));
}

/* ------------------------------------------------------------------
 * 四值文案（按值区分；unavailable 必须写「平台审批通道不可用 / 不要换命令重试 / 直接报 blocked」）
 * ------------------------------------------------------------------ */
const TEXT = {
    'allowed-once': '已获批准，本次执行放行',
    rejected: '用户拒绝了本次执行（可在对话中说明原因或换一种方式）',
    cancelled: '本次执行已随工单中止/取消而作废，命令未下发（approval=cancelled）；请按取消收尾，不要重复发起同一动作',
    unavailable: '平台审批通道不可用，本次执行未下发；不要换命令重试，直接报 blocked'
};
const OUTCOMES = ['allowed-once', 'rejected', 'cancelled', 'unavailable'];

/* ------------------------------------------------------------------
 * 执行模式读源
 *   - ctx.agent.__liveExecMode === true（dispatcher / 面板路径）：每次调用重读 store 最新值
 *   - 否则（直连调用 / 单测）：沿用 ctx.agent 快照（D18 冻结语义）
 * ------------------------------------------------------------------ */
function liveAgentConfig() {
    let raw = null;
    try { raw = store.get('aiAgent'); } catch { raw = null; }
    if (!raw || typeof raw !== 'object') return { execMode: 'approve' };
    const mode = ['approve', 'observe', 'auto'].includes(raw.execMode)
        ? raw.execMode
        : (raw.execApproval === false ? 'auto' : 'approve');
    return { ...raw, execMode: mode };
}

function execModeOf(ctx = {}) {
    const a = ctx.agent || {};
    if (a.__liveExecMode === true) return liveAgentConfig().execMode;
    return ['approve', 'observe', 'auto'].includes(a.execMode)
        ? a.execMode
        : (a.execApproval === false ? 'auto' : 'approve');
}

const ticketIdOf = ctx => String((ctx && ctx.ticketId) || (ctx && ctx.agent && ctx.agent.ticketId) || '');
const roundOf = ctx => {
    const n = Number((ctx && ctx.round) || (ctx && ctx.agent && ctx.agent.round) || 1);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
};

/* ------------------------------------------------------------------
 * 只读命令白名单（严格分词 + 全串字符集，默认拒绝）
 *   禁止复用 security.validate 的正则白名单（`^systemctl status .+` 可被
 *   `systemctl status x; rm -rf /` 绕过），这里先做字符级拒绝再逐 token 校验。
 * ------------------------------------------------------------------ */
const SAFE_CHARS = /^[A-Za-z0-9 _\-./:@,]+$/;      // 任何元字符/重定向/子 shell/变量展开/多行一律拒绝
const DATE_CHARS = /^[A-Za-z0-9 _\-./:@,+%]+$/;    // date 额外允许 + 与 %（格式串；二者在 sh 中均非元字符）
const TOKEN_OK = /^[A-Za-z0-9_.@:,\/-]+$/;
const FORMAT_OK = /^\+[A-Za-z0-9%_.:,\/-]+$/;      // date 的 +格式串
const FLAG_OK = /^--?[A-Za-z][A-Za-z0-9-]*$/;
// 附加保险（允许列表之外的兜底黑名单）——不单独依赖，见下方参数级允许列表
const DENY_FLAGS = new Set([
    '-exec', '--exec', '-execdir', '--execdir', '-delete', '-ok', '-okdir',
    '-i', '--in-place', '-o', '--output', '-f', '--follow'
]);

/** 敏感路径：命中即非只读（凭据 / 私钥 / 进程环境变量不得进模型上下文） */
const SENSITIVE_PATH_RES = [
    /^\/etc\/shadow$/,
    /^\/etc\/gshadow$/,
    /(^|\/)\.ssh\//,
    /^\/proc\/[^/]+\/environ$/
];
const isSensitivePath = tk => SENSITIVE_PATH_RES.some(re => re.test(tk));

/**
 * 二进制白名单：只有列在这里的才可能判只读；未列一律高危。
 * 2026-12-10 安全加固：由「二进制白名单 + DENY_FLAGS 黑名单补丁」改为**参数级允许列表**——
 * 黑名单补丁挡不住「合法 token 的写/副作用」（date -s / hostname <name> / ss -K /
 * journalctl --vacuum-files / tail -F / cat /etc/shadow / ps e / systemctl show|cat）。
 * 规则字段：
 *   sub            子命令允许列表（systemctl）
 *   allowFlags     flag 允许列表；存在即启用——不在列表内的 flag 一律非只读（优先于 DENY_FLAGS）
 *   formatOnly     位置参数只允许 +格式串（date）
 *   noPositional   禁止任何位置参数（hostname / journalctl）
 *   valueFlags     消费下一个 token 作为选项值（journalctl：-u nginx）
 *   denyFlags      本二进制额外禁用的 flag
 *   denyFlagPrefix 本二进制额外禁用的 flag 前缀（--vacuum*）
 *   sensitive      位置参数 / 选项值命中敏感路径即非只读（cat/head/tail/ps）
 *   denyEnvModifier ps 的 BSD 修饰符含 e（带出环境变量）即非只读
 */
const READONLY_BINARIES = {
    df: {}, ls: {}, free: {}, uptime: {}, uname: {}, whoami: {}, id: {},
    stat: {}, wc: {},
    // date：无参 / -u / --utc / +格式串；-s、--set 与任何非 + 位置参数一律非只读
    date: { allowFlags: ['-u', '--utc'], formatOnly: true },
    // hostname：仅查询型 flag；任何位置参数（改主机名）一律非只读
    hostname: { allowFlags: ['-f', '-i', '-I', '--fqdn', '--all-ip-addresses'], noPositional: true },
    cat: { sensitive: true },
    head: { sensitive: true },
    tail: { sensitive: true, denyFlags: ['-F', '--retry'] },
    ps: { sensitive: true, denyEnvModifier: true },
    // systemctl：移除 show / cat（会带出 Environment= 凭据）
    systemctl: { sub: ['status', 'list-units', 'list-unit-files', 'is-active', 'is-enabled'] },
    // journalctl：--vacuum* / --rotate / --flush / --relinquish-var / --setup-keys 写盘；位置参数是任意文件路径
    journalctl: {
        valueFlags: ['-u', '--unit', '-n', '--lines', '-p', '--priority', '-S', '--since', '-U', '--until',
            '-g', '--grep', '-t', '--identifier', '-b', '--boot', '-F', '--field', '--user'],
        denyFlags: ['--rotate', '--flush', '--relinquish-var', '--setup-keys',
            '-D', '--directory', '--root', '--image', '-M', '--machine', '--file'],
        denyFlagPrefix: ['--vacuum'],
        noPositional: true
    }
    // ss / netstat 已移出：参数面大且带 kill 语义（ss -K dst <ip>）
};

function isReadOnlyCommand(command) {
    const raw = String(command || '');
    if (!raw.trim()) return false;
    const tokens = raw.trim().split(/\s+/);
    const head = tokens[0];
    if (!head || head.startsWith('-') || head.includes('/')) return false;   // 只接受裸命令名，不接受路径
    const rule = READONLY_BINARIES[head];
    if (!rule) return false;
    if (!(rule.formatOnly ? DATE_CHARS : SAFE_CHARS).test(raw)) return false;
    const rest = tokens.slice(1);
    if (rule.sub && (!rest.length || !rule.sub.includes(rest[0]))) return false;
    for (let i = 0; i < rest.length; i++) {
        const tk = rest[i];
        if (tk.startsWith('-')) {
            if (!FLAG_OK.test(tk)) return false;
            if (rule.allowFlags) {
                // 参数级允许列表：不在列表内的 flag 一律非只读（优先于 DENY_FLAGS）
                if (!rule.allowFlags.includes(tk)) return false;
            } else {
                if (DENY_FLAGS.has(tk)) return false;
                if (rule.denyFlags && rule.denyFlags.includes(tk)) return false;
                if (rule.denyFlagPrefix && rule.denyFlagPrefix.some(p => tk.startsWith(p))) return false;
            }
            if (rule.valueFlags && rule.valueFlags.includes(tk)) {
                const nxt = rest[i + 1];
                if (nxt !== undefined && !nxt.startsWith('-')) {
                    if (!TOKEN_OK.test(nxt)) return false;
                    if (rule.sensitive && isSensitivePath(nxt)) return false;
                    i++;   // 消费为选项值，不算位置参数
                }
            }
            continue;
        }
        // 位置参数
        if (rule.noPositional) return false;
        if (rule.formatOnly) {
            if (!FORMAT_OK.test(tk)) return false;   // date：只接受 +格式串，其余位置参数一律非只读
            continue;
        }
        if (rule.denyEnvModifier && /e/.test(tk)) return false;   // ps e / ps auxe 带出环境变量
        if (!TOKEN_OK.test(tk)) return false;
        if (rule.sensitive && isSensitivePath(tk)) return false;
    }
    return true;
}

/* ------------------------------------------------------------------
 * 只读 SQL 判定（归一化后：前缀只读 + 多语句 + 关键字黑名单）
 *   2026-12-10 安全加固：判定前先剥离块注释与行注释（替换为单空格）、空白折叠为单空格，
 *   再用扩充后的关键字黑名单匹配；关键字同时对**原文**再查一遍，防止字符串字面量里的
 *   `--` 把后续 INTO OUTFILE 之类当成注释剥掉。EXPLAIN 只要归一化后含 analyze
 *   （含 PG 括号语法 EXPLAIN (ANALYZE, BUFFERS)）即非只读。
 * ------------------------------------------------------------------ */
const SQL_DENY_RE = /\b(into|outfile|dumpfile|load_file|pg_read_file|lo_import|lo_export|pg_sleep|copy|benchmark|sleep|extractvalue|updatexml|load\s+data|lock\s+tables|set\s+global|grant|revoke|insert|update|delete|drop|alter|truncate|create|replace|call|merge)\b/i;

/** SQL 归一化：剥块注释 / 行注释、空白折叠、去尾分号（判定与执行层复核共用） */
function normalizeSql(sql) {
    return String(sql || '')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')   // 块注释
        .replace(/--[^\n\r]*/g, ' ')         // 行注释（到行尾）
        .replace(/\s+/g, ' ')                // 空白折叠
        .trim()
        .replace(/;+\s*$/, '');              // 去掉结尾分号
}

function isReadOnlySql(sql) {
    const raw = String(sql || '');
    if (!raw.trim()) return false;
    const norm = normalizeSql(raw);
    if (!norm) return false;
    if (/;\s*\S/.test(norm) || /;\s*\S/.test(raw)) return false;                                            // 多语句
    if (!/^(select|show|desc|describe|explain|with)\b/i.test(norm)) return false;                           // 前缀必须只读（with = CTE，主体写操作由 SQL_DENY_RE 兜底）
    if (/^explain\b/i.test(norm) && (/\banalyze\b/i.test(norm) || /\banalyze\b/i.test(raw))) return false;   // EXPLAIN ANALYZE（含括号语法）实际执行
    if (/\bfor\s+update\b/i.test(norm) || /\bfor\s+update\b/i.test(raw)) return false;                      // 行锁
    if (SQL_DENY_RE.test(norm) || SQL_DENY_RE.test(raw)) return false;                                      // 写操作 / 文件导出 / 读 DB 服务器文件 / 延时
    return true;
}

/**
 * 执行层同源复核（纵深防御）：硬危 SQL 族无条件拦截。
 * 审批层一旦被绕过（免审开关误配 / flag 回退 / 有人直接调 tool.run），这里仍不得下发。
 * 返回 null = 未命中；否则返回中文原因。
 */
function sqlHardRisk(sql) {
    const raw = String(sql || '');
    if (!raw.trim()) return null;
    const norm = normalizeSql(raw);
    const hit = re => re.test(norm) || re.test(raw);   // 归一化后与原文各查一遍，防「注释剥除」误判
    if (/;\s*\S/.test(norm) || /;\s*\S/.test(raw)) return '多语句';
    if (hit(/\binto\s+(outfile|dumpfile)\b/i)) return '文件导出（INTO OUTFILE / DUMPFILE）';
    if (hit(/\b(load_file|pg_read_file|lo_import|lo_export)\b/i)) return '读写数据库服务器文件';
    if (hit(/\bload\s+data\b/i)) return 'LOAD DATA 导入';
    if (hit(/\bcopy\b/i)) return 'COPY 导入导出';
    if (hit(/\bfor\s+update\b/i)) return '行锁（FOR UPDATE）';
    if (/^explain\b/i.test(norm) && hit(/\banalyze\b/i)) return 'EXPLAIN ANALYZE 实际执行';
    if (hit(/\b(pg_sleep|benchmark|sleep)\b/i)) return '延时 / 压测函数';
    return null;
}

/* ------------------------------------------------------------------
 * 三级风险分级
 * ------------------------------------------------------------------ */
function classify(tool, name, args = {}) {
    if (name === 'execute_sql') {
        return isReadOnlySql(args.sql)
            ? { level: '只读', reason: '只读 SQL（SELECT/SHOW/DESC/EXPLAIN，无写操作/行锁/文件导出）' }
            : { level: '高危', reason: 'SQL 含写操作 / 行锁 / 文件导出 / 多语句' };
    }
    if (name === 'run_local_command') {
        // win32 走 cmd.exe、其余走 /bin/sh：语法差异大，保守不判只读（默认拒绝）
        return { level: '高危', reason: '本机命令语法随平台而异（cmd.exe / sh），保守按高危审批' };
    }
    if (name === 'terminal_run') {
        return { level: '高危', reason: '与用户共享同一 shell、有效主机不可靠探测，保守按高危审批' };
    }
    if (typeof args.command === 'string') {
        return isReadOnlyCommand(args.command)
            ? { level: '只读', reason: '只读命令白名单命中（二进制 + 参数级校验，默认拒绝）' }
            : { level: '高危', reason: '命令不在只读白名单（默认拒绝）' };
    }
    const base = tool && tool.risk ? tool.risk : '低危';
    if (base === '中危') return { level: '中危', reason: `工具基线风险：${base}` };
    if (base === '高危') return { level: '高危', reason: `工具基线风险：${base}` };
    return { level: base === '只读' ? '只读' : '低危', reason: `工具基线风险：${base}` };
}

/* ------------------------------------------------------------------
 * payload 组装
 * ------------------------------------------------------------------ */
let reqSeq = 0;

function commandText(name, args = {}) {
    if (typeof args.command === 'string' && args.command) return args.command;
    if (typeof args.sql === 'string' && args.sql) return args.sql;
    if (name === 'save_script') return `保存脚本「${args.name || ''}」（${args.type || 'shell'}）`;
    return JSON.stringify(args || {}).slice(0, 200);
}

function resolveTarget(tool, args = {}) {
    const kind = (tool && tool.scopeKind) || '';
    if (kind === 'host') {
        const ids = Array.isArray(args.hostIds) ? args.hostIds.map(String) : (args.hostId ? [String(args.hostId)] : []);
        const hosts = ids.map(id => store.find('hosts', id)).filter(Boolean);
        if (hosts.length) {
            return {
                kind: 'host',
                name: hosts.map(h => h.name || h.id).join(','),
                ip: hosts.map(h => h.ip || '').filter(Boolean).join(',')
            };
        }
        return { kind: 'host', name: ids.join(',') || '未指定主机', ip: '' };
    }
    if (kind === 'db') {
        const id = String(args.sourceId || '');
        const src = store.find('dbSources', id);
        return { kind: 'db', name: (src && src.name) || id || '未指定数据源', ip: (src && src.host) || '' };
    }
    if (kind === 'terminal') {
        const id = String(args.sessionId || '');
        return { kind: 'terminal', name: id || '未指定会话', ip: '' };
    }
    if (tool && tool.name === 'run_local_command') return { kind: 'local', name: '本机', ip: '127.0.0.1' };
    return { kind: kind || 'none', name: (tool && tool.label) || (tool && tool.name) || '', ip: '' };
}

function similarOf(ticketId, h) {
    if (!ticketId) return { count: 0, lastAt: '', lastOutcome: '' };
    let rows = [];
    try {
        rows = store.list('aiAttention').filter(a => a.ticketId === ticketId && a.kind === 'approval' && a.hash === h);
    } catch { rows = []; }
    const last = rows[0];   // store 数组新→旧
    return {
        count: rows.length,
        lastAt: last ? (last.createdAt || '') : '',
        lastOutcome: last ? (last.answer || (last.status === 'open' ? 'open' : (last.status || ''))) : ''
    };
}

function buildPayload({ tool, name, args = {}, ctx = {}, risk, hash: h }) {
    const ticketId = ticketIdOf(ctx);
    return {
        requestId: 'ap_' + Date.now().toString(36) + '_' + (++reqSeq),
        ticketId,
        tool: name,
        name,                       // 兼容旧适配器（scope/ctx 测试按 name 断言）
        label: (tool && tool.label) || name,
        args,
        command: commandText(name, args),
        target: resolveTarget(tool, args),
        risk: { level: risk.level, reason: risk.reason },
        similar: similarOf(ticketId, h),
        round: roundOf(ctx),
        hash: h
    };
}

/* ------------------------------------------------------------------
 * 审计（ask / decided / expired / 只读放行），extras 由 auditLogger 保留
 * ------------------------------------------------------------------ */
function writeAudit({ event, outcome, durationMs = 0, payload = {}, user = '-', detail = '', type, result }) {
    const p = payload || {};
    const blocked = outcome !== 'allowed-once' && outcome !== 'pending' && outcome !== 'allowed-readonly';
    audit.write({
        type: type || (blocked ? '拦截' : '操作'),
        user: user || '-',
        source: 'AI Agent 审批',
        result: result || (blocked ? 'blocked' : 'success'),
        detail: detail || `AI Agent 审批 ${event}：${p.tool || ''}｜${p.command || ''}｜目标 ${(p.target && p.target.name) || ''}｜${outcome}`,
        event,
        outcome,
        durationMs: Number(durationMs) || 0,
        ticketId: p.ticketId || '',
        tool: p.tool || '',
        target: p.target || null,
        hash: p.hash || '',
        command: p.command || '',
        risk: p.risk || null,
        requestId: p.requestId || '',
        round: p.round || 0
    });
}

/* ------------------------------------------------------------------
 * 中危 approvedCalls（本单同 hash 一次后放行；高危永不写入/永不命中）
 * ------------------------------------------------------------------ */
function approvedHit(ticketId, h) {
    if (!ticketId) return false;
    const t = store.find('aiTickets', ticketId);
    return !!(t && Array.isArray(t.approvedCalls) && t.approvedCalls.includes(h));
}

function rememberApproved(ticketId, h) {
    if (!ticketId) return false;
    const t = store.find('aiTickets', ticketId);
    if (!t) return false;
    t.approvedCalls = t.approvedCalls || [];
    if (!t.approvedCalls.includes(h)) t.approvedCalls.push(h);
    if (t.approvedCalls.length > 100) t.approvedCalls = t.approvedCalls.slice(-100);
    store.persist();
    store.flush();   // 审批状态变更属关键路径：崩溃后免审缓存不得与批准记录不一致
    return true;
}

/* ------------------------------------------------------------------
 * 高危免审开关（默认关；开启后按**完整命令字符串精确匹配**白名单，注入串永不豁免）
 * ------------------------------------------------------------------ */
function exemptCfg(ctx = {}) {
    const a = ctx.agent || {};
    const isLive = a.__liveExecMode === true;
    const live = isLive ? liveAgentConfig() : {};
    // live 会话（面板 / 派工）以 store 为准：管理员中途关闭开关必须立即生效，不得沿用回合初快照
    const on = isLive ? !!live.highRiskExempt
        : (a.highRiskExempt !== undefined ? !!a.highRiskExempt : !!live.highRiskExempt);
    const list = isLive
        ? (Array.isArray(live.highRiskExemptCommands) ? live.highRiskExemptCommands : [])
        : (Array.isArray(a.highRiskExemptCommands) ? a.highRiskExemptCommands
            : (Array.isArray(live.highRiskExemptCommands) ? live.highRiskExemptCommands : []));
    return { on, list: list.map(String) };
}

function exemptHit(ctx, command) {
    const { on, list } = exemptCfg(ctx);
    if (!on) return false;
    return list.some(x => x === command);
}

/* ------------------------------------------------------------------
 * 决策链（不含等人 I/O）
 * ------------------------------------------------------------------ */
function decide({ tool, name, args = {}, ctx = {} }) {
    if (!tool || !tool.needsApproval) return { action: 'allow', reason: 'needsApproval=false' };
    const execMode = execModeOf(ctx);
    if (execMode === 'observe') return { action: 'dry-run', execMode, reason: 'observe' };
    if (execMode === 'auto') return { action: 'allow', execMode, reason: 'auto' };

    const risk = classify(tool, name, args);
    const h = hash(name, args);
    const payload = buildPayload({ tool, name, args, ctx, risk, hash: h });

    if (risk.level === '只读') {
        writeAudit({
            event: 'readonly', outcome: 'allowed-readonly', payload, user: ctx.user,
            detail: `AI Agent 只读放行（免审）：${payload.tool}｜命令 ${payload.command}｜目标 ${payload.target.name}｜原因 ${risk.reason}`
        });
        return { action: 'allow', execMode, risk, hash: h, reason: 'readonly', payload };
    }
    if (risk.level === '高危' && exemptHit(ctx, payload.command)) {
        writeAudit({
            event: 'exempt', outcome: 'allowed-exempt', payload, user: ctx.user,
            detail: `AI Agent 高危免审白名单放行：${payload.tool}｜命令 ${payload.command}｜目标 ${payload.target.name}`
        });
        return { action: 'allow', execMode, risk, hash: h, reason: 'high-risk-exempt', payload };
    }
    if (risk.level === '中危' && approvedHit(payload.ticketId, h)) {
        return { action: 'allow', execMode, risk, hash: h, reason: 'approved-once', payload };
    }
    return { action: 'ask', execMode, risk, hash: h, payload };
}

/* ------------------------------------------------------------------
 * approver 解析：ctx.approve 优先；否则按 ticketId 查 dispatcher 注册表
 * （dispatcher 在 execMode 快照非 approve 时仍需保证「切回 approve 后能弹审批」，
 *   但 router 回归要求 opts.approve 保持 null，故走注册表旁路）
 * ------------------------------------------------------------------ */
const approvers = new Map();

function setApprover(ticketId, fn) {
    if (!ticketId) return;
    if (typeof fn === 'function') approvers.set(ticketId, fn);
    else approvers.delete(ticketId);
}

function approverOf(ctx = {}) {
    if (typeof ctx.approve === 'function') return ctx.approve;
    const tid = ticketIdOf(ctx);
    return tid && approvers.has(tid) ? approvers.get(tid) : null;
}

/* ------------------------------------------------------------------
 * 等人 + 四值结算 + 审计
 * ------------------------------------------------------------------ */
async function request(payload, ctx = {}) {
    const started = Date.now();
    writeAudit({ event: 'ask', outcome: 'pending', durationMs: 0, payload, user: ctx.user });

    // P1 修复：登记在等请求；expireOpen 按范围标记 expired，request 收尾复检——
    // 条目失效后（即使处在 400ms 延后结算窗口内、面板尚未被结算）答复「批准」也不得放行。
    const rid = String((payload && payload.requestId) || '');
    const tid = String((payload && payload.ticketId) || '');
    if (rid) pendingRequests.set(rid, { ticketId: tid, expired: false, reason: '' });

    const approver = approverOf(ctx);
    let outcome;
    try {
        if (!approver) {
            outcome = 'unavailable';
        } else if (ctx.signal && ctx.signal.aborted) {
            outcome = 'cancelled';
        } else {
            let raw = false;
            try {
                const APPROVER_TIMEOUT_MS = 5 * 60 * 1000;
                raw = await Promise.race([
                    approver(payload),
                    new Promise((_, reject) =>
                        setTimeout(() => reject(Object.assign(new Error('审批等待超时'), { __approval: 'unavailable' })), APPROVER_TIMEOUT_MS)
                    )
                ]);
            } catch (e) {
                payload.__outcome = (e && e.__approval) || 'unavailable';   // 通道异常/超时不向模型抛，fail-closed
            }
            if (payload.__outcome) outcome = String(payload.__outcome);
            else if (raw === true) outcome = 'allowed-once';
            else if (raw && typeof raw === 'object' && typeof raw.outcome === 'string') outcome = raw.outcome;
            else outcome = 'rejected';
            // 只有「人工已答复的拒绝」才改写为 cancelled；unavailable（窗口销毁 / 超时 / 通道异常）必须保持原值（§9）
            if (outcome === 'rejected' && ctx.signal && ctx.signal.aborted) outcome = 'cancelled';
        }
        // 条目已失效 → 无论答复是什么一律 fail-closed（不引入新放行面：只收窄，不放宽）
        const st = rid ? pendingRequests.get(rid) : null;
        if (st && st.expired) outcome = 'unavailable';
        if (!OUTCOMES.includes(outcome)) outcome = 'unavailable';
    } finally {
        if (rid) pendingRequests.delete(rid);
    }

    writeAudit({ event: 'decided', outcome, durationMs: Date.now() - started, payload, user: ctx.user });
    if (outcome === 'allowed-once' && payload.risk && payload.risk.level === '中危') {
        rememberApproved(payload.ticketId, payload.hash);
    }
    return { outcome, error: TEXT[outcome] };
}

/* ------------------------------------------------------------------
 * 失效（expired）：execMode 切换 / 工单终态
 *   - open 审批条目置 expired + 广播（复用 agent:updated / attention，不新增 IPC 通道）
 *   - 广播先落，waiter 延后结算：给在跑 worker 留收尾窗口，避免「先收尾后过期」
 * ------------------------------------------------------------------ */
const settlers = [];         // (attentionId, outcome, entry) => void
const globalSettlers = [];   // (reason, scope) => void（无 attention 条目的通道，如面板 pending）
const EXPIRE_SETTLE_DELAY_MS = 400;
/** requestId → { ticketId, expired, reason }：在等请求登记（失效标记用，见 request 收尾复检） */
const pendingRequests = new Map();

function registerSettler(fn) { if (typeof fn === 'function') settlers.push(fn); }
function registerGlobalSettler(fn) { if (typeof fn === 'function') globalSettlers.push(fn); }

function broadcast(kind, payload = {}) {
    try { require('../scheduler').broadcast('agent:updated', { kind, ...payload }); } catch { /* 窗口未就绪 */ }
}

/**
 * 按范围标记在等请求为已失效（fail-closed）。
 * ticketId 为空 = 全局失效（全部标记）；否则只标记该工单的请求，**不得**误伤其他会话。
 * 即使本次没有任何 attention 条目也必须标记：面板 pending 没有条目。
 */
function markPendingExpired(ticketId, reason) {
    let n = 0;
    for (const st of pendingRequests.values()) {
        if (ticketId && st.ticketId !== ticketId) continue;
        if (!st.expired) { st.expired = true; st.reason = reason; n++; }
    }
    return n;
}

/** 结算无 attention 条目的通道（面板 pending）：scope.ticketId 为空 = 全局失效，否则只结算该工单 */
function settleGlobals(reason, scope = {}) {
    const ticketId = String(scope.ticketId || '');
    const attentionIds = scope.attentionIds || [];
    globalSettlers.forEach(fn => { try { fn(reason, { ticketId, attentionIds }); } catch { /* ignore */ } });
}

function settleAll(rows, reason, scope = {}) {
    rows.forEach(a => settlers.forEach(fn => { try { fn(a.id, 'unavailable', a); } catch { /* 单个 settler 失败不阻断 */ } }));
    settleGlobals(reason, scope);
}

function expireOpen({ ticketId = '', reason = '' } = {}) {
    const scope = { ticketId: String(ticketId || ''), attentionIds: [] };
    let rows = [];
    try {
        rows = store.list('aiAttention')
            .filter(a => a.status === 'open' && a.kind === 'approval' && (!scope.ticketId || a.ticketId === scope.ticketId));
    } catch { rows = []; }
    // 先按范围标记在等请求：后续无论结算是否延后，答复都不得再放行
    markPendingExpired(scope.ticketId, reason);
    if (!rows.length) {
        // 无相关 attention 条目：仍需结算**本次失效范围内**的面板等待者（fail-closed），
        // 但不得触碰其他会话 / 其他工单的 pending 审批
        settleGlobals(reason, scope);
        return 0;
    }
    const at = store.nowText();
    rows.forEach(a => { a.status = 'expired'; a.expiredAt = at; a.expireReason = reason; });
    store.persist();
    store.flush();   // fail-closed 路径：失效状态必须立即落盘，崩溃后不得残留可答复的 open 审批
    rows.forEach(a => {
        writeAudit({
            event: 'expired', outcome: 'unavailable', durationMs: 0, user: 'system',
            detail: `AI Agent 审批失效（${reason || '状态变更'}）：${(a.action && a.action.name) || ''}｜${JSON.stringify(a.args || {}).slice(0, 200)}`,
            payload: { ticketId: a.ticketId, tool: (a.action && a.action.name) || '', hash: a.hash || '', command: '' }
        });
        broadcast('attention', { ticketId: a.ticketId, attentionId: a.id, attentionKind: 'approval', status: 'expired', reason });
    });
    scope.attentionIds = rows.map(a => a.id);
    if (EXPIRE_SETTLE_DELAY_MS > 0) setTimeout(() => settleAll(rows, reason, scope), EXPIRE_SETTLE_DELAY_MS);
    else settleAll(rows, reason, scope);
    return rows.length;
}

/** execMode 变更钩子（ai.saveAgentConfig 调用）：切到 auto/observe → open 审批失效 */
function onExecModeChange(prev, next) {
    if (prev === next) return 0;
    if (next === 'auto' || next === 'observe') return expireOpen({ reason: `执行模式切到 ${next}` });
    return 0;
}

module.exports = {
    isEnabled, canonicalJson, hash, TEXT, OUTCOMES,
    execModeOf, liveAgentConfig, ticketIdOf, roundOf,
    isReadOnlyCommand, isReadOnlySql, sqlHardRisk, normalizeSql, classify,
    buildPayload, resolveTarget, commandText,
    decide, request, setApprover, approverOf,
    approvedHit, rememberApproved, exemptHit, exemptCfg,
    expireOpen, onExecModeChange, registerSettler, registerGlobalSettler
};

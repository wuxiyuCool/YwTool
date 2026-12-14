/**
 * P2 工具层运行时：prepare → dispatch → settle
 * ------------------------------------------------------------------
 * 只在 toolsV2 开启时参与；关闭时 agentTools.runTool 走逐字不变的旧路径。
 *
 * prepare：gate / 节点工具面 / JSON Schema 子集校验（scope 圈定与审批仍在 agentTools 内）
 * dispatch：执行体只拿冻结后的 args，ctx 注入 signal + timeoutMs
 * settle  ：结果归一、clamp、错误分类
 *
 * flag：SGOPS_TOOLS_V2=1|true|on / 0|false|off（显式优先）→ store aiAgent.toolsV2 → DEFAULT_ENABLED
 */
const store = require('../store');

/** 9 个门禁在 flag 开/关两侧全绿后已切默认开；回退用 SGOPS_TOOLS_V2=0 或 store aiAgent.toolsV2=false */
const DEFAULT_ENABLED = true;

const CODES = {
    UNKNOWN_TOOL: 'UNKNOWN_TOOL',
    GATE_OFF: 'GATE_OFF',
    NODE_OFF: 'NODE_OFF',
    SCOPE_DENIED: 'SCOPE_DENIED',
    INVALID_ARGS: 'INVALID_ARGS',
    APPROVAL_REJECTED: 'APPROVAL_REJECTED',
    APPROVAL_UNAVAILABLE: 'APPROVAL_UNAVAILABLE',
    APPROVAL_CANCELLED: 'APPROVAL_CANCELLED',
    EXEC_TIMEOUT: 'EXEC_TIMEOUT',
    EXEC_ERROR: 'EXEC_ERROR',
    OUTPUT_INVALID: 'OUTPUT_INVALID',
    ABORTED_BEFORE_DISPATCH: 'ABORTED_BEFORE_DISPATCH'
};

const TIMEOUT_RE = /超时|timed?\s*out|timeout/i;

function isEnabled() {
    const env = String(process.env.SGOPS_TOOLS_V2 || '').trim().toLowerCase();
    if (env === '1' || env === 'true' || env === 'on') return true;
    if (env === '0' || env === 'false' || env === 'off') return false;
    try {
        const raw = store.get('aiAgent');
        if (raw && typeof raw.toolsV2 === 'boolean') return raw.toolsV2;
    } catch { /* store 不可用时按默认 */ }
    return DEFAULT_ENABLED;
}

const typeOf = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

function typeError(spec, v) {
    const actual = typeOf(v);
    switch (spec.type) {
        case 'integer':
            return (typeof v === 'number' && Number.isInteger(v)) ? null : `应为 integer，实际为 ${actual}`;
        case 'number':
            return (typeof v === 'number' && Number.isFinite(v)) ? null : `应为 number，实际为 ${actual}`;
        case 'array':
            return Array.isArray(v) ? null : `应为 array，实际为 ${actual}`;
        case 'object':
            return (v !== null && typeof v === 'object' && !Array.isArray(v)) ? null : `应为 object，实际为 ${actual}`;
        default:
            return actual === spec.type ? null : `应为 ${spec.type}，实际为 ${actual}`;
    }
}

/**
 * JSON Schema 子集校验（只支持 TOOLS 实际用到的 type / properties / required / items / enum）
 * 未声明的键一律忽略；路径形如 hostId / hostIds[1] / fields[1].name
 */
function validateArgs(schema, args) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, errors: [{ path: '参数', msg: `应为 object，实际为 ${typeOf(args)}` }] };
    }
    const errors = [];
    const walk = (spec, value, path) => {
        if (!spec || typeof spec !== 'object') return;
        const label = path || '参数';
        if (spec.type) {
            const t = typeError(spec, value);
            if (t) { errors.push({ path: label, msg: t }); return; }
        }
        if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
            errors.push({ path: label, msg: `取值必须为 ${spec.enum.join(' / ')}，实际为 ${JSON.stringify(value)}` });
            return;
        }
        if (spec.type === 'object' || (!spec.type && spec.properties)) {
            for (const key of Array.isArray(spec.required) ? spec.required : []) {
                if (value[key] === undefined) errors.push({ path: path ? `${path}.${key}` : key, msg: '缺少必填参数' });
            }
            for (const [key, sub] of Object.entries(spec.properties || {})) {
                if (value[key] === undefined) continue;
                walk(sub, value[key], path ? `${path}.${key}` : key);
            }
        }
        if (spec.type === 'array' && spec.items && Array.isArray(value)) {
            value.forEach((item, i) => walk(spec.items, item, `${label}[${i}]`));
        }
    };
    walk(schema, args, '');
    return { ok: errors.length === 0, errors };
}

const excerpt = (raw, max = 200) => {
    const s = typeof raw === 'string' ? raw : JSON.stringify(raw);
    const text = s === undefined || s === null ? String(raw) : s;
    return text.length > max ? text.slice(0, max) + '…' : text;
};

/** 回给模型的 INVALID_ARGS 文案：字段路径 + 原始参数摘录，模型可据此自修复 */
function formatInvalidArgs(name, errors, raw) {
    const list = (errors || []).slice(0, 5).map(e => `${e.path} ${e.msg}`).join('；');
    const more = (errors || []).length > 5 ? `（另有 ${errors.length - 5} 处）` : '';
    return `工具「${name}」参数校验失败（INVALID_ARGS）：${list}${more}。请按 schema 修正后重新调用。原始参数：${excerpt(raw)}`;
}

/** 模型给的 arguments：非法 JSON / 非对象一律 INVALID_ARGS，不再静默当 {} */
function parseArgs(raw) {
    if (raw === undefined || raw === null || raw === '') return { ok: true, args: {} };
    if (typeof raw === 'object') return { ok: true, args: raw };
    let v;
    try { v = JSON.parse(raw); } catch (e) {
        return { ok: false, errors: [{ path: 'arguments', msg: `不是合法 JSON（${e.message}）` }] };
    }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) {
        return { ok: false, errors: [{ path: 'arguments', msg: `应为 object，实际为 ${typeOf(v)}` }] };
    }
    return { ok: true, args: v };
}

const clone = v => (Array.isArray(v) ? v.map(clone)
    : (v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v));

function deepFreeze(v) {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) {
        Object.freeze(v);
        for (const k of Object.keys(v)) deepFreeze(v[k]);
    }
    return v;
}

/** 执行体只拿冻结后的副本：既不改调用方对象，也不被工具内部改写 */
const frozenArgs = args => deepFreeze(clone(args));

/** timeoutMs 是契约字段（§5.2），当前无消费方：各工具仍按自己的超时实现执行 */
function runCtx(ctx = {}, grant = null) {
    const out = { ...ctx, signal: ctx.signal || null, timeoutMs: Number.isFinite(ctx.timeoutMs) ? ctx.timeoutMs : null };
    if (grant) out.__approvalGrant = grant;
    return out;
}

const approvalCode = outcome => (outcome === 'rejected' ? CODES.APPROVAL_REJECTED
    : outcome === 'cancelled' ? CODES.APPROVAL_CANCELLED
        : CODES.APPROVAL_UNAVAILABLE);

/** 结果归一 + clamp + 错误分类；成功结果不注入 code */
function settle(result, clamp) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
        return {
            ok: false, code: CODES.OUTPUT_INVALID,
            error: `工具返回值不是对象（${typeOf(result)}），平台已丢弃该结果，请检查该工具实现`
        };
    }
    const out = ('content' in result) ? { ...result, content: clamp(result.content) } : { ...result };
    if (out.ok !== false || out.code) return out;
    if (out.timeout === true || TIMEOUT_RE.test(String(out.error || ''))) return { ...out, code: CODES.EXEC_TIMEOUT };
    return { ...out, code: CODES.EXEC_ERROR };
}

module.exports = {
    CODES, DEFAULT_ENABLED, isEnabled, validateArgs, formatInvalidArgs, parseArgs,
    frozenArgs, runCtx, approvalCode, settle, excerpt, typeOf
};

/**
 * P3 · 会话事件日志（纯数据层，不依赖 electron）
 * ------------------------------------------------------------------
 * t.events = append-only 事件日志，唯一真相源。
 * P5：停止回写 t.dialog；读取方统一走 dialogOf(t)（V1 flag 回退时直读 dialog）。
 * 存量老工单在 dialogOf 内反播种再投影，纯函数、不落盘、不丢历史。
 *
 * 事件类型（namespace/verb）：
 *   brief             首次任务书（user）
 *   brief/replaced    任务书修订（append-only 里不改写历史；投影时替换 dialog[0]）
 *   message           任意 OpenAI 形状消息（user/assistant/tool）
 *   turn/start|end    回合边界
 *   step/start|end    步骤边界
 *   tool/call|result  工具调用与结果
 *   events/truncated  上限裁剪标记
 *
 * 上限：events 3000（裁剪保留前 20）/ dialog 投影 120（钉首条）。
 */
const EVENT_CAP = 3000;
const HEAD_KEEP = 20;
const DIALOG_KEEP = 120;

/** flag：显式 env > store aiAgent.loopV2 > DEFAULT_ENABLED。
 *  flag 两侧门禁全绿后已切默认开；回退用 SGOPS_LOOP_V2=0 或 store aiAgent.loopV2=false。
 *  函数内每次重读，支持运行中切换回退（与 tools/approval 的 flag 范式一致）。 */
const DEFAULT_ENABLED = true;
function isEnabled() {
    const env = String(process.env.SGOPS_LOOP_V2 || '').trim().toLowerCase();
    if (env === '1' || env === 'true' || env === 'on') return true;
    if (env === '0' || env === 'false' || env === 'off') return false;
    try {
        const v = require('../store').get('aiAgent') || {};
        if (typeof v.loopV2 === 'boolean') return v.loopV2;
    } catch (e) { /* store 不可用时按默认 */ }
    return DEFAULT_ENABLED;
}

const now = () => Date.now();

/** 事件类型白名单：防止外部输入伪造特殊 type 影响投影 */
const TYPES = new Set([
    'brief', 'brief/replaced', 'message',
    'turn/start', 'turn/end', 'step/start', 'step/end',
    'tool/call', 'tool/result', 'events/truncated'
]);

function normType(type) {
    return TYPES.has(type) ? type : 'message';
}

/** 取 t.events（兼容传数组 / 传工单对象） */
const eventsOf = x => Array.isArray(x) ? x : ((x && x.events) || []);

/** 裁剪 events：超限保留前 HEAD_KEEP + 末尾 EVENT_CAP-HEAD_KEEP-1，中间插一条 truncated 标记 */
function cap(events) {
    const arr = Array.isArray(events) ? events : [];
    if (arr.length <= EVENT_CAP) return arr;
    const head = arr.slice(0, HEAD_KEEP);
    // 只搬回即将被裁掉的有效版本，不重复播种，也不覆盖新修订。
    // 在尾窗外的最后修订独占一个名额；挤出的下一条同样需要检查。
    const saved = [];
    const firstTail = arr.length - (EVENT_CAP - HEAD_KEEP - 1);
    const versions = [arr.findLastIndex(e => e?.type === 'brief/replaced'), arr.findLastIndex(isRevision)];
    for (const index of versions.sort((a, b) => a - b)) {
        if (index >= HEAD_KEEP && index < firstTail + saved.length) saved.push(index);
    }
    const tail = arr.slice(firstTail + saved.length);
    const dropped = arr.length - HEAD_KEEP - tail.length - saved.length;
    const mark = {
        type: 'events/truncated', at: now(), dropped,
        summary: `已裁剪 ${dropped} 条最早事件（保留前 ${HEAD_KEEP} 条与最近 ${EVENT_CAP - HEAD_KEEP - 1} 条）`
    };
    return [...head, mark, ...saved.map(i => arr[i]), ...tail];
}

function isRevision(e) {
    return e?.type === 'message' && e.role === 'user' && typeof e.content === 'string' && e.content.startsWith('【人工干预·任务书修订');
}

/** 把一条事件投影到 dialog。返回新 dialog 数组（不改入参）。 */
function projectOne(dialog, ev) {
    const d = Array.isArray(dialog) ? dialog.slice() : [];
    const type = normType(ev && ev.type);

    if (type === 'brief') {
        if (!d.length) d.push({ role: 'user', content: String(ev.content || '') });
        return d;
    }
    if (type === 'brief/replaced') {
        // dialog[0] 整条替换，与 dispatcher.js:165 现状等价
        const head = { role: 'user', content: String(ev.content || '') };
        if (d.length) d[0] = head; else d.push(head);
        return d;
    }
    if (type === 'message') {
        if (!ev || !ev.role) return d;
        const m = { role: ev.role };
        for (const k of ['content', 'tool_calls', 'tool_call_id', 'name']) {
            if (ev[k] !== undefined) m[k] = ev[k];
        }
        d.push(m);
        return d;
    }
    return d;   // turn/step/tool/events 元数据事件不进 dialog（tool 结果已由 message 投影）
}

/**
 * 由事件日志派生 dialog。
 * @param {Array|object} src 事件数组或含 events 的工单
 * @param {{keep?:number, pinFirst?:boolean}} opts 投影上限（默认 DIALOG_KEEP，钉首条）
 */
function deriveMessages(src, opts = {}) {
    const evs = eventsOf(src);
    const keep = Number(opts.keep) > 0 ? Number(opts.keep) : DIALOG_KEEP;
    const pinFirst = opts.pinFirst !== false;
    // 全量扫描只选首条与修订位置，消息对象仅为尾窗创建，避免逐事件复制增长中的数组。
    let first = -1, head = -1, revision = -1;
    for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (!e) continue;
        if (first < 0 && (e.type === 'brief' || e.type === 'brief/replaced' || (e.role && normType(e.type) === 'message'))) first = head = i;
        if (e.type === 'brief/replaced') head = i;
        if (isRevision(e)) revision = i;
    }
    if (first < 0) return [];
    const prefix = pinFirst ? projectOne([], evs[head]) : [];
    const tail = [];
    for (let i = evs.length - 1; i > first && tail.length < keep - prefix.length; i--) {
        const e = evs[i];
        if (e?.role && normType(e.type) === 'message') tail.push(i);
    }
    if (!pinFirst && tail.length < keep) prefix.push(...projectOne([], evs[head]));
    if (pinFirst && keep > 1 && revision > first && revision < tail.at(-1) && revision > head) {
        tail.pop();
        prefix.push(...projectOne([], evs[revision]));
    }
    // 归一为时间正序的选中下标（tail 是最新在前收集的）
    const order = tail.slice().reverse();
    // 头部修剪：孤儿 tool（无父 assistant）会让 OpenAI 侧 400；assistant.tool_calls 的
    // 结果不在窗口内时同样残缺（Anthropic 侧 tool_use 无对应 tool_result 直接 400），
    // 两种情况都从窗口头部整条弹出，直到落到一条自洽消息为止
    while (order.length) {
        const first = evs[order[0]];
        const isMsg = normType(first && first.type) === 'message';
        if (isMsg && first.role === 'tool') { order.shift(); continue; }
        if (isMsg && first.role === 'assistant' && Array.isArray(first.tool_calls) && first.tool_calls.length) {
            const need = new Set(first.tool_calls.map(c => c && c.id).filter(Boolean));
            const have = new Set();
            for (const idx of order) {
                const e = evs[idx];
                if (normType(e && e.type) === 'message' && e.role === 'tool' && e.tool_call_id) have.add(e.tool_call_id);
            }
            let complete = true;
            for (const id of need) if (!have.has(id)) { complete = false; break; }
            if (!complete) { order.shift(); continue; }
        }
        break;
    }
    for (const idx of order) prefix.push(projectOne([], evs[idx])[0]);
    return prefix;
}

/**
 * 存量兼容（关键）：老工单只有 dialog 没有 events；flag 运行中 true→false→true 时，
 * V1 期间直接 push 的消息也不在 events 里。首次 append 前把这段差额反向播种成事件，
 * 否则重投影会把历史对话整段抹掉。
 */
function seedFromDialog(t) {
    if (!t || typeof t !== 'object') return;
    if (!Array.isArray(t.dialog) || !t.dialog.length) {
        if (!Array.isArray(t.events)) t.events = [];
        return;
    }
    const evs = Array.isArray(t.events) ? t.events.slice() : [];
    const projected = deriveMessages(evs);
    if (t.dialog.length > projected.length) {
        // 首条任务书（或 V1 时期替换过的首条）以 brief 播种，其余原样 message
        const extra = t.dialog.slice(-(t.dialog.length - projected.length));
        for (const m of extra) {
            if (!m || !m.role) continue;
            evs.push(m.role === 'user' && !evs.length
                ? { type: 'brief', content: String(m.content || ''), at: now() }
                : { type: 'message', role: m.role, ...m, at: now() });
        }
    } else if (!evs.length && t.dialog[0] && t.dialog[0].role === 'user') {
        // 防御性兜底：evs 空且 dialog 有内容时补播种。
        // 正常路径下第一分支已覆盖（evs 空 ⇒ projected 长度 0 ⇒ dialog 非空必走上一分支），
        // 保留此分支以防未来 deriveMessages 投影规则变化。
        for (const m of t.dialog) {
            evs.push(m === t.dialog[0]
                ? { type: 'brief', content: String(m.content || ''), at: now() }
                : { type: 'message', role: m.role, ...m, at: now() });
        }
    }
    t.events = cap(evs);
}

/**
 * P5 唯一读取口：V1 回退直读 dialog；V2 从 events 派生。
 * 存量老工单（有 dialog 无 events / V1→V2 差额）在临时对象上反播种后投影，
 * 纯函数：绝不写回工单，落盘时机仍由调用方控制。
 */
function dialogOf(t) {
    if (!t || typeof t !== 'object') return [];
    if (!isEnabled()) return Array.isArray(t.dialog) ? t.dialog : [];
    const tmp = {
        events: eventsOf(t).slice(),
        dialog: Array.isArray(t.dialog) ? t.dialog : []
    };
    seedFromDialog(tmp);
    return deriveMessages(tmp.events);
}

/**
 * 追加一条事件。P5：不再回写 t.dialog（events 是唯一真相源）。
 * 纯函数语义：不抛异常，永远返回工单。
 * extra 字段原样保留（审批链路的 hash/tool/result 等结构化留痕）。
 */
function append(t, ev) {
    if (!t || typeof t !== 'object') return t;
    seedFromDialog(t);
    const e = { ...(ev || {}) };
    e.type = normType(e.type);
    if (e.at === undefined) e.at = now();
    t.events = cap([...(Array.isArray(t.events) ? t.events : []), e]);
    return t;
}

/**
 * 中断修复：为未闭合的 turn 补 tool/result + step/end + turn/end(interrupted)。
 * 不改写已有事件，返回新数组。
 */
function repairInterrupted(src) {
    const evs = eventsOf(src).slice();
    const out = [];
    let openTurn = null, openStep = null;
    const pendingCalls = [];

    for (const ev of evs) {
        const type = ev.type;
        if (type === 'turn/start') { openTurn = ev; openStep = null; pendingCalls.length = 0; }
        if (type === 'step/start') { openStep = ev; }
        if (type === 'tool/call' && ev.id) pendingCalls.push(ev.id);
        if (type === 'tool/result' && ev.id) {
            const i = pendingCalls.indexOf(ev.id);
            if (i >= 0) pendingCalls.splice(i, 1);
        }
        if (type === 'step/end') openStep = null;
        if (type === 'turn/end') { openTurn = null; openStep = null; pendingCalls.length = 0; }
        out.push(ev);
    }

    if (openTurn) {
        for (const id of pendingCalls) {
            out.push({
                type: 'tool/result', at: now(), id,
                ok: false, result: 'TOOL_OUTCOME_UNKNOWN',
                error: '中断前工具结果未返回（TOOL_OUTCOME_UNKNOWN）'
            });
        }
        if (openStep) out.push({ type: 'step/end', at: now(), turn: openTurn.turn, step: openStep.step, status: 'interrupted' });
        out.push({ type: 'turn/end', at: now(), turn: openTurn.turn, status: 'interrupted' });
    }
    return cap(out);
}

/** 真实 worker 持久化的是 message，而非仅有 turn 元数据。只处理末尾未闭合批次。 */
function closePendingCalls(t) {
    const pending = new Map();
    for (const e of eventsOf(t)) {
        if (e.type !== 'message') continue;
        if (e.role === 'tool') pending.delete(e.tool_call_id);
        else {
            pending.clear();
            if (e.role === 'assistant' && Array.isArray(e.tool_calls)) {
                for (const c of e.tool_calls) if (c?.id) pending.set(c.id, c.function?.name);
            }
        }
    }
    for (const [id, name] of pending) append(t, {
        type: 'message', role: 'tool', tool_call_id: id, name,
        content: JSON.stringify({ok:false,code:'TOOL_OUTCOME_UNKNOWN',error:'重启前未收到回执，不能推断成败，须人工核实后再决定是否继续'})
    });
    return pending.size;
}

module.exports = {
    closePendingCalls,
    EVENT_CAP, HEAD_KEEP, DIALOG_KEEP, TYPES,
    DEFAULT_ENABLED, isEnabled,
    cap, projectOne, deriveMessages, dialogOf, append, seedFromDialog, repairInterrupted, eventsOf
};

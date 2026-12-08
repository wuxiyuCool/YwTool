/**
 * 派工执行层：worker slot + 派工队列 + 执行回合 + 巡检 + 重启恢复
 * ------------------------------------------------------------------
 * D14：worker = 进程内 chatAgent 实例（独立 convo + 冻结 scope），不是新进程。
 * D17：派工/巡检/预算/恢复全部代码强制（零 token 成本）。
 * D18：assignment 启动时绑定 cfg，运行中不受配置变更影响。
 * stored work：状态变更先落盘后执行；重启恢复注记要求先查已执行步骤再重复外部动作。
 */
const crypto = require('crypto');
const store = require('../store');
const ai = require('../ai');
const audit = require('../auditLogger');
const alerts = require('../alerts');
const { broadcast, agentCfg, INTERVENTION_EXTRA_ROUNDS } = require('./shared');
const ledger = require('./ticketLedger');
const assessment = require('./assessment');
const attention = require('./attention');
const reporter = require('./reporter');

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const ROUND_TIMEOUT_MS = 120 * 1000;   // 单轮心跳超时基准（丢失超 2× 判 failed）
const NET_RETRY_DELAY_MS = 30 * 1000;  // 网络瞬断自动重派的冷却间隔

/** slotId → 运行态（进程内，不落盘；落盘的是 ticket.assignment） */
const slots = new Map();
/** attentionId → resolve（审批异步等人；重启后丢失，答复走恢复路径） */
const waiters = new Map();
let slotSeq = 0;
let initialized = false;
let ticking = false;

/** 工单终态时取消审批等待（endTicket 调用）：resolve(false) 让卡住的 worker 收尾 */
function cancelWaiter(attentionId) {
    const w = waiters.get(attentionId);
    if (w) { waiters.delete(attentionId); w(false); }
}

/** 审批答复命中在跑 worker 的等待（answerAttention 调用）；命中返回 true */
function resolveWaiter(attentionId, approved) {
    const w = waiters.get(attentionId);
    if (!w) return false;
    waiters.delete(attentionId);
    w(!!approved);
    return true;
}

/* ---------------- 派工与 worker slot ---------------- */

function freeSlotCount(forManual) {
    const cap = agentCfg().workerSlots + (forManual ? 1 : 0); // +1 人工交互保留位
    return cap - slots.size;
}

/** FIFO + severity 优先；人工单可用保留位（新自动工作不能阻止人继续已有工单） */
function dispatchQueue() {
    const queued = store.list('aiTickets')
        .filter(t => t.status === 'open' && !t.briefing && ledger.stageOf(t) === 'working/queued')
        .sort((a, b) => (ledger.SEVERITY_ORDER[a.severity] - ledger.SEVERITY_ORDER[b.severity]) || (a.queuedAt - b.queuedAt));
    for (const t of queued) {
        if ((t.queuedAt || 0) > Date.now()) continue;   // 网络瞬断重派冷却期内不接回
        if (freeSlotCount(t.manual) <= 0) continue;
        dispatch(t);
    }
}

function dispatch(t) {
    const cfg0 = agentCfg();
    // D18 绑定时机：assignment 启动时取当前配置；运行中不受后续变更影响
    const cfg = ai.configForProfile(t.profileId || cfg0.workerProfileId) || ai.getConfig();
    const slotId = 'ws_' + (++slotSeq);
    const controller = new AbortController();
    const slot = {
        ticketId: t.id, controller, cfg, abortReason: '', abortKind: 'blocked',
        lastHeartbeat: Date.now(), lastRound: 0, lastCallHash: '', sameHashCount: 0, awaitingApproval: false,
        routerRoleId: cfg0.routerRoleId, workerRoleId: cfg0.workerRoleId,
        reportProfileId: cfg0.reportProfileId, reportRoleId: cfg0.reportRoleId,
        execMode: cfg0.execMode
    };
    slots.set(slotId, slot);
    t.pendingRun = false;
    // 对话/续派单：先研判生成任务书再交 worker（briefing 期间阶段显示「研判中」，不被重复派工）
    if (t.needsBrief && !t.brief) t.briefing = true;
    t.assignment = {
        slotId, active: true, startedAt: Date.now(), lastHeartbeat: Date.now(),
        rounds: 0, profileId: cfg.profileId || '', profileName: cfg.profileName || cfg.model
    };
    // 恢复注记随新 assignment 送达 worker 上下文（只送一次）
    if (t.recoveryNote) {
        t.dialog.push({ role: 'user', content: t.recoveryNote });
        t.recoveryNote = '';
    }
    store.persist();   // stored work：先落盘后执行
    broadcast('ticket', { ticketId: t.id });
    runAssignment(t, slot).catch(() => {});
}

/** P3：中途出错/中止时的已完成工作摘录（优先 chatAgent 挂回的 partialSteps，回落 trace），
 *  附在失败/受阻报告里——排查进度不白跑，人工接手与续派都有据可依 */
function workDigest(t, error) {
    const ps = error && Array.isArray(error.partialSteps) ? error.partialSteps : [];
    const lines = ps.length
        ? ps.slice(-8).map(s => {
            const r = s.result || {};
            const ev = String(r.output || r.stdout || '').trim() || JSON.stringify(r).slice(0, 150);
            return `- ${s.label || s.name}：${s.ok ? '成功' : '失败'}${ev ? ` · ${ev.slice(0, 150)}` : ''}`;
        })
        : (t.trace || []).slice(-8).map(s => `- 第${s.round}轮 ${s.name}：${s.summary}`);
    const lastProgress = (t.reports || []).filter(r => r.status === 'progress').slice(-1)[0];
    const parts = [];
    if (lastProgress) parts.push(`最后阶段进展：${lastProgress.summary}`);
    if (lines.length) parts.push(`中断前已执行：\n${lines.join('\n')}`);
    return parts.join('\n');
}

/** P2：恢复/续跑注记——列出已执行步骤，要求接续断点不重复排查（重试/预算续跑/干预共用） */
function continuationNote(t, header) {
    const steps = (t.trace || []).slice(-20).map(s => `- 第${s.round}轮 ${s.name}：${s.summary}`).join('\n');
    return `【${header}】已执行步骤记录：\n${steps || '（无工具执行记录）'}\n` +
        `以上步骤及其输出已在对话上下文中。直接从断点接续，不要重复已完成的排查动作；` +
        `如需确认先前动作是否已生效，先用只读工具核实。`;
}

/** 人工停止收尾报告：先 endTicket 落终态再生成（避免 open 空窗被 dispatchQueue 重新派工）。
 *  已有报告则 reporter.stopped 返回 null，不重复生成；人工可在工作台点「重新提交」重出。 */
async function pushStoppedReport(t, slot) {
    const report = await reporter.stopped(t, { digest: workDigest(t) }, slot);
    if (!report) return;
    ledger.pushReport(t, report);
    store.persist();
    broadcast('ticket', { ticketId: t.id });
}

async function runAssignment(t, slot) {
    const currentCfg = agentCfg();
    const cfg = { ...currentCfg, execMode: slot.execMode || currentCfg.execMode };
    const remaining = Math.max(1, t.budget.maxRounds - (t.roundsUsed || 0));
    const abort = (kind, reason) => { slot.abortKind = kind; slot.abortReason = reason; slot.controller.abort(); };

    // 派单研判：任务书注入 worker 首条指令；失败降级原始指令不阻塞；人工停止时随信号中断
    if (t.briefing) {
        broadcast('ticket', { ticketId: t.id });
        let brief = null;
        try {
            brief = await assessment.briefTicket(t, slot);
            const directAnswer = !!(brief && brief.disposition === 'direct' && t.source === 'manual');
            if (brief && !directAnswer) {
                t.dialog[0] = { role: 'user', content: assessment.briefDialogText(t) };
                audit.write({ type: '操作', user: 'system', detail: `AI 派单研判生成任务书「${t.title}」：${brief.goal}`, result: 'success' });
            } else if (!brief) {
                audit.write({ type: '操作', user: 'system', detail: `AI 派单研判未产出任务书（${t.briefError || '未知'}），worker 按原始指令执行「${t.title}」`, result: 'failed' });
            }
            // 非人工单被模型判了 direct：保守降级为派工（人工确认单不该被直答）
            if (brief && brief.disposition === 'direct' && t.source !== 'manual') brief.disposition = 'dispatch';
        } catch (err) {
            if (!slot.controller.signal.aborted) t.briefError = String(err.message || err).slice(0, 200);
        }
        t.briefing = false;
        // 人工单直答判定：route 认为无需任何主机/数据源操作即可回答，自己出终态结论、不占 worker，
        // 工单进 person/review 待人工验收；不认可结论可「续派」强制派 work 执行（停止过的单不走此路）
        if (brief && brief.disposition === 'direct' && t.status === 'open') {
            slots.delete(t.assignment.slotId);
            t.assignment.active = false;
            ledger.pushReport(t, { status: 'ready', summary: `【路由直答】${brief.answer}`, evidence: brief.goal });
            t.dialog.push({ role: 'assistant', content: brief.answer });
            audit.write({ type: '操作', user: 'system', detail: `AI 派单研判直答「${t.title}」（route 判定无需 worker 执行）：${brief.goal}`, result: 'success' });
            store.persist();
            broadcast('ticket', { ticketId: t.id });
            dispatchQueue();
            return;
        }
        slot.lastHeartbeat = Date.now();
        t.assignment.lastHeartbeat = Date.now();
        store.persist();
        broadcast('ticket', { ticketId: t.id });
    }

    const onStep = step => {
        slot.lastHeartbeat = Date.now();
        t.assignment.lastHeartbeat = Date.now();
        if (step.type === 'call') {
            if (step.round > slot.lastRound) {
                t.roundsUsed = (t.roundsUsed || 0) + (step.round - slot.lastRound);
                t.assignment.rounds += step.round - slot.lastRound;
                slot.lastRound = step.round;
            }
            t.trace = t.trace || [];
            t.trace.push({ round: t.roundsUsed, name: step.name, summary: String(step.summary || '').slice(0, 200), at: store.nowText() });
            if (t.trace.length > 200) t.trace = t.trace.slice(-200);
            // 无进展检测：同工具+同参数哈希连续 3 次（报告由 report 节点统一生成，worker 无 agent_report）
            const h = sha256(step.name + '\u0000' + JSON.stringify(step.args || {}));
            slot.sameHashCount = h === slot.lastCallHash ? slot.sameHashCount + 1 : 1;
            slot.lastCallHash = h;
            if (slot.sameHashCount >= 3) abort('blocked', '疑似空转：同一工具同一参数连续 3 次，请人工介入');
            // 步数预算（跨回合累计）
            if (t.roundsUsed >= t.budget.maxRounds) abort('blocked', `步数预算耗尽（${t.budget.maxRounds} 轮），请人工介入；人工回答后自动追加 ${INTERVENTION_EXTRA_ROUNDS} 轮并修订任务书`);
        }
        store.persist();
        broadcast('step', { ticketId: t.id, step: { type: step.type, round: step.round, name: step.name, label: step.label, summary: step.summary, ok: step.ok, status: step.status } });
    };

    // D16：审批入 attention 队列异步等人（无超时自动拒绝）；observe/auto 由工具层处理。
    // P2：①同单同命令免审——scope 冻结不变，已批准过的完全相同工具+参数恢复/续跑时直接执行；
    //     ②等待期间 awaitingApproval=true，巡检不判心跳丢失（等人不是卡死）；
    //     ③abort 感知——停止/巡检中止时立即 resolve(false)，worker 不再卡死在审批等待上
    const approve = info => new Promise(resolve => {
        const h = sha256(info.name + '\u0000' + JSON.stringify(info.args || {}));
        t.approvedCalls = t.approvedCalls || [];
        if (t.approvedCalls.includes(h)) return resolve(true);
        const a = attention.addAttention(t, 'approval', `允许执行「${info.label}」？`, { args: info.args, action: { name: info.name, args: info.args } });
        slot.awaitingApproval = true;
        let settled = false;
        const done = v => {
            if (settled) return;
            settled = true;
            slot.awaitingApproval = false;
            slot.lastHeartbeat = Date.now();
            waiters.delete(a.id);
            if (v) {
                t.approvedCalls.push(h);
                if (t.approvedCalls.length > 100) t.approvedCalls = t.approvedCalls.slice(-100);
                store.persist();
            }
            resolve(v);
        };
        waiters.set(a.id, done);
        if (slot.controller.signal.aborted) return done(false);
        slot.controller.signal.addEventListener('abort', () => done(false), { once: true });
    });

    let out = null;
    let error = null;
    try {
        // 研判期间已被巡检/停止中止：不再空转一次模型调用，直接按 abort 语义走下方处置
        if (slot.controller.signal.aborted) {
            const e = new Error(slot.abortReason || '执行被中止');
            e.aborted = true;
            throw e;
        }
        out = await ai.chatAgent(t.dialog, {
            cfg: slot.cfg,
            user: 'agent-worker',
            // 执行节点绑定提示词角色（dispatch 时冻结）：仅替换基础 system 文案，权限边界不变
            system: ai.rolePrompt(slot.workerRoleId) || undefined,
            agent: { ...cfg, enabled: true, maxSteps: remaining },
            scope: t.scope,
            signal: slot.controller.signal,
            approve: cfg.execMode === 'approve' ? approve : null,
            onStep,
            // P1 上下文持久化：assistant/tool/系统提醒消息逐条回写工单 dialog（任务书钉住首条），
            // 续派/重试/干预/网络重派带着完整执行历史，不再重复排查
            persist: m => {
                t.dialog.push(m);
                if (t.dialog.length > 120) t.dialog = [t.dialog[0], ...t.dialog.slice(-119)];
                store.persist();
            }
        });
    } catch (err) {
        error = err;
    }

    // slot 延后到终报落库再释放：report 节点模型调用期间若提前摘除 slot，
    // 工单会以 open+无报告状态被 stageOf 判成 'working/queued'，心跳重复派工同一张单
    const releaseSlot = () => { slots.delete(t.assignment.slotId); t.assignment.active = false; };

    if (t.status === 'ended') {
        // 人工停止（Mandate 撤回）：永不自动复活
        releaseSlot();
        store.persist();
        return;
    }

    if (error && (error.aborted || slot.controller.signal.aborted)) {
        if (slot.abortKind === 'stopped') {
            releaseSlot();
            ledger.endTicket(t, 'stopped');
            await pushStoppedReport(t, slot);
            return;
        }
        const reason = slot.abortReason || '执行被中止';
        // 异常中止：状态由平台定（abortKind），report 节点只整理报表；模型失败回落确定性报告
        const status = slot.abortKind === 'failed' ? 'failed' : 'blocked';
        const report = await reporter.exception(t, { status, reason, error, digest: workDigest(t, error) }, slot);
        ledger.pushReport(t, report);
        if (status === 'failed') {
            alerts.add({ level: 'warn', title: `AI 工单心跳丢失：${t.title}`, detail: reason, source: 'agentRouter:' + t.id });
        } else if (/预算耗尽/.test(reason)) {
            // P2 预算耗尽单独成一类「批准续跑」：+轮次直接续执行，不重研判、不丢上下文
            attention.addAttention(t, 'budget', reason);
        } else {
            attention.addAttention(t, 'question', report.question || reason);
        }
    } else if (error) {
        // 网络瞬断类异常（DNS/连接重置/超时/429/5xx 重试耗尽）：自动重派最多 2 次，
        // 上下文与轮次都还在，不该让人工点重试；鉴权/配额等 4xx 硬错误仍直接转人工
        const transient = /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|TimeoutError|空闲|超时|429|50[234]/i.test(error.message || '');
        if (transient && (t.netRetries || 0) < 2) {
            t.netRetries = (t.netRetries || 0) + 1;
            t.pendingRun = true;
            t.queuedAt = Date.now() + NET_RETRY_DELAY_MS;
            releaseSlot();
            audit.write({ type: '操作', user: 'system', detail: `AI 工单网络瞬断自动重派（第 ${t.netRetries}/2 次）「${t.title}」：${error.message.slice(0, 200)}`, result: 'success' });
            store.persist();
            broadcast('ticket', { ticketId: t.id });
            dispatchQueue();   // 让出 slot 给队列其它单；本单由冷却到期后的心跳接回
            return;
        }
        const reason = `执行异常：${error.message.slice(0, 300)}${t.netRetries ? `（已自动重派 ${t.netRetries} 次仍失败）` : ''}`;
        const report = await reporter.exception(t, { status: 'failed', reason, error, digest: workDigest(t, error) }, slot);
        ledger.pushReport(t, report);
        alerts.add({ level: 'warn', title: `AI 工单执行异常：${t.title}`, detail: error.message, source: 'agentRouter:' + t.id });
    } else {
        t.netRetries = 0;
        // worker 自然文本收尾入对话（重试/续派/重新提交可见）；终报由 report 节点对照任务书+轨迹独立研判
        if (out.text) t.dialog.push({ role: 'assistant', content: out.text });
        const report = await reporter.finalize(t, out, slot);
        ledger.pushReport(t, report);
        if (report.status === 'dropped') {
            releaseSlot();
            ledger.endTicket(t, 'dropped');
            return;
        }
        if (report.status === 'blocked') {
            attention.addAttention(t, 'question', report.question || report.summary);
        }
        if (report.status === 'failed') {
            alerts.add({ level: 'warn', title: `AI 工单受阻：${t.title}`, detail: report.summary, source: 'agentRouter:' + t.id });
        }
    }
    // 报表等待窗口内被人工停止：chatAgent 已正常返回，abort 信号只落在这里兑现
    if (slot.abortKind === 'stopped') {
        releaseSlot();
        ledger.endTicket(t, 'stopped');
        return;
    }
    releaseSlot();
    store.persist();
    broadcast('ticket', { ticketId: t.id });
    dispatchQueue();
}

/* ---------------- 巡检（30s 心跳驱动） ---------------- */

function patrol() {
    const now = Date.now();
    for (const slot of slots.values()) {
        const t = store.find('aiTickets', slot.ticketId);
        if (!t || t.status !== 'open') continue;
        // 墙钟预算
        if (now - t.assignment.startedAt > t.budget.maxMinutes * 60000) {
            slot.abortKind = 'blocked';
            slot.abortReason = `墙钟预算耗尽（${t.budget.maxMinutes} 分钟），请人工介入`;
            slot.controller.abort();
            continue;
        }
        // 心跳丢失超 2×轮超时 → failed 可重试；审批等人期间不算心跳丢失（P2：等人不是卡死）
        if (!slot.awaitingApproval && now - slot.lastHeartbeat > 2 * ROUND_TIMEOUT_MS) {
            slot.abortKind = 'failed';
            slot.abortReason = `心跳丢失超过 ${2 * ROUND_TIMEOUT_MS / 1000}s，标记失败可重试`;
            slot.controller.abort();
        }
    }
}

/* ---------------- 重启恢复（stored work） ---------------- */

function init() {
    if (initialized) return;
    initialized = true;
    for (const t of store.list('aiTickets')) {
        if (!t.assignment || !t.assignment.active) continue;
        t.assignment.active = false;
        if (t.status !== 'open') continue;   // 人工停止/已结束的保持原样
        ledger.pushReport(t, { status: 'blocked', summary: '应用重启导致执行中断' });
        const steps = (t.trace || []).slice(-20).map(s => `- 第${s.round}轮 ${s.name}：${s.summary}`).join('\n');
        t.recoveryNote = `【重启恢复注记】本工单上次执行被应用重启中断。已执行步骤记录：\n${steps || '（无工具执行记录）'}\n` +
            `继续处理前，必须先通过只读工具与审计日志核实上述动作是否已生效，再决定是否重复任何外部动作（防止重复执行命令）。`;
        t.pendingRun = true;
        t.queuedAt = Date.now();
        audit.write({ type: '操作', user: 'system', detail: `AI 工单「${t.title}」重启中断，已带恢复注记重新排队`, result: 'success' });
    }
    store.persist();
}

/** 心跳入口（scheduler.tick 调用）：恢复 → 研判 → 派工 → 巡检 */
async function tick() {
    init();
    if (ticking) return;
    ticking = true;
    try {
        const cfg = agentCfg();
        if (cfg.enabled) {
            const pending = store.list('aiTriggers').filter(t => t.status === 'pending').slice(0, 5);
            for (const trigger of pending) await assessment.assessTrigger(trigger);
            dispatchQueue();
        }
        patrol();
    } finally {
        ticking = false;
    }
}

/* ---------------- 人工操作：停止 / 重试 ---------------- */

function stopTicket(id, user = '-') {
    const t = store.find('aiTickets', id);
    if (!t) return { ok: false, message: '工单不存在' };
    if (t.status === 'ended') return { ok: false, message: '工单已结束' };
    const slot = [...slots.values()].find(s => s.ticketId === id);
    audit.write({ type: '操作', user, detail: `人工停止 AI 工单「${t.title}」（Mandate 撤回，不再自动复活）`, result: 'success' });
    if (slot) {
        slot.abortKind = 'stopped';
        slot.abortReason = '人工停止';
        slot.controller.abort();   // runAssignment 收尾时落 ended
    } else {
        ledger.endTicket(t, 'stopped');
        pushStoppedReport(t, null).catch(() => {});
    }
    return { ok: true };
}

function retryTicket(id, user = '-') {
    const t = store.find('aiTickets', id);
    if (!t) return { ok: false, message: '工单不存在' };
    if (t.status !== 'open') return { ok: false, message: '已结束/已停止的工单不能重试（需新接单）' };
    if (ledger.openAttention(id).length) return { ok: false, message: '有待人工处理的事项，请先答复' };
    const r = ledger.latestReport(t);
    if (!r || !['failed', 'blocked'].includes(r.status)) return { ok: false, message: '仅失败/受阻的工单可重试' };
    t.recoveryNote = continuationNote(t, '人工重试·接续执行');
    t.pendingRun = true;
    t.queuedAt = Date.now();
    store.persist();
    audit.write({ type: '操作', user, detail: `人工重试 AI 工单「${t.title}」`, result: 'success' });
    dispatchQueue();
    return { ok: true };
}

/** 开发期测试注入：清空进程内状态模拟重启（不动落盘数据） */
function _resetForTest() {
    slots.clear();
    waiters.clear();
    initialized = false;
    ticking = false;
}

// Object.assign 而非整体替换：与 ledger/attention 循环 require，须保持 exports 对象引用同一
Object.assign(module.exports, {
    tick, init, patrol, dispatchQueue, dispatch,
    stopTicket, retryTicket, cancelWaiter, resolveWaiter, continuationNote,
    _slots: slots, _waiters: waiters, _resetForTest
});
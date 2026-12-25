/**
 * 人工介入层：attention 队列（审批 / 提问 / 回写失败）+ 答复路由 + 人工验收
 * ------------------------------------------------------------------
 * D16：高危审批入 attention 异步等人，无 120s 自动拒绝。
 * 答复语义：approval=批准/拒绝高危动作；question=补充信息续跑（+轮次并修订任务书）；
 *          writeback_failed=一键重试回写。
 */
const crypto = require('crypto');
const store = require('../store');
const audit = require('../auditLogger');
const { broadcast, INTERVENTION_EXTRA_ROUNDS } = require('./shared');
const ledger = require('./ticketLedger');
const assessment = require('./assessment');
const dispatcher = require('./dispatcher');
const reporter = require('./reporter');
const writeback = require('./writeback');
// P1：审批分级/canonical hash 的唯一实现（不构成循环：approval 只依赖 store/auditLogger）
const approval = require('./approval');
// P3：会话事件日志 + steer 队列（loopV2 关闭时保持原路径）
const session = require('../runtime/session');
const loopRuntime = require('../runtime/loop');

const listAttention = (status) => store.list('aiAttention')
    .filter(a => !status || a.status === status).slice(-100).reverse();

function addAttention(t, kind, question, extra = {}) {
    const a = store.upsert('aiAttention', {
        ticketId: t.id, kind, question, status: 'open',
        args: extra.args || null, action: extra.action || null,
        // P1：审批条目带上 canonical hash / 风险分级 / requestId，供复用去重与失效审计
        hash: extra.hash || '', risk: extra.risk || null, requestId: extra.requestId || '',
        createdAt: store.nowText()
    });
    store.persist();
    broadcast('attention', { ticketId: t.id, attentionId: a.id, attentionKind: kind });
    return a;
}

/** 答复 attention：question=补充信息续跑（每次干预 +N 轮并修订任务书）/ approval=批准拒绝 / writeback_failed=一键重试回写 */
async function answerAttention(id, { text, approved } = {}, user = '-') {
    const a = store.find('aiAttention', id);
    if (!a) return { ok: false, message: '事项不存在或已处理' };
    // P1：条目已失效（execMode 切换 / 工单终态）→ 无操作 + 提示，不改状态、不续跑
    if (a.status === 'expired') return { ok: false, message: '该审批已失效（配置或工单状态已变更），无需答复；如需执行请重新发起' };
    if (a.status !== 'open') return { ok: false, message: '事项不存在或已处理' };
    const t = store.find('aiTickets', a.ticketId);
    if (a.kind === 'writeback_failed' && t && t.status === 'open' && !reporter.canReview(t, ledger.latestReport(t))) {
        audit.write({ type: '操作', user, detail: `AI 工单「${t.title}」回写重试被拒绝：报告缺少可核验证据`, result: 'failed' });
        return { ok: false, message: '当前报告未通过证据复核，不能重试回写，请先重新核查' };
    }
    a.status = 'answered';
    a.answer = (a.kind === 'approval' || a.kind === 'budget') ? (approved ? '批准' : '拒绝') : String(text || '').slice(0, 2000);
    a.answeredBy = user;
    a.answeredAt = store.nowText();

    if (a.kind === 'approval') {
        audit.write({ type: '操作', user, detail: `答复 AI 待办（approval）：${a.answer.slice(0, 80)}`, result: 'success' });
        if (!dispatcher.resolveWaiter(a.id, approved) && t && t.status === 'open') {
            // worker 已不在跑（重启/中止后 waiter 丢失）：批准结果 + 待执行动作作为上下文续跑，
            // 已批准的动作直接执行，不再重新研判（P2：批准即继续，不是加轮次重来）
            if (approved && a.action && a.action.name) {
                // 批准写入免审缓存：续跑重放同命令不再二次弹审批
                // P1：V2 用 approval 的 canonical hash；且仅中危入缓存，高危每次仍需审批。
                // P1 修复（遗留无条件放行）：risk 为 null 的旧行（P1 之前落盘，实为高危）不再污染 V2 免审缓存，
                //     改写 legacyApprovedCalls（V2 的免审 gate 与 approvedHit 都不读），
                //     切断「旧行批准 → 同 hash 免审放行」的组合命中面。V1 保持旧语义（无论风险等级都写 approvedCalls）。
                const v2 = approval.isEnabled();
                const riskLevel = a.risk && a.risk.level;
                const h = v2
                    ? approval.hash(a.action.name, a.action.args)
                    : crypto.createHash('sha256').update(a.action.name + '\u0000' + JSON.stringify(a.action.args || {})).digest('hex');
                const listKey = (!v2 || riskLevel === '中危') ? 'approvedCalls' : (riskLevel ? '' : 'legacyApprovedCalls');
                if (listKey) {
                    t[listKey] = t[listKey] || [];
                    if (!t[listKey].includes(h)) t[listKey].push(h);
                    if (t[listKey].length > 100) t[listKey] = t[listKey].slice(-100);
                }
            }
            const action = a.action && a.action.name ? `\n待执行动作：${a.action.name} ${JSON.stringify(a.action.args || {}).slice(0, 500)}（已获批准，直接执行该动作后继续）` : '';
            const approvalText = `人工审批结果：${approved ? '批准' : '拒绝'}「${a.question}」。${action}\n据此继续处理。`;
            if (session.isEnabled()) {
                session.append(t, { type: 'message', role: 'user', content: approvalText });
                loopRuntime.enqueueSteer(t, approvalText);   // D5：下一 step 边界由 worker 消费
            } else t.dialog.push({ role: 'user', content: approvalText });
            t.recoveryNote = dispatcher.continuationNote(t, '审批答复·接续执行');
            t.pendingRun = true;
            t.queuedAt = Date.now();
            dispatcher.dispatchQueue();
        }
    } else if (a.kind === 'budget') {
        // P2 预算耗尽「批准续跑」：+N 轮直接续执行，保留全部上下文，不重研判任务书
        if (!t || t.status !== 'open') { /* 工单已终态：仅记录答复 */ }
        else if (approved) {
            t.interventions = (t.interventions || 0) + 1;
            t.budget.maxRounds = Math.max(t.budget.maxRounds, t.roundsUsed || 0) + INTERVENTION_EXTRA_ROUNDS;
            audit.write({ type: '操作', user, detail: `批准 AI 工单「${t.title}」预算续跑：+${INTERVENTION_EXTRA_ROUNDS} 轮 → ${t.budget.maxRounds}（保留上下文直接续执行）`, result: 'success' });
            t.recoveryNote = dispatcher.continuationNote(t, `预算续跑（第 ${t.interventions} 次批准，+${INTERVENTION_EXTRA_ROUNDS} 轮）`);
            t.pendingRun = true;
            t.queuedAt = Date.now();
            dispatcher.dispatchQueue();
        } else {
            audit.write({ type: '操作', user, detail: `拒绝 AI 工单「${t.title}」预算续跑，工单保持受阻待处理`, result: 'success' });
            // 拒绝续跑也是本轮收尾：交 report 节点出终报（平台定态 blocked），不再派生新的待办
            const report = await reporter.exception(t, { status: 'blocked', reason: '预算耗尽，人工拒绝续跑，本轮就此收尾' }, null);
            ledger.pushReport(t, report);
        }
    } else if (a.kind === 'writeback_failed') {
        audit.write({ type: '操作', user, detail: `答复 AI 待办（writeback_failed）`, result: 'success' });
        if (t && t.status === 'open') writeback.doWriteback(t, { user }).catch(() => {});
    } else if (t && t.status === 'open') {
        if (!String(text || '').trim()) { a.status = 'open'; return { ok: false, message: '回答内容不能为空' }; }
        const answer = String(text).slice(0, 2000);
        t.interventions = (t.interventions || 0) + 1;
        t.budget.maxRounds = Math.max(t.budget.maxRounds, t.roundsUsed || 0) + INTERVENTION_EXTRA_ROUNDS;
        audit.write({ type: '操作', user, detail: `人工干预 AI 工单「${t.title}」（第 ${t.interventions} 次）：预算 +${INTERVENTION_EXTRA_ROUNDS} 轮 → ${t.budget.maxRounds}，回答：${answer.slice(0, 80)}`, result: 'success' });
        if (session.isEnabled()) {
            session.append(t, { type: 'message', role: 'user', content: `人工回答：${answer}` });
            loopRuntime.enqueueSteer(t, `人工回答：${answer}`);
        } else t.dialog.push({ role: 'user', content: `人工回答：${answer}` });
        await assessment.reviseTicketOnIntervention(t, answer);
        t.recoveryNote = dispatcher.continuationNote(t, '人工干预·接续执行');
        t.pendingRun = true;
        t.queuedAt = Date.now();
        dispatcher.dispatchQueue();
    }
    store.persist();
    broadcast('attention', { ticketId: a.ticketId, attentionId: a.id });
    return { ok: true };
}

/** 人工验收 ready（D19：验收是把关位，验收后才回写 ITSM） */
async function acceptTicket(id, user = '-') {
    const t = store.find('aiTickets', id);
    if (!t) return { ok: false, message: '工单不存在' };
    if (t.status !== 'open') return { ok: false, message: '工单已结束' };
    if (ledger.stageOf(t) !== 'person/review') return { ok: false, message: '仅「待人工验收」的工单可验收' };
    // 旧版本可能把未核验的降级报告标为 ready；验收、回写前复核同一份证据。
    if (!reporter.canReview(t, ledger.latestReport(t))) {
        audit.write({ type: '操作', user, detail: `人工验收 AI 工单「${t.title}」被拒绝：报告缺少可核验证据`, result: 'failed' });
        return { ok: false, message: '报告缺少可核验的执行证据，请重新提交报告或补充核查后再验收' };
    }
    audit.write({ type: '操作', user, detail: `人工验收 AI 工单「${t.title}」`, result: 'success' });
    const wb = writeback.getWriteback();
    if (!wb.enabled) {
        ledger.endTicket(t, 'accepted');
        return { ok: true, writeback: { status: 'none' } };
    }
    const r = await writeback.doWriteback(t, { user });
    if (r.ok) {
        ledger.endTicket(t, 'accepted');
    }
    // 失败：doWriteback 已落 attention(writeback_failed)，工单停在 person/answer
    return { ok: r.ok, writeback: t.writeback, message: r.ok ? undefined : r.message };
}

// Object.assign 而非整体替换：与 dispatcher/writeback 循环 require，须保持 exports 对象引用同一
Object.assign(module.exports, { listAttention, addAttention, answerAttention, acceptTicket });
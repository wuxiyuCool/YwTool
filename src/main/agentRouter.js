/**
 * D 线 Router 门面：对外公共 API 不变，实现拆分至 agent/ 子模块
 * ------------------------------------------------------------------
 *   agent/ticketLedger  工单账本：创建/确认/续派/删除 + 阶段视图 + scope 冻结
 *   agent/assessment    研判层：接单研判 + 派单任务书 + 干预修订（route 的模型职责）
 *   agent/dispatcher    派工执行：worker slot + 队列 + 执行回合 + 巡检 + 重启恢复
 *   agent/attention     人工介入：attention 队列 + 答复路由 + 人工验收
 *   agent/writeback     ITSM 回写适配器（D19）
 * 子模块间循环 require 一律 Object.assign(module.exports) 保持引用同一，调用期求值。
 */
const store = require('./store');
const { agentCfg } = require('./agent/shared');
const ledger = require('./agent/ticketLedger');
const assessment = require('./agent/assessment');
const dispatcher = require('./agent/dispatcher');
const attention = require('./agent/attention');
const writeback = require('./agent/writeback');
const reporter = require('./agent/reporter');

/* ---------------- 工作台状态（聚合视图） ---------------- */

function state() {
    const cfg = agentCfg();
    const tickets = store.list('aiTickets');
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    const recent = tickets.filter(t => new Date(t.createdAt).getTime() >= dayAgo);
    const count = fn => recent.filter(fn).length;
    return {
        ok: true,
        routerMode: cfg.routerMode, agentEnabled: cfg.enabled, execMode: cfg.execMode,
        routerProfileId: cfg.routerProfileId, workerProfileId: cfg.workerProfileId,
        capacity: cfg.workerSlots, reserved: 1,
        slots: [...dispatcher._slots.entries()].map(([id, s]) => {
            const t = store.find('aiTickets', s.ticketId);
            return { slotId: id, ticketId: s.ticketId, title: t ? t.title : '', profileName: s.cfg.profileName || s.cfg.model, rounds: t ? t.roundsUsed : 0, startedAt: t ? t.assignment.startedAt : 0 };
        }),
        counts24h: {
            created: recent.length,
            ready: count(t => { const r = ledger.latestReport(t); return r && r.status === 'ready'; }),
            blocked: count(t => { const r = ledger.latestReport(t); return r && r.status === 'blocked'; }),
            failed: count(t => { const r = ledger.latestReport(t); return r && r.status === 'failed'; }),
            ended: count(t => t.status === 'ended')
        },
        attentionOpen: ledger.openAttention().length,
        triggersPending: store.list('aiTriggers').filter(t => t.status === 'pending').length,
        writeback: writeback.publicWriteback()
    };
}

module.exports = {
    tick: dispatcher.tick, init: dispatcher.init,
    stageOf: ledger.stageOf, freezeScope: ledger.freezeScope,
    parseAssessment: assessment.parseAssessment, parseBrief: assessment.parseBrief,
    listTickets: ledger.listTickets, getTicket: ledger.getTicket, deleteTicket: ledger.deleteTicket,
    listAttention: attention.listAttention, state,
    manualTicket: ledger.manualTicket, acceptTrigger: ledger.acceptTrigger,
    proposeTicket: ledger.proposeTicket, confirmTicket: ledger.confirmTicket,
    dropTicket: ledger.dropTicket, followUpTicket: ledger.followUpTicket,
    stopTicket: dispatcher.stopTicket, retryTicket: dispatcher.retryTicket,
    regenerateReport: reporter.regenerate,
    answerAttention: attention.answerAttention, acceptTicket: attention.acceptTicket,
    getWriteback: writeback.publicWriteback, saveWriteback: writeback.saveWriteback,
    doWriteback: writeback.doWriteback, wbPayload: writeback.wbPayload,
    _slots: dispatcher._slots, _resetForTest: dispatcher._resetForTest
};
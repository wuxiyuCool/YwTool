/**
 * Agent 派工域共享工具：广播 + 配置读取
 * 各子模块（ledger/assessment/dispatcher/attention/writeback）共用，避免重复定义。
 */
const ai = require('../ai');

function broadcast(kind, payload = {}) {
    try { require('../scheduler').broadcast('agent:updated', { kind, ...payload }); } catch { /* 窗口未就绪 */ }
}

const agentCfg = () => ai.getAgentConfig();

/** 人工干预一次为当前工单追加的工具轮次 */
const INTERVENTION_EXTRA_ROUNDS = 10;

module.exports = { broadcast, agentCfg, INTERVENTION_EXTRA_ROUNDS };
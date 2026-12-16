/**
 * P3 · 循环控制（turn/step 边界策略）—— loopV2 由 runtime/session.isEnabled() 统一旗标
 * ------------------------------------------------------------------
 * 纯逻辑，不依赖 electron。chatAgent 主循环在 turn 边界调用本模块：
 *   - refreshSystem(convo, prevSys, makeSys) 重读 execMode 并重建 convo[0]（保留 preamble）
 *   - enqueueSteer / consumeSteer            人工答复入队，下一 step 边界消费
 *
 * V1（flag 关闭）路径完全不调用本模块 —— 保持回合初快照与直接 push。
 */
const session = require('./session');

const isEnabled = () => session.isEnabled();

/** 从 store 重读当前 execMode（运行中切换立即生效）；不可用时回落 fallback */
function readExecMode(fallback) {
    try {
        const raw = require('../store').get('aiAgent') || {};
        const m = raw.execMode;
        if (['approve', 'observe', 'auto'].includes(m)) return m;
        if (typeof raw.execApproval === 'boolean') return raw.execApproval ? 'approve' : 'auto';
    } catch (e) { /* store 不可用时按冻结值 */ }
    return fallback;
}

/**
 * turn 边界重建置顶 system：只替换主提示词段，保留界面 preamble。
 * @param {Array} convo 会话数组（首条必为合并后的 system）
 * @param {string} prevSys 上一回合的主 system 文本
 * @param {(mode:string)=>string} makeSys 用新 execMode 重建主 system 的工厂
 * @returns {boolean} 是否真的重建了
 */
function refreshSystem(convo, prevSys, makeSys) {
    if (!Array.isArray(convo) || !convo.length || convo[0].role !== 'system') return false;
    if (!isEnabled()) return false;
    const mode = readExecMode(null);
    if (!mode) return false;
    const nextSys = makeSys(mode);
    if (nextSys === prevSys) return false;
    const cur = String(convo[0].content || '');
    const preamble = cur.startsWith(prevSys) ? cur.slice(prevSys.length) : '';
    convo[0] = { ...convo[0], content: nextSys + preamble };
    return true;
}

/** 人工答复入队（挂工单或任意对象） */
function enqueueSteer(target, text) {
    if (!target || typeof target !== 'object') return;
    if (!Array.isArray(target.steerQueue)) target.steerQueue = [];
    const s = String(text || '').trim();
    if (s) target.steerQueue.push(s);
}

/** 下一 step 边界消费：把队列里的答复插到用户消息之后，返回新消息数组（不改入参）。
 *  去重：convo 已含同文本（V2 下 attention 同步写进 events）时不再重复注入。 */
function consumeSteer(target, messages) {
    const out = Array.isArray(messages) ? messages.slice() : [];
    if (!target || !Array.isArray(target.steerQueue) || !target.steerQueue.length) return out;
    const pending = target.steerQueue.splice(0);
    for (const text of pending) {
        if (out.some(m => m && m.role === 'user' && String(m.content || '') === text)) continue;
        out.push({ role: 'user', content: text });
    }
    return out;
}

/** 当前队列快照（只读，供调试/测试） */
const peekSteer = target => (target && Array.isArray(target.steerQueue)) ? target.steerQueue.slice() : [];

module.exports = {
    isEnabled, readExecMode, refreshSystem,
    enqueueSteer, consumeSteer, peekSteer
};

/**
 * 修复方案 1: 拆分 shared.js 以打破循环依赖
 * 新建：src/main/agent/eventBus.js
 */

let broadcaster = null;

/**
 * 注册广播器函数（由 session.js 在启动时调用）
 */
function setBroadcaster(fn) {
  broadcaster = fn;
}

/**
 * 广播 agent 事件（惰性调用 scheduler，避免直接 require）
 */
function broadcast(kind, payload = {}) {
  if (broadcaster) {
    try {
      broadcaster('agent:updated', { kind, ...payload });
    } catch (err) {
      // 窗口可能未就绪，忽略
      console.debug('Broadcast failed (window may not be ready):', err.message);
    }
  }
}

module.exports = {
  broadcast,
  setBroadcaster,
};

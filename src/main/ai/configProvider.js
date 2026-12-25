/**
 * 配置提供者模块 - 避免 shared.js 直接 require ai
 * 新建：src/main/ai/configProvider.js
 */

/**
 * 获取 agent 配置（隔离 AI 模块依赖）
 * 避免在 shared.js 中顶层 require ai，导致循环
 */
function getAgentConfig() {
  // 延迟加载，避免循环依赖
  const ai = require('./index');
  return ai.getAgentConfig();
}

module.exports = {
  getAgentConfig,
};

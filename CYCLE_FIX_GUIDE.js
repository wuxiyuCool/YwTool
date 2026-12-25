/**
 * 修复指南：更新所有 agent 子模块以使用新的事件总线
 *
 * 这个文件展示如何修改每个 agent 模块来打破循环依赖。
 * 应用这些更改后，循环依赖应该消除。
 */

// ============================================================================
// BEFORE: src/main/agent/approval.js (有循环依赖)
// ============================================================================
// const { broadcast, agentCfg } = require('./shared');  // shared 中有 require '../ai' 和 require '../scheduler'
//
// function someFunction() {
//   const config = agentCfg();  // 这会触发 AI 加载
//   broadcast('approval:complete', {});  // 这会触发 scheduler 加载
// }

// ============================================================================
// AFTER: src/main/agent/approval.js (修复后)
// ============================================================================
// const { broadcast } = require('./eventBus');  // 只依赖 eventBus，它没有顶层 require
// const { INTERVENTION_EXTRA_ROUNDS } = require('./shared');  // 仅纯常量
// const { getAgentConfig } = require('../ai/configProvider');  // 延迟加载
//
// function someFunction() {
//   const config = getAgentConfig();  // 延迟加载，避免循环
//   broadcast('approval:complete', {});  // 通过 setBroadcaster 注册的函数
// }

// ============================================================================
// REQUIRED: src/main/runtime/session.js (初始化时注册广播器)
// ============================================================================
// const eventBus = require('../agent/eventBus');
// const scheduler = require('../scheduler');
//
// // 在 session 初始化时调用
// function initializeAgent() {
//   // 注册广播器（这里不会形成循环，因为 eventBus 没有依赖 scheduler）
//   eventBus.setBroadcaster((kind, payload) => {
//     try {
//       scheduler.broadcast(kind, payload);
//     } catch (err) {
//       console.debug('Scheduler broadcast failed:', err.message);
//     }
//   });
//
//   // ... 其他初始化代码
// }

// ============================================================================
// 修改清单
// ============================================================================

const MODIFICATIONS = [
  {
    file: 'src/main/agent/approval.js',
    changes: [
      {
        old: "const { broadcast, agentCfg } = require('./shared');",
        new: `const { broadcast } = require('./eventBus');
const { getAgentConfig } = require('../ai/configProvider');
const { INTERVENTION_EXTRA_ROUNDS } = require('./shared');`,
      },
      {
        pattern: 'agentCfg()',
        replacement: 'getAgentConfig()',
      },
    ],
  },
  {
    file: 'src/main/agent/assessment.js',
    changes: [
      {
        old: "const { agentCfg, broadcast, INTERVENTION_EXTRA_ROUNDS } = require('./shared');",
        new: `const { broadcast } = require('./eventBus');
const { getAgentConfig } = require('../ai/configProvider');
const { INTERVENTION_EXTRA_ROUNDS } = require('./shared');`,
      },
    ],
  },
  {
    file: 'src/main/agent/attention.js',
    changes: [
      {
        old: "const { broadcast, INTERVENTION_EXTRA_ROUNDS } = require('./shared');",
        new: `const { broadcast } = require('./eventBus');
const { INTERVENTION_EXTRA_ROUNDS } = require('./shared');`,
      },
    ],
  },
  {
    file: 'src/main/agent/dispatcher.js',
    changes: [
      {
        old: "const { broadcast, agentCfg, INTERVENTION_EXTRA_ROUNDS } = require('./shared');",
        new: `const { broadcast } = require('./eventBus');
const { getAgentConfig } = require('../ai/configProvider');
const { INTERVENTION_EXTRA_ROUNDS } = require('./shared');`,
      },
    ],
  },
  {
    file: 'src/main/agent/reporter.js',
    changes: [
      {
        old: "const { agentCfg, broadcast } = require('./shared');",
        new: `const { broadcast } = require('./eventBus');
const { getAgentConfig } = require('../ai/configProvider');`,
      },
    ],
  },
  {
    file: 'src/main/runtime/session.js',
    changes: [
      {
        after: 'function initialize()',
        insert: `
  // 注册 agent 广播器
  const eventBus = require('../agent/eventBus');
  const scheduler = require('../scheduler');
  eventBus.setBroadcaster((kind, payload) => {
    try {
      scheduler.broadcast(kind, payload);
    } catch (err) {
      // 窗口可能未就绪
    }
  });
`,
      },
    ],
  },
];

module.exports = { MODIFICATIONS };

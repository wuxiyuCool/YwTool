# SgTool 知识图谱修复方案

## 执行摘要

基于图谱分析发现的 5 个关键问题，该方案涵盖**立即修复**、**中期重构**和**长期优化**，预计需要 **3-4 周**时间。

---

## 问题 1: 循环依赖（P1 - 立即修复）

### 现状分析

```
根本原因（主三角形）：
  shared.js → scheduler.js → agentRouter.js → shared.js

衍生的 132 个循环链：
  - 3-cycle: shared.js → scheduler.js → agentRouter.js
  - 4-cycle: approval.js → scheduler.js → agentRouter.js → dispatcher.js
  - 4-cycle: approval.js → scheduler.js → agentRouter.js → attention.js
  ... 等 129 个

受影响的文件：
  approval.js, assessment.js, attention.js, dispatcher.js, 
  reporter.js, writeback.js, ticketLedger.js
```

### 根本原因

**shared.js 文件设计缺陷**：
- 在顶层 require `../ai`
- `broadcast()` 函数中 require `../scheduler`（惰性 require）
- 被多个 agent 子模块依赖

**ai.js 链**：
- ai.js → agentTools.js → scheduler.js → agentRouter.js
- agentRouter.js 顶层 require shared.js → 形成闭合圈

### 修复方案

#### 步骤 1: 拆分 shared.js（1 天）

```javascript
// src/main/agent/shared.js - 仅保留纯静态配置
const INTERVENTION_EXTRA_ROUNDS = 10;
module.exports = { INTERVENTION_EXTRA_ROUNDS };

// 新建：src/main/agent/eventBus.js - 广播逻辑隔离
let broadcaster = null;
function setBroadcaster(fn) { broadcaster = fn; }
function broadcast(kind, payload = {}) {
  if (broadcaster) broadcaster('agent:updated', { kind, ...payload });
}
module.exports = { broadcast, setBroadcaster };

// 新建：src/main/ai/configProvider.js - 配置读取隔离
function getAgentConfig() {
  return require('../ai').getAgentConfig();
}
module.exports = { getAgentConfig };
```

#### 步骤 2: 更新所有 agent 子模块（2 天）

```javascript
// src/main/agent/approval.js (before)
const { broadcast, agentCfg } = require('./shared');

// src/main/agent/approval.js (after)
const { broadcast } = require('./eventBus');
const { INTERVENTION_EXTRA_ROUNDS } = require('./shared');
const { getAgentConfig } = require('../ai/configProvider');

// 注册广播器（在 src/main/runtime/session.js 中初始化）
```

#### 步骤 3: 注册广播器（1 天）

在 `src/main/runtime/session.js` 的初始化代码中：

```javascript
const eventBus = require('../agent/eventBus');
const scheduler = require('../scheduler');

eventBus.setBroadcaster((kind, payload) => {
  try { scheduler.broadcast(kind, payload); } catch { /* 窗口未就绪 */ }
});
```

### 验证

```bash
# 检查是否消除循环
node -e "
  const fs = require('fs');
  const files = fs.readdirSync('src/main/agent').filter(f => f.endsWith('.js'));
  const deps = {};
  files.forEach(f => {
    const content = fs.readFileSync(\`src/main/agent/\${f}\`, 'utf8');
    deps[f] = (content.match(/require\('.\/\w+'\)/g) || [])
      .map(r => r.match(/\.\/(\w+)/)[1] + '.js');
  });
  
  // 检查循环
  function hasCycle(start, current, path, visited) {
    for (const next of deps[current] || []) {
      if (next === start && path.length > 1) return path + ' -> ' + start;
      if (!visited.has(next)) {
        visited.add(next);
        const result = hasCycle(start, next, path + ' -> ' + next, visited);
        if (result) return result;
        visited.delete(next);
      }
    }
    return null;
  }
  
  for (const start of Object.keys(deps)) {
    const cycle = hasCycle(start, start, start, new Set([start]));
    if (cycle) console.log('CYCLE FOUND:', cycle);
  }
"
```

**预期结果**: 输出应为空（无循环）

---

## 问题 2: Agent Runtime 超低内聚度（P2 - 中期）

### 现状

- **282 个节点**，内聚度仅 **0.007**（应该 ≥ 0.5）
- 表现为一个"垃圾抽屉"，包含多个不相关的功能

### 根本原因

通过图谱节点分布分析，Agent Runtime Community 包含：
- Session 管理逻辑
- LLM 交互接口
- 工具执行
- 错误分类
- 报告生成
- 多个 UI 层

### 修复方案：模块化拆分

#### 模块划分（架构层面）

```
src/main/runtime/
├── session.js              [当前] ✓ 单一职责
├── systemPrompt.js         [当前] ✓ 单一职责
├── loop.js                 [当前] - 移出并拆分

src/main/ai/
├── llm/protocol.js         [搬迁] - LLM 通信协议
├── llm/request.js          [搬迁] - 请求构造
├── tools/executor.js       [新建] - 工具执行
└── tools/registry.js       [新建] - 工具注册表

src/main/agent/
├── errorClassifier.js      [搬迁] - 错误分类单独模块
├── reporter.js             [搬迁] - 报告生成单独模块
└── approval.js             [搬迁] - 审批单独模块

src/renderer/
├── aiPanel.js              [重构] - 仅负责 UI 渲染
└── components/
    ├── ApprovalQueue.js    [新建] - 审批队列 UI
    └── AgentBoard.js       [新建] - Agent 状态面板
```

#### 步骤 1: 创建工具执行模块（2 天）

```javascript
// src/main/ai/tools/executor.js
const crypto = require('crypto');

class ToolExecutor {
  constructor() {
    this.registry = new Map();
  }
  
  register(toolName, handler) {
    this.registry.set(toolName, handler);
  }
  
  async execute(toolName, args) {
    const handler = this.registry.get(toolName);
    if (!handler) throw new Error(`Tool not registered: ${toolName}`);
    return handler(args);
  }
}

module.exports = ToolExecutor;
```

#### 步骤 2: 拆分 LLM 协议（2 天）

```javascript
// src/main/ai/llm/protocol.js - 仅负责协议转换
function buildRequestPayload(systemPrompt, messages, tools, params) {
  return {
    model: params.model,
    system: systemPrompt,
    messages: messages,
    tools: tools.map(t => ({ name: t.name, ...t })),
    max_tokens: params.maxTokens,
  };
}

module.exports = { buildRequestPayload };
```

#### 步骤 3: 分离错误分类（1 天）

```javascript
// src/main/agent/errorClassifier.js - 独立模块
const PATTERNS = {
  AUTH: /unauthorized|forbidden|403|401/i,
  TIMEOUT: /timeout|timed out|ETIMEDOUT/i,
  NETWORK: /econnrefused|enotfound|network/i,
};

function classify(error) {
  for (const [type, pattern] of Object.entries(PATTERNS)) {
    if (pattern.test(error.message)) return type;
  }
  return 'UNKNOWN';
}

module.exports = { classify, PATTERNS };
```

### 验证

运行后预期内聚度 > 0.4（通过调用 graphify）

---

## 问题 3: 超级节点/桥梁节点超载（P3 - 长期）

### 现状

```
Top bridging nodes:
  1. xterm.mjs        [953 edges]  ← UI 库污染
  2. constructor()    [187 edges]  ← 超载的初始化
  3. toast()          [122 edges]  ← 通知系统耦合太深
  4. esc()            [118 edges]  ← 转义逻辑分散
```

### 修复方案

#### 解决 xterm.mjs 污染（2 天）

问题：xterm 是第三方 UI 库，不应该有 953 条业务逻辑的边。

```javascript
// 新建：src/renderer/terminal/terminalAdapter.js
// 隔离 xterm 操作，业务逻辑通过 adapter 间接调用

class TerminalAdapter {
  constructor(xterm) {
    this.term = xterm;
  }
  
  write(text) { this.term.write(text); }
  writeln(text) { this.term.writeln(text); }
  onData(handler) { this.term.onData(handler); }
}

module.exports = TerminalAdapter;
```

#### 解决 constructor() 超载（2 天）

问题：初始化器承载了太多职责。

```javascript
// 拆分初始化流程
class AppInitializer {
  async initialize() {
    await this.loadConfig();
    await this.connectDatabase();
    await this.startAgent();
    await this.renderUI();
  }
  
  async loadConfig() { /* 仅配置 */ }
  async connectDatabase() { /* 仅 DB */ }
  async startAgent() { /* 仅 Agent */ }
  async renderUI() { /* 仅 UI */ }
}
```

#### 解决 toast() 和 esc() 耦合（2 天）

```javascript
// 新建：src/renderer/notify/notificationService.js
class NotificationService {
  success(msg) { /* 通知逻辑 */ }
  error(msg) { /* 错误通知 */ }
  warning(msg) { /* 警告通知 */ }
}

// 新建：src/main/util/escaping.js
function escapeHtml(str) { /* 转义逻辑 */ }
function escapeShell(str) { /* Shell 转义 */ }
```

### 验证后预期

- xterm.mjs 边数 < 50（仅 UI 操作）
- constructor() 边数 < 20（仅初始化协调）
- 新模块边数均匀分布

---

## 问题 4: 推理关系验证（P4 - 并行）

### 验证计划

555 个推理边（8%），置信度都是 85%。需要采样验证。

```bash
# 选择高风险推理边进行验证
grep -n "agent-review.cjs" src/main/agent/reporter.js  # 验证 agent-review 连接
grep -n "tail()" outputs/agent-review.cjs             # 验证 tail 自引用

# 对于 setup() 的所有 48 个推理引用
grep -n "setup()" src/main/handlers/*.js | wc -l
```

#### 操作步骤

1. **采样 20 个高优先级推理边**
2. **用 grep/ag 确认代码中是否真实存在**
3. **记录虚假连接**
4. **用虚假连接作为反馈改进 LLM 提示**

### 预期结果

- 虚假率 < 5%（即 > 95% 准确）
- 记录下虚假模式，改进下次提取

---

## 问题 5: 死代码识别（P5 - 清理）

### 现状

- **652 个孤立节点**（≤1 条边）
- 主要来自 xterm.mjs 的未使用 API

### 清理策略

#### 步骤 1: 导出孤立节点列表（1 天）

```bash
# 生成可删除代码报告
python3 << 'DEADCODE'
import json
from pathlib import Path

graph = json.loads(Path('graphify-out/graph.json').read_text())
edges = graph.get('links', [])
nodes = {n['id']: n for n in graph['nodes']}

# 计算每个节点的度数
degree = {}
for link in edges:
    for key in ['source', 'target']:
        node_id = link.get(key)
        degree[node_id] = degree.get(node_id, 0) + 1

# 找出孤立节点
isolated = [n for n in graph['nodes'] if degree.get(n['id'], 0) <= 1]

# 按文件分组
by_file = {}
for node in isolated:
    source_file = node.get('source_file', 'unknown')
    if source_file not in by_file:
        by_file[source_file] = []
    by_file[source_file].append(node['label'])

# 生成报告
print("# Dead Code Report\n")
for file, nodes in sorted(by_file.items()):
    if len(nodes) > 10:  # 只关注 > 10 个孤立节点的文件
        print(f"\n## {file} ({len(nodes)} candidates)")
        for n in nodes[:5]:
            print(f"  - {n}")
        if len(nodes) > 5:
            print(f"  ... and {len(nodes) - 5} more")

DEADCODE
```

#### 步骤 2: 验证和删除（3 天）

```bash
# 对于每个候选死代码：
# 1. 确认 grep 无引用
# 2. 在测试中运行检查不会崩溃
# 3. 从代码中删除

# 示例：删除 xterm.mjs 未使用 API
grep -r "activateAltBuffer\|activateNormalBuffer\|addDigit" src/ --include="*.js"
# 如果无结果，则删除这些函数定义
```

---

## 执行时间表

| 阶段 | 任务 | 周期 | 优先级 |
|------|------|------|--------|
| **第 1 周** | 破除循环依赖 | 3-4 天 | P1 🔴 |
| | 验证推理边 | 1 天 | P4 🔵 |
| **第 2-3 周** | 拆分 Agent Runtime | 7 天 | P2 🟠 |
| | 分离 LLM 协议 | 2 天 | P2 🟠 |
| **第 4 周** | 解耦超级节点 | 3 天 | P3 🟡 |
| | 死代码清理 | 2 天 | P5 🟢 |
| **验证** | 运行测试 + 重新生成图谱 | 1 天 | - |

---

## 验证检查清单

完成后需要验证：

- [ ] `npm test` 全部通过
- [ ] 无导入循环（运行循环检查脚本）
- [ ] `graphify --update` 生成的新图谱：
  - [ ] 循环数 < 5
  - [ ] Agent Runtime 内聚度 > 0.4
  - [ ] 顶级节点度数 < 100
  - [ ] 推理边数保持 ≈ 8%
  - [ ] 孤立节点数 < 100

---

## 预期收益

| 指标 | 现状 | 目标 | 收益 |
|------|------|------|------|
| 循环依赖 | 132 个 | < 5 个 | 初始化稳定性 |
| Agent Runtime 内聚度 | 0.007 | > 0.4 | 可维护性 |
| 顶级节点度数 | 953 | < 100 | 低耦合 |
| 孤立节点 | 652 个 | < 50 个 | 代码整洁 |
| 测试覆盖 | ? | > 70% | 可靠性 |

---

## 风险和缓解

| 风险 | 概率 | 缓解 |
|------|------|------|
| 重构引入新 bug | 中 | 完整的测试套件 + 分阶段合并 |
| 性能退化 | 低 | 基准测试对比 |
| 循环移除不完整 | 中 | 自动化循环检查 + 人工验证 |
| 团队冲突合并 | 中 | 分支策略 + 代码审查 |


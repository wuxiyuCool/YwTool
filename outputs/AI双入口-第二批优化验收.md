# AI 双入口｜第二批后端验收 · 2026-12-16

## 行为变化

1. `src/main/ai.js`：工具 V2 在一次 chatAgent 内按工具名与规范化参数识别已经失败的请求，再次出现时给出 REPEATED_FAILURE，不再调用工具。改参仍走原审批和权限。不同用户、不同会话不共用失败记录。终态报告后未执行的调用均补跳过回执；onStep 引起的取消在实际执行前再次检查。
2. `src/main/agent/dispatcher.js`、`src/main/runtime/session.js`：会话 V2 在执行前持久化调用批次。重启检测到活跃工单末批缺少回执时，为缺口补 TOOL_OUTCOME_UNKNOWN、暂停自动重派，转人工核查。已有成功回执不覆盖。不确定不等于失败，也不等于已执行。旧版回退不启用新恢复逻辑。
3. `src/main/ai.js`：超过 4000 字符的工具结果不再从原始 JSON 中间硬截断。保留执行状态、演练标记和首尾摘录，在有限长度内重新序列化，让原有报表门禁可以解析。未保留的中段仍不能作为引用依据。

## 离线验证

六项新增断言修改前均失败，修改后均通过。使用已有 Node 22.22.2，模拟模型、工具及重启，未访问真实生产环境。

|测试|通过|
|---|---:|
|.workbuddy/tmp-loop-test.js|19/19|
|.workbuddy/tmp-agent-router-test.js（默认 / 关闭会话 V2）|241/241；239/239|
|.workbuddy/tmp-ai-protocol-test.js|214/214|
|.workbuddy/tmp-session-test.js|23/23|
|.workbuddy/p0-report-contract.cjs|26/26|
|.workbuddy/p1-window.cjs|4/4|
|outputs/agent-review.cjs|5/5|
|.workbuddy/channel-check.js|7/7|
|源文件独立语法解析|102/102|

## 剩余边界

- 防重范围为单次运行中明确失败的同参调用，不是跨会话、跨机器的全局幂等。已执行成功的只读检查仍可再次查询。人工重新发起仍须先核实前次结果。
- 为减少重启盲重放，每个工单工具批次新增一次同步写盘；大库下主进程耗时尚未实测。进程内模拟重启不是强制断电试验。
- 尚未完成按每条验收标准核对证据、错误分类与有限自动纠错、真实脱敏任务返工率对照。没有端到端提速或线上缺陷率下降结论。
- 保留工作副本原有修改；未改前端、未提交。runtime/session.js 原为未跟踪文件，发布时须纳入。

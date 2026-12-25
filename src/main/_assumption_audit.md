# 代码假设审计：d:\code\code\js\electron\SgTool\src\main\runtime

## 四原则风险分（0=安全，100=高风险需先验证）
- ① 静默假设：**100**
- ② 代码过度生长：**0**
- ③ 附带修改：**N/A（未提供 diff）**
- ④ 无验证完成：**30**

## 闸口建议
**HOLD_AND_VERIFY** — HOLD_AND_VERIFY：存在高假设风险原则，先读源码/文档证伪关键假设再继续

## 发现清单
### ① 静默假设（6 项）
- src\main\runtime\session.js: 代码含假设性措辞「*  flag 两侧门禁全绿后已切默认开；回退用 SGOPS_LOOP_V」需显式核实
- src\main\runtime\session.js: 代码含假设性措辞「) { /* store 不可用时按默认 */ }     return D」需显式核实
- src\main\runtime\session.js: 代码含假设性措辞「olean}} opts 投影上限（默认 DIALOG_KEEP，钉首条）」需显式核实
- src\main\runtime\systemPrompt.js: 代码含假设性措辞「both', text: '终端会话可能被用户手动嵌套 ssh 跳转到其它机」需显式核实
- src\main\runtime\tools.js: 代码含假设性措辞「禁在 flag 开/关两侧全绿后已切默认开；回退用 SGOPS_TOOLS_」需显式核实
- src\main\runtime\tools.js: 代码含假设性措辞「h { /* store 不可用时按默认 */ }     return D」需显式核实

### ④ 无验证完成（1 项）
- 目录 runtime 缺测试文件（test_*/_test./spec.），完成无证据

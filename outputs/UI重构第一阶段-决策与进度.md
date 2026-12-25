# UI 重构 · 决策与进度台账

> **本文件是 UI 重构的唯一进度真相源。** 每次开工先读这里，不要重新推导。
> 需求文档：`.workbuddy/reports/2026-12-11-审批与AgentRuntime重构-需求文档.md`（Agent 侧，与本任务无关）
> 分支：`ui/refactor-2026-12-15`（从 `main` 切出，未提交）

---

## 当前续作点（2026-12-15）

**第一阶段：7/7 个计划项的代码与自动化验收完成；样板页 3/3。全量迁移：3/18 页（17%），真实 Electron 验收尚未执行。**

- 数据库配置：`pages/dbconfig.js`，保留驱动提示、筛选与搜索、增改、详情补拉、测试、启停、删除、SQL 跳转及导入导出。保存并测试先检查保存结果；失败不发起连接。新增 `.workbuddy/page-dbconfig-test.js`。
- 用户与权限：`pages/users.js`，保留账号增改删、启停、按角色保存、开关、恢复默认和个人覆写。读取权限失败时阻止保存而不回填默认草稿。新增 `.workbuddy/page-users-test.js`。
- `kit/form.js` 修复 label 与控件 ID 不匹配。权限、路由和后端接口未改。
- 样板页源码行数（去除末尾空白后以 HEAD 对比）：主机 346→431，数据库 510→246，用户 439→215，合计 1,295→892（约 -31%），**不含共享内核和 CSS；不代表全前端净减**。缺陷下降 90% 仍无可比较的缺陷基线，不能宣称达成。
- 已有门禁结果见 `.workbuddy/ui-gates-latest.txt`、`.workbuddy/ui-syntax-latest.txt`、`.workbuddy/ui-users-latest.txt`。其中首轮全量语法短超时的 `exit=null` 由单独执行 `status=0` 覆盖；用户页随后另通过语法检查与冒烟。
- 下次从剩余 15 页的迁移开始，不重做样板页；建议先验收样板页真实窗口（窄窗、常规、宽窗、键盘路径），再迁移服务器域同类列表页。共享路由、权限、网络安全和 Agent 行为不能作为界面改造的附带变更。

## 一、任务目标（老板原话）

> 后端弄完了，现在对 UI 进行调整。用顶尖的 UI 设计修改界面，**前端代码 bug 减少 90%**，
> **代码量巨幅减少**，**符合人脑使用习惯（通过界面层级实现）**，并且**保留所有功能**。

## 二、老板已拍板的三项决策（2026-12-15）

| # | 决策点 | 选定方案 |
|---|---|---|
| 1 | 改造节奏 | **先内核 + 3 个样板页，再分批迁移剩余 15 页**。每批可单独回滚 |
| 2 | 视觉方向 | **保持现有调性，做体系化精修**（深色侧栏 + 浅色内容区）。不换新视觉语言，不加深色模式 |
| 3 | 交互范式 | **列表 → 右侧抽屉详情/编辑**。不遮挡列表，可连续点不同行对比 |

## 三、改造前基线（实测，非估算）

| 指标 | 数值 |
|---|---|
| 渲染进程代码 | 28 文件 / **18,068 行** / 18 页面 |
| `querySelector` | 971 次 |
| `addEventListener` | 354 次 |
| `innerHTML =` | 234 次 |
| 内联 `style="..."` | 543 处 |
| 模块级 `let`（跨页残留状态） | 167 个 |
| `window.confirm` | 36 处 |
| 手写 modal 开关 | 63 处 |
| CSS | main.css 2,801 行 / 378 类，其中 32 类已死 |
| 旧 `pages/hosts.js` | 347 行 |

**Bug 的结构性根因**（不是"写得不小心"）：
1. 表格渲染 + 三态 + 弹窗开关 + 表单读写 + 搜索过滤 + 确认框 + 导出 CSV 这套逻辑**复制了 18 份**，改一处漏十七处。
2. 模块级 `let` 切页后不销毁 → 回到页面带着上次的编辑态与过滤词（真实 bug 类）。
3. `window.confirm` 在 Electron 下有已知焦点丢失问题（router.js 里那段 pointerdown 兜底就是为它打的补丁）。
4. 543 处内联样式让视觉一致性无从约束，层级感建立不起来。

---

## 四、设计系统（已完成）

### 设计命题：「精密仪器」
> 界面像一台校准过的仪表，而不是一张宣传页。

**四条硬规则**（改任何颜色前先读，定义在 `styles/tokens.css` 顶部）：
1. **层级靠明度，不靠阴影**。surface-0（app 底）→ surface-1（卡片）→ surface-2（浮层/抽屉）。阴影只留给真正悬浮的东西。
2. **强调色唯一**。青蓝只出现在主操作 / 当前态 / 焦点环三处；其它地方出现强调色就是噪音。
3. **状态用「色点 + 文字」**，不用整块色底徽章。降低扫视时的色块面积。
4. **机器数据一律等宽 + tabular-nums**（IP / 路径 / 命令 / 端口 / 时间 / 数字），让列能对齐着读。

### 界面五层（认知负荷规则，定义在 `kit/blocks.js` 顶部）
```
L1 页头   —— 我在哪、这页干什么、主动作在哪。整页只有一个主按钮
L2 概览   —— 最多 4 个数字。超过 4 个就不是概览，是列表
L3 主列表 —— 扫视区。列数 ≤7，机器数据等宽对齐
L4 抽屉   —— 聚焦区。点行进入，不遮挡列表
L5 确认   —— 危险动作的最后一道闸
```
每层信息量都在工作记忆上限（≤4 组）之内。

### 关键结论：状态不能只靠颜色编码
穷举了所有可行色值组合（`.workbuddy/tmp-search.txt`），在**三类色盲模拟下红/绿亮度比全部 <1.25** —— 数学上无解。
因此本系统**不假设颜色可分辨**，状态一律三重编码：**形状 + 文字 + 颜色**。
形状：● 成功 / ▲ 警告 / ■ 危险 / ○ 信息。

### 文件
- `src/renderer/styles/tokens.css`（330 行）—— OKLCH 语义色、三级字阶、间距/圆角/阴影/动效 token。
  **同时重定义 main.css 依赖的旧变量名**（`--primary`/`--bg`/`--card`/`--text-*`/`--border*`/`--radius*`/`--shadow-*`），
  因此未迁移的 15 个旧页面**零改动即可换肤**。
- `src/renderer/styles/kit.css`（861 行）—— 内核组件样式。**无裸十六进制色值**，全部走 token。
- `src/renderer/index.html` —— 已在 main.css 之前引入 tokens.css、之后引入 kit.css。

### 门禁
`.workbuddy/tokens-check.js`（168 行）—— 校验对比度（正文 ≥4.5:1、描边 ≥3:1）、
`--kt-*` 运行时变量 fallback、状态三重编码。**当前全绿。**

---

## 五、声明式 UI 内核 `src/renderer/kit/`（已完成，11 文件 / 1,660 行）

零依赖 ES 模块。**没有安装任何第三方包**（符合老板"不要瞎装东西"的规矩）。

| 文件 | 行数 | 职责 | 替代的旧代码 |
|---|---|---|---|
| `scope.js` | 112 | 页面作用域：状态/监听/定时器统一生命周期，`dispose()` 一次清干净 | 167 个模块级 `let` |
| `lifecycle.js` | 56 | 页面卸载 + 导航令牌（慢页面 mount 未完成被切走时不污染新页） | router 只 mount 不 unmount |
| `async.js` | 120 | `resource()` 三态 + **竞态 token 防护**；`action()` 忙碌态 | 20+ 处手写 try/catch + loadingRow/emptyRow |
| `escape.js` | 62 | `esc`/`escOr`/`html` 标签模板/`truncate`/`shortTime` | 散落的转义与手写拼接 |
| `status.js` | 40 | `status`/`statusOf`/`tag` —— 形状+文字+颜色三重编码 | 各页各写的徽章 |
| `table.js` | 280 | 列声明 → 渲染 + 三态 + 行点击 + 行操作 + 确认 + 忙碌态 + 局部 patchRow | 44 处 table-wrap、45 处 emptyRow、20 处 loadingRow |
| `form.js` | 247 | 字段声明 → 渲染 + 按 name 读写 + 校验 + 条件显隐 | 221 处 form-item、hosts 12 处赋值 + 10 处取值 |
| `drawer.js` | 267 | 右侧抽屉 + modal：Esc/遮罩/焦点陷阱/焦点归还/滚动锁/脏检查 | 30 处 modal-mask、63 处 classList open |
| `confirm.js` | 185 | `confirm`/`prompt` —— **栈式管理，只有栈顶响应键盘** | 36 处 `window.confirm`（修 Electron 焦点丢失） |
| `blocks.js` | 253 | `stats`/`toolbar`/`segmented`/`searchBox`/`notice`/`card`/`descList` | 各页手写的页头/工具栏/统计 |
| `index.js` | 38 | 统一出口 | — |

### 统一出口
```js
import { createScope, resource, table, form, drawer, confirm, status } from '../kit/index.js';
```

### 页面迁移标准结构
```js
export function render() { return '<div class="page"></div>'; }   // 只放骨架容器

export async function mount(root) {
    const scope = createScope();
    const host = root.querySelector('.page');

    const list = resource(() => api.hosts.list());
    const t = table(host, { columns: [...], actions: [...], onRowClick: openDetail });
    scope.defer(() => list.dispose());
    list.subscribe(() => t.update({ rows: list.data || [], loading: list.loading, error: list.error }));
    await list.load();

    return () => scope.dispose();      // router 切页时调用
}
```

### 门禁
`.workbuddy/kit-test.js`（1,545 行）+ `.workbuddy/dom-stub.js`（667 行，手写最小 DOM 桩）。
**301 项断言通过。** 覆盖：转义、状态三重编码、作用域销毁、三态与竞态、表单读写校验、
表格三态与行操作、确认框栈与焦点陷阱、抽屉生命周期、blocks、导出完整性、静态检查。

---

## 六、router 卸载钩子（已完成）

`src/renderer/router.js` 已接入 `createLifecycle()`：
- 切页前 `await life.leave()` 跑上一页的 `mount` 返回值 + 模块 `unmount` 导出。
- 每次导航发令牌；`mount` 期间被切走 → lifecycle 立刻跑 cleanup，**不登记、不污染新页**。
- 页面契约扩展为 `export { render(), mount(root), unmount?() }`（`unmount` 可选，向后兼容）。
- **pages 注册表结构未变，channel-check 第 5/6/7 项保持绿。**

---

## 七、样板页 1：主机管理（自动化验收通过）

`src/renderer/pages/hosts.js` —— **347 行 → 432 行**（功能更全，见下）。

### 层级实现
```
L1 页头   标题 + 唯一主动作「+ 添加主机」（另有次要动作「刷新状态」）
L2 概览   4 个数字：总数 / 在线 / 离线 / 未探测（统计全量，不受搜索影响）
L3 主列表 5 列扫视区：主机（名+标签+堡垒机标记）/ 地址（等宽）/ 登录（用户+认证方式）/ 状态 / 最近连接
          筛选条（搜索框）属于列表，不属于页头动作
L4 抽屉   点行进入编辑，560px，不遮挡列表
L5 确认   删除确认（带主机名与 IP）、未保存修改确认
```

### 功能保留清单（旧版功能一项不少）
搜索、刷新状态（并发探测）、单台测试连接、编辑、删除、堡垒机模板、
密码/密钥切换、标签、并发探测状态回填、只读权限拦截。

### 旧版没有、新版新增
- 点行直接编辑（抽屉），可连续点不同行对比
- **未保存修改保护**：切换主机 / Esc / 点遮罩关闭前先确认，不静默丢改动
- 搜索无结果时的空态带关键词
- 概览统计与列表筛选解耦

### 冒烟测试
`.workbuddy/page-hosts-test.js`（458 行）—— 用**真实 hosts.js 源码**（只改三条 import 说明符指向桩与真 kit）
+ 桩 api/ui，在 DOM 桩里跑完整链路。**93 项全绿，exit 0。**

---

## 八、当前遗留问题（下次开工从这里继续）

### 8.1 主机页冒烟已恢复全绿

新增场景的测试桩先设置兜底 ID、再展开 payload，导致 `id: undefined` 覆盖兜底值。页面正确走了保存失败分支，未关闭抽屉，后续用例误点了堆叠的确认框。改为先展开 payload、最后写回 ID 后，最终完整门禁为 93 项通过、0 项失败；延长虚拟时钟等待并不是本问题的修复。

### 8.2 已修的 DOM 桩 bug（记录以免重复踩）
`dom-stub.js` 的 `parseCompound()` 对 `*` 选择器**死循环**：`readIdent()` 遇到 `*` 不消耗字符，
`out.tag = readIdent() || '*'` 后 `i` 不推进 → `while` 永不结束。
曾导致测试末尾静默挂死（`EXIT=null SIGNAL=SIGTERM`）。已改为显式推进 `i`。

### 8.3 未完成
- 剩余 15 页分批迁移（样板页不重复迁移）。
- **未做实机验收**：本端 spawn 的 Electron 缺桌面会话 token（见 MEMORY.md「CDP 调试踩坑」），
  需老板桌面手动起 `electron.exe . --remote-debugging-port=9222`，本端只连 CDP。

---

## 九、门禁状态（2026-12-15 实测）

| 门禁 | 命令 | 状态 |
|---|---|---|
| 语法 | `node .workbuddy/syntax-check.js` | ✅ 绿 |
| 通道一致性 | `node .workbuddy/channel-check.js` | ✅ 7 项全绿 |
| 设计 token | `node .workbuddy/tokens-check.js` | 28/28 |
| 内核自检 | `node .workbuddy/kit-test.js` | 301/301 |
| 主机页冒烟 | `node .workbuddy/page-hosts-test.js` | 93/93（DOM 与 API 桩，非实机） |

**跑门禁的正确姿势**（PowerShell 管道按 GBK 解码会乱码、stdout 捕获不可靠）：
```powershell
node -e "const cp=require('child_process');const fs=require('fs');const r=cp.spawnSync(process.execPath,['.workbuddy/kit-test.js'],{encoding:'utf8',maxBuffer:1e8,timeout:90000});fs.writeFileSync('.workbuddy/tmp-x.txt',(r.stdout||'')+(r.stderr||'')+'\nEXIT='+r.status+'\n','utf8');"
```
然后用 Read 工具读 `.workbuddy/tmp-x.txt`。**退出码单取，不靠管道。**

---

## 十、硬约束（沿用 Agent 重构期的纪律）

1. **不安装任何依赖**（老板明确要求"不要瞎装东西，要装联系我"）。
2. 新增 IPC 通道必须同步改 `preload.js` 白名单 —— **本任务不新增任何 IPC 通道**。
3. 新增界面结构三处同步：`main/menuModel.js`、`renderer/router.js` pages、`main/permissions.js` MODULES.pages。
4. 测试纪律：默认绿模式 exit 0；不得删/放宽既有断言；测试走现有入口。
5. 报告一律落盘 `.workbuddy/reports/`。
6. **验证先于宣称**：静态阅读或编译通过 ≠ 运行验证。

---

## 十一、任务清单状态

| # | 任务 | 状态 |
|---|---|---|
| 1 | 编写声明式 UI 内核 kit/ | 完成（301 项自检通过） |
| 2 | 重写样板页：主机管理 | 完成（93 项桩测试通过） |
| 3 | 建立设计系统 tokens | 完成（28 项门禁通过） |
| 4 | 改造 router 支持页面卸载钩子 | 完成 |
| 5 | 重写样板页：数据库配置 | 完成（页面桩冒烟通过） |
| 6 | 编写内核自检并跑通既有门禁 | 完成 |
| 7 | 重写样板页：用户与权限 | 完成（页面桩冒烟通过） |

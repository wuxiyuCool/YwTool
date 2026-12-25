/**
 * AI 助手 IPC
 * 通道：ai:config:get|save / ai:test / ai:chat / ai:chat:history|clear
 *       ai:sessions:list|new|switch|delete / ai:script:generate|optimize
 *       ai:model:get|save / ai:agent:get|save|toggle|tools
 *       ai:roles:list / ai:roles:save|delete（管理员）/ ai:role:save（用户选择默认角色）
 *       ai:approval:reply（渲染层回执 Agent 高危执行审批）/ 推送 ai:approval
 *
 * 安全约束：
 *   - ai:config:save / ai:test / ai:roles:save / ai:roles:delete 为管理员专属（auth.ADMIN_ONLY）
 *   - ai:chat / ai:script:* 为写操作，需 operator 及以上
 *   - Agent 高危执行（run_host_command/run_batch_command/terminal_run）在 execApproval 开启时经审批回路，超时/拒绝即不执行
 *   - Agent 操作目标受 scope 圈定：hostIds/dbIds/sessionIds 由渲染层勾选，主进程清洗并强制
 *   - 会话按用户隔离（db.aiSessions[username]，多会话 + 激活指针 db.aiActive）
 *   - 提示词角色只影响 system 提示，不改变任何权限边界
 *   - 每次 AI 调用写入审计日志（含耗时，不含明文内容）
 */
const store = require('../store');
const audit = require('../auditLogger');
const auth = require('../auth');
const ai = require('../ai');
const agentTools = require('../agentTools');
const agentCollect = require('../agentCollect');

const HISTORY_LIMIT = 40;

const operator = () => (auth.getSession() || {}).username || '-';

function log(detail, result = 'success') {
    audit.write({ type: '操作', user: operator(), detail, result });
}

/* ---------------- Agent 执行审批回路 ---------------- */

const APPROVAL_TIMEOUT_MS = 120 * 1000;
/** requestId → { resolve, timer } */
const pendingApprovals = new Map();
let approvalSeq = 0;

/** username → AbortController：进行中的对话，供「停止生成」中止 */
const activeChats = new Map();

/** 推送审批请求到渲染层，等待用户同意/拒绝；
 *  V2：超时 / 窗口销毁 fail-closed 为 unavailable（不再伪装成「用户拒绝」），payload 字段齐全；
 *      signal 中止（用户点「停止生成」）立即结算为 cancelled，不再挂到 120s 超时；
 *  V1（flag 关闭）：保持旧语义（超时自动拒绝、只推 name/label/args） */
function requestApproval(sender, info, signal) {
    return new Promise(resolve => {
        const v2 = approvalV2();
        if (!v2) {
            if (!sender || sender.isDestroyed()) return resolve(false);
            const rid = `ap_${Date.now()}_${++approvalSeq}`;
            const t = setTimeout(() => {
                if (pendingApprovals.has(rid)) {
                    pendingApprovals.delete(rid);
                    audit.write({ type: '拦截', user: operator(), result: 'blocked', detail: `AI Agent 执行审批超时未确认，自动拒绝：${info.label}` });
                    resolve(false);
                }
            }, APPROVAL_TIMEOUT_MS);
            pendingApprovals.set(rid, { resolve, timer: t });
            sender.send('ai:approval', { requestId: rid, name: info.name, label: info.label, args: info.args });
            return;
        }
        // P1：四值由 approval.request 依据 info.__outcome 归一；面板只做 presenter，不伪装成拒绝
        const settle = outcome => {
            if (outcome) info.__outcome = outcome;
            resolve(false);
        };
        if (!sender || sender.isDestroyed()) return settle('unavailable');
        const requestId = info.requestId || `ap_${Date.now()}_${++approvalSeq}`;
        const cleanups = [];
        const finish = outcome => {
            const pending = pendingApprovals.get(requestId);
            if (!pending) return;
            pendingApprovals.delete(requestId);
            clearTimeout(pending.timer);
            // 监听必须随结算移除：否则长对话会在 sender 上累积 destroyed / abort 监听
            cleanups.forEach(fn => { try { fn(); } catch { /* ignore */ } });
            settle(outcome);
        };
        // 超时必须是 120000 字面量（回放夹具按 ms===120000 压缩）
        const timer = setTimeout(() => {
            if (!pendingApprovals.has(requestId)) return;
            audit.write({ type: '拦截', user: operator(), result: 'blocked', detail: `AI Agent 执行审批超时未确认，通道不可用：${info.label}` });
            finish('unavailable');
        }, APPROVAL_TIMEOUT_MS);
        const onDestroyed = () => finish('unavailable');
        const onAbort = () => finish('cancelled');
        const canListenAbort = !!(signal && typeof signal.addEventListener === 'function');
        if (canListenAbort) cleanups.push(() => signal.removeEventListener('abort', onAbort));
        pendingApprovals.set(requestId, { resolve, timer, info, finish });
        // 等待中途窗口被销毁（入口处只判一次不够）：补 destroyed 监听
        if (typeof sender.once === 'function') {
            sender.once('destroyed', onDestroyed);
            cleanups.push(() => { if (typeof sender.removeListener === 'function') sender.removeListener('destroyed', onDestroyed); });
        }
        // 用户点「停止生成」：在等审批立即作废（cancelled），不再等人工答复或 120s 超时
        if (canListenAbort) {
            if (signal.aborted) return finish('cancelled');
            signal.addEventListener('abort', onAbort);
        }
        if (sender.isDestroyed()) return finish('unavailable');
        // payload 字段齐全（ticketId/target/risk/similar/round 供面板展示风险与相似历史）；
        // name/args 保留以兼容既有渲染层
        sender.send('ai:approval', {
            requestId,
            ticketId: info.ticketId || '',
            tool: info.tool || info.name,
            name: info.name,
            label: info.label,
            args: info.args,
            command: info.command || '',
            target: info.target || null,
            risk: info.risk || null,
            similar: info.similar || { count: 0, lastAt: '', lastOutcome: '' },
            round: info.round || 1
        });
    });
}

// P1：审批模块（缺失时退回旧路径）；flag 由 approval.isEnabled 统一判定（SGOPS_APPROVAL_V2=0 可回退）
const approvalMod = (() => { try { return require('../agent/approval'); } catch { return null; } })();
const approvalV2 = () => !!(approvalMod && approvalMod.isEnabled());

// P1：execMode 切到 auto/observe 或工单终态时，approval 会回调全局结算器 → 面板在等的审批一并 unavailable。
// P1 修复（跨会话误伤）：结算器现在带 scope —— scope.ticketId 为空 = 全局失效（全部结算）；
//     否则只结算**该工单**的面板等待者，无关工单的终态不得把其他会话的 pending 审批打成 unavailable。
if (approvalMod) {
    approvalMod.registerGlobalSettler((reason, scope = {}) => {
        if (!approvalV2()) return;
        const tid = String((scope && scope.ticketId) || '');
        for (const [requestId, pending] of [...pendingApprovals.entries()]) {
            if (tid && String((pending.info && pending.info.ticketId) || '') !== tid) continue;
            if (typeof pending.finish === 'function') pending.finish('unavailable');
            else { clearTimeout(pending.timer); pendingApprovals.delete(requestId); pending.resolve(false); }
        }
    });
}

/** 清洗渲染层传来的操作范围：仅保留非空字符串 id 数组，去重去空；空类别视为未圈定 */
function sanitizeScope(scope) {
    if (!scope || typeof scope !== 'object') return null;
    const arr = v => Array.isArray(v) ? [...new Set(v.map(String).filter(Boolean))] : undefined;
    const out = {};
    const h = arr(scope.hostIds); if (h && h.length) out.hostIds = h;
    const d = arr(scope.dbIds); if (d && d.length) out.dbIds = d;
    const s = arr(scope.sessionIds); if (s && s.length) out.sessionIds = s;
    return (out.hostIds || out.dbIds || out.sessionIds) ? out : null;
}

/** 读取当前用户的会话列表（旧版单会话 db.aiChats 首次访问时自动迁移） */
function sessionsOf(username) {
    const db = store.load();
    if (!db.aiSessions || typeof db.aiSessions !== 'object') db.aiSessions = {};
    let list = db.aiSessions[username];
    if (!Array.isArray(list)) list = [];

    const legacy = db.aiChats && Array.isArray(db.aiChats[username]) ? db.aiChats[username] : [];
    if (!list.length && legacy.length) {
        const msgs = legacy.filter(m => m && m.role && m.content);
        list.push({
            id: 's_' + Date.now().toString(36),
            title: ((msgs.find(m => m.role === 'user') || {}).content || '历史会话').slice(0, 24),
            messages: msgs,
            createdAt: (msgs[0] || {}).at || store.nowText(),
            updatedAt: (msgs[msgs.length - 1] || {}).at || store.nowText()
        });
        delete db.aiChats[username];
        db.aiSessions[username] = list;
        store.persist();
    }
    return list;
}

/** 当前激活会话 id（失效时回落到第一个会话） */
function activeIdOf(username, sessions) {
    const db = store.load();
    if (!db.aiActive || typeof db.aiActive !== 'object') db.aiActive = {};
    const list = Array.isArray(sessions) ? sessions : sessionsOf(username);
    let id = db.aiActive[username];
    if (!list.some(s => s.id === id)) {
        id = list.length ? list[0].id : null;
        db.aiActive[username] = id;
    }
    return id;
}

/** 取当前激活会话（无则返回 null） */
function activeSession(username) {
    const list = sessionsOf(username);
    const id = activeIdOf(username, list);
    return list.find(s => s.id === id) || null;
}

/** 会话元数据（不含消息体） */
const sessionMeta = s => ({
    id: s.id,
    title: s.title,
    messageCount: (s.messages || []).length,
    updatedAt: s.updatedAt
});

/** 追加消息到当前激活会话（无会话则自动创建）并裁剪至上限 */
function pushHistory(username, messages) {
    const db = store.load();
    if (!db.aiSessions || typeof db.aiSessions !== 'object') db.aiSessions = {};
    const list = sessionsOf(username);
    let session = activeSession(username);
    if (!session) {
        session = {
            id: 's_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            title: '', messages: [],
            createdAt: store.nowText(), updatedAt: store.nowText()
        };
        list.push(session);
    }
    const firstUser = messages.find(m => m.role === 'user');
    if (!session.title && firstUser) session.title = String(firstUser.content || '新会话').slice(0, 24);
    session.messages.push(...messages);
    session.messages = session.messages.slice(-HISTORY_LIMIT);
    session.updatedAt = store.nowText();
    db.aiSessions[username] = list;
    db.aiActive[username] = session.id;
    store.persist();
    return session;
}

function setup(ipcMain) {
    /* ---------------- 配置 ---------------- */

    ipcMain.handle('ai:config:get', () => ({
        ok: true,
        config: ai.publicConfig()
    }));

    ipcMain.handle('ai:config:save', (e, payload = {}) => {
        const result = ai.saveConfig(payload);
        if (result.ok) {
            const cfg = ai.publicConfig();
            log(`更新 AI 模型配置（${cfg.protocol} · ${cfg.model}）`);
        }
        return result;
    });

    ipcMain.handle('ai:test', async (e, { model, profileId } = {}) => {
        const result = await ai.testConnection(model, profileId);
        log(`AI 连接测试：${result.message}`, result.ok ? 'success' : 'failed');
        return result;
    });

    /* ---------------- 模型档案（管理员维护，全员可切换本人使用的档案） ---------------- */

    ipcMain.handle('ai:profiles:save', (e, payload = {}) => {
        const result = ai.saveProfile(payload);
        if (result.ok) log(`${payload.id ? '修改' : '新增'} AI 模型档案「${result.profile.name}」（${result.profile.protocol} · ${result.profile.model}）`);
        return result;
    });

    ipcMain.handle('ai:profiles:delete', (e, { id } = {}) => {
        const prof = ai.listProfiles().find(p => p.id === id);
        const result = ai.deleteProfile(id);
        if (result.ok) log(`删除 AI 模型档案「${(prof || {}).name || id}」`);
        return result;
    });

    ipcMain.handle('ai:profiles:activate', (e, { id } = {}) => {
        const result = ai.activateProfile(id);
        if (result.ok) log(`启用 AI 模型档案「${result.config.profileName}」为全局默认`);
        return result;
    });

    /** 用户切换本人会话使用的档案（写操作；清掉旧档案下的模型名覆盖） */
    ipcMain.handle('ai:profile:use', (e, { id } = {}) => {
        const user = operator();
        const result = ai.useProfile(user, String(id || '').trim());
        if (!result.ok) return result;
        const cfg = ai.getConfig(user);
        log(`切换 AI 模型档案：${cfg.profileName || '全局默认'}`);
        return { ok: true, profileId: cfg.profileId, model: ai.resolveModel(user), protocol: cfg.protocol, label: cfg.label };
    });

    /* ---------------- 模型切换（用户级偏好） ---------------- */

    ipcMain.handle('ai:model:get', () => {
        const user = operator();
        const cfg = ai.getConfig(user);
        const prefs = ai.getUserPrefs(user);
        return {
            ok: true,
            protocol: cfg.protocol,
            label: cfg.label,
            configured: cfg.configured,
            defaultModel: cfg.model,
            model: ai.resolveModel(user),
            protocols: ai.PROTOCOLS,
            profiles: ai.listProfiles(),
            profileId: cfg.profileId,
            defaultProfileId: (store.get('aiConfig') || {}).profileId || '',
            prefs
        };
    });

    /** 切换当前用户本次会话使用的模型（写操作，需 operator 及以上） */
    ipcMain.handle('ai:model:save', (e, { model } = {}) => {
        const name = String(model || '').trim();
        if (!name) return { ok: false, message: '模型名不能为空' };
        const prefs = ai.saveUserPrefs(operator(), { model: name });
        log(`切换 AI 模型：${name}`);
        return { ok: true, model: prefs.model };
    });

    /* ---------------- Agent 能力（全局配置管理员维护，个人开关用户自助） ---------------- */

    ipcMain.handle('ai:agent:get', () => ({ ok: true, ...ai.agentState(operator()) }));

    ipcMain.handle('ai:agent:tools', () => ({
        ok: true,
        catalog: ai.getAgentConfig(),
        tools: agentTools.toolCatalog(),
        nodePolicy: agentTools.NODE_TOOL_POLICY,
        defaults: ai.AGENT_DEFAULTS
    }));

    ipcMain.handle('ai:agent:save', (e, payload = {}) => {
        const result = ai.saveAgentConfig(payload, operator());
        if (!result.ok) return result;
        const agent = result.agent;
        const total = agentTools.toolCatalog().length;
        log(`更新 Agent 配置（总开关 ${agent.enabled ? '开' : '关'} · 本机命令 ${agent.allowLocalExec ? '开' : '关'} · SQL 查询 ${agent.allowSqlExecute ? '开' : '关'} · 节点工具面 对话 ${total - agentTools.toolsOffFor('chat', agent).size}/${total} · 派工 ${total - agentTools.toolsOffFor('agent-worker', agent).size}/${total}）`);
        return { ok: true, agent };
    });

    /** 用户自助开关：全局管理员关闭时不允许个人打开 */
    ipcMain.handle('ai:agent:toggle', (e, { enabled } = {}) => {
        const cfg = ai.getAgentConfig();
        if (!cfg.enabled) return { ok: false, message: 'Agent 总开关未开启，请联系系统管理员在「AI 配置」中启用' };
        const prefs = ai.saveUserPrefs(operator(), { agentEnabled: !!enabled });
        log(`${enabled ? '开启' : '关闭'} AI Agent 助手`);
        return { ok: true, enabled: !!prefs.agentEnabled };
    });

    /* ---------------- 提示词角色 ---------------- */

    /** 角色清单（全员可读，供面板下拉；prompt 只在配置页编辑时需要，一并返回） */
    ipcMain.handle('ai:roles:list', () => ({
        ok: true,
        roles: ai.listRoles(),
        current: ai.getUserPrefs(operator()).role || ''
    }));

    /** 新增 / 修改角色（内置角色可改文案不可删） */
    ipcMain.handle('ai:roles:save', (e, payload = {}) => {
        const result = ai.saveRole(payload);
        if (result.ok) log(`${payload.id ? '修改' : '新增'} AI 提示词角色「${result.role.name}」`);
        return result;
    });

    ipcMain.handle('ai:roles:delete', (e, id) => {
        const role = ai.listRoles().find(r => r.id === id);
        const result = ai.deleteRole(id);
        if (result.ok) log(`删除 AI 提示词角色「${(role || {}).name || id}」`);
        return result;
    });

    /** 用户设定自己的默认角色（面板下拉变更时调用） */
    ipcMain.handle('ai:role:save', (e, { roleId } = {}) => {
        const roles = ai.listRoles();
        const id = String(roleId || '').trim();
        if (id && !roles.some(r => r.id === id)) return { ok: false, message: '角色不存在' };
        ai.saveUserPrefs(operator(), { role: id });
        return { ok: true, role: id };
    });

    /* ---------------- D 线：收集器 / 触发记录 / 派工账本 / 契约自检 ---------------- */

    ipcMain.handle('ai:collectors:list', () => ({ ok: true, collectors: agentCollect.listCollectors() }));

    ipcMain.handle('ai:collectors:save', (e, payload = {}) => {
        const result = agentCollect.saveCollector(payload);
        if (result.ok) log(`${payload.id ? '修改' : '新增'} AI 收集器「${result.collector.name}」（${result.collector.mode}）`);
        return result;
    });

    ipcMain.handle('ai:collectors:delete', (e, { id } = {}) => {
        const col = agentCollect.listCollectors().find(c => c.id === id);
        const result = agentCollect.deleteCollector(id);
        if (result.ok) log(`删除 AI 收集器「${(col || {}).name || id}」`);
        return result;
    });

    ipcMain.handle('ai:collectors:run', async (e, { id } = {}) => {
        const result = await agentCollect.runCollector(id, 'manual');
        log(`手动触发 AI 收集器：${result.status || result.message}`, result.ok ? 'success' : 'failed');
        return result;
    });

    ipcMain.handle('ai:triggers:list', (e, { status } = {}) => ({ ok: true, triggers: agentCollect.listTriggers(status) }));

    ipcMain.handle('ai:tickets:list', (e, { stage, keyword, page, pageSize } = {}) =>
        ({ ok: true, ...require('../agentRouter').listTickets({ stage, keyword, page, pageSize }) }));

    /** 契约自检框：与收集器共用同一校验器（附录 A），AI 生成的爬虫交付前先贴输出自检 */
    ipcMain.handle('ai:contract:validate', (e, { stdout } = {}) => {
        const result = agentCollect.validateContract(String(stdout || ''));
        return { ok: true, valid: result.ok && result.errors.length === 0, ...result };
    });

    /* ---------------- D 线 P7：路由派工 / 工单操作 / attention / ITSM 回写 ---------------- */

    const agentRouter = require('../agentRouter');

    ipcMain.handle('ai:router:state', () => agentRouter.state());

    ipcMain.handle('ai:tickets:get', (e, { id } = {}) => {
        const ticket = agentRouter.getTicket(String(id || ''));
        return ticket ? { ok: true, ticket } : { ok: false, message: '工单不存在' };
    });

    ipcMain.handle('ai:tickets:create', (e, payload = {}) => {
        const result = agentRouter.manualTicket(payload);
        if (result.ok) log(`人工创建 AI 工单「${result.ticket.title}」`);
        return result;
    });

    ipcMain.handle('ai:tickets:accept', async (e, { id } = {}) => {
        const result = await agentRouter.acceptTicket(String(id || ''), operator());
        log(`验收 AI 工单 ${id}${result.writeback ? '（回写：' + result.writeback.status + '）' : ''}`, result.ok ? 'success' : 'failed');
        return result;
    });

    ipcMain.handle('ai:tickets:stop', (e, { id } = {}) => {
        const result = agentRouter.stopTicket(String(id || ''), operator());
        if (result.ok) log(`停止 AI 工单 ${id}`);
        return result;
    });

    ipcMain.handle('ai:tickets:retry', (e, { id } = {}) => {
        const result = agentRouter.retryTicket(String(id || ''), operator());
        if (result.ok) log(`重试 AI 工单 ${id}`);
        return result;
    });

    ipcMain.handle('ai:tickets:regenerate', async (e, { id } = {}) => {
        const result = await agentRouter.regenerateReport(String(id || ''), operator());
        if (result.ok) log(`重新提交 AI 工单报告 ${id}`);
        return result;
    });

    ipcMain.handle('ai:tickets:confirm', (e, { id } = {}) => {
        const result = agentRouter.confirmTicket(String(id || ''), operator());
        if (result.ok) log(`确认对话工单草稿 ${id}${result.recorded ? '（演练：仅记录）' : ' 派工'}`);
        return result;
    });

    ipcMain.handle('ai:tickets:drop', (e, { id } = {}) => {
        const result = agentRouter.dropTicket(String(id || ''), operator());
        if (result.ok) log(`丢弃对话工单草稿 ${id}`);
        return result;
    });

    ipcMain.handle('ai:tickets:followup', (e, { id, objective, title, profileId } = {}) => {
        const result = agentRouter.followUpTicket(String(id || ''), { objective, title, profileId }, operator());
        if (result.ok) log(`续派 AI 工单 ${id} →「${result.ticket.title}」`);
        return result;
    });

    ipcMain.handle('ai:tickets:delete', (e, { id } = {}) => {
        const result = agentRouter.deleteTicket(String(id || ''), operator());
        if (result.ok) log(`删除 AI 工单账本 ${id}（${result.deleted} 张）`);
        return result;
    });

    ipcMain.handle('ai:triggers:accept', (e, { id, profileId } = {}) => {
        const result = agentRouter.acceptTrigger(String(id || ''), { profileId });
        if (result.ok) log(`人工采纳 AI 候选 ${id} 建单`);
        return result;
    });

    ipcMain.handle('ai:attention:list', (e, { status } = {}) => ({ ok: true, attention: agentRouter.listAttention(status) }));

    ipcMain.handle('ai:attention:answer', async (e, { id, text, approved } = {}) => {
        const result = await agentRouter.answerAttention(String(id || ''), { text, approved }, operator());
        if (result.ok) log(`答复 AI 待办 ${id}`);
        return result;
    });

    ipcMain.handle('ai:writeback:get', () => ({ ok: true, writeback: agentRouter.getWriteback() }));

    ipcMain.handle('ai:writeback:save', (e, payload = {}) => {
        const result = agentRouter.saveWriteback(payload);
        if (result.ok) log(`更新 AI 工单回写配置（${result.writeback.enabled ? '启用' : '停用'} · ${result.writeback.baseUrl || '-'}）`);
        return result;
    });

    /* ---------------- 对话 ---------------- */

    /**
     * 对话：默认流式直答；payload.agent=true 且 Agent 可用时走 function calling 链路
     * steps（工具调用轨迹）经 ai:step 实时推送，不落历史库，仅作为界面过程展示
     */
    ipcMain.handle('ai:chat', async (event, { messages, agent, role, scope } = {}) => {
        const user = operator();
        const list = Array.isArray(messages) ? messages.filter(m => m && typeof m.role === 'string') : [];
        if (!list.length) return { ok: false, message: '消息内容为空' };

        const started = Date.now();
        const sender = event.sender;
        const send = payload => {
            if (!sender.isDestroyed()) sender.send(payload.channel || 'ai:stream', payload);
        };
        const controller = new AbortController();
        activeChats.set(user, controller);
        const onRetry = msg => {
            log(`AI 请求瞬时故障，自动重试：${msg}`);
            send({ channel: 'ai:stream', delta: '', retry: true });
        };
        const onReasoning = r => send({ channel: 'ai:stream', reasoning: r });
        const onCompressed = info => send({ channel: 'ai:stream', compressed: info });
        try {
            // Agent 最终以服务端解析为准：即使前端被篡改也拿不到未授权的 Agent 能力
            const state = ai.agentState(user);
            const useAgent = !!agent && state.enabled;
            // 提示词角色：本次指定 > 用户默认 > 内置通用（roleId 非法时回落，不报错）
            const system = ai.resolveSystem(role, user);
            const cleanScope = useAgent ? sanitizeScope(scope) : null;

            let text;
            let report = null;
            if (useAgent) {
                const out = await ai.chatAgent(list, {
                    model: ai.resolveModel(user),
                    user,
                    system,
                    agent: { ...state.global, __liveExecMode: true },
                    scope: cleanScope,
                    signal: controller.signal,
                    onRetry,
                    // 审批回路：approve 模式高危执行前推 ai:approval（120s 超时 / 窗口销毁 → unavailable，fail-closed）；
                    // observe 模式工具层直接 dryRun 不走审批；auto 免审
                    // V2：approver 始终提供（决策链自己按最新 execMode 判定）——否则对话中途 auto→approve 会永久 unavailable；
                    //     V1：保持旧语义（快照 auto 时传 null）
                    approve: (approvalV2() || state.global.execMode !== 'auto')
                        ? info => requestApproval(sender, info, controller.signal)
                        : null,
                    onDelta: delta => send({ channel: 'ai:stream', delta }),
                    onReasoning,
                    onCompressed,
                    onStep: step => send({ channel: 'ai:step', ...step })
                });
                text = out.text;
                report = out.report || null;
            } else {
                text = await ai.chatStream(list, {
                    model: ai.resolveModel(user),
                    user,
                    system,
                    signal: controller.signal,
                    onRetry,
                    onReasoning,
                    onCompressed,
                    onDelta: delta => send({ channel: 'ai:stream', delta })
                });
            }

            if (controller.signal.aborted) throw Object.assign(new Error('已中止生成'), { aborted: true });
            pushHistory(user, [
                { role: 'user', content: list[list.length - 1].content || '', at: store.nowText() },
                { role: 'assistant', content: text, at: store.nowText() }
            ]);
            log(`AI ${useAgent ? 'Agent ' : ''}对话（${Math.round((Date.now() - started) / 1000)}s · ${Math.round(text.length / 100) * 100} 字符）`);
            return { ok: true, text, agent: useAgent, report, durationMs: Date.now() - started };
        } catch (err) {
            if (controller.signal.aborted || err.aborted) {
                log('AI 对话被用户中止');
                return { ok: false, aborted: true, message: '已中止生成' };
            }
            log(`AI 对话失败：${err.message}`, 'failed');
            return { ok: false, message: err.message };
        } finally {
            activeChats.delete(user);
        }
    });

    /** 停止当前用户进行中的对话（中止 fetch 与 Agent 循环） */
    ipcMain.handle('ai:chat:abort', () => {
        const controller = activeChats.get(operator());
        if (!controller) return { ok: false, message: '当前没有进行中的对话' };
        controller.abort();
        return { ok: true };
    });

    /** 用户对 Agent 高危执行的审批回执：同意/拒绝 → 结算对应 requestApproval */
    ipcMain.handle('ai:approval:reply', (e, { requestId, approved } = {}) => {
        const rid = String(requestId || '');
        const pending = pendingApprovals.get(rid);
        if (!pending) return { ok: false, message: '审批请求已过期或不存在' };
        if (typeof pending.finish === 'function') {
            // V2：走统一结算入口（四值归一 + 监听清理），不再自行 resolve
            pending.finish(approved ? 'allowed-once' : 'rejected');
        } else {
            clearTimeout(pending.timer);
            pendingApprovals.delete(rid);
            pending.resolve(!!approved);
        }
        audit.write({
            type: '操作', user: operator(), result: approved ? 'success' : 'blocked',
            detail: `用户${approved ? '同意' : '拒绝'}了 AI Agent 的高危执行请求`
        });
        return { ok: true };
    });

    ipcMain.handle('ai:chat:history', () => {
        const session = activeSession(operator());
        return { ok: true, messages: session ? (session.messages || []) : [] };
    });

    ipcMain.handle('ai:chat:clear', () => {
        const user = operator();
        const session = activeSession(user);
        if (session) {
            session.messages = [];
            session.title = '新会话';
            session.updatedAt = store.nowText();
            store.persist();
        }
        log('清空当前 AI 会话');
        return { ok: true };
    });

    /* ---------------- 会话管理（多会话 + 激活指针） ---------------- */

    ipcMain.handle('ai:sessions:list', () => {
        const user = operator();
        const list = sessionsOf(user);
        return {
            ok: true,
            activeId: activeIdOf(user, list),
            sessions: list.map(sessionMeta)
        };
    });

    ipcMain.handle('ai:sessions:new', () => {
        const user = operator();
        const list = sessionsOf(user);
        const session = {
            id: 's_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            title: '新会话', messages: [],
            createdAt: store.nowText(), updatedAt: store.nowText()
        };
        list.push(session);
        const db = store.load();
        db.aiSessions[user] = list;
        db.aiActive[user] = session.id;
        store.persist();
        log('新建 AI 会话');
        return { ok: true, session: sessionMeta(session) };
    });

    ipcMain.handle('ai:sessions:switch', (e, { id } = {}) => {
        const user = operator();
        const list = sessionsOf(user);
        const session = list.find(s => s.id === id);
        if (!session) return { ok: false, message: '会话不存在或已删除' };
        const db = store.load();
        db.aiActive[user] = session.id;
        store.persist();
        log(`切换 AI 会话：${session.title}`);
        return { ok: true, messages: session.messages || [] };
    });

    ipcMain.handle('ai:sessions:delete', (e, { id } = {}) => {
        const user = operator();
        const list = sessionsOf(user);
        const idx = list.findIndex(s => s.id === id);
        if (idx < 0) return { ok: false, message: '会话不存在或已删除' };
        const [removed] = list.splice(idx, 1);
        const db = store.load();
        db.aiSessions[user] = list;
        if (db.aiActive[user] === id) db.aiActive[user] = list.length ? list[0].id : null;
        store.persist();
        log(`删除 AI 会话：${removed.title}`);
        return { ok: true, activeId: db.aiActive[user] || null };
    });

    /* ---------------- 脚本生成 / 优化 ---------------- */

    /** 提取 AI 回复中的脚本块（``` 代码块） */
    function extractScript(text, type) {
        const fences = String(text || '').match(/```[^\n]*\n([\s\S]*?)```/g);
        if (fences && fences.length) {
            // 取第一个代码块，去掉 ``` 围栏标记
            const code = fences[0].replace(/^```[^\n]*\n/, '').replace(/\n?```$/, '').trim();
            return { script: code, explanation: text.replace(fences[0], '').trim() };
        }
        // 无围栏：整段当脚本
        return { script: String(text || '').trim(), explanation: '' };
    }

    ipcMain.handle('ai:script:generate', async (e, { requirement, type } = {}) => {
        const scriptType = type === 'python' ? 'Python' : 'Shell';
        const req = String(requirement || '').trim();
        if (!req) return { ok: false, message: '请描述脚本需求' };

        const started = Date.now();
        try {
            const { text } = await ai.complete([{
                role: 'user',
                content: `请为内网运维场景生成一个 ${scriptType} 脚本。\n需求：${req}\n要求：只输出脚本本体，必要说明放在脚本后的「说明：」里，不超过 5 条。`
            }], { user: operator() });
            const { script, explanation } = extractScript(text);
            log(`AI 生成脚本（${scriptType}）`, 'success');
            return { ok: true, script, explanation, type: scriptType, durationMs: Date.now() - started };
        } catch (err) {
            log(`AI 生成脚本失败：${err.message}`, 'failed');
            return { ok: false, message: err.message };
        }
    });

    ipcMain.handle('ai:script:optimize', async (e, { name, type, content, hint } = {}) => {
        const scriptType = type === 'python' ? 'Python' : 'Shell';
        const body = String(content || '').trim();
        if (!body) return { ok: false, message: '脚本内容为空' };

        const started = Date.now();
        try {
            const { text } = await ai.complete([{
                role: 'user',
                content: `请优化以下 ${scriptType} 运维脚本「${name || '未命名'}」。\n` +
                    `优化要求：修复潜在问题、提升健壮性（错误处理/参数校验/幂等）、保持原有功能与风格。${hint ? `\n补充诉求：${hint}` : ''}\n\n` +
                    `---- 脚本开始 ----\n${body}\n---- 脚本结束 ----\n\n` +
                    `只输出优化后的完整脚本本体，修改要点放在脚本后的「修改说明：」里，不超过 5 条。`
            }], { user: operator() });
            const { script, explanation } = extractScript(text);
            log(`AI 优化脚本「${name || '-'}」`, 'success');
            return { ok: true, script, explanation, type: scriptType, durationMs: Date.now() - started };
        } catch (err) {
            log(`AI 优化脚本失败：${err.message}`, 'failed');
            return { ok: false, message: err.message };
        }
    });
}

module.exports = { setup };

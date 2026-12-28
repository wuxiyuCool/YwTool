/**
 * AI 常驻工作台（右侧 480px 面板，推挤主内容不遮挡）
 *
 * 相比旧版悬浮抽屉的升级点：
 *   1. 常驻工作台：侧边栏渐变入口卡 + Shift+A 唤起，与主内容并排而非遮挡
 *   2. 上下文感知：自动携带当前页面（router.setPage 注入）与选中对象
 *      （如脚本管理页 setTarget 注入的脚本），Agent 模式另附已打开终端会话清单，
 *      以系统消息随提问发出，不落历史
 *   3. 会话管理：多会话切换 / 新建 / 删除（ai:sessions:*），清空走面板内
 *      二次确认条，替代原生 confirm
 *   4. 场景化快捷指令：巡检排障 / 生成脚本 / 优化脚本 / 解读日志
 *   5. 结果可落地：AI 回复中的代码块可一键「保存为脚本管理」或复制，
 *      形成 提问 → 优化 → 落库 闭环
 *
 * 权限：ai 模块可见时显示入口；发送需 operator 及以上（写操作）
 */
import { api } from './api.js';
import { esc, toast, canModule } from './ui.js';
import { renderMarkdown } from './markdown.js';

let panel = null;
let entryEl = null;
let chatEl = null;
let inputEl = null;
let sendBtn = null;
let stopBtn = null;         // 停止生成按钮
let quickEl = null;
let ctxEl = null;
let ctxTextEl = null;
let sessionsPopEl = null;
let sessionsListEl = null;
let confirmEl = null;
let modelTagEl = null;
let modelInputEl = null;    // 模型切换输入（自填，无预设）
let profileSelEl = null;    // 模型档案切换下拉
let roleSelEl = null;       // 提示词角色下拉
let currentRole = '';
let agentSwitchEl = null;   // Agent 开关
let agentWrapEl = null;
let scopeBtnEl = null;      // 「操作目标」圈定按钮
let scopePopEl = null;
let scopeListEl = null;
let approvalMaskEl = null;  // 高危执行审批弹窗
let approvalToolEl = null;
let approvalArgsEl = null;
let resizerEl = null;
let dragHandleEl = null;    // 标题栏拖动柄（整个面板拖移）
let resizeSEl = null;       // 底部高度调节柄

let visible = false;      // ai 模块对当前账号是否可见
let loaded = false;       // 当前会话是否已加载
let messages = [];        // 本地会话上下文 { role, content }（不含上下文系统消息）
let sending = false;
let streamingEl = null;   // 当前流式气泡
let streamingRaw = '';
let thinkingEl = null;    // 当前思考区（DeepSeek 网页版式：直播展开→正文自动收起→可再展开）
let thinkingRaw = '';
let thinkingStart = 0;
let thinkingTimer = null;
let thinkingDone = false;
let codeStore = {};       // 代码块全局自增 id → 文本（供复制 / 保存读取）
let codeSeq = 0;
let lastRenderIds = [];   // 最近一次 renderContent 生成的代码块 id
let sessions = [];        // 会话元数据列表
let activeSessionId = null;
let context = null;       // { pageId, pageLabel, domainLabel }
let target = null;        // { kind:'script', name, type, desc, content }
let unsubStream = null;
let unsubStep = null;
let unsubApproval = null;
let unsubAgentBoard = null;
let agentSupported = false;  // 管理员是否开启了 Agent 总开关
let agentEnabled = false;    // 当前用户本次是否启用 Agent
let agentScope = { hostIds: [], dbIds: [], sessionIds: [] };  // 操作目标圈定（空数组 = 该类别不限制）
let scopeVersion = 0;
const approvalQueue = [];    // 待审批请求队列（主进程串行等待，一般同时只有 1 个）
let approvalCurrent = null;

/* ---------------- Markdown 渲染 ---------------- */

function renderContent(text) {
    lastRenderIds = [];
    return renderMarkdown(text, (lang, code) => {
        const id = ++codeSeq;
        codeStore[id] = code;
        lastRenderIds.push(id);
        return `<div class="ai-code">
                <div class="ai-code-head"><span>${esc(lang)}</span>
                    <button class="ai-copy" data-code="${id}">复制</button></div>
                <pre><code>${esc(code)}</code></pre>
            </div>`;
    });
}

/** 回复中是否含代码块 */
const hasCode = text => String(text || '').includes('```');

function actionsRow(codeId) {
    return `<div class="ai-msg-actions">
        <button class="ai-chip primary" data-act="save" data-code="${codeId}" title="保存到「脚本管理」">保存为脚本</button>
        <button class="ai-chip" data-act="copy" data-code="${codeId}">复制</button>
    </div>`;
}

/** 依据最近一次 renderContent 产出的代码块决定是否给「保存为脚本 / 复制」 */
function actionsHtml() {
    return lastRenderIds.length ? actionsRow(lastRenderIds[0]) : '';
}

/* ---------------- 消息渲染 ---------------- */

function bubble(role, text, { withActions = false } = {}) {
    const el = document.createElement('div');
    el.className = `ai-msg ${role}`;
    const body = renderContent(text) || ' ';
    el.innerHTML = `<div class="ai-msg-bubble">${body}</div>${withActions ? actionsHtml() : ''}`;
    if (withActions && lastRenderIds.length) el.dataset.codeId = String(lastRenderIds[0]);
    return el;
}

const NEAR_BOTTOM_PX = 60;
let autoFollow = true;     // 用户是否停在底部：上翻后停止跟随，避免打断阅读

const atBottom = () => !chatEl || chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight <= NEAR_BOTTOM_PX;

/** 仅在用户本来就在底部时才跟随新内容；发送消息 / 加载历史时强制贴底 */
function scrollToBottom(force = false) {
    if (!chatEl) return;
    if (!force && !autoFollow) return;
    chatEl.scrollTop = chatEl.scrollHeight;
}

function paintEmpty() {
    ++historyVersion;
    chatEl.innerHTML = `<div class="ai-empty ai-welcome">
        <strong>从一个运维问题开始</strong>
        <p>告诉我故障现象、发生时间和影响范围，或选择下方快捷指令。</p>
        <span>粘贴日志前，请先移除密码和密钥。</span>
    </div>`;
}

function appendMessage(role, text, { streaming = false } = {}) {
    const el = bubble(role, streaming ? '' : text, { withActions: role === 'assistant' && !streaming && hasCode(text) });
    chatEl.querySelector('.ai-empty')?.remove();
    chatEl.appendChild(el);
    if (streaming) {
        streamingEl = el;
        streamingRaw = '';
        // 模型首包/工具调用前可能静默数秒到一分钟，先给可见反馈，避免误以为无响应
        el.querySelector('.ai-msg-bubble').innerHTML = '<span class="muted">思考中…（Agent 模式含工具调用与网络等待，思考型模型可能需要数分钟）</span>';
    }
    scrollToBottom(true);
    return el;
}

function finalizeStreaming(text) {
    if (!streamingEl) return;
    collapseThinking();
    // 思考区保留在消息内供展开回看（不进历史库，刷新即失）
    const thinkHtml = thinkingEl ? thinkingEl.outerHTML : '';
    const body = renderContent(text) || ' ';
    streamingEl.innerHTML =
        thinkHtml + `<div class="ai-msg-bubble">${body}</div>${actionsHtml()}`;
    const t = streamingEl.querySelector('.ai-thinking');
    if (t) bindThinkingToggle(t);
    if (lastRenderIds.length) streamingEl.dataset.codeId = String(lastRenderIds[0]);
    finishStreaming();
    scrollToBottom();
}

function updateStreaming(delta) {
    if (!streamingEl) return;
    // 兼容网关在思考阶段夹送空白 content 片段（\n / 空格）：
    // 只有首个「非空白」正文 delta 才收起思考区，避免思考未结束就被折叠
    if (delta && delta.trim()) collapseThinking();
    streamingRaw += delta;
    streamingEl.querySelector('.ai-msg-bubble').innerHTML = renderContent(streamingRaw) || ' ';
    scrollToBottom();
}

/* ---------------- 思考过程区 ---------------- */

function bindThinkingToggle(el) {
    const btn = el.querySelector('.ai-thinking-toggle');
    const body = el.querySelector('.ai-thinking-body');
    if (!btn || !body) return;
    btn.addEventListener('click', () => {
        const hidden = body.style.display === 'none';
        body.style.display = hidden ? '' : 'none';
        btn.textContent = hidden ? '收起' : '展开全部';
    });
}

const thinkingSeconds = () => Math.max(1, Math.round((Date.now() - thinkingStart) / 1000));

function updateReasoning(delta) {
    if (!streamingEl || !delta) return;
    if (!thinkingEl) {
        thinkingStart = Date.now();
        thinkingEl = document.createElement('div');
        thinkingEl.className = 'ai-thinking';
        thinkingEl.innerHTML =
            '<div class="ai-thinking-head"><span class="ai-thinking-title">思考中…</span>' +
            '<span class="ai-thinking-time"></span>' +
            '<button type="button" class="ai-thinking-toggle">收起</button></div>' +
            '<div class="ai-thinking-body"></div>';
        streamingEl.insertBefore(thinkingEl, streamingEl.querySelector('.ai-msg-bubble'));
        bindThinkingToggle(thinkingEl);
        thinkingTimer = setInterval(() => {
            const t = thinkingEl && thinkingEl.querySelector('.ai-thinking-time');
            if (t) t.textContent = thinkingSeconds() + 's';
        }, 1000);
    }
    thinkingRaw += delta;
    thinkingEl.querySelector('.ai-thinking-body').textContent = thinkingRaw;
    scrollToBottom();
}

function collapseThinking() {
    if (!thinkingEl || thinkingDone) return;
    thinkingDone = true;
    if (thinkingTimer) { clearInterval(thinkingTimer); thinkingTimer = null; }
    const title = thinkingEl.querySelector('.ai-thinking-title');
    const time = thinkingEl.querySelector('.ai-thinking-time');
    const body = thinkingEl.querySelector('.ai-thinking-body');
    const btn = thinkingEl.querySelector('.ai-thinking-toggle');
    if (title) title.textContent = `已思考 ${thinkingSeconds()} 秒`;
    if (time) time.textContent = '';
    if (body) body.style.display = 'none';
    if (btn) btn.textContent = '展开全部';
}

function finishStreaming() {
    collapseThinking();
    if (thinkingTimer) { clearInterval(thinkingTimer); thinkingTimer = null; }
    thinkingEl = null;
    thinkingRaw = '';
    thinkingStart = 0;
    thinkingDone = false;
    streamingEl = null;
    streamingRaw = '';
}

/** C 线压缩可见性：宿主计量的事实提示（防模型伪造「已压缩」话术） */
function showCompressNote(info) {
    const text = `已压缩早期 ${info.foldedMsgs} 条消息（约省 ${info.savedTokens} tokens）`;
    if (streamingEl) {
        const note = document.createElement('div');
        note.className = 'ai-compress-note';
        note.textContent = text;
        streamingEl.insertBefore(note, streamingEl.querySelector('.ai-msg-bubble'));
    } else {
        toast(text, 'info');
    }
}

/* ---------------- Agent 执行轨迹 ----------------
   工具调用过程以轻量行展示在同一会话里，只做过程可视化：
   - 不写入历史会话（刷新后自然消失）
   - 结论仍由助手最终回复承载
*/

const stepEls = {};

function clearSteps() {
    Object.keys(stepEls).forEach(k => delete stepEls[k]);
    chatEl.querySelectorAll('.ai-step').forEach(el => el.remove());
}

const stepKey = payload => `${payload.round || 0}-${payload.name || 'tool'}`;

function stepSummary(text, max = 90) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max) + '…' : s;
}

function renderStep(payload) {
    // 首个 step 时清掉「暂无会话」占位，避免轨迹被空白挤到可视区外
    const emptyEl = chatEl.querySelector('.ai-empty');
    if (emptyEl) emptyEl.remove();

    // B2 结构化收尾报告：四色徽章区分「完成/等人/失败/无需动作」
    if (payload.type === 'report') {
        const REPORT_META = {
            ready: ['green', '就绪 · 待验收'],
            blocked: ['amber', '受阻 · 待人工回答'],
            failed: ['red', '失败'],
            dropped: ['gray', '无需动作']
        };
        const [color, label] = REPORT_META[payload.status] || ['gray', String(payload.status || '报告')];
        const el = document.createElement('div');
        el.className = 'ai-step report';
        el.innerHTML = `<span class="badge ${color}">${esc(label)}</span>
            <span class="ai-step-args">${esc(stepSummary(payload.summary, 120))}</span>
            ${payload.question ? `<div class="ai-report-question">${esc(payload.question)}</div>` : ''}`;
        chatEl.appendChild(el);
        scrollToBottom();
        return;
    }

    if (payload.type === 'call') {
        const key = stepKey(payload);
        const el = document.createElement('div');
        el.className = 'ai-step running';
        el.innerHTML = `<span class="ai-step-dot"></span>
            <span class="ai-step-name">${esc(payload.label || payload.name || '工具')}</span>
            <span class="ai-step-args">${esc(stepSummary(payload.summary))}</span>
            <span class="ai-step-status">执行中…</span>`;
        chatEl.appendChild(el);
        stepEls[key] = el;
        scrollToBottom();
        return;
    }

    const key = stepKey(payload);
    const el = stepEls[key] || chatEl.querySelector('.ai-step.running:last-of-type');
    if (!el) return;
    const ok = !!payload.ok;
    el.classList.remove('running');
    el.classList.add(ok ? 'ok' : 'fail');
    const result = payload.result || {};
    const detail = ok
        ? (result.exitCode !== undefined && result.exitCode !== null && result.exitCode !== 0 ? `完成 · exit ${result.exitCode}`
            : result.rowCount !== undefined ? `${result.rowCount} 行` : (result.scriptId ? `${result.name} ${result.version}` : '完成'))
        : (result.error || '失败');
    el.querySelector('.ai-step-status').textContent = detail;
    scrollToBottom();
}

/* ---------------- 上下文感知 ---------------- */

/** router 页面切换时注入（同时清空上一页的选中对象：换页即换上下文） */
export function setPage(ctx) {
    context = ctx || null;
    target = null;
    paintContext();
}

/** 业务页面注入选中对象（如脚本管理页打开编辑弹窗时） */
export function setTarget(t) {
    target = t || null;
    paintContext();
}

function paintContext() {
    if (!ctxEl || !ctxTextEl) return;
    const bits = [];
    if (context) bits.push([context.domainLabel, context.pageLabel].filter(Boolean).join(' › '));
    if (target && target.kind === 'script' && target.name) bits.push(target.name);
    if (!bits.length) { ctxEl.style.display = 'none'; return; }
    ctxEl.style.display = 'flex';
    ctxTextEl.textContent = bits.join(' · ');
    ctxTextEl.title = ctxTextEl.textContent;
    panel.querySelector('#ai-context-close').hidden = !target;
}

/** 组装随提问发送的上下文（system 消息，不落本地历史与存储） */
async function buildPreamble() {
    const lines = [];
    if (context) {
        const where = [context.domainLabel, context.pageLabel].filter(Boolean).join(' › ');
        lines.push(`【当前界面】${where}`);
    }
    if (target && target.kind === 'script' && target.content) {
        lines.push(`【当前脚本】${target.name || '未命名'}（${target.type === 'python' ? 'Python' : 'Shell'}）内容如下：`);
        lines.push('```' + (target.type === 'python' ? 'python' : 'bash'));
        lines.push(target.content);
        lines.push('```');
    }
    // Agent 模式带上已打开的终端会话：模型无需先调 list_terminals 就知道可复用的排障现场
    if (agentEnabled) {
        const t = await api.terminal.list().catch(() => null);
        const sessions = t && t.ok && Array.isArray(t.sessions) ? t.sessions : [];
        if (sessions.length) {
            lines.push(`【当前终端会话】${sessions.map(s => {
                const where = s.currentHost ? `，当前 shell=${s.currentHost}${(s.currentIps || []).length ? '/' + s.currentIps[0] : ''}（最近探测，可能已 ssh 跳转）` : '';
                return `${s.hostName}（sessionId=${s.sessionId}，空闲 ${Math.round((s.idleMs || 0) / 1000)}s${where}）`;
            }).join('；')}`);
            lines.push('远程命令优先用 terminal_run 复用以上会话（延续用户当前目录与环境），不要新建 SSH 连接；会话当前 shell 与建连主机不同时，以 currentHost 为实际执行主机。');
        }
    }
    if (!lines.length) return '';
    lines.push('请结合以上界面上下文回答用户问题；给出的命令与脚本需可直接复制执行。');
    return lines.join('\n');
}

/* ---------------- 场景化快捷指令 ---------------- */

const QUICK_COMMANDS = [
    { label: '巡检排障', prompt: '请给出一次快速巡检与排障方案：先列检查项与判定标准，再给可直接执行的命令。', auto: true, needTarget: false },
    { label: '生成脚本', prompt: '请为以下需求生成一个可直接保存的运维脚本（只输出脚本本体与简要说明）：\n', auto: false, needTarget: false },
    { label: '优化脚本', prompt: '请优化当前脚本：指出存在的问题，并给出优化后的完整脚本与修改说明。', auto: true, needTarget: true },
    { label: '解读日志', prompt: '请解读以下日志或命令输出，指出异常点、风险与建议处理：\n', auto: false, needTarget: false }
];

function paintQuick() {
    if (!quickEl) return;
    quickEl.innerHTML = QUICK_COMMANDS.map((c, i) =>
        `<button class="ai-chip" data-idx="${i}">${esc(c.label)}</button>`).join('');
    quickEl.querySelectorAll('.ai-chip').forEach(btn =>
        btn.addEventListener('click', () => {
            const cmd = QUICK_COMMANDS[Number(btn.dataset.idx)];
            if (!cmd) return;
            if (cmd.needTarget && !(target && target.content)) {
                inputEl.value = cmd.prompt;
                inputEl.focus();
                toast('未检测到选中脚本，请补充脚本内容或到「脚本管理」打开一个脚本', 'info');
                return;
            }
            inputEl.value = cmd.prompt;
            if (cmd.auto) send();
            else inputEl.focus();
        }));
}

/* ---------------- 对话 ---------------- */

const usable = () => canModule('ai', 'operator');

function paintActivity() {
    sendBtn.disabled = sending;
    sendBtn.hidden = sending;
    stopBtn.style.display = sending ? '' : 'none';
    panel.querySelector('#ai-compose-state').textContent = sending ? '正在生成回复…' : 'Enter 发送 · Shift+Enter 换行';
    for (const id of ['ai-session-new','ai-new-chat','ai-sessions','ai-clear']) panel.querySelector('#' + id).disabled = sending;
    quickEl.querySelectorAll('button').forEach(btn => { btn.disabled = sending; });
    if (entryEl) {
        const open = panel.classList.contains('open');
        entryEl.classList.toggle('active', open);
        entryEl.setAttribute('aria-expanded', String(open));
        entryEl.querySelector('#ai-entry-state').textContent = sending ? '正在生成回复…' : open ? '收起工作台' : '打开工作台';
    }
}

async function send() {
    const text = inputEl.value.trim();
    if (!text || sending) return;
    if (!usable()) { toast('当前账号对 AI 助手仅有查看权限，无法对话', 'warn'); return; }

    ++historyVersion;
    inputEl.value = '';
    clearSteps();
    appendMessage('user', text);
    const history = [...messages];
    messages = history.concat([{ role: 'user', content: text }]);

    sending = true;
    hideSessionsPop(); hideScopePop(); hideConfirm();
    paintActivity();
    appendMessage('assistant', '', { streaming: true });

    try {
        // 上下文以 system 消息随本次请求发出（不进入本地历史与存储）
        const outbound = [];
        const pre = await buildPreamble();
        if (pre) outbound.push({ role: 'system', content: pre });
        outbound.push(...history, { role: 'user', content: text });

        // 流式：delta 由 onAiStream 回填；完整文本在返回值中；Agent 轨迹由 onAiStep 推送
        const res = await api.ai.chat(outbound, agentEnabled, currentRole, agentEnabled ? buildScopePayload() : null);
        if (res && res.ok) {
            messages = messages.concat([{ role: 'assistant', content: res.text }]);
            if (streamingEl) finalizeStreaming(res.text);
        } else if (res && res.aborted) {
            const partial = streamingRaw;
            messages = messages.concat([{ role: 'assistant', content: partial || '（已停止生成）' }]);
            if (streamingEl) finalizeStreaming(partial ? `${partial}\n\n*（已停止生成）*` : '已停止生成');
            toast('已停止生成', 'info');
        } else {
            const tip = `⚠️ ${(res && res.message) || 'AI 请求失败'}`;
            if (streamingEl) {
                streamingEl.querySelector('.ai-msg-bubble').innerHTML = renderContent(tip) || ' ';
                finishStreaming();
            } else {
                appendMessage('assistant', tip);
            }
        }
    } catch (err) {
        const tip = `⚠️ ${err.message}`;
        if (streamingEl) {
            streamingEl.querySelector('.ai-msg-bubble').innerHTML = renderContent(tip) || ' ';
            finishStreaming();
        } else {
            appendMessage('assistant', tip);
        }
    } finally {
        cancelPendingApprovals();
        sending = false;
        paintActivity();
    }
}

/** 停止当前生成：中止主进程 fetch 与 Agent 循环，保留已输出的部分内容 */
async function stopGeneration() {
    if (!sending) return;
    if (stopBtn) { stopBtn.disabled = true; stopBtn.textContent = '停止中…'; }
    try {
        await api.ai.chatAbort();
    } catch (err) { /* 主进程会在对话结束时统一收尾 */ }
    if (stopBtn) { stopBtn.disabled = false; stopBtn.textContent = '停止'; }
}

function restoreMessages(rows) {
    messages = (Array.isArray(rows) ? rows : []).filter(m =>
        (m?.role === 'user' || m?.role === 'assistant') && m.content);
    chatEl.innerHTML = '';
    if (!messages.length) paintEmpty();
    else messages.forEach(m => appendMessage(m.role, m.content));
}

let historyVersion = 0;
async function loadHistory() {
    const version = ++historyVersion;
    try {
        const res = await api.ai.chatHistory();
        if (version !== historyVersion || !visible) return;
        restoreMessages(res?.ok ? res.messages : []);
    } catch (err) {
        if (version !== historyVersion || !visible) return;
        chatEl.innerHTML = '<div class="ai-empty">历史加载失败：' + esc(err.message) + '</div>';
    }
}

/* ---------------- 会话管理 ---------------- */

async function loadSessions() {
    try {
        const res = await api.ai.sessions.list();
        if (res && res.ok) {
            sessions = res.sessions || [];
            activeSessionId = res.activeId || null;
        }
    } catch (err) {
        sessions = [];
        activeSessionId = null;
    }
    renderSessions();
}

function renderSessions() {
    if (!sessionsListEl) return;
    sessionsListEl.innerHTML = sessions.length ? sessions.map(s => `
        <div class="ai-session-item ${s.id === activeSessionId ? 'active' : ''}" data-id="${esc(s.id)}">
            <div class="ai-session-main">
                <strong>${esc(s.title || '新会话')}</strong>
                <span>${esc(String(s.messageCount === undefined ? 0 : s.messageCount))} 条 · ${esc(s.updatedAt || '-')}</span>
            </div>
            <button class="ai-session-del" data-del="${esc(s.id)}" title="删除会话">×</button>
        </div>`).join('') : '<div class="ai-empty">暂无历史会话</div>';
}

function hideSessionsPop() {
    if (sessionsPopEl) sessionsPopEl.classList.remove('open');
    panel.querySelector('#ai-sessions').setAttribute('aria-expanded', 'false');
}

async function switchSession(id) {
    try {
        const res = await api.ai.sessions.switchTo(id);
        if (res && res.ok) {
            activeSessionId = id;
            ++historyVersion;
            restoreMessages(res.messages);
            renderSessions();
            hideSessionsPop();
            hideConfirm();
        } else {
            toast((res && res.message) || '切换会话失败', 'warn');
        }
    } catch (err) {
        toast('切换会话失败：' + err.message, 'danger');
    }
}

async function createSession() {
    try {
        const res = await api.ai.sessions.create();
        if (res && res.ok) {
            activeSessionId = res.session.id;
            messages = [];
            paintEmpty();
            await loadSessions();
            hideSessionsPop();
            hideConfirm();
            toast('已新建会话', 'success');
        }
    } catch (err) {
        toast('新建会话失败：' + err.message, 'danger');
    }
}

async function deleteSession(id) {
    try {
        const res = await api.ai.sessions.remove(id);
        if (res && res.ok) {
            if (activeSessionId === id) {
                activeSessionId = res.activeId || null;
                await loadHistory();
            }
            await loadSessions();
            toast('会话已删除', 'success');
        } else {
            toast((res && res.message) || '删除失败', 'warn');
        }
    } catch (err) {
        toast('删除失败：' + err.message, 'danger');
    }
}

/* ---------------- 清空（面板内二次确认，替代原生 confirm） ---------------- */

function showConfirm() {
    hideSessionsPop();
    if (confirmEl) confirmEl.style.display = 'flex';
}

function hideConfirm() {
    if (confirmEl) confirmEl.style.display = 'none';
}

async function clearCurrentSession() {
    try {
        await api.ai.chatClear();
        messages = [];
        paintEmpty();
        hideConfirm();
        await loadSessions();
        toast('当前会话已清空', 'success');
    } catch (err) {
        toast('清空失败：' + err.message, 'danger');
    }
}

/* ---------------- 保存为脚本管理 ---------------- */

const detectExt = code => /#!.*python|^\s*(import|from)\s+\w+/m.test(String(code || '').slice(0, 200)) ? '.py' : '.sh';

function openSaveForm(msgEl) {
    if (!msgEl) return;
    const actionsEl = msgEl.querySelector('.ai-msg-actions');
    if (!actionsEl) return;
    const content = codeStore[msgEl.dataset.codeId] || '';
    const ext = detectExt(content);
    actionsEl.outerHTML = `<div class="ai-save-form">
        <div class="ai-save-row">
            <input class="input mono" data-f="name" value="ai_${Date.now().toString(36)}${ext}" placeholder="脚本名">
            <select class="select" data-f="type">
                <option value="shell"${ext === '.sh' ? ' selected' : ''}>Shell</option>
                <option value="python"${ext === '.py' ? ' selected' : ''}>Python</option>
            </select>
        </div>
        <input class="input" data-f="desc" placeholder="脚本描述（可选）">
        <div class="ai-save-actions">
            <button class="btn btn-primary btn-sm" data-act="save-confirm">保存到脚本管理</button>
            <button class="btn btn-ghost btn-sm" data-act="save-cancel">取消</button>
        </div>
    </div>`;
    const nameInput = msgEl.querySelector('.ai-save-form [data-f="name"]');
    if (nameInput) { nameInput.focus(); nameInput.select(); }
}

async function submitSaveForm(msgEl) {
    const form = msgEl.querySelector('.ai-save-form');
    if (!form) return;
    const name = form.querySelector('[data-f="name"]').value.trim();
    const type = form.querySelector('[data-f="type"]').value;
    const desc = form.querySelector('[data-f="desc"]').value.trim();
    const content = codeStore[msgEl.dataset.codeId] || '';

    if (!name) { toast('请填写脚本名', 'warn'); return; }
    if (!content.trim()) { toast('脚本内容为空', 'warn'); return; }
    if (!canModule('scripts', 'operator')) {
        toast('保存为脚本需要「脚本管理」模块的可写权限', 'warn');
        return;
    }

    const res = await api.scripts.save({ name, type, desc, content });
    if (res && res.ok) {
        form.outerHTML = `<div class="ai-saved-note">已保存为脚本 ${esc(name)}（${esc(res.script.version || 'v1')}），可到「脚本管理」查看与执行</div>`;
        toast('已保存到脚本管理', 'success');
    } else {
        toast((res && res.message) || '保存失败', 'danger');
    }
}

function restoreActions(msgEl) {
    const form = msgEl.querySelector('.ai-save-form');
    if (!form) return;
    form.outerHTML = actionsRow(msgEl.dataset.codeId);
}

function copyCode(codeId) {
    const code = codeStore[codeId];
    navigator.clipboard.writeText(code || '')
        .then(() => toast('已复制', 'success'))
        .catch(() => toast('复制失败', 'danger'));
}

/* ---------------- 显隐与生命周期 ---------------- */

function toggle(force) {
    if (!panel) return;
    const open = force !== undefined ? !!force : !panel.classList.contains('open');
    panel.classList.toggle('open', open);
    panel.inert = !open;
    paintActivity();
    if (!open) {
        hideScopePop();
        if (visible) entryEl?.focus();
        hideSessionsPop();
        hideConfirm();
    }
    if (open) {
        applyPanelGeometry(savedGeometry());
        hideSessionsPop();
        inputEl.focus();
        if (!loaded) { loaded = true; loadHistory(); }
        loadModels();
    }
}

/* ---------------- 模型切换 / 提示词角色 / Agent 开关 ---------------- */

/** 加载提示词角色下拉（管理员在「AI 配置」维护；选中即存为用户默认，跨重启保留） */
async function loadRoles() {
    if (!roleSelEl) return;
    try {
        const res = await api.ai.roles.list();
        if (!res || !res.ok) return;
        const roles = res.roles || [];
        currentRole = res.current && roles.some(r => r.id === res.current) ? res.current : '';
        roleSelEl.innerHTML = roles.map(r =>
            `<option value="${esc(r.id)}"${r.id === currentRole ? ' selected' : ''}>${esc(r.name)}</option>`).join('')
            || '<option value="">默认助手</option>';
        roleSelEl.title = roles.length ? '切换提示词角色' : '尚无角色，请到「AI 配置」添加';
    } catch (err) { /* 静默：角色为增强能力 */ }
}

/** 渲染模型切换：档案下拉 + 自填模型名输入，标签显示当前协议 */
function paintModels(info) {
    const current = info.model || info.defaultModel || '';
    if (modelInputEl) {
        modelInputEl.value = current;
        modelInputEl.title = `当前模型：${current || '未配置'}（回车切换，仅影响本人会话）`;
    }
    if (profileSelEl) {
        const profiles = info.profiles || [];
        const selected = info.profileId || info.defaultProfileId || '';
        profileSelEl.innerHTML = profiles.length
            ? profiles.map(p => `<option value="${esc(p.id)}"${p.id === selected ? ' selected' : ''}>${esc(p.name)}${p.id === info.defaultProfileId ? '（默认）' : ''}</option>`).join('')
            : '<option value="">默认配置</option>';
        profileSelEl.title = profiles.length ? '切换模型档案（仅影响本人会话，在「AI 配置」页维护）' : '尚无模型档案，请到「AI 配置」添加';
    }
    if (modelTagEl) {
        modelTagEl.textContent = info.label || (info.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI 兼容');
        modelTagEl.style.display = '';
    }
}

async function loadModels() {
    try {
        const res = await api.ai.model.get();
        if (!res || !res.ok) return;
        paintModels(res);
    } catch (err) { /* 静默：仅为辅助展示 */ }
}

async function switchModel(model) {
    const name = String(model || '').trim();
    if (!name) { toast('模型名不能为空', 'warn'); await loadModels(); return; }
    try {
        const res = await api.ai.model.save(name);
        if (res && res.ok) {
            if (modelInputEl) modelInputEl.value = res.model || name;
            toast(`已切换到模型 ${name}`, 'success');
        } else {
            toast((res && res.message) || '模型切换失败', 'warn');
            await loadModels();
        }
    } catch (err) {
        toast('模型切换失败：' + err.message, 'danger');
        await loadModels();
    }
}

/** 切换本人使用的模型档案（服务端会清掉旧档案下的模型名覆盖） */
async function switchProfile(id) {
    try {
        const res = await api.ai.profileUse(id);
        if (res && res.ok) {
            toast(`已切换模型档案${res.model ? ` · ${res.model}` : ''}`, 'success');
        } else {
            toast((res && res.message) || '档案切换失败', 'warn');
        }
    } catch (err) {
        toast('档案切换失败：' + err.message, 'danger');
    }
    await loadModels();
}

async function loadAgent() {
    try {
        const res = await api.ai.agent.get();
        if (!res || !res.ok) return;
        const globalOn = !!(res.global && res.global.enabled);
        agentSupported = globalOn;
        agentEnabled = !!res.enabled;
        paintAgent();
    } catch (err) {
        agentSupported = false;
        agentEnabled = false;
        paintAgent();
    }
}

function paintAgent() {
    if (agentSwitchEl) {
        agentSwitchEl.checked = agentEnabled && agentSupported;
        agentSwitchEl.disabled = !agentSupported;
    }
    if (agentWrapEl) {
        agentWrapEl.classList.toggle('disabled', !agentSupported);
        agentWrapEl.title = agentSupported
            ? 'Agent 已可用：AI 可调用平台工具完成任务（查询主机 / 数据源与表结构 / 生成数据 / 保存脚本 / 远程与终端执行 / 查询容器 / 流量包与代理流水分析）'
            : 'Agent 总开关未开启，请联系系统管理员在「系统运维 → AI 配置」中启用';
    }
}

async function toggleAgent(enabled) {
    if (!agentSupported) {
        toast('Agent 总开关未开启，请联系系统管理员在「AI 配置」中启用', 'warn');
        paintAgent();
        return;
    }
    try {
        const res = await api.ai.agent.toggle(enabled);
        if (res && res.ok) {
            agentEnabled = !!res.enabled;
            toast(agentEnabled ? 'Agent 已开启：AI 将调用平台工具完成任务' : 'Agent 已关闭', agentEnabled ? 'success' : 'info');
        } else {
            toast((res && res.message) || 'Agent 开关切换失败', 'warn');
        }
    } catch (err) {
        toast('Agent 开关切换失败：' + err.message, 'danger');
    }
    paintAgent();
}

/* ---------------- 操作目标圈定（Agent 白名单） ----------------
   按类别勾选：某类别勾选后 Agent 对该类工具只能操作勾选项；未勾选的类别不限制。
   随每次 agent 模式的 chat 请求以 scope 传给主进程（checkScope 强制拦截）。
*/

function scopeCount() {
    return agentScope.hostIds.length + agentScope.dbIds.length + agentScope.sessionIds.length;
}

function buildScopePayload() {
    const out = {};
    if (agentScope.hostIds.length) out.hostIds = agentScope.hostIds.slice();
    if (agentScope.dbIds.length) out.dbIds = agentScope.dbIds.slice();
    if (agentScope.sessionIds.length) out.sessionIds = agentScope.sessionIds.slice();
    return Object.keys(out).length ? out : null;
}

function paintScope() {
    if (!scopeBtnEl) return;
    const total = scopeCount();
    scopeBtnEl.textContent = total
        ? `已圈定 ${agentScope.hostIds.length ? `主机${agentScope.hostIds.length} ` : ''}${agentScope.dbIds.length ? `库${agentScope.dbIds.length} ` : ''}${agentScope.sessionIds.length ? `终端${agentScope.sessionIds.length}` : ''}`.trim()
        : '未圈定';
    scopeBtnEl.classList.toggle('has-scope', total > 0);
    if (scopePopEl) {
        scopePopEl.querySelectorAll('input[type="checkbox"]').forEach(cb => {
            const kind = cb.dataset.kind;
            cb.checked = !!kind && agentScope[kind].includes(cb.dataset.id);
        });
    }
}

function hideScopePop() {
    if (scopePopEl) scopePopEl.classList.remove('open');
    scopeBtnEl?.setAttribute('aria-expanded', 'false');
}

async function loadScopeData() {
    const [hosts, dbs, terms] = await Promise.all([
        api.hosts.list().catch(() => []),
        api.dbConfig.list().catch(() => []),
        api.terminal.list().catch(() => ({ ok: true, sessions: [] }))
    ]);
    return {
        hosts: Array.isArray(hosts) ? hosts : [],
        dbs: Array.isArray(dbs) ? dbs : [],
        // 终端会话主键是 sessionId（agentExec 用它定位），统一映射到 id 供勾选
        terms: ((terms && Array.isArray(terms.sessions)) ? terms.sessions : []).map(s => ({ ...s, id: s.sessionId }))
    };
}

function scopeGroup(title, kind, items, nameOf, subOf, emptyTip) {
    const rows = items.length
        ? items.map(it => `<label class="ai-scope-item">
                <input type="checkbox" data-kind="${kind}" data-id="${esc(String(it.id))}">
                <span class="ai-scope-name">${esc(nameOf(it))}</span>
                <span class="ai-scope-sub">${esc(subOf(it) || '')}</span>
            </label>`).join('')
        : `<div class="ai-scope-empty">${esc(emptyTip)}</div>`;
    return `<div class="ai-scope-group">
        <div class="ai-scope-group-head">${esc(title)}<span>${items.length}</span></div>
        ${rows}
    </div>`;
}

async function toggleScopePop(forceOpen) {
    if (!scopePopEl) return;
    const open = forceOpen !== undefined ? forceOpen : !scopePopEl.classList.contains('open');
    if (!open) { hideScopePop(); return; }
    hideConfirm(); hideSessionsPop();
    scopeBtnEl.setAttribute('aria-expanded', 'true');
    scopePopEl.querySelector('#ai-scope-search').oninput = null;
    scopePopEl.querySelector('#ai-scope-search').value = '';
    scopeListEl.innerHTML = '<div class="ai-empty">加载中…</div>';
    scopePopEl.classList.add('open');
    const version = ++scopeVersion;
    const d = await loadScopeData();
    if (!scopePopEl.classList.contains('open') || version !== scopeVersion) return;
    const prune = (list, items) => list.filter(id => items.some(it => String(it.id) === id));
    agentScope.hostIds = prune(agentScope.hostIds, d.hosts);
    agentScope.dbIds = prune(agentScope.dbIds, d.dbs);
    agentScope.sessionIds = prune(agentScope.sessionIds, d.terms);
    const search = scopePopEl.querySelector('#ai-scope-search');
    search.oninput = () => renderScopeResults(d, search.value);
    renderScopeResults(d, search.value);
}

function renderScopeResults(d, query) {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (...fields) => {
        const text = fields.join(' ').toLowerCase();
        return tokens.every(token => text.includes(token));
    };
    const hosts = d.hosts.filter(h => matches(h.name, h.ip, h.user));
    const dbs = d.dbs.filter(s => matches(s.name, s.host, s.dbType, s.type));
    const terms = d.terms.filter(s => matches(s.hostName, s.currentHost, ...(s.currentIps || [])));
    scopeListEl.scrollTop = 0;
    scopeListEl.innerHTML =
        scopeGroup('主机（SSH）', 'hostIds', hosts, h => h.name, h => h.ip, tokens.length ? '无匹配主机' : '暂无纳管主机') +
        scopeGroup('数据源（数据库）', 'dbIds', dbs, s => s.name, s => s.dbType || s.type || '', tokens.length ? '无匹配数据源' : '暂无数据源') +
        scopeGroup('终端会话（已打开）', 'sessionIds', terms, s => s.hostName, s => `${Math.round((s.idleMs || 0) / 1000)}s 前活跃`, tokens.length ? '无匹配会话' : '暂无终端会话，可在「任务执行」工作台打开');
    paintScope();
}

/* ---------------- 高危执行审批 ----------------
   主进程 ai:chat 期间推送 ai:approval（工具带 needsApproval）；
   弹窗排队展示，用户点同意/拒绝后回传 ai:approval:reply；超时由主进程自动拒绝。
*/

function renderApproval() {
    if (!approvalMaskEl) return;
    if (!approvalCurrent) { approvalMaskEl.style.display = 'none'; return; }
    approvalMaskEl.style.display = 'flex';
    const info = approvalCurrent;
    approvalToolEl.innerHTML = `<strong>${esc(info.label || info.name)}</strong><span class="ai-approval-name mono">${esc(info.name)}</span>`;
    let argsText = '';
    try { argsText = JSON.stringify(info.args || {}, null, 2); } catch (e) { argsText = String(info.args || ''); }
    approvalArgsEl.textContent = argsText.length > 1200 ? argsText.slice(0, 1200) + '\n…（已截断）' : argsText;
}

function pushApproval(info) {
    if (!info || !info.requestId) return;
    approvalQueue.push(info);
    if (!approvalCurrent) {
        approvalCurrent = approvalQueue.shift();
        renderApproval();
    }
}

async function answerApproval(approved) {
    const info = approvalCurrent;
    if (!info) return;
    approvalCurrent = null;
    renderApproval();
    try { await api.ai.approvalReply(info.requestId, approved); } catch (e) { /* 主进程已超时处理 */ }
    toast(approved ? `已同意执行：${info.label || info.name}` : `已拒绝：${info.label || info.name}`, approved ? 'success' : 'warn');
    if (approvalQueue.length) {
        approvalCurrent = approvalQueue.shift();
        renderApproval();
    }
}

/** 对话结束/失败时清理残留审批（主进程侧已 resolve 时回传无害） */
function cancelPendingApprovals() {
    const leftovers = approvalCurrent ? [approvalCurrent, ...approvalQueue] : approvalQueue.slice();
    approvalQueue.length = 0;
    approvalCurrent = null;
    renderApproval();
    leftovers.forEach(info => { api.ai.approvalReply(info.requestId, false).catch(() => { }); });
}

function bindEvents() {
    sendBtn.addEventListener('click', send);
    if (stopBtn) stopBtn.addEventListener('click', stopGeneration);
    if (modelInputEl) {
        modelInputEl.addEventListener('change', () => switchModel(modelInputEl.value));
        modelInputEl.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); switchModel(modelInputEl.value); modelInputEl.blur(); }
        });
    }
    if (profileSelEl) profileSelEl.addEventListener('change', () => switchProfile(profileSelEl.value));
    if (roleSelEl) roleSelEl.addEventListener('change', async () => {
        currentRole = roleSelEl.value;
        api.ai.roles.select(currentRole).catch(() => { });
        const hit = (roleSelEl.selectedOptions[0] || {}).textContent;
        toast(`已切换提示词角色：${hit || '默认'}`, 'info');
    });
    if (agentSwitchEl) agentSwitchEl.addEventListener('change', () => toggleAgent(agentSwitchEl.checked));
    inputEl.addEventListener('keydown', e => {
        if (!e.isComposing && e.keyCode !== 229 && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });
    panel.querySelector('#ai-close').addEventListener('click', () => toggle(false));
    panel.querySelector('#ai-clear').addEventListener('click', showConfirm);
    panel.querySelector('#ai-confirm-yes').addEventListener('click', clearCurrentSession);
    panel.querySelector('#ai-confirm-no').addEventListener('click', hideConfirm);
    panel.querySelector('#ai-context-close').addEventListener('click', () => {
        target = null;
        paintContext();
    });

    const sessionsBtn = panel.querySelector('#ai-sessions');
    sessionsBtn.addEventListener('click', async e => {
        e.stopPropagation();
        if (sessionsPopEl.classList.contains('open')) { hideSessionsPop(); return; }
        hideScopePop(); hideConfirm();
        sessionsPopEl.classList.add('open');
        sessionsBtn.setAttribute('aria-expanded', 'true');
        await loadSessions();
    });
    panel.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || e.isComposing) return;
        if (sessionsPopEl.classList.contains('open')) { hideSessionsPop(); sessionsBtn.focus(); }
        else if (scopePopEl.classList.contains('open')) { hideScopePop(); scopeBtnEl.focus(); }
        else if (confirmEl.style.display === 'flex') { hideConfirm(); panel.querySelector('#ai-clear').focus(); }
    });
    panel.querySelector('#ai-new-chat').addEventListener('click', createSession);
    panel.querySelector('#ai-session-new').addEventListener('click', createSession);

    sessionsListEl.addEventListener('click', e => {
        const del = e.target.closest('.ai-session-del');
        if (del) {
            // 两段式删除：第一次点击进入确认态
            if (del.dataset.armed !== '1') {
                del.dataset.armed = '1';
                del.textContent = '确认删除';
                del.classList.add('armed');
                setTimeout(() => {
                    if (del.isConnected) { del.dataset.armed = ''; del.textContent = '×'; del.classList.remove('armed'); }
                }, 2600);
            } else {
                deleteSession(del.dataset.del);
            }
            return;
        }
        const item = e.target.closest('.ai-session-item');
        if (item) switchSession(item.dataset.id);
    });

    // 点击面板其他区域收起会话/目标弹层
    panel.addEventListener('click', e => {
        if (sessionsPopEl.classList.contains('open') && !e.target.closest('#ai-sessions-pop') && !e.target.closest('#ai-sessions')) {
            hideSessionsPop();
        }
        if (scopePopEl && scopePopEl.classList.contains('open') && !e.target.closest('#ai-scope-pop') && !e.target.closest('#ai-scope-btn')) {
            hideScopePop();
        }
    });

    // 操作目标圈定
    if (scopeBtnEl) {
        scopeBtnEl.addEventListener('click', e => {
            e.stopPropagation();
            toggleScopePop();
        });
    }
    if (scopePopEl) {
        scopePopEl.querySelector('#ai-scope-clear').addEventListener('click', () => {
            agentScope = { hostIds: [], dbIds: [], sessionIds: [] };
            paintScope();
            toast('已清空操作目标圈定（不限制）', 'info');
        });
    }
    if (scopeListEl) {
        scopeListEl.addEventListener('change', e => {
            const cb = e.target.closest('input[type="checkbox"]');
            if (!cb || !cb.dataset.kind) return;
            const list = agentScope[cb.dataset.kind];
            const i = list.indexOf(cb.dataset.id);
            if (cb.checked && i < 0) list.push(cb.dataset.id);
            if (!cb.checked && i >= 0) list.splice(i, 1);
            paintScope();
        });
    }

    // 高危执行审批
    if (approvalMaskEl) {
        approvalMaskEl.querySelector('#ai-approval-allow').addEventListener('click', () => answerApproval(true));
        approvalMaskEl.querySelector('#ai-approval-deny').addEventListener('click', () => answerApproval(false));
    }

    // 对话区：代码块复制 / 消息级操作（保存为脚本、复制、保存表单）
    chatEl.addEventListener('scroll', () => { autoFollow = atBottom(); });
    chatEl.addEventListener('click', e => {
        const copyBtn = e.target.closest('.ai-copy');
        if (copyBtn) { copyCode(copyBtn.dataset.code); return; }
        const act = e.target.closest('[data-act]');
        if (!act) return;
        const msgEl = act.closest('.ai-msg');
        switch (act.dataset.act) {
            case 'copy': copyCode(act.dataset.code || (msgEl && msgEl.dataset.codeId)); break;
            case 'save': openSaveForm(msgEl); break;
            case 'save-confirm': submitSaveForm(msgEl); break;
            case 'save-cancel': restoreActions(msgEl); break;
        }
    });

    // 侧边栏入口卡
    if (entryEl) entryEl.addEventListener('click', () => toggle());

    // Shift+A 全局快捷键（输入状态下不触发）
    document.addEventListener('keydown', e => {
        if (!visible || !panel) return;
        if (!e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
        if (String(e.key).toLowerCase() !== 'a') return;
        const t = e.target;
        if (t && (/(INPUT|TEXTAREA|SELECT)/.test(t.tagName) || t.isContentEditable)) return;
        e.preventDefault();
        toggle();
    });

    // 流式订阅（仅订阅一次）
    if (typeof api.onAiStream === 'function' && !unsubStream) {
        unsubStream = api.onAiStream(payload => {
            if (!payload) return;
            if (payload.retry) { toast('网络瞬时波动，正在自动重试…', 'warn'); streamingRaw = ''; return; }
            if (payload.compressed) { showCompressNote(payload.compressed); return; }
            if (payload.reasoning) { updateReasoning(payload.reasoning); return; }
            if (payload.delta) updateStreaming(payload.delta);
        });
    }
    // Agent 工具执行轨迹订阅
    if (typeof api.onAiStep === 'function' && !unsubStep) {
        unsubStep = api.onAiStep(payload => { if (payload) renderStep(payload); });
    }
    // Agent 高危执行审批订阅
    if (typeof api.onAiApproval === 'function' && !unsubApproval) {
        unsubApproval = api.onAiApproval(payload => { if (payload) pushApproval(payload); });
    }
    // D 线待办提醒：不在工作台页时提示去处理（工作台页内自行提示，避免重复）
    if (typeof api.onAgentUpdated === 'function' && !unsubAgentBoard) {
        unsubAgentBoard = api.onAgentUpdated(payload => {
            if (!payload || payload.kind !== 'attention') return;
            if (context && context.pageId === 'agentBoard') return;
            toast('Agent 工单有新的人工待办，请到「系统运维 → Agent 工作台」处理', 'warn');
        });
    }

    bindResizer();
}

/* ---------------- 面板几何（位置 + 尺寸）持久化 ----------------
   自由悬浮框：top/left/width/height 全部由 JS 写入内联样式，
   CSS 只提供开关动画（scale+opacity）。
   拖标题栏移动，左柄调宽，底柄调高，位置/尺寸均持久到 localStorage。
*/

const WIDTH_KEY = 'sgops.aiPanelWidth';
const PANEL_POS_KEY = 'sgops.aiPanelGeometry';
const MIN_WIDTH = 300;
const MAX_WIDTH = 720;
const DEFAULT_WIDTH = 440;
const MIN_HEIGHT = 300;
const DEFAULT_HEIGHT = Math.round(window.innerHeight * 0.76);

function savedGeometry() {
    try {
        const raw = JSON.parse(localStorage.getItem(PANEL_POS_KEY) || 'null');
        if (raw && Number.isFinite(raw.top) && Number.isFinite(raw.left)
            && Number.isFinite(raw.width) && Number.isFinite(raw.height)) {
            return raw;
        }
    } catch (e) { /* ignore */ }
    // 回退：右侧居中默认位置
    const w = Math.min(Math.max(Number(localStorage.getItem(WIDTH_KEY)) || DEFAULT_WIDTH, MIN_WIDTH), MAX_WIDTH);
    const h = Math.max(DEFAULT_HEIGHT, MIN_HEIGHT);
    return {
        left: Math.max(0, window.innerWidth - w - 24),
        top: 72,
        width: w,
        height: h
    };
}

function applyPanelGeometry(g) {
    if (!panel) return;
    panel.style.left = `${g.left}px`;
    panel.style.top = `${g.top}px`;
    panel.style.width = `${g.width}px`;
    panel.style.height = `${g.height}px`;
    resizerEl?.setAttribute('aria-valuenow', String(Math.round(g.width)));
}

/** @deprecated – kept for callers that may still reference applyWidth directly */
function applyWidth(px) {
    if (!panel) return;
    const g = savedGeometry();
    applyPanelGeometry({ ...g, width: Math.min(Math.max(px, MIN_WIDTH), MAX_WIDTH) });
}

function savedWidth() {
    return savedGeometry().width;
}

function bindDrag() {
    dragHandleEl = panel.querySelector('.ai-panel-head');
    if (!dragHandleEl || !panel) return;
    let dragging = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;

    const onMove = e => {
        if (!dragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        const W = panel.offsetWidth;
        const H = panel.offsetHeight;
        const left = Math.min(Math.max(startLeft + dx, 0), window.innerWidth - W);
        const top = Math.min(Math.max(startTop + dy, 0), window.innerHeight - H);
        panel.style.left = `${left}px`;
        panel.style.top = `${top}px`;
    };

    const onUp = () => {
        if (!dragging) return;
        dragging = false;
        document.body.classList.remove('ai-resizing');
        const left = parseInt(panel.style.left, 10) || 0;
        const top = parseInt(panel.style.top, 10) || 0;
        const width = parseInt(panel.style.width, 10) || DEFAULT_WIDTH;
        const height = parseInt(panel.style.height, 10) || DEFAULT_HEIGHT;
        localStorage.setItem(PANEL_POS_KEY, JSON.stringify({ left, top, width, height }));
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('lostpointercapture', onUp);
    };

    dragHandleEl.addEventListener('pointerdown', e => {
        // 不要在操作按钮上触发拖动
        if (e.target.closest('button, a, input, select, textarea')) return;
        if (e.button !== 0) return;
        e.preventDefault();
        dragging = true;
        startX = e.clientX;
        startY = e.clientY;
        startLeft = parseInt(panel.style.left, 10) || 0;
        startTop = parseInt(panel.style.top, 10) || 0;
        document.body.classList.add('ai-resizing');
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        window.addEventListener('lostpointercapture', onUp);
        try { dragHandleEl.setPointerCapture(e.pointerId); } catch (err) { /* 退化 */ }
    });
}

function bindResizer() {
    if (!resizerEl || !panel) return;
    const limit = () => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - 16));
    resizerEl.addEventListener('keydown', e => {
        const current = parseInt(panel.style.width, 10) || DEFAULT_WIDTH;
        const next = { ArrowLeft: current + 20, ArrowRight: current - 20, Home: MIN_WIDTH, End: limit() }[e.key];
        if (!Number.isFinite(next)) return;
        e.preventDefault();
        const width = Math.min(limit(), Math.max(MIN_WIDTH, next));
        panel.style.width = `${width}px`;
        resizerEl.setAttribute('aria-valuenow', String(width));
        const g = savedGeometry();
        localStorage.setItem(PANEL_POS_KEY, JSON.stringify({ ...g, width }));
    });

    let dragging = false;
    let startRight = 0;  // 拖动开始时面板右边缘（保持不变）
    const onMove = e => {
        if (!dragging) return;
        // 右边缘固定，左边延伸：宽度 = 右边缘 - 鼠标X
        const newWidth = Math.min(Math.max(startRight - e.clientX, MIN_WIDTH), limit());
        const newLeft = startRight - newWidth;
        panel.style.width = `${newWidth}px`;
        panel.style.left = `${Math.max(newLeft, 0)}px`;
    };
    const onUp = () => {
        if (!dragging) return;
        dragging = false;
        document.body.classList.remove('ai-resizing');
        const left = parseInt(panel.style.left, 10) || 0;
        const top = parseInt(panel.style.top, 10) || 0;
        const width = parseInt(panel.style.width, 10) || DEFAULT_WIDTH;
        const height = parseInt(panel.style.height, 10) || DEFAULT_HEIGHT;
        resizerEl.setAttribute('aria-valuenow', String(width));
        localStorage.setItem(PANEL_POS_KEY, JSON.stringify({ left, top, width, height }));
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('lostpointercapture', onUp);
    };
    resizerEl.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        dragging = true;
        // 记录拖动开始时面板右边缘，整个拖动过程保持不变
        startRight = parseInt(panel.style.left, 10) + parseInt(panel.style.width, 10) || 0;
        document.body.classList.add('ai-resizing');
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        window.addEventListener('lostpointercapture', onUp);
        try { resizerEl.setPointerCapture(e.pointerId); } catch (err) { /* 退化 */ }
    });
    resizerEl.addEventListener('dblclick', () => {
        const g = savedGeometry();
        const width = DEFAULT_WIDTH;
        panel.style.width = `${width}px`;
        resizerEl.setAttribute('aria-valuenow', String(width));
        localStorage.setItem(PANEL_POS_KEY, JSON.stringify({ ...g, width }));
        toast('已恢复 AI 工作台默认宽度', 'info');
    });
}

function bindResizeS() {
    resizeSEl = document.getElementById('ai-resize-s');
    if (!resizeSEl || !panel) return;
    let dragging = false;
    const onMove = e => {
        if (!dragging) return;
        const top = parseInt(panel.style.top, 10) || 0;
        const raw = e.clientY - top;
        const height = Math.max(raw, MIN_HEIGHT);
        panel.style.height = `${height}px`;
    };
    const onUp = () => {
        if (!dragging) return;
        dragging = false;
        document.body.classList.remove('ai-resizing');
        const left = parseInt(panel.style.left, 10) || 0;
        const top = parseInt(panel.style.top, 10) || 0;
        const width = parseInt(panel.style.width, 10) || DEFAULT_WIDTH;
        const height = parseInt(panel.style.height, 10) || DEFAULT_HEIGHT;
        localStorage.setItem(PANEL_POS_KEY, JSON.stringify({ left, top, width, height }));
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('lostpointercapture', onUp);
    };
    resizeSEl.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        dragging = true;
        document.body.classList.add('ai-resizing');
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        window.addEventListener('lostpointercapture', onUp);
        try { resizeSEl.setPointerCapture(e.pointerId); } catch (err) { /* 退化 */ }
    });
}

/** 初始化：在 ai 模块对当前账号可见时调用（bootstrap 流程） */
export function init() {
    visible = canModule('ai', 'viewer');
    if (!visible) return;

    if (panel) {
        // 重复初始化（如退出后重新登录）：仅需保证入口卡可见
        if (entryEl) entryEl.style.display = '';
        return;
    }

    panel = document.getElementById('ai-panel');
    entryEl = document.getElementById('ai-entry');
    if (entryEl) entryEl.style.display = visible ? '' : 'none';
    chatEl = panel.querySelector('#ai-chat');
    inputEl = panel.querySelector('#ai-input');
    sendBtn = panel.querySelector('#ai-send');
    stopBtn = panel.querySelector('#ai-stop');
    quickEl = panel.querySelector('#ai-quick');
    ctxEl = panel.querySelector('#ai-context');
    ctxTextEl = panel.querySelector('#ai-context-text');
    sessionsPopEl = panel.querySelector('#ai-sessions-pop');
    sessionsListEl = panel.querySelector('#ai-sessions-list');
    confirmEl = panel.querySelector('#ai-confirm');
    modelTagEl = panel.querySelector('#ai-model-tag');
    modelInputEl = panel.querySelector('#ai-model-input');
    profileSelEl = panel.querySelector('#ai-profile-switch');
    roleSelEl = panel.querySelector('#ai-role-select');
    agentSwitchEl = panel.querySelector('#ai-agent-switch');
    agentWrapEl = panel.querySelector('#ai-agent-wrap');
    scopeBtnEl = panel.querySelector('#ai-scope-btn');
    scopePopEl = panel.querySelector('#ai-scope-pop');
    scopeListEl = panel.querySelector('#ai-scope-list');
    approvalMaskEl = document.getElementById('ai-approval-mask');
    approvalToolEl = document.getElementById('ai-approval-tool');
    approvalArgsEl = document.getElementById('ai-approval-args');
    resizerEl = panel.querySelector('#ai-resizer');

    bindEvents();
    // 配置页增删/启用档案后即时同步面板下拉（面板常驻，不会重新 init）
    window.addEventListener('sgops:ai-profiles-changed', () => loadModels());
    paintQuick();
    paintContext();
    paintAgent();
    paintScope();
    loadModels();
    loadRoles();
    loadAgent();

    // 悬浮框模式：默认收起，用户点击入口卡或 Shift+A 才打开
    loaded = false;
    applyPanelGeometry(savedGeometry());
    panel.inert = true;
    paintActivity();
    bindDrag();
    bindResizeS();
}

/** 权限变化时调用：按 ai 模块可见性显隐入口与面板 */
export function refresh() {
    visible = canModule('ai', 'viewer');
    if (entryEl) entryEl.style.display = visible ? '' : 'none';
    if (!visible) {
        if (panel) toggle(false);
        messages = [];
        loaded = false;
        if (chatEl) chatEl.innerHTML = '';
        return;
    }
    if (!panel) return;   // 尚未初始化（bootstrap 会调 init）
    if (!panel.classList.contains('open') && !loaded) loadHistory();
}

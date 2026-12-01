/**
 * ITSM 回写适配器（§6.11 / D19）
 * ------------------------------------------------------------------
 * 人工验收 ready 后才回写；平台不幂等 → 本地账本 sent 永不重发，
 * 歧义失败先回读 keyword=externalId 再决定重试。
 * 实测坑：业务错误 HTTP 200 + code≠0；switch-tenant 签发新 token 旧 token 立即失效。
 */
const store = require('../store');
const audit = require('../auditLogger');
const alerts = require('../alerts');
const { encrypt, decrypt } = require('../crypto');
const { broadcast, agentCfg } = require('./shared');
const ledger = require('./ticketLedger');
const attention = require('./attention');

const PRIORITY_MAP = { critical: 4, high: 3, medium: 2, low: 1 };
const WB_DEFAULTS = { enabled: false, baseUrl: '', username: '', password: '', tenantId: '', ticketType: 1, systemId: '' };

function getWriteback() {
    const raw = store.get('aiWriteback');
    return { ...WB_DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
}

function publicWriteback() {
    const wb = getWriteback();
    return { enabled: wb.enabled, baseUrl: wb.baseUrl, username: wb.username, tenantId: wb.tenantId, ticketType: wb.ticketType, systemId: wb.systemId, hasPassword: !!(wb.password && decrypt(wb.password)) };
}

function saveWriteback(payload = {}) {
    const prev = getWriteback();
    const next = { ...prev };
    if ('enabled' in payload) next.enabled = !!payload.enabled;
    ['baseUrl', 'username', 'tenantId', 'systemId'].forEach(k => {
        if (k in payload) next[k] = String(payload[k] || '').trim();
    });
    next.baseUrl = next.baseUrl.replace(/\/+$/, '');
    if ('ticketType' in payload) next.ticketType = [1, 2, 3].includes(Number(payload.ticketType)) ? Number(payload.ticketType) : 1;
    if (payload.password) next.password = encrypt(String(payload.password));
    if (next.enabled) {
        if (!/^https?:\/\//.test(next.baseUrl)) return { ok: false, message: '启用回写需填写 http(s):// 开头的 ITSM 地址（形如 http://host:5273/api/v1）' };
        if (!next.username || !next.password) return { ok: false, message: '启用回写需填写账号与密码' };
        if (!next.tenantId) return { ok: false, message: '启用回写需填写账套 tenantId（平台模式 tid=0 会被写守卫拒绝）' };
    }
    store.set('aiWriteback', next);
    wbToken = '';
    return { ok: true, writeback: publicWriteback() };
}

let wbToken = '';

async function wbFetch(url, init) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
    let json = null;
    try { json = await res.json(); } catch { /* 非 JSON */ }
    return { http: res.status, json };
}

/** 登录 → 切账套（实测：switch-tenant 签发新 token 且旧 token 立即失效） */
async function wbLogin(wb) {
    const login = await wbFetch(wb.baseUrl + '/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: wb.username, password: decrypt(wb.password) })
    });
    if (!login.json || login.json.code !== 0 || !login.json.data || !login.json.data.token) {
        const err = new Error(`ITSM 登录失败：code=${login.json ? login.json.code : '无响应体'} ${login.json && login.json.message || ''}`);
        err.code = login.json ? login.json.code : 0;
        throw err;
    }
    let token = login.json.data.token;
    if (wb.tenantId) {
        const sw = await wbFetch(wb.baseUrl + '/auth/switch-tenant', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ tenantId: Number(wb.tenantId) || wb.tenantId })
        });
        if (!sw.json || sw.json.code !== 0 || !sw.json.data || !sw.json.data.token) {
            const err = new Error(`ITSM 切账套失败：code=${sw.json ? sw.json.code : '无响应体'} ${sw.json && sw.json.message || ''}`);
            err.code = sw.json ? sw.json.code : 0;
            throw err;
        }
        token = sw.json.data.token;   // 必须改用新 token
    }
    wbToken = token;
    return token;
}

function wbPayload(t, wb) {
    const r = ledger.latestReport(t) || {};
    const p = t.payload || {};
    const extId = t.externalId || t.id;
    const desc = [
        p.detail || '',
        `\n来源：${t.source || 'manual'}${p.occurredAt ? ' · 发生时间：' + p.occurredAt : ''}${p.url ? ' · 源链接：' + p.url : ''}`,
        `SgOps 工作项：${t.id}`
    ].join('\n');
    const body = {
        title: `[${extId}] ${t.title}`.slice(0, 200),
        description: desc.slice(0, 8000),
        solution_text: (r.summary || '') + (r.evidence ? `\n证据：${r.evidence}` : ''),
        ticket_type: wb.ticketType || 1,
        priority: PRIORITY_MAP[t.severity] || 2
    };
    if (wb.systemId) body.system_id = Number(wb.systemId) || wb.systemId;
    return body;
}

/** 歧义失败回读：keyword=externalId 检索已建留痕单（堵 POST 成功但响应丢失的重复建单窗口） */
async function wbReadback(wb, extId) {
    if (!wbToken) await wbLogin(wb);
    const { json } = await wbFetch(wb.baseUrl + '/tickets?status=4&keyword=' + encodeURIComponent(extId), {
        headers: { Authorization: 'Bearer ' + wbToken }
    });
    if (!json || json.code !== 0) return null;
    const d = json.data;
    const list = Array.isArray(d) ? d : (d && (d.list || d.records || d.items)) || [];
    return list.find(x => String(x.title || '').includes(`[${extId}]`)) || null;
}

const wbAlert = (t, title, detail) => alerts.add({ level: 'warn', title: `AI 工单回写${title}：${t.title}`, detail, source: 'agentRouter:' + t.id });

/**
 * 回写一条已验收工单。幂等 = 本地账本（平台不去重）：sent 永不重发；
 * 错误码处置：40000/40400 不重试；40100 重登一次；40300/10000 告警提示配置。
 */
async function doWriteback(t, { user = '-' } = {}) {
    const wb = getWriteback();
    t.writeback = t.writeback || { status: 'none' };
    if (t.writeback.status === 'sent') return { ok: true, skipped: true };
    const body = wbPayload(t, wb);
    const extId = t.externalId || t.id;

    // observe 演练：记录 would-post 不真发
    if (agentCfg().execMode === 'observe') {
        t.writeback = { ...t.writeback, status: 'dryrun', attempts: t.writeback.attempts || 0, lastError: '' };
        store.persist();
        audit.write({ type: '操作', user, detail: `AI 工单回写（演练，未发送）：would-post ${JSON.stringify(body).slice(0, 300)}`, result: 'success' });
        return { ok: true, dryRun: true };
    }

    // stored work：意图先落盘后发送
    t.writeback.status = 'pending';
    store.persist();
    let relogged = false;
    let lastError = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
        t.writeback.attempts = (t.writeback.attempts || 0) + 1;
        store.persist();
        try {
            if (!wbToken) await wbLogin(wb);
            const { http, json } = await wbFetch(wb.baseUrl + '/tickets/external-resolved', {
                method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + wbToken },
                body: JSON.stringify(body)
            });
            const code = json ? json.code : null;
            if (http === 200 && code === 0 && json.data && (json.data.id || json.data.ticket_no)) {
                t.writeback = { status: 'sent', ticketNo: json.data.ticket_no || '', ticketId: String(json.data.id || ''), attempts: t.writeback.attempts, lastError: '' };
                store.persist();
                audit.write({ type: '操作', user, detail: `AI 工单回写 ITSM 成功：${t.writeback.ticketNo}（工作项 ${t.id}）`, result: 'success' });
                broadcast('ticket', { ticketId: t.id });
                return { ok: true };
            }
            // 业务错误（实测 HTTP 200 + code≠0）
            lastError = `code=${code} ${json && json.message || ''}`.trim();
            if (code === 40100 && !relogged) {
                relogged = true; wbToken = '';
                continue;
            }
            if (code === 40000 || code === 40400) {
                wbAlert(t, '字段/配置非法（不重试）', lastError);
                break;
            }
            if (code === 40300) { wbAlert(t, '无权限', '账号需授 ticket:external_resolved（建议专用账号只授 ticket:list + ticket:external_resolved）'); break; }
            if (code === 10000) { wbAlert(t, '平台模式被拒', '账号落在平台模式（tid=0），请配置具体账套 tenantId'); break; }
            if (http >= 500) throw new Error('ITSM HTTP ' + http);   // 歧义失败走回读
        } catch (err) {
            // 歧义失败（超时/断连/5xx，请求可能已到达）→ 先回读确认
            lastError = err.message;
            try {
                const found = await wbReadback(wb, extId);
                if (found) {
                    t.writeback = { status: 'sent', ticketNo: found.ticket_no || '', ticketId: String(found.id || ''), attempts: t.writeback.attempts, lastError: '' };
                    store.persist();
                    audit.write({ type: '操作', user, detail: `AI 工单回写歧义失败后回读命中，确认已建单：${t.writeback.ticketNo}`, result: 'success' });
                    return { ok: true };
                }
            } catch { wbToken = ''; }
        }
        if (attempt < 3) await new Promise(r => setTimeout(r, attempt * 1500));
    }
    t.writeback.status = 'failed';
    t.writeback.lastError = lastError.slice(0, 300);
    store.persist();
    audit.write({ type: '操作', user, detail: `AI 工单回写 ITSM 失败（${t.writeback.attempts} 次）：${t.writeback.lastError}`, result: 'failed' });
    wbAlert(t, '失败', t.writeback.lastError);
    attention.addAttention(t, 'writeback_failed', `回写 ITSM 失败：${t.writeback.lastError}。可一键重试或检查回写配置。`);
    broadcast('ticket', { ticketId: t.id });
    return { ok: false, message: t.writeback.lastError };
}

// Object.assign 而非整体替换：与 attention 循环 require，须保持 exports 对象引用同一
Object.assign(module.exports, { getWriteback, publicWriteback, saveWriteback, doWriteback, wbPayload });
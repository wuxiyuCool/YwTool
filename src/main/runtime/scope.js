/**
 * 操作目标圈定（P4 从 agentTools.js / ai.js 原样迁出）
 * - checkScope：工具目标是否落在用户圈定范围内（纯函数，agentTools.runTool 共用）
 * - describeScope：把圈定 id 解析成名称，追加到 Agent 系统提示
 * 行为逐字不变：文案、判定顺序、依赖（store / terminalHandler）全部保留。
 */
const store = require('../store');

const SCOPE_KEY = { host: 'hostIds', db: 'dbIds', terminal: 'sessionIds' };
const SCOPE_LABEL = { host: '主机', db: '数据源', terminal: '终端会话' };

/** 返回错误文案（null=放行）。scope 缺失=未启用圈定；某类清单存在但为空 → 拒绝并提示圈定 */
function checkScope(tool, args = {}, ctx = {}) {
    const scope = ctx.scope;
    if (!scope) return null;
    const list = scope[SCOPE_KEY[tool.scopeKind]];
    if (!Array.isArray(list)) return null;
    if (!list.length) {
        return `当前未圈定任何${SCOPE_LABEL[tool.scopeKind]}目标：请提示用户在 AI 面板「操作目标」中勾选${SCOPE_LABEL[tool.scopeKind]}后再继续`;
    }
    const raw = args[tool.scopeArg];
    const targets = Array.isArray(raw) ? raw : [raw];
    const bad = targets.filter(x => !list.includes(String(x)));
    if (bad.length) {
        return `目标 [${bad.join(', ')}] 不在用户圈定的${SCOPE_LABEL[tool.scopeKind]}范围内；只允许：[${list.join(', ')}]`;
    }
    return null;
}

/** 把用户圈定的操作目标 id 解析成名称，追加到 Agent 系统提示，让模型知道可用范围 */
function describeScope(scope) {
    if (!scope || typeof scope !== 'object') return '';
    const hosts = (scope.hostIds || []).map(id => {
        const h = store.find('hosts', id); return h ? `${h.name}(${h.ip},id=${id})` : `id=${id}`;
    });
    const dbs = (scope.dbIds || []).map(id => {
        const s = store.find('dbSources', id); return s ? `${s.name}[${s.type}],id=${id}` : `id=${id}`;
    });
    const terms = (scope.sessionIds || []).map(id => {
        const t = (require('../handlers/terminalHandler').listSessions().find(s => s.sessionId === id));
        return t ? `${t.hostName},sessionId=${id}` : `sessionId=${id}`;
    });
    const lines = [];
    if (hosts.length) lines.push(`主机：${hosts.join('、')}`);
    if (dbs.length) lines.push(`数据源：${dbs.join('、')}`);
    if (terms.length) lines.push(`终端会话：${terms.join('、')}`);
    if (!lines.length) return '';
    return `\n\n【本次操作范围（用户圈定，范围外目标会被拒绝）】\n${lines.join('\n')}`;
}

module.exports = { SCOPE_KEY, SCOPE_LABEL, checkScope, describeScope };

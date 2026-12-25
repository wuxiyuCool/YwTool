/**
 * SQL 工作台
 * 数据流：
 *   数据源列表   ← dbconfig:list
 *   元数据分组   ← db:meta（当前方言支持的对象分类）→ db:objects（分类懒加载）
 *   表列 / 定义   ← db:describe（表）· db:ddl（视图/过程/触发器/序列/作业等）
 *   脚本库       ← sqlScripts:list|save|delete
 *   执行 SQL     ← sql:execute（主进程逐条执行，拦截 DROP DATABASE）
 *   执行历史     ← sqlHistory:list
 *   结果导出     ← sql:export（主进程生成 CSV，前端触发下载）
 * 交互：单击分组头展开分类；单击对象名按方言生成查询片段；双击展开列结构 / 定义文本
 *
 * UI 内核迁移：8 个模块级状态（sources/scripts/history/activeSourceId/cats/keyword/
 * lastResult/editingScriptId）全收进 mount 的 createScope；三大数据源走 resource 竞态防护；
 * 手写 modal 换抽屉、window.confirm 换内核 ask；badge 换 tag/status 三重编码；内联样式
 * 抽出 token 化的 class。**安全语义零改动**：guardAdmin 守脚本增删改与执行；硬危 SQL
 * 拦截与单次语句数量守卫在主进程，渲染层不碰。
 */
import { api, demoMode } from '../api.js';
import { esc, toast, demoBanner, emptyRow, loadingRow, shortTime, guardAdmin, applyReadonly } from '../ui.js';
import { createScope, resource, tag, status, drawer, confirm as ask } from '../kit/index.js';

const MAX_ROWS_RENDER = 300;

const TYPE_META = {
    mysql: { label: 'MySQL', tone: 'info' },
    oracle: { label: 'Oracle', tone: 'accent' },
    postgres: { label: 'PostgreSQL', tone: 'neutral' }
};
const typeTag = t => {
    const meta = TYPE_META[t] || { label: t || '-', tone: 'neutral' };
    return tag(meta.label, meta.tone);
};

/** 对象分类图标（内联 svg 内容，随分类 id 取用） */
const CAT_ICONS = {
    tables: '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
    views: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.5"/>',
    matviews: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/>',
    procedures: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M9 8.5l6 3.5-6 3.5z"/>',
    functions: '<path d="M5 6l4 12 4-12"/><path d="M13 12h6M17 8.5v11"/>',
    triggers: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    events: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>',
    jobs: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 11h18"/>',
    sequences: '<path d="M4 8h10M4 16h10"/><polyline points="15 5 19 8 15 11"/><polyline points="15 13 19 16 15 19"/>',
    packages: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>'
};

/** 按方言生成查询片段：表/视图取数、序列取下一值、其它对象插入名称 */
function querySnippet(sourceType, catId, name, col) {
    const t = String(sourceType || '');
    if (catId === 'tables' || catId === 'views' || catId === 'matviews') {
        if (t === 'oracle') return `SELECT ${col || '*'}\nFROM ${name}\nWHERE rownum <= 100;`;
        return `SELECT ${col || '*'}\nFROM ${name}\nLIMIT 100;`;
    }
    if (catId === 'sequences') {
        if (t === 'oracle') return `SELECT ${name}.NEXTVAL FROM dual;`;
        if (t === 'postgres') return `SELECT nextval('${name}');`;
    }
    return name;
}

const sourceReady = s => !!(s.host && s.user);
const sourceStatus = s => !sourceReady(s)
    ? status('warn', '未配置')
    : s.status === 'error' ? status('danger', '连接异常') : status('ok', '已配置');

const historyResult = r => {
    const map = {
        success: ['ok', '成功'],
        partial: ['warn', '部分成功'],
        failed: ['danger', '失败'],
        blocked: ['warn', '已拦截']
    };
    const hit = map[r];
    return hit ? status(hit[0], hit[1]) : tag(r || '-', 'neutral');
};

function sourceCard(s, active) {
    const addr = s.host
        ? `${s.host}:${s.port}${s.database ? '/' + s.database : ''}`
        : '未填写地址';
    return `
    <div class="db-row${active ? ' active' : ''}${sourceReady(s) ? '' : ' dim'}" data-id="${esc(s.id)}"
         title="${esc(s.name)} · ${esc(s.user || '未设置用户')} · ${esc(addr)}">
        ${sourceStatus(s)}
        <strong class="db-row-name">${esc(s.name)}</strong>
        <span class="db-row-addr mono">${esc(addr)}</span>
        <div class="db-row-actions">
            <button class="btn-link${active ? ' is-current' : ''}" data-act="use" ${sourceReady(s) ? '' : 'disabled'}>${active ? '使用中' : '切换'}</button>
            <button class="btn-link" data-act="test" data-write>测试</button>
            <button class="btn-link" data-act="refresh">刷新</button>
        </div>
    </div>`;
}

function sourceGrouped(sources, activeSourceId) {
    const order = ['mysql', 'oracle', 'postgres'];
    const groups = {};
    sources.forEach(s => {
        const t = s.type || 'other';
        if (!groups[t]) groups[t] = [];
        groups[t].push(s);
    });
    const types = [...new Set([...order, ...Object.keys(groups)])].filter(t => groups[t]);
    if (types.length === 0) return '<div class="empty">暂无数据源，请到「数据库运维 → 数据库配置」新增</div>';
    return types.map(t => {
        const meta = TYPE_META[t] || { label: t };
        return `<div class="db-group">
            <div class="db-group-head">${esc(meta.label)}</div>
            ${groups[t].map(s => sourceCard(s, s.id === activeSourceId)).join('')}
        </div>`;
    }).join('');
}

function scriptItem(s) {
    const meta = TYPE_META[s.sourceType || ''] || null;
    return `
    <div class="list-item" data-id="${esc(s.id)}">
        <div class="sql-min0">
            <div class="list-item-title">${esc(s.name)}</div>
            <div class="list-item-sub mono">${esc((s.sql || '').replace(/\s+/g, ' ').slice(0, 70))}</div>
            <div class="list-item-sub">${meta ? esc(meta.label) : '通用'} · ${esc(s.author || '-')} · ${esc(shortTime(s.updatedAt))}</div>
        </div>
        <div class="list-item-actions">
            <button class="btn-link" data-act="load">载入</button>
            <button class="btn-link" data-act="run" data-write>运行</button>
            <button class="btn-link" data-act="edit" data-write>编辑</button>
            <button class="btn-link danger" data-act="delete" data-write>删除</button>
        </div>
    </div>`;
}

/** 表列结构 / 非表对象定义的展开体 */
function objectBody(cat, o) {
    if (o.loading) return '<div class="tree-cols muted sql-fs-11">加载中…</div>';
    if (cat.id === 'tables') {
        if (!o.open) return '';
        if (o.error) return `<div class="tree-cols muted sql-fs-11">结构读取失败：${esc(o.error)}</div>`;
        return `<div class="tree-cols">${(o.columns || []).map(c => `
            <div class="tree-col" data-col="${esc(c.name)}" data-table="${esc(o.name)}" data-cat="tables">
                <span class="mono">${esc(c.name)}</span>
                <span class="muted">${esc(c.type || '')}</span>
                ${c.key === 'PRI' ? ' ' + tag('PK', 'accent') : ''}
            </div>`).join('') || '<span class="muted sql-fs-11">（无列信息）</span>'}</div>`;
    }
    if (!o.open) return '';
    if (o.error) return `<div class="tree-cols muted sql-fs-11">定义读取失败：${esc(o.error)}</div>`;
    return `<pre class="tree-ddl">${esc(o.ddl || '（无定义内容）')}</pre>`;
}

function objectNode(cat, o) {
    const meta = cat.id === 'tables'
        ? (o.columns ? `${o.columns.length} 列` : (o.loading ? '' : '双击看列'))
        : (o.open && !o.loading ? '' : '双击看定义');
    return `
    <div class="tree-node" data-cat="${esc(cat.id)}" data-name="${esc(o.name)}">
        <div class="tree-title sub" data-expanded="${o.open ? '1' : '0'}">
            <svg class="sql-tree-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">${CAT_ICONS[cat.id] || CAT_ICONS.tables}</svg>
            <span class="mono">${esc(o.name)}</span>
            ${o.comment ? `<span class="muted tree-comment">${esc(o.comment)}</span>` : ''}
            <span class="tree-count">${meta}</span>
        </div>
        ${objectBody(cat, o)}
    </div>`;
}

function schemaHtml(cats, keyword) {
    if (!cats.length) return '<div class="empty">暂无元数据（点击「刷新结构」加载）</div>';
    const kw = keyword.trim().toLowerCase();
    return cats.map(cat => {
        const objs = kw ? (cat.objects || []).filter(o => `${o.name} ${o.comment || ''}`.toLowerCase().includes(kw)) : cat.objects || [];
        const head = `
        <div class="tree-cat-head ${cat.open ? 'open' : ''}" data-cat="${esc(cat.id)}">
            <svg class="tree-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 6 15 12 9 18"/></svg>
            <strong>${esc(cat.label)}</strong>
            <span class="tree-count">${cat.loading ? '加载中…' : (cat.loaded ? `${objs.length}${kw && cat.objects && objs.length !== cat.objects.length ? ` / ${cat.objects.length}` : ''}` : '')}</span>
        </div>`;
        let body = '';
        if (cat.open) {
            body = cat.loading
                ? '<div class="empty sql-pad-sm">分类加载中…</div>'
                : (cat.error
                    ? `<div class="kt-notice kt-notice-warn sql-notice-inline"><span class="kt-notice-icon" aria-hidden="true">!</span><div class="kt-notice-text">${esc(cat.error)}</div></div>`
                    : (objs.length
                        ? objs.map(o => objectNode(cat, o)).join('')
                        : `<div class="empty sql-pad-sm">${kw ? '无匹配对象' : '该分类下暂无对象'}</div>`));
        }
        return `<div class="tree-group">${head}${body ? `<div class="tree-group-body">${body}</div>` : ''}</div>`;
    }).join('');
}

const flashHtml = (tone, html) => {
    const icon = { info: 'i', warn: '!', danger: '!', success: '✓' }[tone] || 'i';
    return `<div class="kt-notice kt-notice-${tone}"><span class="kt-notice-icon" aria-hidden="true">${icon}</span><div class="kt-notice-text">${html}</div></div>`;
};

function resultHtml(res) {
    if (!res) return '';
    if (res.blocked) return flashHtml('danger', esc(res.message || '执行被拦截'));
    if (!res.statements) return flashHtml('danger', esc(res.message || '执行失败'));

    const head = `<div class="result-head">
        <div class="muted sql-fs-13">
            数据源 <strong>${esc((res.source || {}).name || '-')}</strong> ·
            ${res.statements.length} 条语句 ·
            总耗时 ${esc(res.totalDurationMs)} ms
            ${res.partial ? ' ' + status('warn', '部分成功') : ''}
        </div>
    </div>`;

    const blocks = res.statements.map((st, i) => {
        if (!st.ok) {
            return `<div class="sql-block">
                <div class="sql-block-head">${status('danger', `语句 ${i + 1} 失败`)}
                    <span class="mono muted">${esc(st.durationMs)} ms</span></div>
                <pre class="code-block">${esc(st.sql)}</pre>
                ${flashHtml('danger', esc(st.error || '执行失败'))}
                ${st.rolled_back === false ? '<div class="alert warn" style="margin-top:4px;font-size:12px">⚠️ 此前已成功执行的语句已提交，无法自动回滚，请手工核查数据一致性。</div>' : ''}
            </div>`;
        }

        const hasRows = (st.rows || []).length > 0;
        const body = hasRows
            ? `<div class="table-wrap sql-result-table">
                <table class="table">
                    <thead><tr><th class="sql-col-idx">#</th>${(st.columns || []).map(c => `<th class="mono">${esc(c)}</th>`).join('')}</tr></thead>
                    <tbody>${(st.rows || []).slice(0, MAX_ROWS_RENDER).map((row, ri) => `
                        <tr>
                            <td class="muted">${ri + 1}</td>
                            ${(st.columns || []).map(c => {
                                const v = Array.isArray(row) ? row[st.columns.indexOf(c)] : row[c];
                                const text = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
                                return `<td class="mono sql-cell-ellipsis">${esc(text)}</td>`;
                            }).join('')}
                        </tr>`).join('')}</tbody>
                </table>
            </div>`
            : flashHtml('success', `执行成功${st.affectedRows !== null && st.affectedRows !== undefined ? ` · 影响 ${esc(st.affectedRows)} 行` : ''}`);

        return `<div class="sql-block">
            <div class="sql-block-head">
                ${status('ok', `语句 ${i + 1} 成功`)}
                <span class="muted sql-fs-12">
                    ${hasRows ? `返回 ${esc(st.rowCount)} 行${st.truncated ? '（已截断至 500 行）' : ''}` : '无结果集'}
                    · ${esc(st.durationMs)} ms
                </span>
                <div class="spacer"></div>
                ${hasRows ? `<button class="btn btn-ghost btn-sm" data-export-idx="${i}">导出 CSV</button>` : ''}
            </div>
            <pre class="code-block">${esc(st.sql)}</pre>
            ${body}
        </div>`;
    }).join('');

    return head + blocks;
}

function historyRow(h) {
    const sqlFull = (h.sql || '').trim();
    const countInfo = [
        h.statementCount > 1 ? `${h.statementCount} 条` : '',
        h.rowCount ? `${h.rowCount} 行` : ''
    ].filter(Boolean).join(' · ') || '-';
    return `
    <tr class="hist-row" data-id="${esc(h.id)}" data-sql="${esc(sqlFull)}">
        <td class="mono muted hist-time" style="white-space:nowrap;vertical-align:top">${esc(shortTime(h.createdAt))}</td>
        <td style="white-space:nowrap;vertical-align:top">${esc(h.sourceName || '-')} ${typeTag(h.type)}</td>
        <td class="hist-sql-cell" style="vertical-align:top">
            <pre class="hist-sql">${esc(sqlFull)}</pre>
        </td>
        <td class="muted" style="white-space:nowrap;vertical-align:top">${esc(countInfo)}</td>
        <td class="mono muted" style="white-space:nowrap;vertical-align:top">${esc(h.durationMs || 0)} ms</td>
        <td style="vertical-align:top">${historyResult(h.result)}</td>
        <td style="white-space:nowrap;vertical-align:top">
            <button class="btn-link" data-act="load-hist" title="载入到编辑器">载入</button>
            <span class="muted" style="margin-left:4px;font-size:11px">${esc(h.user || '-')}</span>
        </td>
    </tr>`;
}

/* ------------------------------------------------------------------
 * 视图骨架
 * ------------------------------------------------------------------ */

export function render() {
    return `
    ${demoBanner(demoMode)}
    <div class="page sql-page">
        <div class="sql-source-grid" id="source-grid"><div class="empty">数据源加载中...</div></div>

        <div class="sql-layout">
            <div class="sql-side">
                <section class="card">
                    <header class="card-header">
                        <div>
                            <div class="card-title">库表结构</div>
                            <div class="card-desc" id="schema-source">-</div>
                        </div>
                        <button type="button" class="btn btn-ghost btn-sm" id="btn-refresh-schema">刷新结构</button>
                    </header>
                    <div class="schema-toolbar">
                        <input class="input schema-search" id="schema-search" type="text"
                            placeholder="搜索对象名（单击生成查询，双击展开列/定义）" autocomplete="off">
                    </div>
                    <div class="tree" id="schema-tree"><div class="empty">加载中...</div></div>
                </section>

                <section class="card">
                    <header class="card-header">
                        <div>
                            <div class="card-title">SQL 脚本库</div>
                            <div class="card-desc">常用语句可保存复用</div>
                        </div>
                        <button type="button" class="btn btn-primary btn-sm" data-write id="btn-new-sql">+ 新建</button>
                    </header>
                    <div class="list" id="sql-list"><div class="empty">加载中...</div></div>
                </section>
            </div>

            <div class="sql-main">
                <section class="card">
                    <header class="card-header">
                        <div>
                            <div class="card-title">SQL 编辑器</div>
                            <div class="card-desc">支持多语句（分号分隔，单次最多 10 条）；DROP DATABASE / DROP SCHEMA 一律拒绝并记入审计</div>
                        </div>
                        <div class="row-center sql-editor-actions">
                            <select class="select sql-source-select" id="exec-source"></select>
                            <button type="button" class="btn btn-ghost btn-sm" id="btn-etl" data-goto="etl" title="前往「数据集成」页执行库对库 / 文件对库同步">数据集成</button>
                            <button type="button" class="btn btn-primary btn-sm" data-write id="btn-run-sql">执行 (Ctrl+Enter)</button>
                        </div>
                    </header>

                    <textarea class="textarea code-input" id="sql-input" rows="9" spellcheck="false"
                        placeholder="SELECT * FROM information_schema.tables LIMIT 20;">SELECT table_name, table_rows,
       ROUND(data_length / 1024 / 1024, 2) AS data_mb
FROM information_schema.tables
WHERE table_schema = DATABASE()
ORDER BY data_length DESC
LIMIT 20;</textarea>

                    <div class="toolbar sql-editor-bar">
                        <button type="button" class="btn btn-ghost btn-sm" id="btn-clear-sql">清空</button>
                        <button type="button" class="btn btn-ghost btn-sm" id="btn-save-sql" data-write>保存为脚本</button>
                        <button type="button" class="btn btn-ghost btn-sm" id="btn-format-sql">格式化</button>
                        <div class="spacer"></div>
                        <span class="muted sql-fs-12" id="exec-status"></span>
                    </div>

                    <div id="sql-result"></div>
                </section>

                <section class="card">
                    <header class="card-header">
                        <div>
                            <div class="card-title">执行历史</div>
                            <div class="card-desc">最近 60 条 SQL 执行记录（含被拦截操作）</div>
                        </div>
                        <button type="button" class="btn btn-ghost btn-sm" id="btn-reload-history">刷新</button>
                    </header>
                    <div class="table-wrap">
                        <table class="table table-resizable" id="sql-history-table">
                            <thead><tr><th data-col="time">时间</th><th data-col="src">数据源</th><th data-col="sql">SQL</th><th data-col="scale">规模</th><th data-col="dur">耗时</th><th data-col="result">结果</th><th data-col="user">操作人</th></tr></thead>
                            <tbody id="sql-history">${loadingRow(7)}</tbody>
                        </table>
                    </div>
                </section>
            </div>
        </div>
    </div>`;
}

/* ------------------------------------------------------------------
 * 挂载
 * ------------------------------------------------------------------ */

export async function mount(root) {
    const scope = createScope();
    const alive = () => !scope.isDisposed();
    const q = sel => root.querySelector(sel);
    const failure = err => ({ ok: false, message: err && err.message });

    const grid = q('#source-grid');
    const treeEl = q('#schema-tree');
    const listEl = q('#sql-list');
    const inputEl = q('#sql-input');
    const resultEl = q('#sql-result');
    const historyEl = q('#sql-history');
    const sourceSel = q('#exec-source');
    const statusEl = q('#exec-status');
    const searchEl = q('#schema-search');

    /* ---- 执行历史表头列宽拖拽 ---- */
    (function initColResize() {
        const table = q('#sql-history-table');
        if (!table) return;
        const thead = table.querySelector('thead tr');
        // 默认列宽（px），-1 表示自适应
        const defaultWidths = { time: 90, src: 130, sql: -1, scale: 72, dur: 72, result: 72, user: 72 };
        // 应用初始宽度
        [...thead.querySelectorAll('th')].forEach(th => {
            const w = defaultWidths[th.dataset.col];
            if (w > 0) th.style.width = w + 'px';
        });
        thead.addEventListener('mousedown', e => {
            const th = e.target.closest('th');
            if (!th) return;
            // 只在列右边 8px 区域内触发拖拽
            const rect = th.getBoundingClientRect();
            if (e.clientX < rect.right - 8) return;
            e.preventDefault();
            const startX = e.clientX;
            const startW = th.offsetWidth;
            const onMove = mv => {
                const newW = Math.max(50, startW + mv.clientX - startX);
                th.style.width = newW + 'px';
            };
            const onUp = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });
        // 光标：悬停在列右边缘时变 col-resize
        thead.addEventListener('mousemove', e => {
            const th = e.target.closest('th');
            if (!th) return;
            const rect = th.getBoundingClientRect();
            th.style.cursor = e.clientX >= rect.right - 8 ? 'col-resize' : '';
        });
        thead.addEventListener('mouseleave', () => {
            [...thead.querySelectorAll('th')].forEach(th => { th.style.cursor = ''; });
        });
    })();

    /* ---- 局部状态（替代模块级 let）---- */
    let activeSourceId = null;
    /** 元数据分组：[{ id, label, open, loaded, loading, error, objects: [{ name, comment, open, loading, columns, ddl, error }] }] */
    let cats = [];
    let keyword = '';
    let lastResult = null;
    let editingScriptId = null;
    let activeDrawer = null;

    const currentSource = () => (srcRes.data || []).find(s => s.id === activeSourceId) || null;
    const findCat = id => cats.find(c => c.id === id) || null;

    /* ---- 异步资源：竞态防护 + 卸载即停 ---- */
    const srcRes = resource(async () => {
        // 已停用的数据源不在工作台展示（配置页可管理）
        const all = await api.dbConfig.list();
        const list = (Array.isArray(all) ? all : []).filter(s => s.enabled !== false);
        if (!activeSourceId || !list.some(s => s.id === activeSourceId)) {
            // 优先沿用「数据库配置」页传递过来的数据源（用完即清）
            let preferred = null;
            try { preferred = sessionStorage.getItem('sgops.activeSourceId'); } catch (err) { /* 忽略 */ }
            const usable = list.filter(sourceReady);
            activeSourceId = (list.some(s => s.id === preferred) ? preferred : null)
                || (usable[0] || list[0] || {}).id || null;
            try { sessionStorage.removeItem('sgops.activeSourceId'); } catch (err) { /* 忽略 */ }
        }
        return list;
    }, { initial: [] });
    const scriptRes = resource(() => api.sql.scripts.list(), { initial: [] });
    const historyRes = resource(() => api.sql.history(60), { initial: [] });
    scope.defer(() => { srcRes.dispose(); scriptRes.dispose(); historyRes.dispose(); });

    /* ---- 渲染 ---- */
    const paintSources = () => {
        const sources = srcRes.data || [];
        grid.innerHTML = sourceGrouped(sources, activeSourceId);
        sourceSel.innerHTML = sources.length
            ? sources.map(s => `<option value="${esc(s.id)}" ${s.id === activeSourceId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')
            : '<option value="">暂无数据源</option>';
        const cur = currentSource();
        q('#schema-source').textContent = cur
            ? `${cur.name}${sourceReady(cur) ? '' : '（未配置连接信息）'}`
            : '请先选择数据源';
    };

    const renderTree = () => { treeEl.innerHTML = schemaHtml(cats, keyword); };

    const paintScripts = () => {
        const scripts = scriptRes.data || [];
        listEl.innerHTML = scripts.length
            ? scripts.map(scriptItem).join('')
            : '<div class="empty">暂无保存的脚本</div>';
    };

    const paintHistory = () => {
        if (historyRes.loading) { historyEl.innerHTML = loadingRow(9); return; }
        const history = historyRes.data || [];
        historyEl.innerHTML = history.length
            ? history.map(historyRow).join('')
            : emptyRow(7, historyRes.error ? '历史加载失败：' + historyRes.error : '暂无执行记录');
    };

    scope.defer(srcRes.subscribe(() => {
        if (!alive()) return;
        paintSources();
        loadSchema();          // 数据源变化：重建元数据树（含切换库、执行 DDL 后刷新）
    }));
    scope.defer(scriptRes.subscribe(() => { if (alive()) paintScripts(); }));
    scope.defer(historyRes.subscribe(() => { if (alive()) paintHistory(); }));

    /* ---- 元数据树（分类 + 懒加载）---- */

    /** 拉取分类对象清单（tables 走 db:objects，其它同接口） */
    async function loadCategory(cat) {
        if (!cat || cat.loaded || cat.loading) return;
        const seq = ++catSeq;
        cat.loading = true;
        cat.open = true;
        renderTree();
        try {
            const res = await api.sql.objects(activeSourceId, cat.id);
            if (!alive() || seq !== catSeq) return;
            if (res && res.ok) {
                cat.objects = (res.objects || []).map(o => ({
                    name: o.name, comment: o.comment || '',
                    open: false, loading: false, columns: null, ddl: '', error: null
                }));
                cat.error = null;
            } else {
                cat.objects = [];
                cat.error = (res && res.message) || '分类加载失败';
            }
        } catch (err) {
            if (!alive() || seq !== catSeq) return;
            cat.objects = [];
            cat.error = err.message;
        }
        cat.loading = false;
        cat.loaded = true;
        renderTree();
    }

    /** 首次只取分组结构 + 表清单（其它分类点开再拉） */
    async function loadSchema() {
        const src = currentSource();
        if (!src) { treeEl.innerHTML = '<div class="empty">请先选择数据源</div>'; return; }
        const seq = ++catSeq;
        keyword = '';
        searchEl.value = '';
        cats = [];
        treeEl.innerHTML = '<div class="empty">结构加载中...</div>';
        try {
            const meta = await api.sql.meta(src.id);
            if (!alive() || seq !== catSeq) return;
            if (!meta || !meta.ok) {
                treeEl.innerHTML = `<div class="empty">${esc((meta && meta.message) || '元数据加载失败')}</div>`;
                return;
            }
            cats = (meta.categories || []).map(c => ({
                id: c.id, label: c.label,
                open: c.id === 'tables', loaded: false, loading: false, error: null, objects: null
            }));
            renderTree();
            await loadCategory(findCat('tables'));
        } catch (err) {
            if (!alive() || seq !== catSeq) return;
            treeEl.innerHTML = `<div class="empty">结构加载失败：${esc(err.message)}</div>`;
        }
    }

    /** 双击对象：表 → 懒加载列；其它 → 懒加载定义文本 */
    async function toggleObject(catId, name) {
        const cat = findCat(catId);
        const o = cat && (cat.objects || []).find(x => x.name === name);
        if (!o) return;
        if (o.open) { o.open = false; renderTree(); return; }
        o.open = true;
        const needLoad = cat.id === 'tables' ? o.columns === null : !o.ddl && !o.error;
        if (!needLoad) { renderTree(); return; }
        const seq = ++catSeq;
        o.loading = true;
        renderTree();
        try {
            if (cat.id === 'tables') {
                const res = await api.sql.describe(activeSourceId, name);
                if (!alive() || seq !== catSeq) return;
                o.columns = (res && res.ok) ? (res.columns || []) : [];
                o.error = (res && !res.ok) ? (res.message || '结构读取失败') : null;
            } else {
                const res = await api.sql.ddl(activeSourceId, cat.id, name);
                if (!alive() || seq !== catSeq) return;
                o.ddl = (res && res.ok) ? res.text : '';
                o.error = (res && !res.ok) ? (res.message || '定义读取失败') : null;
            }
        } catch (err) {
            if (!alive() || seq !== catSeq) return;
            if (cat.id === 'tables') o.columns = [];
            o.error = err.message;
        }
        o.loading = false;
        renderTree();
    }

    let catSeq = 0;   // 元数据树请求令牌：切库 / 快速双击时旧响应不覆盖

    /* ---- 执行 ---- */
    const runSql = async sql => {
        const src = currentSource();
        if (!src) { toast('请先选择数据源', 'warn'); return; }
        if (!sourceReady(src)) { toast(`「${src.name}」未配置连接信息，请先到「数据库配置」完成配置`, 'warn'); return; }
        const statement = String(sql === undefined ? inputEl.value : sql).trim();
        if (!statement) { toast('请输入要执行的 SQL', 'warn'); return; }

        const btn = q('#btn-run-sql');
        btn.disabled = true;
        btn.textContent = '执行中...';
        statusEl.textContent = '正在执行...';

        try {
            const res = await api.sql.execute(src.id, statement);
            if (!alive()) return;
            lastResult = res;
            resultEl.innerHTML = resultHtml(res);
            if (res && res.ok) toast(res.partial ? '部分语句执行成功' : 'SQL 执行完成', res.partial ? 'warn' : 'success');
            else if (res && res.blocked) toast(res.message, 'danger');
            else toast((res && res.message) || '执行失败', 'danger');
            statusEl.textContent = res && res.totalDurationMs ? `耗时 ${res.totalDurationMs} ms` : '';
            // 触发刷新但不 await：避免桩里未 resolve 的 loader 把 mount 卡死
            historyRes.load();
            // 只在执行了 DDL（CREATE/DROP/ALTER/TRUNCATE）时才刷 schema；
            // SELECT / DML 执行不改表结构，无需每次触发 200 次建连
            const hasDdl = /^\s*(create|drop|alter|truncate)\b/im.test(statement);
            if (hasDdl) loadSchema();
            srcRes.load();
        } catch (err) {
            if (!alive()) return;
            resultEl.innerHTML = flashHtml('danger', esc(err.message));
            statusEl.textContent = '';
        } finally {
            btn.disabled = false;
            btn.textContent = '执行 (Ctrl+Enter)';
        }
    };

    /* ---- 脚本抽屉 ---- */
    function openScriptEditor(script) {
        if (activeDrawer) activeDrawer.destroy();
        editingScriptId = script ? script.id : null;
        const src = (script && script.sourceId && (srcRes.data || []).some(s => s.id === script.sourceId))
            ? script.sourceId : activeSourceId;
        const d = activeDrawer = drawer({
            title: script ? `编辑脚本 · ${script.name}` : '保存 SQL 脚本',
            width: 620,
            subtitle: '常用语句保存后可一键载入 / 运行；运行仍受管理员权限与主进程守卫约束。',
            onClose: () => { if (activeDrawer === d) activeDrawer = null; editingScriptId = null; }
        });
        d.body.innerHTML = `
            <div class="form-row">
                <div class="form-item"><label for="sq-name">脚本名称</label>
                    <input class="input" id="sq-name" placeholder="例如：慢查询 Top 10"></div>
                <div class="form-item"><label for="sq-type">适用类型</label>
                    <select class="select" id="sq-type">
                        <option value="mysql">MySQL</option>
                        <option value="oracle">Oracle</option>
                        <option value="postgres">PostgreSQL</option>
                    </select></div>
            </div>
            <div class="form-item"><label for="sq-sql">SQL 内容</label>
                <textarea class="textarea code-input" id="sq-sql" rows="8" spellcheck="false"></textarea></div>
            <div class="form-hint" id="sq-msg"></div>`;
        const f = sel => d.body.querySelector(sel);
        f('#sq-name').value = script ? script.name : '';
        f('#sq-type').value = script ? (script.sourceType || 'mysql') : ((currentSource() || {}).type || 'mysql');
        f('#sq-sql').value = script ? script.sql : inputEl.value;
        f('#sq-msg').textContent = '';

        d.setFooter([
            { label: '取消', onClick: d.requestClose },
            { label: '保存', key: 'save', primary: true, busyText: '保存中…', onClick: async () => {
                const payload = {
                    id: editingScriptId || undefined,
                    name: f('#sq-name').value.trim(),
                    sourceType: f('#sq-type').value,
                    sourceId: src,
                    sql: f('#sq-sql').value
                };
                if (!payload.name) { f('#sq-msg').textContent = '请填写脚本名称'; return; }
                if (!payload.sql.trim()) { f('#sq-msg').textContent = 'SQL 内容不能为空'; return; }
                d.body.inert = true;
                const res = await api.sql.scripts.save(payload).catch(failure);
                d.body.inert = false;
                if (!alive()) return;
                if (res && res.ok) {
                    toast('脚本已保存', 'success');
                    d.setDirty(false);
                    d.close();
                    scriptRes.load();
                } else {
                    f('#sq-msg').textContent = (res && res.message) || '保存失败';
                }
            }}
        ]);
        d.open();
    }

    /* ---- 事件绑定（全部经 scope，卸载自动解绑）---- */

    // 数据源卡片
    scope.on(grid, 'click', async e => {
        const card = e.target.closest('[data-id]');
        if (!card) return;
        const id = card.dataset.id;
        const btn = e.target.closest('[data-act]');

        if (!btn || btn.dataset.act === 'use') {
            if (activeSourceId === id) return;
            activeSourceId = id;
            paintSources();
            await loadSchema();
            return;
        }
        if (btn.dataset.act === 'test') {
            const prev = btn.textContent;
            btn.textContent = '测试中...';
            btn.disabled = true;
            const res = await api.dbConfig.test(id).catch(failure);
            if (!alive()) return;
            btn.disabled = false;
            btn.textContent = prev;
            toast(res && res.ok ? res.message : `连接失败：${(res && res.message) || ''}`, res && res.ok ? 'success' : 'danger');
            srcRes.load();
        } else if (btn.dataset.act === 'refresh') {
            if (activeSourceId !== id) { activeSourceId = id; paintSources(); }
            await loadSchema();
            if (alive()) toast('库表结构已刷新', 'success');
        }
    });

    scope.on(sourceSel, 'change', async () => {
        activeSourceId = sourceSel.value;
        paintSources();
        await loadSchema();
    });

    scope.on(q('#btn-refresh-schema'), 'click', () => loadSchema());

    // 单击：分组头展开/收起分类；对象名/列名 → 按方言生成查询片段
    scope.on(treeEl, 'click', e => {
        const head = e.target.closest('.tree-cat-head');
        const col = e.target.closest('.tree-col');
        const title = e.target.closest('.tree-title');
        const srcType = (currentSource() || {}).type;
        if (head) {
            const cat = findCat(head.dataset.cat);
            if (!cat) return;
            if (cat.open) { cat.open = false; renderTree(); }
            else if (cat.loaded) { cat.open = true; renderTree(); }
            else loadCategory(cat);
            return;
        }
        if (col) {
            inputEl.value = querySnippet(srcType, col.dataset.cat || 'tables', col.dataset.table, col.dataset.col);
        } else if (title) {
            const node = title.closest('.tree-node');
            inputEl.value = querySnippet(srcType, node.dataset.cat, node.dataset.name);
        } else {
            return;
        }
        inputEl.focus();
    });

    // 双击对象名 → 展开/收起列结构或定义文本（懒加载）
    scope.on(treeEl, 'dblclick', e => {
        const title = e.target.closest('.tree-title');
        if (!title || e.target.closest('.tree-col')) return;
        const node = title.closest('.tree-node');
        if (node) toggleObject(node.dataset.cat, node.dataset.name);
    });

    scope.on(searchEl, 'input', () => { keyword = searchEl.value; renderTree(); });

    // 脚本库
    scope.on(q('#btn-new-sql'), 'click', () => {
        if (!guardAdmin('保存 SQL 脚本')) return;
        openScriptEditor(null);
    });

    scope.on(listEl, 'click', async e => {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const item = btn.closest('[data-id]');
        const script = (scriptRes.data || []).find(s => s.id === item.dataset.id);
        if (!script) return;

        if (btn.dataset.act === 'load') {
            inputEl.value = script.sql;
            if (script.sourceId && (srcRes.data || []).some(s => s.id === script.sourceId)) {
                activeSourceId = script.sourceId;
                paintSources();
            }
            toast(`已载入脚本「${script.name}」`, 'success');
        } else if (btn.dataset.act === 'run') {
            if (!guardAdmin('执行 SQL')) return;
            if (script.sourceId && (srcRes.data || []).some(s => s.id === script.sourceId)) {
                activeSourceId = script.sourceId;
                paintSources();
            }
            inputEl.value = script.sql;
            await runSql(script.sql);
        } else if (btn.dataset.act === 'edit') {
            if (!guardAdmin('编辑 SQL 脚本')) return;
            openScriptEditor(script);
        } else if (btn.dataset.act === 'delete') {
            if (!guardAdmin('删除 SQL 脚本')) return;
            if (!await ask({
                title: '删除 SQL 脚本',
                message: `确认删除脚本「${script.name}」？`,
                danger: true, confirmText: '删除'
            })) return;
            const res = await api.sql.scripts.remove(script.id).catch(failure);
            if (!alive()) return;
            if (res && res.ok) { toast('已删除', 'success'); scriptRes.load(); }
            else toast('删除失败', 'danger');
        }
    });

    // 编辑器
    scope.on(q('#btn-run-sql'), 'click', () => runSql());
    scope.on(inputEl, 'keydown', e => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runSql(); }
    });
    scope.on(q('#btn-clear-sql'), 'click', () => {
        inputEl.value = '';
        resultEl.innerHTML = '';
        statusEl.textContent = '';
        inputEl.focus();
    });
    scope.on(q('#btn-save-sql'), 'click', () => {
        if (!guardAdmin('保存 SQL 脚本')) return;
        if (!inputEl.value.trim()) { toast('SQL 内容为空，无法保存', 'warn'); return; }
        openScriptEditor(null);
    });
    scope.on(q('#btn-format-sql'), 'click', () => {
        const formatted = inputEl.value
            .split(';')
            .map(s => s.trim())
            .filter(Boolean)
            .map(s => s
                .replace(/\s*\b(FROM|WHERE|GROUP BY|ORDER BY|LIMIT|HAVING|LEFT JOIN|RIGHT JOIN|INNER JOIN|JOIN|UNION|VALUES|SET|AND|OR)\b/gi,
                    m => '\n' + m.toUpperCase().replace(/\s+/g, ' '))
                .replace(/\n\s*\n/g, '\n'))
            .join(';\n\n');
        inputEl.value = formatted ? formatted + ';' : formatted;
        toast('已格式化', 'success');
    });

    // 结果集导出
    scope.on(resultEl, 'click', async e => {
        const btn = e.target.closest('[data-export-idx]');
        if (!btn) return;
        const st = ((lastResult || {}).statements || [])[Number(btn.dataset.exportIdx)];
        if (!st) return;
        const res = await api.sql.exportCsv({ columns: st.columns, rows: st.rows }).catch(failure);
        if (!alive()) return;
        if (!res || !res.ok) { toast((res && res.message) || '导出失败', 'danger'); return; }
        const blob = new Blob(['\ufeff' + res.content], { type: 'text/csv;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = res.filename;
        a.click();
        URL.revokeObjectURL(a.href);
        toast('结果已导出', 'success');
    });

    // 执行历史：载入到编辑器
    scope.on(historyEl, 'click', e => {
        const btn = e.target.closest('[data-act="load-hist"]');
        if (!btn) return;
        const tr = btn.closest('tr[data-id]');
        const sql = tr ? tr.dataset.sql || '' : '';
        if (!sql) { toast('该记录无 SQL 内容', 'warn'); return; }
        inputEl.value = sql;
        inputEl.focus();
        toast('已载入到编辑器', 'success');
    });

    scope.on(q('#btn-reload-history'), 'click', () => historyRes.load());
    scope.defer(() => { if (activeDrawer) activeDrawer.destroy(); });

    /* ---- 初始化：触发加载但不 await ---- */
    srcRes.load();
    scriptRes.load();
    historyRes.load();
    applyReadonly(root);

    return () => scope.dispose();
}

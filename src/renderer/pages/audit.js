import { api, demoMode } from '../api.js';
import { toast, demoBanner } from '../ui.js';
import { createScope, resource, stats, table, statusOf, tag, escOr, confirm } from '../kit/index.js';

const TYPES = ['拦截', '告警', '命令', '操作', '登录'];
const RESULTS = { success: ['ok', '成功'], blocked: ['warn', '已拦截'], failed: ['danger', '失败'] };
const COLUMNS = [
    { key: 'time', label: '时间', mono: true, nowrap: true },
    { key: 'type', label: '类型', render: row => tag(row.type || '—') },
    { key: 'user', label: '用户' },
    { key: 'source', label: '来源', mono: true },
    { key: 'detail', label: '内容' },
    { key: 'result', label: '结果', nowrap: true, render: row => Object.hasOwn(RESULTS, row.result) ? statusOf(row.result, RESULTS) : escOr(row.result) }
];
const csvCell = value => {
    const text = String(value ?? '');
    const literal = /^[\t\r\n]|^\s*[=+\-@]/.test(text) ? "'" + text : text;
    return `"${literal.replace(/"/g, '""')}"`;
};

export function render() {
    return `${demoBanner(demoMode)}<div class="page">
        <header class="page-head"><div class="page-head-titles"><h2>审计记录</h2><p>按类型、结果或关键词追溯操作。每次最多显示 300 条。</p></div>
            <div class="page-head-actions"><button type="button" class="btn btn-ghost" id="btn-audit-export" disabled>导出 CSV</button></div>
        </header>
        <div id="audit-stats"></div>
        <div class="kt-toolbar"><div class="kt-toolbar-left">
            <select class="select" id="audit-type" aria-label="记录类型"><option value="all">全部类型</option>${TYPES.map(t => `<option>${t}</option>`).join('')}</select>
            <select class="select" id="audit-result" aria-label="执行结果"><option value="all">全部结果</option>${Object.entries(RESULTS).map(([key, [, text]]) => `<option value="${key}">${text}</option>`).join('')}</select>
            <input class="input" type="search" id="audit-search" aria-label="搜索用户或内容" placeholder="搜索用户或内容">
            <button type="button" class="btn btn-primary" id="btn-audit-query">查询</button>
        </div></div>
        <div id="audit-grid" aria-label="审计查询结果"></div>
        <details class="kt-card"><summary class="kt-card-head">日志位置与保留策略</summary><div class="kt-card-body">
            <p class="muted mono" id="audit-path">正在读取日志位置…</p>
            <button type="button" class="btn btn-ghost" id="btn-audit-cleanup">清理过期日志</button>
        </div></details>
    </div>`;
}

export function mount(root) {
    const scope = createScope();
    const live = () => !scope.isDisposed();
    const get = id => root.querySelector(`#${id}`);
    const search = get('audit-search');
    const exportBtn = get('btn-audit-export');
    const statsView = stats(get('audit-stats'), [
        { key: 'total', label: '今日记录', sub: '日志文件 — 个' },
        { key: 'blocked', label: '今日拦截', tone: 'danger' },
        { key: 'failed', label: '今日失败', tone: 'warn' }
    ]);
    const overview = resource(() => api.audit.stats());
    const paths = resource(() => api.audit.paths());
    const records = resource(async filter => (await api.audit.query(filter))?.records || []);
    let searchPending = false;
    const query = () => {
        delayed.cancel();
        searchPending = false;
        return records.load({ type: get('audit-type').value, result: get('audit-result').value, keyword: search.value, limit: 300 });
    };
    const delayed = scope.debounce(query, 300);
    const grid = table(get('audit-grid'), { columns: COLUMNS, empty: '没有符合条件的审计记录', onRetry: query });
    scope.defer(records.subscribe(({ data, loading, error }) => {
        if (searchPending) return;
        grid.update({ rows: data || [], loading, error });
        exportBtn.disabled = loading || !!error || !data?.length;
    }));
    scope.defer(overview.subscribe(({ data }) => {
        if (!data) return;
        statsView.set('total', data.todayTotal, `日志文件 ${data.files} 个`);
        statsView.set('blocked', data.todayBlocked);
        statsView.set('failed', data.todayFailed);
    }));
    scope.defer(paths.subscribe(({ data, error }) => {
        if (data) get('audit-path').textContent = `日志目录：${data.logDir} · 今日文件：${data.today}`;
        else if (error) get('audit-path').textContent = `读取日志位置失败：${error}`;
    }));
    scope.on(get('audit-type'), 'change', query);
    scope.on(get('audit-result'), 'change', query);
    scope.on(search, 'input', () => {
        searchPending = true;
        exportBtn.disabled = true;
        grid.update({ loading: true, error: null });
        delayed();
    });
    scope.on(search, 'keydown', e => { if (e.key === 'Enter' && !e.isComposing) query(); });
    scope.on(get('btn-audit-query'), 'click', () => { query(); overview.load(); });
    scope.on(exportBtn, 'click', () => {
        if (exportBtn.disabled) return;
        const rows = [COLUMNS.map(c => c.label), ...records.data.map(row => COLUMNS.map(c => row[c.key]))];
        const url = URL.createObjectURL(new Blob(['\ufeff' + rows.map(row => row.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
        const link = document.createElement('a');
        try {
            link.setAttribute('href', url);
            link.setAttribute('download', `audit-${new Date().toISOString().slice(0, 10)}.csv`);
            link.click();
        } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
        toast('审计记录已导出', 'success');
    });
    const cleanupBtn = get('btn-audit-cleanup');
    scope.on(cleanupBtn, 'click', async () => {
        if (cleanupBtn.disabled) return;
        cleanupBtn.disabled = true;
        try {
            const config = await api.system.getConfig().catch(() => null);
            const days = config?.logRetentionDays || 180;
            if (!live() || !(await confirm({ message: `按保留策略清理 ${days} 天前的日志？此操作会记入审计。`, danger: true, confirmText: '清理日志' })) || !live()) return;
            const result = await api.audit.cleanup(days);
            if (!live()) return;
            toast(result?.ok ? `已清理 ${result.removed} 个日志文件` : result?.message || '清理失败', result?.ok ? 'success' : 'danger');
            if (result?.ok) { query(); overview.load(); }
        } catch (err) { if (live()) toast(err.message || '清理失败', 'danger'); }
        finally { if (live()) cleanupBtn.disabled = false; }
    });
    scope.defer(() => { records.dispose(); overview.dispose(); paths.dispose(); grid.destroy(); });
    query(); overview.load(); paths.load();
    return scope.dispose;
}

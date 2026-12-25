import { api, demoMode } from '../api.js';
import { demoBanner } from '../ui.js';
import { stats, table, resource, statusOf, esc, shortTime } from '../kit/index.js';

const TASK = { running: ['info', '执行中'], success: ['ok', '成功'], failed: ['danger', '失败'], blocked: ['warn', '已拦截'] };
const ALERT = { danger: ['danger', '高危'], warn: ['warn', '警告'] };
const METRICS = [
    ['hostTotal', '内网主机', s => `在线 ${s.hostOnline ?? '—'} · 离线或未知 ${s.hostOffline ?? '—'}`],
    ['taskWeek', '近 7 天任务', s => `成功 ${s.taskSuccess ?? '—'} · 失败 ${s.taskFailed ?? '—'}`],
    ['blocked', '近期拦截（最多 100 条）', s => `生效规则 ${s.ruleEnabled ?? '—'} 条`],
    ['scriptTotal', '托管脚本', s => `Shell ${s.scriptShell ?? '—'} · Python ${s.scriptPython ?? '—'}`]
];

export function render() {
    return `${demoBanner(demoMode)}<div class="page dash">
        <div class="kt-toolbar"><span id="dash-state" class="muted" role="status"></span>
            <button type="button" class="btn btn-ghost" id="dash-refresh">刷新总览</button></div>
        <div id="dash-stats"></div>
        <div class="dash-columns">
            <section class="kt-card"><header class="kt-card-head"><h2 class="kt-card-title">最近任务</h2>
                <button type="button" class="btn-link" data-goto="tasks">查看全部任务 →</button></header><div id="dash-tasks"></div></section>
            <section class="kt-card"><header class="kt-card-head"><h2 class="kt-card-title">安全告警</h2>
                <button type="button" class="btn-link" data-goto="audit">审计日志 →</button></header><div id="dash-alerts"></div></section>
        </div></div>`;
}

export function mount(root) {
    const get = id => root.querySelector(`#dash-${id}`);
    const data = resource(() => api.dashboard.overview());
    const refresh = () => data.load();
    const metrics = stats(get('stats'), METRICS.map(([key, label]) => ({ key, label, sub: '—' })));
    const tasks = table(get('tasks'), {
        empty: '暂无任务记录', onRetry: refresh,
        columns: [
            { key: 'cmd', label: '命令 / 脚本', render: t => `<div class="mono dash-cmd" title="${esc(t.cmd)}">${esc(t.cmd)}</div><div class="kt-cell-sub mono">${esc(t.id)}</div>` },
            { key: 'status', label: '状态', nowrap: true, render: t => statusOf(t.status, TASK, ['neutral', t.status || '未知']) },
            { key: 'hostCount', label: '主机数', mono: true, nowrap: true },
            { key: 'createdAt', label: '时间 / 操作人', render: t => `<time class="mono kt-nowrap" title="${esc(t.createdAt)}">${esc(shortTime(t.createdAt))}</time><div class="kt-cell-sub">${esc(t.operator)}</div>` }
        ]
    });
    const alerts = get('alerts'), button = get('refresh'), state = get('state');
    data.subscribe(({ loading, error, data: result }) => {
        button.disabled = loading;
        state.textContent = loading ? '正在读取总览…' : error ? '总览加载失败，请重试' : '主机、任务与安全动态';
        tasks.update({ loading, error, rows: result?.recentTasks || [] });
        const values = loading || error ? {} : result?.stats || {};
        for (const [key, , sub] of METRICS) metrics.set(key, values[key], sub(values));
        if (loading || error) { alerts.textContent = loading ? '正在读取告警…' : '告警暂不可用'; return; }
        alerts.innerHTML = result?.alerts?.length ? result.alerts.map(a => `<article>
            ${statusOf(a.level, ALERT, ['info', '提示'])}<time class="mono muted">${esc(a.time)}</time><p>${esc(a.text)}</p></article>`).join('') : '暂无安全告警';
    });
    button.addEventListener('click', refresh);
    refresh();
    return () => { button.removeEventListener('click', refresh); data.dispose(); tasks.destroy(); };
}

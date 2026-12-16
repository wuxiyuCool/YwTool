/**
 * ETL 看板页（V2）
 * ------------------------------------------------------------------
 * 展示所有任务运行实例（内存中 + 历史）：
 *   - 运行中：任务卡片 · 实时进度条 · 取消按钮
 *   - 已完成/失败/取消：历史表格 · 重试入口
 *
 * 实时更新：订阅 api.onEtlJobUpdated 推送，只局部更新变化的卡片。
 * 新建任务：「新建任务」按钮导航到 etl 向导页。
 *
 * UI 内核：createScope / resource / tag / status / confirm / notice（与其他页一致）
 */
import { api, demoMode } from '../api.js';
import { toast, guardAdmin } from '../ui.js';
import { createScope, resource, esc, tag, status, confirm as ask, notice } from '../kit/index.js';

/** 状态 → 显示标签 */
const STATUS_LABEL = {
    pending: '等待中',
    running: '执行中',
    done: '成功',
    failed: '失败',
    cancelled: '已取消'
};
const STATUS_TONE = {
    pending: 'neutral',
    running: 'info',
    done: 'success',
    failed: 'danger',
    cancelled: 'warn'
};

function formatDuration(ms) {
    if (!ms) return '-';
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    return `${(ms / 60000).toFixed(1)}min`;
}

function fmtNum(n) {
    return n == null ? '-' : Number(n).toLocaleString();
}

export function render() {
    return `
<div class="card" id="etl-board-root">
    <div class="card-head">
        <span class="card-title">ETL 看板</span>
        <div class="toolbar">
            <button class="btn" id="etlb-refresh" title="刷新">刷新</button>
            <button class="btn btn-primary" id="etlb-new">新建任务</button>
        </div>
    </div>

    <!-- 运行中 / 等待中 -->
    <div class="section-head">运行中 / 等待中</div>
    <div id="etlb-active" class="etlb-cards">
        <div class="empty" id="etlb-active-empty">暂无运行中的任务</div>
    </div>

    <!-- 历史 -->
    <div class="section-head" style="margin-top:16px">执行历史</div>
    <div id="etlb-history-wrap">
        <table class="data-table" id="etlb-history">
            <thead>
                <tr>
                    <th>时间</th>
                    <th>任务名</th>
                    <th>源→目标</th>
                    <th>状态</th>
                    <th>读取</th>
                    <th>写入</th>
                    <th>失败</th>
                    <th>耗时</th>
                    <th>操作</th>
                </tr>
            </thead>
            <tbody id="etlb-history-body">
                <tr><td colspan="9" class="empty" id="etlb-hist-empty">暂无执行历史</td></tr>
            </tbody>
        </table>
    </div>
</div>`;
}

export async function mount(root) {
    const S = createScope();

    // 实例缓存（runId → 快照）
    const instances = new Map();

    const q = id => root.querySelector('#' + id);
    const activeEl = q('etlb-active');
    const histBody = q('etlb-history-body');
    const histEmpty = q('etlb-hist-empty');
    const activeEmpty = q('etlb-active-empty');

    /* ---- 渲染活跃卡片 ---- */
    function renderCard(inst) {
        const isActive = inst.status === 'running' || inst.status === 'pending';
        if (!isActive) return;

        let card = activeEl.querySelector(`[data-runid="${esc(inst.runId)}"]`);
        if (!card) {
            card = document.createElement('div');
            card.className = 'etlb-card';
            card.dataset.runid = inst.runId;
            activeEl.appendChild(card);
        }

        const prog = inst.progress || {};
        const pct = Math.min(100, Math.max(0, prog.percent || 0));
        const srcLabel = esc(((inst.task || {}).source || {}).table || ((inst.task || {}).source || {}).kind || '-');
        const tgtLabel = esc(((inst.task || {}).target || {}).table || ((inst.task || {}).target || {}).kind || '-');

        card.innerHTML = `
            <div class="etlb-card-head">
                <span class="etlb-name">${esc(inst.name)}</span>
                ${status(inst.status, STATUS_LABEL[inst.status] || inst.status, STATUS_TONE[inst.status] || 'neutral')}
                <span class="etlb-path">${srcLabel} → ${tgtLabel}</span>
                <button class="btn btn-sm btn-warn etlb-cancel" data-runid="${esc(inst.runId)}"
                    ${inst.status === 'pending' ? '' : ''}>取消</button>
            </div>
            <div class="etlb-progress-wrap">
                <div class="etlb-progress-bar">
                    <div class="etlb-progress-fill" style="width:${pct}%"></div>
                </div>
                <span class="etlb-pct">${pct}%</span>
            </div>
            <div class="etlb-stats">
                <span>已读 <strong>${fmtNum(prog.read)}</strong></span>
                <span>已写 <strong>${fmtNum(prog.written)}</strong></span>
                ${prog.failed ? `<span class="text-danger">失败 <strong>${fmtNum(prog.failed)}</strong></span>` : ''}
                <span class="etlb-msg">${esc(prog.message || '')}</span>
            </div>`;

        activeEmpty.style.display = 'none';
    }

    /* ---- 移除已结束的卡片，追加到历史 ---- */
    function handleEnded(inst) {
        const card = activeEl.querySelector(`[data-runid="${esc(inst.runId)}"]`);
        if (card) card.remove();
        if (!activeEl.querySelector('.etlb-card')) {
            activeEmpty.style.display = '';
        }
        addHistoryRow(inst);
    }

    /* ---- 渲染历史行 ---- */
    function addHistoryRow(inst) {
        // 去重
        const existing = histBody.querySelector(`[data-runid="${esc(inst.runId)}"]`);
        if (existing) {
            existing.remove();
        }

        const r = inst.result || {};
        const srcLabel = ((inst.task || {}).source || {}).table || ((inst.task || {}).source || {}).kind || '-';
        const tgtLabel = ((inst.task || {}).target || {}).table || ((inst.task || {}).target || {}).kind || '-';
        const tr = document.createElement('tr');
        tr.dataset.runid = inst.runId;
        tr.innerHTML = `
            <td>${esc(inst.endedAt || inst.startedAt || inst.createdAt || '-')}</td>
            <td>${esc(inst.name)}</td>
            <td>${esc(srcLabel)} → ${esc(tgtLabel)}</td>
            <td>${status(inst.status, STATUS_LABEL[inst.status] || inst.status, STATUS_TONE[inst.status] || 'neutral')}</td>
            <td>${fmtNum(r.read)}</td>
            <td>${fmtNum(r.written)}</td>
            <td>${r.failed ? `<span class="text-danger">${fmtNum(r.failed)}</span>` : '0'}</td>
            <td>${formatDuration(r.durationMs)}</td>
            <td>
                ${inst.task ? `<button class="btn btn-sm etlb-retry" data-runid="${esc(inst.runId)}">重试</button>` : ''}
            </td>`;

        // 插到最前面
        const firstRow = histBody.querySelector('tr[data-runid]');
        if (firstRow) {
            histBody.insertBefore(tr, firstRow);
        } else {
            histBody.appendChild(tr);
        }
        histEmpty.style.display = 'none';
    }

    /* ---- 全量刷新 ---- */
    async function refresh() {
        instances.clear();
        // 清空活跃区
        activeEl.querySelectorAll('.etlb-card').forEach(el => el.remove());
        activeEmpty.style.display = '';
        // 清空历史区
        histBody.querySelectorAll('tr[data-runid]').forEach(el => el.remove());
        histEmpty.style.display = '';

        const list = await api.etl.job.list(100).catch(() => []);
        (list || []).forEach(inst => {
            instances.set(inst.runId, inst);
            if (inst.status === 'running' || inst.status === 'pending') {
                renderCard(inst);
            } else {
                addHistoryRow(inst);
            }
        });
        if (!activeEl.querySelector('.etlb-card')) activeEmpty.style.display = '';
        if (!histBody.querySelector('tr[data-runid]')) histEmpty.style.display = '';
    }

    /* ---- 推送更新 ---- */
    function handleUpdate(inst) {
        if (!inst || !inst.runId) return;
        instances.set(inst.runId, inst);

        if (inst.status === 'running' || inst.status === 'pending') {
            renderCard(inst);
        } else {
            handleEnded(inst);
        }
    }

    /* ---- 初始加载 ---- */
    await refresh();

    /* ---- 实时推送订阅 ---- */
    const unsubJob = api.onEtlJobUpdated(handleUpdate);
    S.defer(() => { if (typeof unsubJob === 'function') unsubJob(); });

    /* ---- 事件绑定 ---- */
    S.on(root, 'click', async e => {
        const btn = e.target.closest('button');
        if (!btn) return;

        // 刷新
        if (btn.id === 'etlb-refresh') {
            await refresh();
            return;
        }

        // 新建任务（跳转向导页）
        if (btn.id === 'etlb-new') {
            // 触发路由跳转
            const event = new CustomEvent('click', { bubbles: true });
            const goto = document.createElement('div');
            goto.dataset.goto = 'etl';
            document.getElementById('content').dispatchEvent(Object.assign(event, { target: goto }));
            return;
        }

        // 取消
        if (btn.classList.contains('etlb-cancel')) {
            const runId = btn.dataset.runid;
            const inst = instances.get(runId);
            const name = inst ? inst.name : runId;
            if (!guardAdmin(root)) return;
            const confirmed = await ask(root, {
                title: '取消任务',
                html: `确定要取消任务「${esc(name)}」吗？当前批次将处理完毕后停止。`,
                ok: '确认取消',
                tone: 'warn'
            });
            if (!confirmed) return;
            const res = await api.etl.job.cancel(runId).catch(err => ({ ok: false, message: err.message }));
            if (!res.ok) toast(res.message || '取消失败', 'danger');
            return;
        }

        // 重试
        if (btn.classList.contains('etlb-retry')) {
            const runId = btn.dataset.runid;
            const inst = instances.get(runId);
            if (!inst || !inst.task) { toast('无法重试：任务配置已丢失', 'warn'); return; }
            if (!guardAdmin(root)) return;
            const confirmed = await ask(root, {
                title: '重试任务',
                html: `重新提交任务「${esc(inst.name)}」？将新建一个运行实例。`,
                ok: '确认重试'
            });
            if (!confirmed) return;
            const res = await api.etl.job.create(inst.task).catch(err => ({ ok: false, message: err.message }));
            if (res.ok) {
                toast(`任务已提交，runId: ${res.runId}`, 'success');
            } else {
                toast(res.message || '提交失败', 'danger');
            }
            return;
        }
    });

    return () => S.dispose();
}

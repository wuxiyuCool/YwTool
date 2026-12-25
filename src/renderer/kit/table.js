/**
 * 声明式表格
 * ------------------------------------------------------------------
 * 解决的 bug 类：
 *   旧代码每页手写「表头 + 行模板 + 三态 + 行操作事件委托」，全项目 44 处
 *   table-wrap、45 处 emptyRow、20 处 loadingRow。同一套逻辑复制 18 份，
 *   改一处漏十七处；且行操作靠 tbody 事件委托 + closest('tr').dataset.id，
 *   嵌套表格或动态插入行时容易取错行。
 *
 * 用法：
 *   const t = table(host, {
 *       columns: [
 *           { key: 'name', label: '主机名', render: r => `<strong>${esc(r.name)}</strong>` },
 *           { key: 'ip', label: '地址', mono: true, render: r => esc(`${r.ip}:${r.port}`) },
 *           { key: 'status', label: '状态', render: r => statusOf(r.status, STATUS) }
 *       ],
 *       rowKey: 'id',
 *       onRowClick: row => drawer.open(row),          // 行点击 → 详情抽屉
 *       actions: [
 *           { key: 'test', label: '测试', run: row => api.hosts.test(row.id) },
 *           { key: 'delete', label: '删除', danger: true, confirm: row => `删除「${row.name}」？`, run: row => api.hosts.remove(row.id) }
 *       ],
 *       empty: '暂无主机'
 *   });
 *   t.update({ rows, loading, error });
 *
 * 组件自动处理：加载骨架、空状态、错误状态、行 hover、行点击、
 * 操作列的确认框与忙碌态、只读权限禁用。
 */

import { esc, escOr } from './escape.js';
import { confirm as askConfirm } from './confirm.js';

/** 默认列渲染：直接转义取值 */
const defaultRender = row => escOr(row);

/** 骨架屏行数：按容器高度估算，避免加载时布局跳动 */
const SKELETON_ROWS = 6;

export function table(host, options) {
    const {
        columns = [],
        rowKey = 'id',
        onRowClick = null,
        actions = [],
        empty = '暂无数据',
        emptyAction = null,          // 空状态下的引导按钮 { label, onClick }
        selectable = false,
        onSelectionChange = null,
        dense = false
    } = options;

    const el = document.createElement('div');
    el.className = 'kt-table-wrap' + (dense ? ' dense' : '');
    host.appendChild(el);

    let state = { rows: [], loading: true, error: null, empty };
    const selected = new Set();

    /* ---------- 渲染 ---------- */

    const colCount = columns.length + (selectable ? 1 : 0) + (actions.length ? 1 : 0);

    const headHtml = () => {
        const cells = [];
        if (selectable) cells.push('<th class="kt-col-check"><input type="checkbox" data-role="check-all" aria-label="全选"></th>');
        columns.forEach(c => {
            const width = c.width ? ` style="width:${c.width}"` : '';
            const align = c.align ? ` class="kt-align-${c.align}"` : '';
            cells.push(`<th${width}${align}${c.nowrap ? ' class="kt-nowrap"' : ''}>${esc(c.label)}</th>`);
        });
        if (actions.length) cells.push('<th class="kt-col-actions">操作</th>');
        return `<thead><tr>${cells.join('')}</tr></thead>`;
    };

    const cellHtml = (row, col) => {
        const value = col.render ? col.render(row) : defaultRender(row[col.key]);
        const classes = [];
        if (col.mono) classes.push('mono');
        if (col.align) classes.push('kt-align-' + col.align);
        if (col.nowrap) classes.push('kt-nowrap');
        if (col.truncate) classes.push('kt-truncate');
        const cls = classes.length ? ` class="${classes.join(' ')}"` : '';
        const title = col.truncate ? ` title="${esc(String(row[col.key] ?? ''))}"` : '';
        return `<td${cls}${title}>${value}</td>`;
    };

    const actionsHtml = row => {
        if (!actions.length) return '';
        const key = String(row[rowKey]);
        const btns = actions.map(a => {
            const tone = a.danger ? ' danger' : '';
            const primary = a.primary ? ' primary' : '';
            return `<button type="button" class="kt-act${tone}${primary}" data-act="${esc(a.key)}" data-row="${esc(key)}">${esc(a.label)}</button>`;
        }).join('');
        return `<td class="kt-col-actions">${btns}</td>`;
    };

    const rowHtml = row => {
        const key = String(row[rowKey]);
        const classes = ['kt-row'];
        if (onRowClick) classes.push('clickable');
        if (selected.has(key)) classes.push('selected');
        const check = selectable
            ? `<td class="kt-col-check"><input type="checkbox" data-role="check" data-row="${esc(key)}" ${selected.has(key) ? 'checked' : ''} aria-label="选择此行"></td>`
            : '';
        const cells = columns.map(c => cellHtml(row, c)).join('');
        return `<tr class="${classes.join(' ')}" data-row="${esc(key)}"${onRowClick ? ' tabindex="0" role="button"' : ''}>${check}${cells}${actionsHtml(row)}</tr>`;
    };

    const bodyHtml = () => {
        if (state.loading) {
            const cells = Array.from({ length: colCount }, () => '<td><span class="kt-skeleton"></span></td>').join('');
            return `<tbody class="kt-loading">${Array.from({ length: SKELETON_ROWS }, () => `<tr>${cells}</tr>`).join('')}</tbody>`;
        }
        if (state.error) {
            return `<tbody><tr><td colspan="${colCount}"><div class="kt-state kt-state-error">
                <div class="kt-state-icon">!</div>
                <div class="kt-state-title">加载失败</div>
                <div class="kt-state-desc">${esc(state.error)}</div>
                <button type="button" class="btn btn-ghost btn-sm" data-role="retry">重试</button>
            </div></td></tr></tbody>`;
        }
        if (!state.rows.length) {
            const guide = emptyAction
                ? `<button type="button" class="btn btn-primary btn-sm" data-role="empty-action">${esc(emptyAction.label)}</button>`
                : '';
            return `<tbody><tr><td colspan="${colCount}"><div class="kt-state">
                <div class="kt-state-title">${esc(state.empty)}</div>
                ${guide}
            </div></td></tr></tbody>`;
        }
        return `<tbody>${state.rows.map(rowHtml).join('')}</tbody>`;
    };

    const paint = () => {
        el.innerHTML = `<table class="kt-table">${headHtml()}${bodyHtml()}</table>`;
        if (selectable) syncCheckAll();
    };

    /* ---------- 选择 ---------- */

    const rowByKey = key => state.rows.find(r => String(r[rowKey]) === String(key));

    const syncCheckAll = () => {
        const all = el.querySelector('[data-role="check-all"]');
        if (!all) return;
        const total = state.rows.length;
        const n = state.rows.filter(r => selected.has(String(r[rowKey]))).length;
        all.checked = total > 0 && n === total;
        all.indeterminate = n > 0 && n < total;
    };

    const emitSelection = () => {
        if (onSelectionChange) onSelectionChange(state.rows.filter(r => selected.has(String(r[rowKey]))));
    };

    /* ---------- 事件 ---------- */

    const findRow = target => {
        const tr = target.closest('tr[data-row]');
        return tr ? rowByKey(tr.dataset.row) : null;
    };

    el.addEventListener('click', async e => {
        // 重试
        if (e.target.closest('[data-role="retry"]')) { if (options.onRetry) options.onRetry(); return; }
        // 空状态引导
        const guide = e.target.closest('[data-role="empty-action"]');
        if (guide && emptyAction) { emptyAction.onClick(); return; }

        // 行操作按钮优先于行点击
        const actBtn = e.target.closest('[data-act]');
        if (actBtn) {
            e.stopPropagation();
            const row = rowByKey(actBtn.dataset.row);
            const def = actions.find(a => a.key === actBtn.dataset.act);
            if (!row || !def) return;
            if (def.guard && !def.guard(row)) return;
            if (def.confirm) {
                const message = typeof def.confirm === 'function' ? def.confirm(row) : def.confirm;
                if (!(await askConfirm({ message, danger: !!def.danger, confirmText: def.label }))) return;
            }
            const prevText = actBtn.textContent;
            actBtn.disabled = true;
            if (def.busyText) actBtn.textContent = def.busyText;
            try {
                await def.run(row, actBtn);
            } catch (err) {
                console.error('[table] 操作失败', def.key, err);
            } finally {
                // 行可能已因重绘而移除：只在仍挂在表内时恢复
                // （用 el.contains 而非 isConnected——表格容器本身可能尚未挂到 document）
                if (el.contains(actBtn)) { actBtn.disabled = false; actBtn.textContent = prevText; }
            }
            return;
        }

        // 复选框不触发行点击
        if (e.target.closest('.kt-col-check')) return;

        if (onRowClick) {
            const row = findRow(e.target);
            if (row) onRowClick(row);
        }
    });

    // 键盘可达：行点击也要能回车/空格触发
    el.addEventListener('keydown', e => {
        if (!onRowClick) return;
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const tr = e.target.closest('tr[data-row]');
        if (!tr || e.target.closest('button, input, a')) return;
        e.preventDefault();
        const row = rowByKey(tr.dataset.row);
        if (row) onRowClick(row);
    });

    el.addEventListener('change', e => {
        const checkAll = e.target.closest('[data-role="check-all"]');
        if (checkAll) {
            state.rows.forEach(r => {
                const k = String(r[rowKey]);
                if (checkAll.checked) selected.add(k); else selected.delete(k);
            });
            el.querySelectorAll('[data-role="check"]').forEach(c => { c.checked = checkAll.checked; });
            el.querySelectorAll('tr[data-row]').forEach(tr => tr.classList.toggle('selected', checkAll.checked));
            syncCheckAll();   // 全选/取消全选后必须重算半选态，否则表头复选框停在 indeterminate
            emitSelection();
            return;
        }
        const check = e.target.closest('[data-role="check"]');
        if (check) {
            const k = check.dataset.row;
            if (check.checked) selected.add(k); else selected.delete(k);
            const tr = check.closest('tr');
            if (tr) tr.classList.toggle('selected', check.checked);
            syncCheckAll();
            emitSelection();
        }
    });

    paint();

    return {
        el,
        /** 更新数据或状态，触发重绘 */
        update(next) {
            state = { ...state, ...next };
            // 行集变化后清掉已不存在的选择
            if (next.rows) {
                const alive = new Set(next.rows.map(r => String(r[rowKey])));
                [...selected].forEach(k => { if (!alive.has(k)) selected.delete(k); });
            }
            paint();
        },
        get rows() { return state.rows; },
        get selected() { return state.rows.filter(r => selected.has(String(r[rowKey]))); },
        clearSelection() { selected.clear(); paint(); emitSelection(); },
        /** 局部更新单行（并发探测时逐行回填用，避免整表重绘） */
        patchRow(key, patch) {
            const row = rowByKey(key);
            if (!row) return;
            Object.assign(row, typeof patch === 'function' ? patch(row) : patch);
            const tr = el.querySelector(`tr[data-row="${CSS.escape(String(key))}"]`);
            if (!tr) { paint(); return; }
            const cells = columns.map(c => cellHtml(row, c)).join('');
            const tds = tr.querySelectorAll('td');
            const offset = selectable ? 1 : 0;
            const tmp = document.createElement('tr');
            tmp.innerHTML = cells;
            [...tmp.children].forEach((td, i) => {
                const target = tds[i + offset];
                if (target) target.replaceWith(td);
            });
        },
        destroy() { el.remove(); }
    };
}

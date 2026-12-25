/**
 * 页面骨架组件：把「页头 / 工具栏 / 统计 / 空态 / 提示」统一成一套词汇
 * ------------------------------------------------------------------
 * 界面层级的规则（改任何页面前先读）：
 *   L1 页头    —— 我在哪、这页干什么、主动作在哪。整页只有一个主按钮。
 *   L2 概览    —— 最多 4 个数字。超过 4 个就不是概览，是列表。
 *   L3 主列表  —— 扫视区。列数不超过 7，机器数据等宽对齐。
 *   L4 抽屉    —— 聚焦区。点行进入，不遮挡列表。
 *   L5 确认    —— 危险动作的最后一道闸。
 *
 * 每层的信息量都在工作记忆上限（≤4 组）之内。
 */

import { esc } from './escape.js';

/** 统计卡片组：最多 4 个，超过请改用表格 */
export function stats(host, items = []) {
    const el = document.createElement('div');
    el.className = 'kt-stats';
    el.innerHTML = items.map(s => `
        <div class="kt-stat"${s.tone ? ` data-tone="${esc(s.tone)}"` : ''}>
            <div class="kt-stat-label">${esc(s.label)}</div>
            <div class="kt-stat-value" data-stat="${esc(s.key || s.label)}">${s.value === undefined ? '—' : esc(s.value)}</div>
            ${s.sub ? `<div class="kt-stat-sub" data-stat-sub="${esc(s.key || s.label)}">${esc(s.sub)}</div>` : ''}
        </div>`).join('');
    host.appendChild(el);
    return {
        el,
        set(key, value, sub) {
            const v = el.querySelector(`[data-stat="${CSS.escape(key)}"]`);
            if (v) v.textContent = value === undefined || value === null ? '—' : String(value);
            if (sub !== undefined) {
                const s = el.querySelector(`[data-stat-sub="${CSS.escape(key)}"]`);
                if (s) s.textContent = sub;
            }
        },
        update(map) { Object.keys(map).forEach(k => this.set(k, map[k])); }
    };
}

/**
 * 工具栏：左筛选、右动作。动作区最多一个 primary。
 * @param {Array} left  左侧控件（input / select / 分段控件的 HTML 串或元素）
 * @param {Array} right 右侧按钮 [{label, primary, danger, id, onClick}]
 */
export function toolbar(host, { left = [], right = [] } = {}) {
    const el = document.createElement('div');
    el.className = 'kt-toolbar';

    const leftEl = document.createElement('div');
    leftEl.className = 'kt-toolbar-left';
    left.forEach(item => typeof item === 'string' ? leftEl.insertAdjacentHTML('beforeend', item) : leftEl.appendChild(item));

    const rightEl = document.createElement('div');
    rightEl.className = 'kt-toolbar-right';
    right.forEach((b, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn ' + (b.danger ? 'btn-danger' : b.primary ? 'btn-primary' : 'btn-ghost') + (b.small ? ' btn-sm' : '');
        btn.textContent = b.label;
        if (b.id) btn.id = b.id;
        if (b.title) btn.title = b.title;
        if (b.write) btn.dataset.write = '';
        btn.addEventListener('click', () => b.onClick && b.onClick(btn));
        btn.dataset.toolbarBtn = String(i);
        rightEl.appendChild(btn);
    });

    el.appendChild(leftEl);
    el.appendChild(rightEl);
    host.appendChild(el);
    return {
        el,
        left: leftEl,
        right: rightEl,
        button(i) { return rightEl.querySelector(`[data-toolbar-btn="${i}"]`); }
    };
}

/**
 * 分段控件：2–5 个互斥选项。比下拉更适合「全部/已启用/已停用」这类高频切换，
 * 因为选项全部可见，不需要点开才知道有什么。
 */
export function segmented(host, { options = [], value = null, onChange = null, size = 'md' } = {}) {
    const el = document.createElement('div');
    el.className = `kt-seg kt-seg-${size}`;
    el.setAttribute('role', 'tablist');
    let current = value;

    const paint = () => {
        el.innerHTML = options.map(o => {
            const active = String(o.value) === String(current);
            return `<button type="button" role="tab" aria-selected="${active}" class="kt-seg-opt${active ? ' active' : ''}" data-value="${esc(o.value)}">
                ${esc(o.label)}${o.count !== undefined ? `<span class="kt-seg-count">${esc(o.count)}</span>` : ''}
            </button>`;
        }).join('');
    };

    el.addEventListener('click', e => {
        const opt = e.target.closest('.kt-seg-opt');
        if (!opt) return;
        const next = opt.dataset.value;
        if (String(next) === String(current)) return;
        current = next;
        paint();
        if (onChange) onChange(next);
    });

    // 键盘：左右方向键切换
    el.addEventListener('keydown', e => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        const opts = [...el.querySelectorAll('.kt-seg-opt')];
        const i = opts.findIndex(o => o === document.activeElement);
        if (i < 0) return;
        e.preventDefault();
        const next = opts[(i + (e.key === 'ArrowRight' ? 1 : -1) + opts.length) % opts.length];
        next.focus();
        next.click();
    });

    paint();
    host.appendChild(el);
    return {
        el,
        get value() { return current; },
        set(v) { current = v; paint(); },
        /** 更新选项计数而不重置选中态 */
        setCounts(counts) {
            options.forEach(o => {
                if (counts[o.value] === undefined) return;
                o.count = counts[o.value];
                const node = el.querySelector(`[data-value="${CSS.escape(String(o.value))}"] .kt-seg-count`);
                if (node) node.textContent = String(counts[o.value]);
                else {
                    const opt = el.querySelector(`[data-value="${CSS.escape(String(o.value))}"]`);
                    if (opt) opt.insertAdjacentHTML('beforeend', `<span class="kt-seg-count">${esc(counts[o.value])}</span>`);
                }
            });
        }
    };
}

/** 搜索框：带防抖与清空按钮 */
export function searchBox(host, { placeholder = '搜索…', width = 220, onInput = null, delay = 180 } = {}) {
    const el = document.createElement('div');
    el.className = 'kt-search';
    el.style.setProperty('--kt-search-w', typeof width === 'number' ? width + 'px' : width);
    el.innerHTML = `
        <svg class="kt-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/></svg>
        <input class="input" type="search" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false" aria-label="${esc(placeholder)}">
        <button type="button" class="kt-search-clear" aria-label="清空" hidden>×</button>`;
    const input = el.querySelector('input');
    const clear = el.querySelector('.kt-search-clear');
    let timer = null;

    input.addEventListener('input', () => {
        clear.hidden = !input.value;
        clearTimeout(timer);
        timer = setTimeout(() => { if (onInput) onInput(input.value.trim()); }, delay);
    });
    input.addEventListener('keydown', e => {
        if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; clear.hidden = true; if (onInput) onInput(''); }
    });
    clear.addEventListener('click', () => {
        input.value = '';
        clear.hidden = true;
        input.focus();
        if (onInput) onInput('');
    });

    host.appendChild(el);
    return {
        el,
        input,
        get value() { return input.value.trim(); },
        set(v) { input.value = v || ''; clear.hidden = !input.value; },
        destroy() { clearTimeout(timer); el.remove(); }
    };
}

/** 提示条：info | warn | danger | success */
export function notice(host, { tone = 'info', text = '', html = null, dismissible = false } = {}) {
    const el = document.createElement('div');
    el.className = `kt-notice kt-notice-${tone}`;
    el.setAttribute('role', tone === 'danger' ? 'alert' : 'status');
    const icon = { info: 'i', warn: '!', danger: '!', success: '✓' }[tone] || 'i';
    el.innerHTML = `
        <span class="kt-notice-icon" aria-hidden="true">${icon}</span>
        <div class="kt-notice-text">${html !== null ? html : esc(text)}</div>
        ${dismissible ? '<button type="button" class="kt-notice-close" aria-label="关闭">×</button>' : ''}`;
    if (dismissible) el.querySelector('.kt-notice-close').addEventListener('click', () => el.remove());
    host.appendChild(el);
    return {
        el,
        setText(t) { el.querySelector('.kt-notice-text').textContent = t; },
        setTone(t) { el.className = `kt-notice kt-notice-${t}`; },
        remove() { el.remove(); }
    };
}

/** 卡片容器：标题 + 描述 + 右上动作 */
export function card(host, { title = '', desc = '', actions = null, flush = false } = {}) {
    const el = document.createElement('section');
    el.className = 'kt-card' + (flush ? ' flush' : '');
    el.innerHTML = `
        ${title ? `<header class="kt-card-head">
            <div>
                <h2 class="kt-card-title">${esc(title)}</h2>
                ${desc ? `<p class="kt-card-desc">${esc(desc)}</p>` : ''}
            </div>
            <div class="kt-card-actions"></div>
        </header>` : ''}
        <div class="kt-card-body"></div>`;
    const actionsEl = el.querySelector('.kt-card-actions');
    if (actions && actionsEl) {
        actions.forEach(a => {
            if (typeof a === 'string') { actionsEl.insertAdjacentHTML('beforeend', a); return; }
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn ' + (a.primary ? 'btn-primary' : 'btn-ghost') + ' btn-sm';
            btn.textContent = a.label;
            if (a.id) btn.id = a.id;
            if (a.write) btn.dataset.write = '';
            btn.addEventListener('click', () => a.onClick && a.onClick(btn));
            actionsEl.appendChild(btn);
        });
    }
    host.appendChild(el);
    return { el, body: el.querySelector('.kt-card-body'), actions: actionsEl };
}

/** 键值列表：抽屉里展示只读详情 */
export function descList(host, items = []) {
    const el = document.createElement('dl');
    el.className = 'kt-desc';
    el.innerHTML = items.map(i => `
        <div class="kt-desc-row">
            <dt>${esc(i.label)}</dt>
            <dd${i.mono ? ' class="mono"' : ''}>${i.html !== undefined ? i.html : esc(i.value ?? '—')}</dd>
        </div>`).join('');
    host.appendChild(el);
    return {
        el,
        update(next) {
            el.innerHTML = next.map(i => `
                <div class="kt-desc-row">
                    <dt>${esc(i.label)}</dt>
                    <dd${i.mono ? ' class="mono"' : ''}>${i.html !== undefined ? i.html : esc(i.value ?? '—')}</dd>
                </div>`).join('');
        }
    };
}

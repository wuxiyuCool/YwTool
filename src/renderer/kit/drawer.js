/**
 * 右侧抽屉：详情与编辑的承载容器
 * ------------------------------------------------------------------
 * 为什么用抽屉而不是居中弹窗：
 *   运维场景的高频动作是「在列表里逐条看、逐条改」。居中弹窗会遮住列表，
 *   用户想对比两条记录必须反复开关；抽屉保留列表上下文，点下一行内容直接切换，
 *   符合「扫视 → 聚焦 → 操作」的认知顺序。
 *
 * 解决的 bug 类：
 *   全项目 30 处 modal-mask、63 处 classList.add/remove('open')、21 处
 *   [data-close] 绑定。每处都要手写开关、Esc、点击遮罩关闭、关闭后清理表单。
 *   漏一处就是「关了弹窗但状态没清」或「Esc 关不掉」。
 *
 * 用法：
 *   const d = drawer({ title: '主机详情', width: 520, onClose: () => {...} });
 *   d.open();                          // 打开
 *   d.setTitle('编辑主机 · app-01');
 *   d.body.appendChild(form.el);       // 往主体里放内容
 *   d.setFooter([{ label: '取消', onClick: d.close }, { label: '保存', primary: true, onClick: save }]);
 *   d.close();
 *
 * 自动处理：Esc 关闭、点遮罩关闭、焦点陷阱、焦点归还、body 滚动锁定、
 * 打开/关闭动画、关闭后内容清理（防止下次打开看到上次残留）。
 */

import { esc } from './escape.js';
import { confirm as askConfirm, hasConfirmation } from './confirm.js';

let zIndex = 200;

export function drawer({ title = '', width = 520, onClose = null, closeOnMask = true, closeOnEsc = true, subtitle = '' } = {}) {
    const mask = document.createElement('div');
    mask.className = 'kt-drawer-mask';
    mask.innerHTML = `
    <aside class="kt-drawer" role="dialog" aria-modal="true" aria-labelledby="kt-d-title">
        <header class="kt-drawer-head">
            <div class="kt-drawer-titles">
                <h3 id="kt-d-title"></h3>
                <p class="kt-drawer-sub"></p>
            </div>
            <button type="button" class="kt-drawer-close" data-role="close" aria-label="关闭">×</button>
        </header>
        <div class="kt-drawer-body"></div>
        <footer class="kt-drawer-foot"></footer>
    </aside>`;

    const panel = mask.querySelector('.kt-drawer');
    const titleEl = mask.querySelector('#kt-d-title');
    const subEl = mask.querySelector('.kt-drawer-sub');
    const bodyEl = mask.querySelector('.kt-drawer-body');
    const footEl = mask.querySelector('.kt-drawer-foot');

    panel.style.setProperty('--kt-drawer-w', typeof width === 'number' ? width + 'px' : width);
    mask.style.zIndex = String(++zIndex);

    let open = false;
    let prevFocus = null;
    let dirty = false;      // 内容被改过 → 关闭前需要确认

    const onKey = e => {
        if (!open || hasConfirmation()) return;
        if (e.key === 'Escape' && closeOnEsc) { e.preventDefault(); e.stopPropagation(); requestClose(); return; }
        if (e.key === 'Tab') {
            const focusables = [...panel.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
                .filter(n => n.offsetParent !== null);
            if (!focusables.length) return;
            const first = focusables[0], last = focusables[focusables.length - 1];
            if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
            else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
    };

    const requestClose = async () => {
        if (dirty) {
            const ok = await askConfirm({ message: '当前修改尚未保存，确定关闭？', danger: true, confirmText: '放弃修改' });
            if (!ok) return;
        }
        api.close();
    };

    mask.addEventListener('click', e => {
        if (e.target === mask && closeOnMask) { requestClose(); return; }
        if (e.target.closest('[data-role="close"]')) requestClose();
    });

    // 内容有改动时标记 dirty（供关闭前确认）
    bodyEl.addEventListener('input', () => { dirty = true; });
    bodyEl.addEventListener('change', () => { dirty = true; });

    const api = {
        el: mask,
        get body() { return bodyEl; },
        get isOpen() { return open; },

        open() {
            if (open) return api;
            open = true;
            prevFocus = document.activeElement;
            document.body.classList.add('kt-scroll-locked');
            document.body.appendChild(mask);
            document.addEventListener('keydown', onKey, true);
            requestAnimationFrame(() => {
                mask.classList.add('open');
                // 焦点给主体里第一个可交互元素，没有就给关闭按钮
                const first = bodyEl.querySelector('input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)');
                (first || mask.querySelector('[data-role="close"]')).focus();
            });
            return api;
        },

        close() {
            if (!open) return;
            open = false;
            document.removeEventListener('keydown', onKey, true);
            mask.classList.remove('open');
            document.body.classList.remove('kt-scroll-locked');
            if (prevFocus && prevFocus.focus) { try { prevFocus.focus(); } catch (e) { /* 已移除 */ } }
            setTimeout(() => { if (!open) mask.remove(); }, 260);
            if (onClose) { try { onClose(); } catch (e) { console.error('[drawer] onClose 异常', e); } }
        },

        /**
         * 带脏检查的关闭：有未保存修改时先确认。
         * 「取消」按钮、Esc、点遮罩都走这里；保存成功后用 setDirty(false) 再调它。
         */
        requestClose() { return requestClose(); },

        setTitle(text, sub = '') {
            titleEl.textContent = text;
            subEl.textContent = sub;
            subEl.hidden = !sub;
        },
        setSubtitle(text) { subEl.textContent = text; subEl.hidden = !text; },

        /**
         * 设置底部按钮。
         * @param {Array<{label:string,onClick:Function,primary?:boolean,danger?:boolean,disabled?:boolean,key?:string}>} buttons
         */
        setFooter(buttons = []) {
            footEl.innerHTML = buttons.map((b, i) =>
                `<button type="button" class="btn ${b.danger ? 'btn-danger' : b.primary ? 'btn-primary' : 'btn-ghost'}"
                    data-foot="${i}"${b.disabled ? ' disabled' : ''}${b.key ? ` data-key="${esc(b.key)}"` : ''}>${esc(b.label)}</button>`
            ).join('');
            footEl.hidden = !buttons.length;
            footEl.querySelectorAll('[data-foot]').forEach(btn => {
                const def = buttons[Number(btn.dataset.foot)];
                btn.addEventListener('click', async () => {
                    if (btn.disabled) return;
                    const prev = btn.textContent;
                    if (def.busyText) { btn.disabled = true; btn.textContent = def.busyText; }
                    try {
                        await def.onClick(btn);
                    } catch (err) {
                        console.error('[drawer] 底部按钮异常', err);
                    } finally {
                        if (btn.isConnected) { btn.disabled = !!def.disabled; if (def.busyText) btn.textContent = prev; }
                    }
                });
            });
        },

        /** 清空主体（关闭时自动调用，防止下次打开看到上次残留） */
        clear() {
            bodyEl.innerHTML = '';
            footEl.innerHTML = '';
            footEl.hidden = true;
            dirty = false;
        },

        setDirty(v) { dirty = !!v; },
        get dirty() { return dirty; },

        destroy() {
            document.removeEventListener('keydown', onKey, true);
            document.body.classList.remove('kt-scroll-locked');
            mask.remove();
            open = false;
        }
    };

    api.setTitle(title, subtitle);
    return api;
}

/**
 * 模态框：用于必须打断流程的场合（导入配置、确认高危操作）。
 * 日常编辑一律用 drawer —— 不要为了省事全用 modal。
 */
export function modal({ title = '', width = 560, onClose = null, closeOnMask = true } = {}) {
    const mask = document.createElement('div');
    mask.className = 'kt-modal-mask';
    mask.innerHTML = `
    <div class="kt-modal" role="dialog" aria-modal="true" aria-labelledby="kt-m-title">
        <header class="kt-modal-head">
            <h3 id="kt-m-title"></h3>
            <button type="button" class="kt-drawer-close" data-role="close" aria-label="关闭">×</button>
        </header>
        <div class="kt-modal-body"></div>
        <footer class="kt-modal-foot"></footer>
    </div>`;

    const panel = mask.querySelector('.kt-modal');
    const titleEl = mask.querySelector('#kt-m-title');
    const bodyEl = mask.querySelector('.kt-modal-body');
    const footEl = mask.querySelector('.kt-modal-foot');
    panel.style.setProperty('--kt-modal-w', typeof width === 'number' ? width + 'px' : width);
    mask.style.zIndex = String(++zIndex);

    let open = false;
    let prevFocus = null;

    const onKey = e => {
        if (!open) return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); api.close(); }
    };

    mask.addEventListener('click', e => {
        if (e.target === mask && closeOnMask) { api.close(); return; }
        if (e.target.closest('[data-role="close"]')) api.close();
    });

    const api = {
        el: mask,
        get body() { return bodyEl; },
        get isOpen() { return open; },
        open() {
            if (open) return api;
            open = true;
            prevFocus = document.activeElement;
            document.body.classList.add('kt-scroll-locked');
            document.body.appendChild(mask);
            document.addEventListener('keydown', onKey, true);
            requestAnimationFrame(() => {
                mask.classList.add('open');
                const first = bodyEl.querySelector('input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)');
                (first || mask.querySelector('[data-role="close"]')).focus();
            });
            return api;
        },
        close() {
            if (!open) return;
            open = false;
            document.removeEventListener('keydown', onKey, true);
            mask.classList.remove('open');
            document.body.classList.remove('kt-scroll-locked');
            if (prevFocus && prevFocus.focus) { try { prevFocus.focus(); } catch (e) { /* 已移除 */ } }
            setTimeout(() => { if (!open) mask.remove(); }, 200);
            if (onClose) { try { onClose(); } catch (e) { console.error('[modal] onClose 异常', e); } }
        },
        setTitle(text) { titleEl.textContent = text; },
        setFooter(buttons = []) {
            footEl.innerHTML = buttons.map((b, i) =>
                `<button type="button" class="btn ${b.danger ? 'btn-danger' : b.primary ? 'btn-primary' : 'btn-ghost'}" data-foot="${i}">${esc(b.label)}</button>`
            ).join('');
            footEl.hidden = !buttons.length;
            footEl.querySelectorAll('[data-foot]').forEach(btn => {
                btn.addEventListener('click', () => buttons[Number(btn.dataset.foot)].onClick(btn));
            });
        },
        clear() { bodyEl.innerHTML = ''; footEl.innerHTML = ''; footEl.hidden = true; },
        destroy() { document.removeEventListener('keydown', onKey, true); document.body.classList.remove('kt-scroll-locked'); mask.remove(); open = false; }
    };

    api.setTitle(title);
    return api;
}

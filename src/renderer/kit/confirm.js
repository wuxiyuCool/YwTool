/**
 * 确认对话框
 * ------------------------------------------------------------------
 * 解决的 bug 类：
 *   1. 全项目 36 处 window.confirm。Electron 下原生 confirm 关闭后窗口
 *      可能不归还键盘焦点（router.js 里那段 pointerdown 兜底就是为它打的补丁）。
 *   2. 原生 confirm 阻塞渲染进程，期间无法看界面、无法复制错误信息。
 *   3. 危险操作的按钮样式不可控，用户容易误点。
 *
 * 用法：
 *   if (!(await confirm({ message: `删除主机「${h.name}」？`, danger: true, confirmText: '删除' }))) return;
 *
 * 键盘：Esc 取消，Enter 确认（焦点默认在「取消」上，避免误触危险操作）。
 */

import { esc } from './escape.js';

let host = null;

/* 打开中的对话框栈。只有栈顶那个响应键盘：
   否则连弹两层时 Esc 关掉的是最旧的一层，用户眼前那层纹丝不动。 */
const stack = [];
export const hasConfirmation = () => stack.length > 0;
let zSeq = 0;

const ensureHost = () => {
    if (host) return host;
    host = document.createElement('div');
    host.className = 'kt-confirm-host';
    document.body.appendChild(host);
    return host;
};

/**
 * @param {object} opts
 * @param {string} opts.message 必填
 * @param {string} [opts.title] 缺省为「请确认」
 * @param {string} [opts.detail] 补充说明（等宽显示，适合展示命令、路径）
 * @param {boolean} [opts.danger] 危险操作：确认按钮用危险色
 * @param {string} [opts.confirmText='确定']
 * @param {string} [opts.cancelText='取消']
 * @returns {Promise<boolean>}
 */
export function confirm({
    message,
    title = '请确认',
    detail = '',
    danger = false,
    confirmText = '确定',
    cancelText = '取消'
} = {}) {
    return new Promise(resolve => {
        const mask = document.createElement('div');
        mask.className = 'kt-confirm-mask';
        mask.style.zIndex = String(++zSeq);   // 后弹的必须压在上面
        mask.innerHTML = `
        <div class="kt-confirm" role="alertdialog" aria-modal="true" aria-labelledby="kt-c-title" aria-describedby="kt-c-msg">
            <div class="kt-confirm-head">
                <span class="kt-confirm-icon ${danger ? 'danger' : 'info'}" aria-hidden="true">${danger ? '!' : '?'}</span>
                <h3 id="kt-c-title">${esc(title)}</h3>
            </div>
            <div class="kt-confirm-body">
                <p id="kt-c-msg">${esc(message)}</p>
                ${detail ? `<pre class="kt-confirm-detail">${esc(detail)}</pre>` : ''}
            </div>
            <div class="kt-confirm-foot">
                <button type="button" class="btn btn-ghost" data-role="cancel">${esc(cancelText)}</button>
                <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-role="ok">${esc(confirmText)}</button>
            </div>
        </div>`;

        const prevFocus = document.activeElement;
        let done = false;

        const finish = result => {
            if (done) return;
            done = true;
            const i = stack.indexOf(mask);
            if (i >= 0) stack.splice(i, 1);
            document.removeEventListener('keydown', onKey, true);
            mask.classList.remove('open');
            // 等动画结束再移除，避免闪烁
            setTimeout(() => mask.remove(), 160);
            if (prevFocus && prevFocus.focus) { try { prevFocus.focus(); } catch (e) { /* 节点已移除 */ } }
            resolve(result);
        };

        const onKey = e => {
            if (stack[stack.length - 1] !== mask) return;   // 只让栈顶响应键盘
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); return; }
            if (e.key === 'Enter') {
                const active = document.activeElement;
                // 回车只确认焦点所在的按钮，避免误触
                if (active && active.dataset && active.dataset.role === 'ok') { e.preventDefault(); finish(true); }
            }
            if (e.key === 'Tab') {
                // 焦点陷阱：Tab 只在对话框内循环
                const focusables = mask.querySelectorAll('button');
                const first = focusables[0], last = focusables[focusables.length - 1];
                if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
                else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
            }
        };

        mask.addEventListener('click', e => {
            if (e.target === mask) { finish(false); return; }
            const role = e.target.closest('[data-role]');
            if (!role) return;
            finish(role.dataset.role === 'ok');
        });

        ensureHost().appendChild(mask);
        stack.push(mask);
        document.addEventListener('keydown', onKey, true);
        requestAnimationFrame(() => {
            mask.classList.add('open');
            // 焦点默认给「取消」：危险操作不该被回车误触
            const cancel = mask.querySelector('[data-role="cancel"]');
            if (cancel) cancel.focus();
        });
    });
}

/** 输入型对话框（替代 window.prompt —— Electron 下 prompt 恒返回 undefined） */
export function prompt({ title, label = '', value = '', placeholder = '', confirmText = '确定', multiline = false } = {}) {
    return new Promise(resolve => {
        const mask = document.createElement('div');
        mask.className = 'kt-confirm-mask';
        mask.style.zIndex = String(++zSeq);
        const control = multiline
            ? `<textarea class="textarea" data-role="input" rows="4" placeholder="${esc(placeholder)}">${esc(value)}</textarea>`
            : `<input class="input" data-role="input" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off">`;
        mask.innerHTML = `
        <div class="kt-confirm" role="dialog" aria-modal="true" aria-labelledby="kt-p-title">
            <div class="kt-confirm-head"><h3 id="kt-p-title">${esc(title)}</h3></div>
            <div class="kt-confirm-body">
                ${label ? `<label class="kt-prompt-label" for="kt-p-input">${esc(label)}</label>` : ''}
                ${control}
            </div>
            <div class="kt-confirm-foot">
                <button type="button" class="btn btn-ghost" data-role="cancel">取消</button>
                <button type="button" class="btn btn-primary" data-role="ok">${esc(confirmText)}</button>
            </div>
        </div>`;

        const input = mask.querySelector('[data-role="input"]');
        if (input) input.id = 'kt-p-input';
        const prevFocus = document.activeElement;
        let done = false;

        const finish = result => {
            if (done) return;
            done = true;
            const i = stack.indexOf(mask);
            if (i >= 0) stack.splice(i, 1);
            document.removeEventListener('keydown', onKey, true);
            mask.classList.remove('open');
            setTimeout(() => mask.remove(), 160);
            if (prevFocus && prevFocus.focus) { try { prevFocus.focus(); } catch (e) { /* 已移除 */ } }
            resolve(result);
        };

        const onKey = e => {
            if (stack[stack.length - 1] !== mask) return;   // 只让栈顶响应键盘
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); return; }
            if (e.key === 'Enter' && !multiline) { e.preventDefault(); finish(input.value.trim()); }
        };

        mask.addEventListener('click', e => {
            if (e.target === mask) { finish(null); return; }
            const role = e.target.closest('[data-role]');
            if (!role) return;
            finish(role.dataset.role === 'ok' ? input.value.trim() : null);
        });

        ensureHost().appendChild(mask);
        stack.push(mask);
        document.addEventListener('keydown', onKey, true);
        requestAnimationFrame(() => {
            mask.classList.add('open');
            input.focus();
            if (input.select) input.select();
        });
    });
}

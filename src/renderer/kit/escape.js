/**
 * 文本转义与安全模板
 * ------------------------------------------------------------------
 * 规则：凡是拼进 HTML 的动态值，一律走 esc()。
 * 内核的组件（table / form / drawer）内部已经全部转义，
 * 页面代码里只在手写模板字符串时需要显式调用。
 */

const MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** 转义为 HTML 实体。null / undefined 输出空串 */
export const esc = v => String(v === undefined || v === null ? '' : v).replace(/[&<>"']/g, c => MAP[c]);

/** 转义并把空值替换为占位符，用于表格单元格 */
export const escOr = (v, fallback = '—') => (v === undefined || v === null || v === '' ? fallback : esc(v));

/**
 * 标记一段 HTML 为「已转义」，防止被二次转义。
 * 用法：html`<div>${raw(someHtmlString)}</div>`
 */
export class RawHtml {
    constructor(value) { this.value = String(value); }
    toString() { return this.value; }
}
export const raw = v => new RawHtml(v);

/**
 * 标签模板：自动转义插值，数组自动拼接。
 * 相比字符串拼接，漏写 esc 的概率大幅下降。
 *
 *   html`<td>${esc(user.name)}</td>`          // 显式（推荐，最清楚）
 *   html`<td>${user.name}</td>`               // 隐式自动转义
 *   html`<ul>${items.map(i => html`<li>${i}</li>`)}</ul>`   // 数组拼接
 */
export function html(strings, ...values) {
    let out = strings[0];
    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (v === null || v === undefined || v === false) out += '';
        else if (v instanceof RawHtml) out += v.value;
        else if (Array.isArray(v)) out += v.map(x => (x instanceof RawHtml ? x.value : esc(x))).join('');
        else out += esc(v);
        out += strings[i + 1];
    }
    return new RawHtml(out);
}

/** 把 RawHtml 转成字符串；普通值原样返回。用于传给 innerHTML */
export const str = v => (v instanceof RawHtml ? v.value : v === null || v === undefined ? '' : String(v));

/** 截断长文本并加省略号（用于表格里的命令、路径） */
export const truncate = (v, max = 60) => {
    const s = String(v === undefined || v === null ? '' : v);
    return s.length > max ? s.slice(0, max) + '…' : s;
};

/** 时间戳精简：2026-12-15 14:30:22 → 12-15 14:30 */
export const shortTime = v => {
    const s = String(v || '');
    return s.length > 16 ? s.slice(5, 16) : s;
};

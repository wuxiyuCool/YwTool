/**
 * 状态指示器：形状 + 文字 + 颜色三重编码
 * ------------------------------------------------------------------
 * 颜色在红色盲下不可分辨（已穷举验证，见 .workbuddy/tokens-check.js）。
 * 所以状态一律带形状与文字，颜色只作冗余强化。
 *
 *   status('online', { ok: '在线', danger: '离线', neutral: '未探测' })
 *   → <span class="st st-ok"><i class="st-dot"></i><span class="st-label">在线</span></span>
 */

import { esc } from './escape.js';

/** 语义 → 形状类。形状定义在 tokens.css 的 .st-* 里 */
export const TONE = { ok: 'st-ok', warn: 'st-warn', danger: 'st-danger', info: 'st-info', neutral: 'st-neutral' };

/**
 * @param {string} tone ok | warn | danger | info | neutral
 * @param {string} label 必填文字（不允许只有色点）
 */
export function status(tone, label) {
    const cls = TONE[tone] || TONE.neutral;
    return `<span class="st ${cls}"><i class="st-dot" aria-hidden="true"></i><span class="st-label">${esc(label)}</span></span>`;
}

/**
 * 从映射表生成状态：value 命中则用对应语义与文案，否则落到 fallback
 *   statusOf('success', { success: ['ok', '成功'], failed: ['danger', '失败'] }, ['neutral', '未知'])
 */
export function statusOf(value, map, fallback = ['neutral', '未知']) {
    for (const key of Object.keys(map)) {
        if (key === String(value)) return status(map[key][0], map[key][1]);
    }
    return status(fallback[0], fallback[1]);
}

/** 徽章：用于数量、类型这类非状态标签（不承载状态语义，可以只靠文字） */
export function tag(label, tone = 'neutral') {
    return `<span class="tag tag-${tone}">${esc(label)}</span>`;
}

/**
 * 轻量 Markdown 渲染（零依赖，供 AI 助手回复使用）
 *
 * 覆盖模型回复里常见的块级语法：围栏代码块、标题、GFM 表格、有序/无序列表（含缩进嵌套）、
 * 引用块、分割线、段落；行内支持 **粗体** / *斜体* / ~~删除线~~ / `代码` / [链接](url)。
 * 全部文本先经 esc() 转义再拼装，模型输出里的 HTML 不会被执行。
 */
import { esc } from './ui.js';

const SAFE_URL = /^(https?:|mailto:)/i;
const CODE_MARK = '\u0000';
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([\w+#.-]*)[ \t]*$/;
const HEAD_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const HR_RE = /^ {0,3}([-*_])[ \t]*(\1[ \t]*){2,}$/;
const QUOTE_RE = /^ {0,3}> ?/;
const LIST_RE = /^([ \t]*)(?:([-*+])|(\d{1,9})[.)])[ \t]+(.*)$/;

/** 行内渲染 */
export function renderInline(text) {
    const codes = [];
    let h = esc(text);
    h = h.replace(/`([^`\n]+)`/g, (_, c) => `${CODE_MARK}${codes.push(c) - 1}${CODE_MARK}`);
    h = h.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (m, label, url) =>
        SAFE_URL.test(url) ? `<a href="${url}" target="_blank" rel="noreferrer">${label}</a>` : m);
    h = h.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    h = h.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    h = h.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    h = h.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    h = h.replace(/(^|[^_\w])_([^_\n]+)_/g, '$1<em>$2</em>');
    return h.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
}

const splitRow = line => {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    return s.split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
};

const isSepRow = line => {
    if (!line.includes('-')) return false;
    const cells = splitRow(line);
    return cells.length > 0 && cells.every(c => /^:?-{1,}:?$/.test(c));
};

const isTableStart = (lines, i) =>
    i + 1 < lines.length && lines[i].includes('|') && isSepRow(lines[i + 1]);

const isListLine = line => LIST_RE.test(line);

const startsBlock = (lines, i) => {
    const line = lines[i];
    return FENCE_RE.test(line) || HEAD_RE.test(line) || HR_RE.test(line)
        || QUOTE_RE.test(line) || isListLine(line) || isTableStart(lines, i);
};

function readTable(lines, start) {
    const head = splitRow(lines[start]);
    const align = splitRow(lines[start + 1]).map(c =>
        c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : '');
    const rows = [];
    let i = start + 2;
    while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(splitRow(lines[i++]));
    const cell = (tag, text, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${renderInline(text)}</${tag}>`;
    const body = rows.map(r => `<tr>${head.map((_, k) => cell('td', r[k] || '', k)).join('')}</tr>`).join('');
    return {
        html: `<div class="ai-table-wrap"><table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead>`
            + `<tbody>${body}</tbody></table></div>`,
        next: i
    };
}

function readList(lines, start) {
    const items = [];
    let i = start;
    let cur = null;
    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) {
            const next = lines[i + 1];
            // 松散列表：项间空行不断开；但空行后若不是列表或缩进续行则整体结束
            if (cur && next && (isListLine(next) || /^[ \t]{2,}\S/.test(next))) { cur.text.push(''); i++; continue; }
            break;
        }
        const m = line.match(LIST_RE);
        if (m) {
            cur = {
                indent: m[1].replace(/\t/g, '    ').length,
                ordered: m[3] !== undefined,
                num: Number(m[3] || 0),
                text: [m[4]]
            };
            items.push(cur);
            i++;
            continue;
        }
        if (cur && /^[ \t]{2,}\S/.test(line)) { cur.text.push(line.trim()); i++; continue; }
        break;
    }
    return { items, next: i };
}

function renderListGroup(items, start, codeBlock) {
    const base = items[start].indent;
    const ordered = items[start].ordered;
    const lis = [];
    let i = start;
    while (i < items.length && items[i].indent >= base) {
        if (items[i].indent > base) {
            const nested = [];
            while (i < items.length && items[i].indent > base) nested.push(items[i++]);
            if (lis.length) lis[lis.length - 1] += renderList(nested, codeBlock);
            continue;
        }
        if (items[i].ordered !== ordered) break;
        const it = items[i++];
        const text = it.text.join('\n').trim();
        lis.push(text.includes('\n') ? renderBlocks(text, codeBlock) : renderInline(text));
    }
    const tag = ordered ? 'ol' : 'ul';
    const startAttr = ordered && items[start].num > 1 ? ` start="${items[start].num}"` : '';
    return { html: `<${tag}${startAttr}>${lis.map(h => `<li>${h}</li>`).join('')}</${tag}>`, next: i };
}

function renderList(items, codeBlock) {
    let html = '';
    let i = 0;
    while (i < items.length) {
        const r = renderListGroup(items, i, codeBlock);
        html += r.html;
        i = r.next;
    }
    return html;
}

function renderBlocks(src, codeBlock) {
    const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    let out = '';
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) { i++; continue; }

        const fence = line.match(FENCE_RE);
        if (fence) {
            // 流式输出时末尾围栏可能尚未闭合，按代码块渲染到结尾，避免半截内容被当正文
            const closeRe = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`);
            const body = [];
            i++;
            while (i < lines.length && !closeRe.test(lines[i])) body.push(lines[i++]);
            if (i < lines.length) i++;
            out += codeBlock(fence[2] || 'code', body.join('\n'));
            continue;
        }

        const head = line.match(HEAD_RE);
        if (head) {
            const level = head[1].length;
            out += `<h${level}>${renderInline(head[2])}</h${level}>`;
            i++;
            continue;
        }

        if (HR_RE.test(line)) { out += '<hr>'; i++; continue; }

        if (QUOTE_RE.test(line)) {
            const buf = [];
            while (i < lines.length && QUOTE_RE.test(lines[i])) buf.push(lines[i++].replace(QUOTE_RE, ''));
            out += `<blockquote>${renderBlocks(buf.join('\n'), codeBlock)}</blockquote>`;
            continue;
        }

        if (isTableStart(lines, i)) {
            const t = readTable(lines, i);
            out += t.html;
            i = t.next;
            continue;
        }

        if (isListLine(line)) {
            const r = readList(lines, i);
            out += renderList(r.items, codeBlock);
            i = r.next;
            continue;
        }

        const para = [];
        while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) para.push(lines[i++]);
        out += `<p>${para.map(renderInline).join('<br>')}</p>`;
    }
    return out;
}

/**
 * @param {string} text 原始 Markdown
 * @param {(lang:string, code:string)=>string} [codeBlock] 代码块渲染器（返回 HTML）
 */
export function renderMarkdown(text, codeBlock) {
    const render = codeBlock || ((lang, code) => `<pre><code>${esc(code)}</code></pre>`);
    return renderBlocks(text, render);
}

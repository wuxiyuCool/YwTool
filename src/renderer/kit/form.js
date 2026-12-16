/**
 * 声明式表单
 * ------------------------------------------------------------------
 * 解决的 bug 类：
 *   旧代码每页手写「字段 HTML + 打开时逐字段赋值 + 保存时逐字段取值」，
 *   三处字段名必须逐字对齐，漏一处就是数据错位。全项目 221 处 form-item。
 *   hosts.js 的 openModal 里 12 个 querySelector 赋值、save 里 10 个取值，
 *   任何一处遗漏都是静默 bug。
 *
 * 用法：
 *   const f = form(host, {
 *       fields: [
 *           { name: 'name', label: '主机名', required: true, placeholder: 'app-server-03' },
 *           { name: 'port', label: 'SSH 端口', type: 'number', default: 22 },
 *           { name: 'auth', label: '认证方式', type: 'select', options: [
 *               { value: 'key', label: '密钥认证' }, { value: 'password', label: '密码认证' } ] },
 *           { name: 'note', label: '备注', type: 'textarea', rows: 3 }
 *       ]
 *   });
 *   f.setValues(host);            // 打开编辑：按 name 自动填
 *   const data = f.values();      // 保存：按 name 自动取，已做类型转换
 *   const { ok, errors } = f.validate();
 *
 * 字段类型：text | number | password | date | select | textarea | switch | checkbox-group
 */

import { esc } from './escape.js';

let uid = 0;

export function form(host, { fields = [], columns = 2, onChange = null } = {}) {
    const el = document.createElement('div');
    el.className = 'kt-form';
    el.style.setProperty('--kt-form-cols', String(columns));
    host.appendChild(el);

    const fieldEls = new Map();

    /* ---------- 渲染 ---------- */

    const controlHtml = (f, id) => {
        const common = `id="${id}" data-name="${esc(f.name)}"`;
        const disabled = f.disabled ? ' disabled' : '';
        const mono = f.mono ? ' mono' : '';

        switch (f.type) {
            case 'select':
                return `<select class="select${mono}" ${common}${disabled}>${(f.options || []).map(o =>
                    `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}</select>`;
            case 'textarea':
                return `<textarea class="textarea${mono}" ${common} rows="${f.rows || 3}" placeholder="${esc(f.placeholder || '')}"${disabled}></textarea>`;
            case 'switch':
                return `<label class="switch"><input type="checkbox" ${common}${disabled}><span class="track"></span></label>`;
            case 'checkbox-group':
                return `<div class="kt-check-group">${(f.options || []).map(o =>
                    `<label class="check-item"><input type="checkbox" data-name="${esc(f.name)}" value="${esc(o.value)}"><span>${esc(o.label)}</span></label>`).join('')}</div>`;
            case 'number':
                return `<input class="input${mono}" type="number" ${common} placeholder="${esc(f.placeholder || '')}"${f.min !== undefined ? ` min="${f.min}"` : ''}${f.max !== undefined ? ` max="${f.max}"` : ''}${disabled}>`;
            case 'password':
                return `<input class="input" type="password" ${common} placeholder="${esc(f.placeholder || '')}" autocomplete="new-password"${disabled}>`;
            case 'date':
                return `<input class="input" type="date" ${common}${disabled}>`;
            default:
                return `<input class="input${mono}" type="text" ${common} placeholder="${esc(f.placeholder || '')}" autocomplete="off"${disabled}>`;
        }
    };

    const fieldHtml = f => {
        if (f.type === 'hidden') return `<input type="hidden" data-name="${esc(f.name)}">`;
        const id = `kf-${++uid}`;
        const required = f.required ? '<span class="kt-req" aria-hidden="true">*</span>' : '';
        const hint = f.hint ? `<div class="form-hint" data-hint="${esc(f.name)}">${esc(f.hint)}</div>` : '';
        const error = `<div class="kt-field-error" data-error="${esc(f.name)}" role="alert"></div>`;
        const span = f.span ? ` style="grid-column:span ${f.span}"` : '';
        return `<div class="kt-field" data-field="${esc(f.name)}"${span}>
            <label for="${id}">${esc(f.label)}${required}</label>
            ${controlHtml(f, id)}
            ${hint}${error}
        </div>`;
    };

    el.innerHTML = fields.map(fieldHtml).join('');

    fields.forEach(f => {
        const nodes = el.querySelectorAll(`[data-name="${CSS.escape(f.name)}"]`);
        fieldEls.set(f.name, { def: f, nodes: [...nodes] });
    });

    /* 落地默认值：声明了 default 的字段必须真的写进控件，
       否则 values() 读回的是空值（number 读成 null），默认值形同虚设。
       未声明 default 的字段不动——select 要保留「默认选中首项」的行为。 */
    fieldEls.forEach(({ def, nodes }) => {
        if (def.default !== undefined) writeOne(def, nodes, def.default);
    });

    el.addEventListener('input', e => {
        if (onChange) onChange(values(), (e.target && e.target.dataset && e.target.dataset.name) || null);
    });
    el.addEventListener('change', e => {
        if (onChange) onChange(values(), (e.target && e.target.dataset && e.target.dataset.name) || null);
    });

    /* ---------- 读写 ---------- */

    const readOne = (f, nodes) => {
        if (f.type === 'checkbox-group') {
            return nodes.filter(n => n.checked).map(n => n.value);
        }
        const node = nodes[0];
        if (!node) return f.default;
        if (f.type === 'switch') return node.checked;
        if (f.type === 'number') {
            const raw = node.value;
            if (raw === '') return null;
            const n = Number(raw);
            return Number.isNaN(n) ? null : n;
        }
        if (f.type === 'textarea' || f.type === 'password' || f.type === 'text' || f.type === 'date') {
            return node.value;   // 不 trim：密码与多行文本不能擅自改
        }
        return node.value;
    };

    function writeOne(f, nodes, value) {
        if (f.type === 'checkbox-group') {
            const set = new Set(Array.isArray(value) ? value.map(String) : []);
            nodes.forEach(n => { n.checked = set.has(String(n.value)); });
            return;
        }
        const node = nodes[0];
        if (!node) return;
        if (f.type === 'switch') { node.checked = !!value; return; }
        node.value = value === undefined || value === null ? '' : String(value);
    };

    function values() {
        const out = {};
        fieldEls.forEach(({ def, nodes }, name) => {
            const v = readOne(def, nodes);
            if (v !== undefined) out[name] = v;
        });
        return out;
    }

    /* ---------- 校验 ---------- */

    const setError = (name, message) => {
        const box = el.querySelector(`[data-error="${CSS.escape(name)}"]`);
        const field = el.querySelector(`[data-field="${CSS.escape(name)}"]`);
        if (box) box.textContent = message || '';
        if (field) field.classList.toggle('has-error', !!message);
    };

    const clearErrors = () => fieldEls.forEach((_, name) => setError(name, ''));

    function validate() {
        clearErrors();
        const errors = [];
        const data = values();
        fieldEls.forEach(({ def }, name) => {
            const v = data[name];
            let message = null;

            if (def.required) {
                const empty = v === null || v === undefined || v === ''
                    || (Array.isArray(v) && !v.length)
                    || (def.type === 'switch' && v === false && def.requiredTrue);
                if (empty) message = `${def.label}为必填`;
            }
            if (!message && def.validate) {
                const r = def.validate(v, data);
                if (r !== true && r !== undefined && r !== null) message = typeof r === 'string' ? r : `${def.label}格式不正确`;
            }
            if (!message && def.type === 'number' && v !== null && v !== undefined) {
                if (def.min !== undefined && v < def.min) message = `${def.label}不能小于 ${def.min}`;
                else if (def.max !== undefined && v > def.max) message = `${def.label}不能大于 ${def.max}`;
            }
            if (message) { errors.push({ name, message }); setError(name, message); }
        });

        if (errors.length) {
            const first = el.querySelector(`[data-field="${CSS.escape(errors[0].name)}"] :is(input,select,textarea)`);
            if (first) first.focus();
        }
        return { ok: errors.length === 0, errors, data };
    }

    return {
        el,
        values,
        validate,
        /** 按字段名批量填充；未给出的字段保持原值（传 reset=true 则先清空） */
        setValues(data = {}, { reset = false } = {}) {
            fieldEls.forEach(({ def, nodes }, name) => {
                if (Object.prototype.hasOwnProperty.call(data, name)) {
                    writeOne(def, nodes, data[name]);
                } else if (reset) {
                    writeOne(def, nodes, def.default !== undefined ? def.default : (def.type === 'switch' ? false : ''));
                }
            });
            clearErrors();
        },
        reset() {
            fieldEls.forEach(({ def, nodes }, name) => {
                writeOne(def, nodes, def.default !== undefined ? def.default : (def.type === 'switch' ? false : ''));
            });
            clearErrors();
        },
        get(name) {
            const entry = fieldEls.get(name);
            return entry ? readOne(entry.def, entry.nodes) : undefined;
        },
        set(name, value) {
            const entry = fieldEls.get(name);
            if (entry) writeOne(entry.def, entry.nodes, value);
        },
        setError,
        clearErrors,
        /** 动态切换字段可见性（条件字段，如「认证方式=密码」时才显示密码框） */
        show(name, visible) {
            const field = el.querySelector(`[data-field="${CSS.escape(name)}"]`);
            if (field) field.hidden = !visible;
        },
        /** 动态禁用字段 */
        disable(name, disabled) {
            const entry = fieldEls.get(name);
            if (entry) entry.nodes.forEach(n => { n.disabled = disabled; });
        },
        /** 替换下拉选项（异步加载的选项，如脚本清单） */
        setOptions(name, options, selectedValue) {
            const entry = fieldEls.get(name);
            if (!entry || entry.def.type !== 'select') return;
            const node = entry.nodes[0];
            node.innerHTML = options.length
                ? options.map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')
                : '<option value="">（无可选项）</option>';
            if (selectedValue !== undefined) node.value = String(selectedValue);
        },
        focus(name) {
            const entry = fieldEls.get(name);
            if (entry && entry.nodes[0]) entry.nodes[0].focus();
        },
        destroy() { el.remove(); }
    };
}

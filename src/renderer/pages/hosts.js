/**
 * 主机管理页
 * ------------------------------------------------------------------
 * 界面层级（改这页前先读 kit/blocks.js 的层级规则）：
 *   L1 页头   —— 标题 + 唯一的主动作「添加主机」
 *   L2 概览   —— 4 个数字：总数 / 在线 / 离线 / 未探测
 *   L3 主列表 —— 5 列扫视区：主机、地址、登录、状态、最近连接
 *   L4 抽屉   —— 点行进入编辑，不遮挡列表，可连续点不同行对比
 *   L5 确认   —— 删除的最后一道闸
 *
 * 数据流：hosts:list / hosts:save / hosts:delete / hosts:test
 *
 * 与旧版的差异（功能一项不少）：
 *   - 居中弹窗 → 右侧抽屉：编辑时列表仍在，可逐行切换
 *   - 模块级 let（hosts/editingId/keyword）→ mount 闭包 + scope，切页即销毁
 *   - window.confirm → kit confirm（修 Electron 焦点丢失）
 *   - 12 处 querySelector 赋值 → form 声明式按 name 填充
 *   - 表格三态手写 → table 组件
 */
import { api, demoMode } from '../api.js';
import { toast, demoBanner, applyReadonly, guardWrite } from '../ui.js';
import {
    createScope, resource, table, form, drawer, statusOf, tag, esc, escOr,
    stats, toolbar, searchBox, notice, shortTime, confirm as askConfirm
} from '../kit/index.js';

const MODULE = 'hosts';

/** 状态语义表：形状 + 文字 + 颜色三重编码（色盲下靠形状与文字区分） */
const HOST_STATUS = {
    online:  ['ok', '在线'],
    offline: ['danger', '离线'],
    probing: ['info', '探测中'],
    failed:  ['danger', '探测失败']
};

/** H3C 堡垒机用户名：堡垒机账号/目标主机IP/目标账号 */
const parseH3cUser = user => {
    const m = /^([^/]+)\/([^/]+)\/([^/]+)$/.exec(String(user || ''));
    return m ? { bastionUser: m[1], targetIp: m[2], targetUser: m[3] } : null;
};

const isH3cHost = h => !!(h && (h.template === 'h3c' || h.legacyAlgos));

export function render() {
    return `
    ${demoBanner(demoMode)}
    <div class="page" id="hosts-page">
        <div class="page-head">
            <div class="page-head-titles">
                <h2>主机资产</h2>
                <p>内网主机与 SSH 连接配置 · 点击任意行可在右侧编辑</p>
            </div>
            <div class="page-head-actions" id="hosts-head-actions"></div>
        </div>
        <div id="hosts-stats"></div>
        <div id="hosts-list"></div>
    </div>`;
}

export async function mount(root) {
    const scope = createScope();
    const page = root.querySelector('#hosts-page');

    /* ---------- L1 页头：唯一主动作 ---------- */

    toolbar(root.querySelector('#hosts-head-actions'), {
        right: [
            { label: '刷新状态', onClick: () => probeAll(), title: '并发探测全部主机的 SSH 连通性' },
            { label: '+ 添加主机', primary: true, write: true, onClick: () => openEditor(null) }
        ]
    });

    /* ---------- L2 概览：最多 4 个数字 ---------- */

    const overview = stats(root.querySelector('#hosts-stats'), [
        { key: 'total',   label: '主机总数' },
        { key: 'online',  label: '在线',     tone: 'ok' },
        { key: 'offline', label: '离线',     tone: 'danger' },
        { key: 'unknown', label: '未探测',   tone: 'accent' }
    ]);

    /* ---------- L3 主列表 ---------- */

    const listHost = root.querySelector('#hosts-list');
    let keyword = '';

    const list = resource(() => api.hosts.list());
    scope.defer(() => list.dispose());

    const visibleRows = () => {
        const rows = list.data || [];
        const kw = keyword.toLowerCase();
        if (!kw) return rows;
        return rows.filter(h => String(h.name || '').toLowerCase().includes(kw) || String(h.ip || '').includes(kw));
    };

    // 筛选条：属于列表，不属于页头动作
    const filterBar = document.createElement('div');
    filterBar.className = 'kt-toolbar';
    listHost.appendChild(filterBar);
    const search = searchBox(filterBar, {
        placeholder: '搜索主机名 / IP…',
        width: 240,
        onInput: v => {
            // 防抖 120ms：100+ 主机时每次击键都重绘，加节流避免卡顿
            clearTimeout(search._debounce);
            search._debounce = setTimeout(() => { keyword = v; paint(); }, 120);
        }
    });
    scope.defer(() => search.destroy());

    const grid = table(listHost, {
        rowKey: 'id',
        onRowClick: row => openEditor(row),
        empty: '暂无主机，点击右上角「添加主机」',
        columns: [
            {
                key: 'name',
                label: '主机',
                render: h => `
                    <div class="kt-cell-main">
                        <strong>${esc(h.name)}</strong>
                        ${isH3cHost(h) ? tag('堡垒机', 'info') : ''}
                    </div>
                    ${(h.tags || []).length ? `<div class="kt-cell-sub">${(h.tags || []).map(t => tag(t)).join(' ')}</div>` : ''}`
            },
            {
                key: 'ip',
                label: '地址',
                mono: true,
                nowrap: true,
                render: h => esc(`${h.ip}:${h.port || 22}`)
            },
            {
                key: 'user',
                label: '登录',
                render: h => `
                    <div class="kt-cell-main mono">${esc(h.user)}</div>
                    <div class="kt-cell-sub">
                        ${h.authType === 'password' ? tag('密码') : tag('密钥', 'info')}
                        ${h.authType === 'password' && h.hasPassword === false ? tag('未设密码', 'danger') : ''}
                    </div>`
            },
            {
                key: 'status',
                label: '状态',
                nowrap: true,
                render: h => statusOf(h.status, HOST_STATUS, ['neutral', '未探测'])
            },
            {
                key: 'lastConnectedAt',
                label: '最近连接',
                nowrap: true,
                render: h => `<span class="kt-cell-sub">${escOr(shortTime(h.lastConnectedAt))}</span>`
            }
        ],
        actions: [
            {
                key: 'test',
                label: '测试',
                busyText: '连接中…',
                guard: () => guardWrite('测试连接', MODULE),
                run: async row => {
                    let res = null;
                    try { res = await api.hosts.test(row.id); }
                    catch (err) { toast(`${row.name}：${err.message || '连接测试失败'}`, 'danger'); return; }
                    toast(`${row.name}：${(res && res.message) || (res && res.ok ? '连接成功' : '连接失败')}`,
                        res && res.ok ? 'success' : 'danger');
                    await list.load();
                }
            },
            {
                key: 'edit',
                label: '编辑',
                guard: () => guardWrite('编辑主机', MODULE),
                run: row => { openEditor(row); }
            },
            {
                key: 'copy',
                label: '复制新增',
                run: row => openEditor(row, true)
            },
            {
                key: 'delete',
                label: '删除',
                danger: true,
                confirm: row => `删除主机「${row.name}」（${row.ip}）？`,
                guard: () => guardWrite('删除主机', MODULE),
                run: async row => {
                    const res = await api.hosts.remove(row.id);
                    if (res && res.ok) { toast('主机已删除', 'success'); await list.load(); }
                    else toast((res && res.message) || '删除失败', 'danger');
                }
            }
        ]
    });
    scope.defer(() => grid.destroy());

    const paintOverview = () => {
        const rows = list.data || [];
        overview.update({
            total: rows.length,
            online: rows.filter(h => h.status === 'online').length,
            offline: rows.filter(h => h.status === 'offline').length,
            unknown: rows.filter(h => h.status !== 'online' && h.status !== 'offline').length
        });
    };

    const paint = () => {
        const rows = visibleRows();
        grid.update({
            rows,
            loading: list.loading,
            error: list.error,
            empty: keyword ? `未找到匹配「${keyword}」的主机` : '暂无主机，点击右上角「添加主机」'
        });
        paintOverview();
    };

    scope.defer(list.subscribe(paint));

    /* ---------- L4 抽屉：新增 / 编辑 ---------- */

    let editingId = null;

    const editor = drawer({
        title: '添加主机',
        width: 560,
        onClose: () => { editingId = null; editor.clear(); }
    });

    const fields = [
        {
            name: 'template', label: '连接模板', type: 'select', span: 2,
            options: [
                { value: 'plain', label: '普通 SSH' },
                { value: 'h3c', label: 'H3C 堡垒机（堡垒机账号/目标主机/目标账号）' }
            ],
            hint: 'H3C 堡垒机登录名格式：堡垒机账号/目标主机IP/目标账号，例如 wuxy1613/10.45.34.48/tomcat'
        },
        { name: 'name', label: '主机名', placeholder: 'app-server-03',
          // 堡垒机模板下名字可留空（保存时自动生成 H3C-目标IP-目标账号）
          validate: (v, d) => (d.template === 'h3c' || v ? true : '主机名为必填') },
        { name: 'port', label: 'SSH 端口', type: 'number', default: 22, min: 1, max: 65535 },
        {
            name: 'ip', label: 'IP 地址', mono: true, placeholder: '10.0.12.13',
            validate: (v, d) => (d.template === 'h3c' || v ? true : 'IP 地址为必填')
        },
        {
            name: 'user', label: '登录用户', placeholder: 'root',
            validate: (v, d) => (d.template === 'h3c' || v ? true : '登录用户为必填')
        },
        // —— H3C 堡垒机专属（模板切到 h3c 时才显示）——
        {
            name: 'bastionIp', label: '堡垒机地址', mono: true, placeholder: '10.45.60.16',
            validate: (v, d) => (d.template !== 'h3c' || v ? true : '堡垒机地址为必填')
        },
        {
            name: 'bastionUser', label: '堡垒机账号', placeholder: 'wuxy1613',
            validate: (v, d) => (d.template !== 'h3c' || v ? true : '堡垒机账号为必填')
        },
        {
            name: 'targetIp', label: '目标主机 IP', mono: true, placeholder: '10.45.34.48',
            validate: (v, d) => (d.template !== 'h3c' || v ? true : '目标主机 IP 为必填')
        },
        {
            name: 'targetUser', label: '目标账号', placeholder: 'tomcat',
            validate: (v, d) => (d.template !== 'h3c' || v ? true : '目标账号为必填')
        },
        // —— 认证 ——
        {
            name: 'authType', label: '认证方式', type: 'select',
            options: [
                { value: 'key', label: '密钥认证（推荐）' },
                { value: 'password', label: '密码认证' }
            ]
        },
        { name: 'tags', label: '标签（逗号分隔）', placeholder: '生产,应用' },
        {
            name: 'keyPath', label: '私钥文件绝对路径', mono: true, span: 2,
            placeholder: 'C:\\Users\\you\\.ssh\\id_rsa',
            hint: '留空则使用 ~/.ssh 下默认私钥；也可直接粘贴私钥内容（由 ssh2 解析）'
        },
        {
            name: 'password', label: '登录密码', type: 'password', span: 2,
            placeholder: '新增时请填写密码，编辑时留空不修改',
            hint: '密码认证必填；使用 AES-256-GCM 加密后存储于本地库，界面不会回显明文（编辑时留空表示不修改）',
            validate: (v, d) => (editingId || d.authType !== 'password' || v ? true : '密码认证需填写登录密码')
        }
    ];

    const f = form(editor.body, { fields, columns: 2, onChange: (values, name) => {
        if (name === 'template') syncTemplate(values.template);
        else if (name === 'authType') syncAuth(values.authType);
        if (['bastionUser', 'targetIp', 'targetUser', 'template'].includes(name)) syncPreview();
    } });

    const preview = notice(editor.body, { tone: 'info', text: '' });
    preview.el.hidden = true;

    const syncTemplate = tpl => {
        const isH3c = tpl === 'h3c';
        ['bastionIp', 'bastionUser', 'targetIp', 'targetUser'].forEach(n => f.show(n, isH3c));
        f.show('ip', !isH3c);
        f.show('user', !isH3c);
        preview.el.hidden = !isH3c;
    };

    const syncAuth = auth => {
        const isPwd = auth === 'password';
        f.show('password', isPwd);
        f.show('keyPath', !isPwd);
    };

    const syncPreview = () => {
        const v = f.values();
        const joined = [v.bastionUser, v.targetIp, v.targetUser].map(s => String(s || '').trim()).filter(Boolean).join('/');
        preview.setText(`登录名将自动拼接为：${joined || '堡垒机账号/目标主机IP/目标账号'}；连接时自动启用 ssh-rsa / ssh-dss 旧算法兼容`);
    };

    const openEditor = async (host, copy = false) => {
        if (!guardWrite(host && !copy ? '编辑主机' : '添加主机', MODULE)) return;
        // 正在编辑且有未保存修改时点另一行：先确认，避免静默丢改动
        if (editor.isOpen && editor.dirty) {
            const ok = await askConfirm({
                message: '当前修改尚未保存，切换主机将丢弃这些修改。',
                danger: true,
                confirmText: '放弃修改'
            });
            if (!ok) return;
        }

        editingId = host && !copy ? host.id : null;
        editor.clear();
        editor.body.appendChild(f.el);
        editor.body.appendChild(preview.el);

        const isH3c = isH3cHost(host);
        const parts = isH3c ? parseH3cUser(host.user) : null;
        f.setValues({
            template: isH3c ? 'h3c' : 'plain',
            name: copy ? host.name + '（副本）' : host ? host.name : '',
            port: host ? host.port : 22,
            ip: host ? host.ip : '',
            user: host ? host.user : '',
            bastionIp: isH3c ? host.ip : '',
            bastionUser: parts ? parts.bastionUser : '',
            targetIp: parts ? parts.targetIp : '',
            targetUser: parts ? parts.targetUser : '',
            authType: host ? host.authType : (isH3c ? 'password' : 'key'),
            tags: host ? (host.tags || []).join(',') : '',
            keyPath: host ? (host.keyPath || '') : '',
            password: ''
        }, { reset: true });

        syncTemplate(f.get('template'));
        syncAuth(f.get('authType'));
        syncPreview();
        editor.setTitle(copy ? '复制新增 · ' + host.name : host ? `编辑主机 · ${host.name}` : '添加主机', host ? `${host.ip}:${host.port || 22}` : '');
        editor.setDirty(false);
        editor.setFooter([
            { label: '取消', onClick: () => editor.requestClose() },
            { label: '保存', primary: true, busyText: '保存中…', onClick: save }
        ]);
        editor.open();
    };

    const save = async () => {
        const { ok, errors, data } = f.validate();
        if (!ok) { toast(errors[0].message, 'warn'); return; }

        const isH3c = data.template === 'h3c';
        const payload = {
            id: editingId || undefined,
            name: data.name,
            template: isH3c ? 'h3c' : 'plain',
            legacyAlgos: isH3c,
            ip: isH3c ? data.bastionIp : data.ip,
            port: data.port || 22,
            user: isH3c ? `${data.bastionUser}/${data.targetIp}/${data.targetUser}` : data.user,
            authType: data.authType,
            keyPath: data.keyPath,
            tags: String(data.tags || '').split(/[,，]/).map(s => s.trim()).filter(Boolean),
            password: data.password
        };
        // 堡垒机主机没填名字时给一个可读默认值（与旧版一致）
        if (!payload.name && isH3c) payload.name = `H3C-${data.targetIp}-${data.targetUser}`;

        const res = await api.hosts.save(payload);
        if (res && res.id) {
            toast(editingId ? '主机已更新' : '主机已添加', 'success');
            editor.setDirty(false);
            editor.requestClose();
            await list.load();
        } else {
            toast((res && res.message) || '保存失败', 'danger');
        }
    };

    scope.defer(() => editor.destroy());

    /* ---------- 并发探测：6 路，逐行回填 ---------- */

    let probing = false;
    const probeAll = async () => {
        if (probing) { toast('正在探测中，请稍候', 'info'); return; }
        const rows = list.data || [];
        if (!rows.length) { toast('没有可探测的主机', 'info'); return; }
        if (!guardWrite('刷新主机状态', MODULE)) return;

        probing = true;
        const queue = [...rows];
        const worker = async () => {
            while (queue.length && !scope.isDisposed()) {
                const host = queue.shift();
                grid.patchRow(host.id, { status: 'probing' });
                let res = null;
                try { res = await api.hosts.test(host.id); } catch (err) { /* 单台失败不阻塞其余 */ }
                grid.patchRow(host.id, {
                    status: res && res.host ? res.host.status : 'failed',
                    lastConnectedAt: (res && res.host && res.host.lastConnectedAt) || host.lastConnectedAt
                });
            }
        };
        try {
            await Promise.all(Array.from({ length: Math.min(6, rows.length) }, worker));
            if (!scope.isDisposed()) {
                await list.load();
                toast('主机状态探测完成', 'success');
            }
        } finally {
            probing = false;
        }
    };

    await list.load();
    applyReadonly(page);
    return () => scope.dispose();
}

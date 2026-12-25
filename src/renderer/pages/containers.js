/**
 * 服务器运维 · 容器运维（Docker + Kubernetes 双引擎）
 *
 * 引擎切换：Docker | Kubernetes | 命令速查
 * Docker —— 端点支持本机 socket / 远程 TCP / SSH 桥接（复用主机凭据）；
 *            容器操作 / 日志 / 容器命令 / compose 项目 / 镜像（详情与分层历史）/ 引擎状态。
 * K8s    —— 本机 kubectl 或 SSH 跳板机 kubectl（-o json 结构化输出）；
 *            概览、资源快查、Pod 日志、管理员终端（黑白名单 + 审计）。
 * 命令速查 —— Docker / compose / kubectl 常用命令，一键复制，kubectl 组可送入终端。
 *
 * 通道：docker:* / kube:*（见 handlers/dockerHandler.js、handlers/kubeHandler.js）
 *
 * UI 内核迁移：render 只放骨架；mount 内用 createScope 收拢全部状态与事件，
 * 三个手写 modal 换成抽屉，window.confirm 换成内核确认框，状态用形状+文字+颜色三重编码。
 */
import { api, demoMode } from '../api.js';
import { esc, toast, demoBanner, emptyRow, loadingRow, applyReadonly, guardAdmin, guardWrite, canAdmin } from '../ui.js';
import { createScope, resource, segmented, drawer, confirm as ask, status, stats, tag } from '../kit/index.js';

const SHOW_ALL_KEY = 'sgops.docker.showAll';
const fmtSize = b => b > 1073741824 ? (b / 1073741824).toFixed(2) + ' GB'
    : b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1024).toFixed(0) + ' KB';

/* 运行状态：形状 + 文字 + 颜色，不假设颜色可分辨 */
function stateBadge(s) {
    const v = String(s === undefined || s === null ? '' : s);
    const tone = ['running', 'Ready', 'Running'].includes(v) ? 'ok'
        : ['exited', 'dead', 'NotReady', 'Failed'].includes(v) ? 'danger'
            : ['paused', 'Pending', 'created', 'ContainerCreating', 'Terminating'].includes(v) ? 'warn'
                : 'neutral';
    return status(tone, v || '-');
}

/* ---------------- 命令速查数据（纯静态，不属于页面状态） ---------------- */

const CHEATS = [
    {
        group: 'Docker 日常', engine: 'docker', items: [
            { cmd: 'docker ps -a --format "table {{.Names}}\t{{.Image}}\t{{.Status}}"', desc: '列出全部容器' },
            { cmd: 'docker logs --tail 200 -f <容器名>', desc: '跟踪容器日志' },
            { cmd: 'docker exec -it <容器名> /bin/sh', desc: '进入容器终端' },
            { cmd: 'docker stats --no-stream', desc: '容器资源占用快照' },
            { cmd: 'docker inspect <容器名> | less', desc: '查看容器完整配置' },
            { cmd: 'docker system prune -f', desc: '清理悬空镜像/停止容器（慎用）' }
        ]
    },
    {
        group: 'Docker Compose', engine: 'docker', items: [
            { cmd: 'docker compose up -d', desc: '后台启动项目' },
            { cmd: 'docker compose ps', desc: '查看项目容器' },
            { cmd: 'docker compose logs -f --tail 100 <服务名>', desc: '跟踪某服务日志' },
            { cmd: 'docker compose restart <服务名>', desc: '重启单个服务' },
            { cmd: 'docker compose down', desc: '停止并移除项目（保留卷）' },
            { cmd: 'docker compose pull && docker compose up -d', desc: '拉新镜像并滚动更新' }
        ]
    },
    {
        group: '容器排障', engine: 'docker', items: [
            { cmd: 'docker inspect -f "{{json .State}}" <容器名>', desc: '看退出码/OOM 状态' },
            { cmd: 'docker events --since 30m --until now', desc: '最近事件流' },
            { cmd: 'docker network inspect bridge', desc: '网络与容器 IP' },
            { cmd: 'docker volume ls && docker volume inspect <卷>', desc: '数据卷排查' },
            { cmd: 'docker cp <容器名>:/path/file ./', desc: '从容器拷出文件' }
        ]
    },
    {
        group: 'K8s 集群状态', engine: 'kube', items: [
            { cmd: 'kubectl get nodes -o wide', desc: '节点总览' },
            { cmd: 'kubectl top nodes', desc: '节点资源用量（需 metrics-server）' },
            { cmd: 'kubectl get pods -A -o wide', desc: '全命名空间 Pod' },
            { cmd: 'kubectl get events -A --field-selector type=Warning | tail -20', desc: '最近告警事件' },
            { cmd: 'kubectl describe node <节点名> | tail -30', desc: '节点 Conditions/资源压力' },
            { cmd: 'kubectl get deployments -A', desc: '各命名空间工作负载' }
        ]
    },
    {
        group: 'K8s 排障', engine: 'kube', items: [
            { cmd: 'kubectl logs -n <ns> <pod> --tail=200', desc: 'Pod 日志' },
            { cmd: 'kubectl logs -n <ns> <pod> --previous', desc: '上次崩溃前日志' },
            { cmd: 'kubectl describe pod -n <ns> <pod>', desc: '事件与探针状态' },
            { cmd: 'kubectl exec -it -n <ns> <pod> -- /bin/sh', desc: '进入 Pod' },
            { cmd: 'kubectl rollout restart deployment/<名> -n <ns>', desc: '滚动重启部署' },
            { cmd: 'kubectl rollout undo deployment/<名> -n <ns>', desc: '回滚上一次发布' },
            { cmd: 'kubectl debug -it <pod> --image=busybox --target=<容器>', desc: '临时调试容器（1.23+）' }
        ]
    }
];

const ENGINE_TABS = [
    { value: 'docker', label: 'Docker' },
    { value: 'kube', label: 'Kubernetes' },
    { value: 'cheats', label: '命令速查' }
];
const DOCKER_TABS = [
    { value: 'containers', label: '容器' },
    { value: 'stacks', label: '编排项目' },
    { value: 'images', label: '镜像' },
    { value: 'compose', label: 'Compose 文件' }
];

/* ==================================================================
 * 视图骨架
 * ================================================================== */

export function render() {
    return `${demoBanner(demoMode)}
    <div class="page">
        <header class="page-head">
            <div class="page-head-titles">
                <h2>容器运维</h2>
                <p>管理 Docker 容器、compose 编排与镜像，以及 Kubernetes 集群资源与 Pod 诊断。</p>
            </div>
            <div class="page-head-actions" id="eng-slot"></div>
        </header>

        <section class="eng-pane" data-eng="docker" id="pane-docker">
            <div class="kt-card">
                <header class="kt-card-head">
                    <div>
                        <h3 class="kt-card-title">Docker 引擎</h3>
                        <p class="kt-card-desc" id="dc-caption">端点：本机 socket / TCP / SSH 桥接</p>
                    </div>
                    <div class="kt-card-actions">
                        <select class="select" id="dh-select" style="min-width:190px"></select>
                        <button type="button" class="btn btn-ghost btn-sm" id="dh-manage" data-write>端点管理</button>
                        <button type="button" class="btn btn-ghost btn-sm" id="dh-test">测试</button>
                    </div>
                </header>
                <div class="kt-card-body">
                    <div id="dc-info" class="muted" role="status">点「测试」查看引擎状态（版本 / 容器与镜像计数 / 存储驱动）。</div>
                    <div id="dc-tabs-slot"></div>

                    <div class="dc-pane" data-dtab="containers" id="dp-containers">
                        <div class="kt-toolbar">
                            <div class="kt-toolbar-left">
                                <label class="switch" title="含已停止容器"><input type="checkbox" id="dc-all" checked><span class="track"></span></label>
                                <span class="muted" id="dc-all-label">显示全部</span>
                            </div>
                            <div class="kt-toolbar-right">
                                <span class="muted" id="dc-count" role="status"></span>
                                <button type="button" class="btn btn-ghost btn-sm" id="dc-refresh">刷新（10s 自动）</button>
                            </div>
                        </div>
                        <div class="table-wrap"><table class="table">
                            <thead><tr><th>名称</th><th>镜像</th><th>状态</th><th>端口</th><th>项目</th><th>操作</th></tr></thead>
                            <tbody id="dc-tbody">${loadingRow(6)}</tbody>
                        </table></div>
                    </div>

                    <div class="dc-pane" data-dtab="stacks" id="dp-stacks" hidden><div id="ds-body"></div></div>

                    <div class="dc-pane" data-dtab="images" id="dp-images" hidden>
                        <div class="kt-toolbar"><div class="kt-toolbar-left"></div>
                            <div class="kt-toolbar-right"><button type="button" class="btn btn-ghost btn-sm" id="di-refresh">刷新</button></div></div>
                        <div class="table-wrap"><table class="table">
                            <thead><tr><th>Tag</th><th>镜像 ID</th><th>大小</th><th>创建时间</th><th>操作</th></tr></thead>
                            <tbody id="di-tbody">${loadingRow(5)}</tbody>
                        </table></div>
                    </div>

                    <div class="dc-pane" data-dtab="compose" id="dp-compose" hidden>
                        <div class="kt-notice kt-notice-info"><span>compose 编排固定作用于<strong>本机 docker CLI</strong>；远程主机的项目操作请用「编排项目」（API 级）或 K8s 页。</span></div>
                        <div class="grid-2" style="align-items:start">
                            <div>
                                <h4 class="kt-card-title">编排文件（脚本库 Compose 类型）</h4>
                                <div class="list" id="dcp-list"></div>
                            </div>
                            <div>
                                <div class="form-item"><textarea class="textarea mono" id="dcp-yaml" rows="13" spellcheck="false" placeholder="services:&#10;  nginx:&#10;    image: nginx:alpine"></textarea></div>
                                <div class="kt-toolbar"><div class="kt-toolbar-left">
                                    <button type="button" class="btn btn-primary btn-sm" data-write id="dcp-up">up -d</button>
                                    <button type="button" class="btn btn-ghost btn-sm" data-write id="dcp-down">down</button>
                                    <button type="button" class="btn btn-ghost btn-sm" data-write id="dcp-ps">ps</button>
                                </div><div class="kt-toolbar-right"><span class="muted" id="dcp-msg" role="status"></span></div></div>
                                <pre class="code-output" id="dcp-out" hidden></pre>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </section>

        <section class="eng-pane" data-eng="kube" id="pane-kube" hidden>
            <div class="kt-card">
                <header class="kt-card-head">
                    <div>
                        <h3 class="kt-card-title">Kubernetes 集群</h3>
                        <p class="kt-card-desc">本机 kubectl 或 SSH 跳板机执行（-o json 结构化回传，不暴露 API Server）</p>
                    </div>
                    <div class="kt-card-actions">
                        <select class="select" id="kc-select" style="min-width:200px"></select>
                        <button type="button" class="btn btn-ghost btn-sm" id="kc-manage" data-write>集群管理</button>
                        <button type="button" class="btn btn-ghost btn-sm" id="kc-test">测试</button>
                        <button type="button" class="btn btn-primary btn-sm" id="kc-refresh">刷新概览</button>
                    </div>
                </header>
                <div class="kt-card-body"><div id="kube-body"><div class="empty">选择集群后点「刷新概览」</div></div></div>
            </div>
            <div class="kt-card">
                <header class="kt-card-head">
                    <div><h3 class="kt-card-title">资源快查</h3><p class="kt-card-desc">常用只读视图；Pod 行可看日志</p></div>
                    <div class="kt-card-actions">
                        <select class="select" id="kq-res" style="width:140px"></select>
                        <input class="input mono" id="kq-ns" placeholder="namespace（空=全部）" style="width:150px">
                        <button type="button" class="btn btn-ghost btn-sm" id="kq-go">查询</button>
                    </div>
                </header>
                <div class="kt-card-body"><div class="empty" id="kq-body">选择资源类型后查询</div></div>
            </div>
            <div class="kt-card" id="kc-term-card" hidden>
                <header class="kt-card-head">
                    <div><h3 class="kt-card-title">kubectl 终端（管理员）</h3>
                        <p class="kt-card-desc">对当前集群执行任意 kubectl 子命令（黑白名单校验 + 审计留痕）</p></div>
                </header>
                <div class="kt-card-body">
                    <div class="kt-toolbar"><div class="kt-toolbar-left">
                        <input class="input mono" id="kt-cmd" placeholder="如：get pods -n kube-system -o wide（无需 kubectl 前缀）" style="flex:1">
                    </div><div class="kt-toolbar-right">
                        <button type="button" class="btn btn-primary btn-sm" data-write id="kt-run">执行</button>
                    </div></div>
                    <pre class="code-output" id="kt-out" hidden></pre>
                </div>
            </div>
        </section>

        <section class="eng-pane" data-eng="cheats" id="pane-cheats" hidden>
            <div class="kt-card">
                <header class="kt-card-head">
                    <div><h3 class="kt-card-title">常用命令速查</h3>
                        <p class="kt-card-desc">Docker / Compose / K8s 高频命令；kubectl 组可一键送入终端执行</p></div>
                </header>
                <div class="kt-card-body"><div class="grid-2">
                    ${CHEATS.map(g => `
                    <div class="kt-card">
                        <h4 class="kt-card-title">${esc(g.group)}</h4>
                        <div class="kt-card-body">
                            ${g.items.map(it => `
                            <div class="cheat-item">
                                <code class="cheat-cmd mono">${esc(it.cmd)}</code>
                                <div class="cheat-ops">
                                    <span class="muted cheat-desc">${esc(it.desc)}</span>
                                    <button type="button" class="btn-link" data-copy="${esc(it.cmd)}">复制</button>
                                    ${g.engine === 'kube' ? `<button type="button" class="btn-link" data-tokube="${esc(it.cmd)}">送终端</button>` : ''}
                                </div>
                            </div>`).join('')}
                        </div>
                    </div>`).join('')}
                </div></div>
            </div>
        </section>
    </div>`;
}

/* ==================================================================
 * 挂载：全部状态与事件收在 scope 内
 * ================================================================== */

export async function mount(root) {
    const scope = createScope();
    const q = sel => root.querySelector(sel);
    const alive = () => !scope.isDisposed();
    const failure = err => ({ ok: false, message: err && err.message });

    const st = {
        engine: 'docker', dockerTab: 'containers',
        hosts: [], hostOptions: [], activeHostId: null, dockerInfo: null,
        containers: [], stacks: [], images: [], showAll: true, composeScripts: [],
        clusters: [], kubeHosts: [], activeClusterId: null,
        kubeResources: [], kubeQueryResource: 'pods', kubeRows: [],
        overview: null
    };
    let editingHost = null;
    let editingCluster = null;
    let activeDrawer = null;      // 当前打开的抽屉，切页时销毁
    let outputSeq = 0;            // 输出抽屉异步填充的隔离令牌

    const activeHost = () => st.hosts.find(h => h.id === st.activeHostId) || null;

    /* ---- 三态资源：容器 / 镜像 / 集群概览 / 资源快查 ---- */
    const containersRes = resource(() => st.activeHostId
        ? api.docker.containers(st.activeHostId, st.showAll)
        : Promise.resolve({ ok: true, containers: [], stacks: [] }));
    const imagesRes = resource(() => st.activeHostId
        ? api.docker.images(st.activeHostId)
        : Promise.resolve({ ok: true, images: [] }));
    const overviewRes = resource(() => api.kube.overview(st.activeClusterId));
    const queryRes = resource(() => api.kube.get(
        st.activeClusterId,
        st.kubeQueryResource,
        q('#kq-ns').value.trim() ? { namespace: q('#kq-ns').value.trim() } : { allNamespaces: true }
    ));
    [containersRes, imagesRes, overviewRes, queryRes].forEach(r => scope.defer(() => r.dispose()));

    /* ---- 引擎 / Docker 子标签切换 ---- */
    const engSeg = segmented(q('#eng-slot'), {
        options: ENGINE_TABS, value: st.engine,
        onChange: value => {
            st.engine = value;
            root.querySelectorAll('.eng-pane').forEach(p => { p.hidden = p.dataset.eng !== value; });
        }
    });
    const tabSeg = segmented(q('#dc-tabs-slot'), {
        options: DOCKER_TABS, value: st.dockerTab, size: 'sm',
        onChange: value => {
            st.dockerTab = value;
            root.querySelectorAll('.dc-pane').forEach(p => { p.hidden = p.dataset.dtab !== value; });
            if (value === 'images' && !imagesRes.data) imagesRes.load();
        }
    });
    scope.defer(() => { q('#eng-slot').innerHTML = ''; q('#dc-tabs-slot').innerHTML = ''; });
    const sendToTerminal = cmd => {
        q('#kt-cmd').value = String(cmd).replace(/^kubectl\s+/, '');
        st.engine = 'kube';
        engSeg.set('kube');
        root.querySelectorAll('.eng-pane').forEach(p => { p.hidden = p.dataset.eng !== 'kube'; });
        q('#kt-cmd').focus();
        toast('命令已送入 kubectl 终端（可修改后执行）', 'info');
    };

    /* ---- 绘制：Docker ---- */
    function paintHostSelect() {
        q('#dh-select').innerHTML = st.hosts.length
            ? st.hosts.map(h => `<option value="${esc(h.id)}" ${h.id === st.activeHostId ? 'selected' : ''}>${esc(h.name)}${h.kind === 'tcp' ? ` (${esc(h.host)})` : h.kind === 'ssh' ? ' (SSH)' : ''}</option>`).join('')
            : '<option value="">暂无端点，点击「端点管理」新增</option>';
        const h = activeHost();
        q('#dc-caption').textContent = h
            ? `端点：${h.name} · ${h.kind === 'tcp' ? 'TCP ' + h.host + ':' + h.port : h.kind === 'ssh' ? 'SSH 桥接（复用主机凭据，无需开放 2375）' : '本机 socket'}`
            : '尚未配置端点';
    }

    function paintContainers() {
        const r = containersRes;
        const rows = (r.data && r.data.ok !== false) ? (r.data.containers || []) : [];
        st.containers = rows;
        st.stacks = (r.data && r.data.stacks) || [];
        const failed = r.error || (r.data && r.data.ok === false && r.data.message);
        const tbody = q('#dc-tbody');
        tbody.innerHTML = r.loading ? loadingRow(6)
            : failed ? emptyRow(6, `容器加载失败：${failed}`)
                : rows.length ? rows.map(c => `
                    <tr data-id="${esc(c.fullId || c.id)}" data-name="${esc(c.name)}">
                        <td><strong class="mono">${esc(c.name)}</strong><br><span class="muted mono cheat-desc">${esc(c.id)}</span></td>
                        <td class="mono">${esc(c.image)}</td>
                        <td>${stateBadge(c.state)}<br><span class="muted cheat-desc">${esc(c.status || '')}</span></td>
                        <td class="mono cheat-desc">${(c.ports || []).map(esc).join('<br>') || '<span class="muted">-</span>'}</td>
                        <td>${c.project ? tag(c.project, 'info') : '<span class="muted">-</span>'}</td>
                        <td class="dc-actions">
                            ${c.state === 'running'
                                ? `<button type="button" class="btn-link" data-dact="stop" data-write>停止</button>
                                   <button type="button" class="btn-link" data-dact="restart" data-write>重启</button>
                                   <button type="button" class="btn-link" data-dact="exec" data-write>命令</button>`
                                : `<button type="button" class="btn-link" data-dact="start" data-write>启动</button>`}
                            <button type="button" class="btn-link" data-dact="logs">日志</button>
                            <button type="button" class="btn-link danger" data-dact="remove" data-write>删除</button>
                        </td>
                    </tr>`).join('')
                    : emptyRow(6, st.activeHostId ? '暂无容器（或端点不可达）' : '尚未配置端点');
        q('#dc-count').textContent = r.loading ? '' : `运行中 ${rows.filter(c => c.state === 'running').length} / ${rows.length}`;
        applyReadonly(tbody);
        paintStacks();
    }

    function paintStacks() {
        q('#ds-body').innerHTML = st.stacks.length ? st.stacks.map(s => `
            <div class="kt-card" style="margin-bottom:10px">
                <header class="kt-card-head">
                    <div><h4 class="kt-card-title mono">${esc(s.project)}</h4>
                        <p class="kt-card-desc">${s.total} 个容器 · 运行中 ${s.running}</p></div>
                    <div class="kt-card-actions">
                        <button type="button" class="btn btn-ghost btn-sm" data-stack="start" data-project="${esc(s.project)}" data-write>启动项目</button>
                        <button type="button" class="btn btn-ghost btn-sm" data-stack="stop" data-project="${esc(s.project)}" data-write>停止项目</button>
                        <button type="button" class="btn btn-ghost btn-sm" data-stack="restart" data-project="${esc(s.project)}" data-write>重启项目</button>
                    </div>
                </header>
                <div class="kt-card-body"><div class="table-wrap"><table class="table">
                    <thead><tr><th>服务</th><th>容器</th><th>镜像</th><th>状态</th></tr></thead>
                    <tbody>${s.containers.map(c => `<tr><td class="mono">${esc(c.service || '-')}</td><td class="mono">${esc(c.name)}</td><td class="mono">${esc(c.image)}</td><td>${stateBadge(c.state)}</td></tr>`).join('')}</tbody>
                </table></div></div>
            </div>`).join('') : '<div class="empty">当前端点上没有带 compose 标签的项目</div>';
        applyReadonly(q('#ds-body'));
    }

    function paintImages() {
        const r = imagesRes;
        const rows = (r.data && r.data.ok !== false) ? (r.data.images || []) : [];
        st.images = rows;
        const failed = r.error || (r.data && r.data.ok === false && r.data.message);
        q('#di-tbody').innerHTML = r.loading ? loadingRow(5)
            : failed ? emptyRow(5, `镜像加载失败：${failed}`)
                : rows.length ? rows.map(im => {
                    const ref = (im.tags || [])[0] || im.id;
                    return `<tr data-id="${esc(im.id)}">
                        <td class="mono">${(im.tags || []).map(esc).join('<br>') || '<span class="muted">&lt;none&gt;</span>'}</td>
                        <td class="muted mono">${esc(im.id)}</td>
                        <td>${fmtSize(im.size || 0)}</td>
                        <td class="muted">${im.created ? new Date(im.created).toLocaleString() : '-'}</td>
                        <td><button type="button" class="btn-link" data-iact="detail" data-ref="${esc(ref)}">详情</button>
                            <button type="button" class="btn-link danger" data-iact="del" data-write>删除</button></td>
                    </tr>`;
                }).join('') : emptyRow(5, st.activeHostId ? '暂无镜像' : '尚未配置端点');
        applyReadonly(q('#di-tbody'));
    }

    function paintComposeScripts() {
        q('#dcp-list').innerHTML = st.composeScripts.length ? st.composeScripts.map(s => `
            <div class="list-item" data-id="${esc(s.id)}">
                <div style="min-width:0"><div class="list-item-title">${esc(s.name)}</div><div class="list-item-sub">${esc(s.desc || '')}</div></div>
                <div class="list-item-actions"><button type="button" class="btn-link" data-act="load">载入</button></div>
            </div>`).join('') : '<div class="empty">脚本库中还没有 Compose 文件（脚本管理 → 新建 → Compose）</div>';
    }

    function paintDockerInfo() {
        const box = q('#dc-info');
        const i = st.dockerInfo;
        if (!i) return;
        if (!i.ok) { box.innerHTML = `${status('danger', '不可达')} <span class="muted cheat-desc">${esc(i.message)}</span>`; return; }
        box.innerHTML = [
            status('ok', '已连接'),
            `<span class="dc-kv">Docker <b>${esc(i.serverVersion || '?')}</b></span>`,
            `<span class="dc-kv">OS <b>${esc(i.os || '?')}/${esc(i.arch || '?')}</b></span>`,
            `<span class="dc-kv">内核 <b>${esc(i.kernel || '-')}</b></span>`,
            `<span class="dc-kv">容器 <b>${esc(i.containersRunning || 0)}/${esc(i.containers || 0)} 运行</b></span>`,
            `<span class="dc-kv">镜像 <b>${esc(i.images || 0)}</b></span>`,
            `<span class="dc-kv">存储 <b>${esc(i.driver || '-')}</b></span>`,
            `<span class="dc-kv">CPU <b>${esc(i.cpu || '-')} 核</b> · 内存 <b>${esc(i.memTotalMB || '-')} MB</b></span>`,
            i.composeVersion ? `<span class="dc-kv">compose <b>${esc(i.composeVersion)}</b></span>` : status('warn', '本机无 compose CLI'),
            i.swarm ? tag('Swarm: ' + i.swarm, 'info') : ''
        ].join(' ');
    }

    /* ---- 绘制：K8s ---- */
    function paintClusterSelect() {
        q('#kc-select').innerHTML = st.clusters.length
            ? st.clusters.map(c => `<option value="${esc(c.id)}" ${c.id === st.activeClusterId ? 'selected' : ''}>${esc(c.name)}${c.mode === 'ssh' ? ' (SSH)' : ' (本机)'}</option>`).join('')
            : '<option value="">暂无集群，点击「集群管理」新增</option>';
        q('#kc-term-card').hidden = !canAdmin();
    }

    function renderKubeBody(html) { q('#kube-body').innerHTML = html; }

    function kubeOverviewHtml(o) {
        const box = document.createElement('div');
        box.innerHTML = `<div class="kt-stats">
            <div class="kt-stat"><div class="kt-stat-label">节点 Ready</div><div class="kt-stat-value">${esc(o.nodeReady)}/${esc(o.nodeTotal)}</div></div>
            <div class="kt-stat"><div class="kt-stat-label">Pod 运行中</div><div class="kt-stat-value">${esc(o.podsRunning)}</div></div>
            <div class="kt-stat"><div class="kt-stat-label">Pod 异常</div><div class="kt-stat-value">${esc(o.podsFailed + o.podsPending)}</div></div>
            <div class="kt-stat"><div class="kt-stat-label">命名空间</div><div class="kt-stat-value">${esc(o.namespaces.length)}</div></div>
        </div>
        <div class="grid-2" style="align-items:start;margin-top:12px">
            <div>
                <h4 class="kt-card-title">节点</h4>
                <div class="table-wrap"><table class="table"><thead><tr><th>节点</th><th>状态</th><th>版本</th><th>运行</th></tr></thead>
                    <tbody>${o.nodes.length ? o.nodes.map(n => `<tr><td class="mono">${esc(n.name)}</td><td>${stateBadge(n.ready === 'True' ? 'Ready' : (n.ready || 'NotReady'))}</td><td class="muted">${esc(n.age || '')}</td><td>${esc(n.status || '')}</td></tr>`).join('') : emptyRow(4, '无节点')}</tbody>
                </table></div>
                <h4 class="kt-card-title">工作负载（deployments）</h4>
                <div class="table-wrap"><table class="table"><thead><tr><th>命名空间</th><th>名称</th><th>就绪</th><th>运行</th></tr></thead>
                    <tbody>${o.deployments.length ? o.deployments.map(d => `<tr><td class="muted">${esc(d.ns)}</td><td class="mono">${esc(d.name)}</td><td>${esc(d.ready || '')}</td><td class="muted">${esc(d.age || '')}</td></tr>`).join('') : emptyRow(4, '无 Deployment')}</tbody>
                </table></div>
            </div>
            <div>
                <h4 class="kt-card-title">Warning 事件（最近）</h4>
                ${o.warnings.length ? `<div class="table-wrap"><table class="table"><tbody>
                    ${o.warnings.map(w => `<tr><td class="muted cheat-desc">${esc(w.age)}</td>
                        <td>${tag(w.reason, 'warn')}<br><span class="muted mono cheat-desc">${esc(w.ns)}/${esc(w.object)}</span></td>
                        <td class="mono cheat-desc">${esc(w.message)}</td></tr>`).join('')}
                </tbody></table></div>` : '<div class="empty">近期无 Warning 事件</div>'}
                <h4 class="kt-card-title">命名空间</h4>
                <div class="etl-col-chips">${o.namespaces.map(n => `<span class="etl-col-chip">${esc(n)}</span>`).join('') || '<span class="muted">-</span>'}</div>
            </div>
        </div>`;
        return box.innerHTML;
    }

    function paintOverview() {
        const r = overviewRes;
        if (!st.activeClusterId) { renderKubeBody('<div class="empty">请先配置 K8s 集群</div>'); return; }
        if (r.loading) { renderKubeBody('<div class="empty">概览加载中（kubectl 并行 5 类查询，SSH 模式约数秒）…</div>'); return; }
        const failed = r.error || (r.data && r.data.ok === false && r.data.message);
        if (failed || !r.data) {
            st.overview = null;
            renderKubeBody(`<div class="kt-notice kt-notice-danger"><span>${esc(failed || '概览加载失败')}</span></div>
                <div class="form-hint">排查提示：local 模式需平台机安装 kubectl 并配置 kubeconfig；远程集群请在「集群管理」选择 SSH 跳板主机（该主机需装有 kubectl 且能访问 API Server），并确认主机 SSH 凭据可用（凭据台账）。</div>`);
            return;
        }
        st.overview = r.data;
        renderKubeBody(kubeOverviewHtml(r.data));
    }

    function paintQuery() {
        const r = queryRes;
        const body = q('#kq-body');
        if (r.loading) { body.innerHTML = '<div class="empty">查询中…</div>'; return; }
        const failed = r.error || (r.data && r.data.ok === false && r.data.message);
        if (failed) { body.innerHTML = `<div class="kt-notice kt-notice-danger"><span>${esc(failed)}</span></div>`; return; }
        const rows = (r.data && r.data.rows) || [];
        st.kubeRows = rows;
        const pods = st.kubeQueryResource === 'pods';
        body.innerHTML = `<div class="table-wrap"><table class="table">
            <thead><tr><th>命名空间</th><th>名称</th><th>就绪/状态</th><th>运行</th>${pods ? '<th>操作</th>' : ''}</tr></thead>
            <tbody>${rows.length ? rows.map(row => `<tr data-pod="${esc(row.name)}" data-ns="${esc(row.ns)}">
                <td class="muted">${esc(row.ns || '-')}</td>
                <td class="mono">${esc(row.name)}</td>
                <td>${stateBadge(row.ready || row.status || '')}</td>
                <td class="muted">${esc(row.age || '')}</td>
                ${pods ? `<td><button type="button" class="btn-link" data-klog="${esc(row.name)}" data-kns="${esc(row.ns)}">日志</button></td>` : ''}
            </tr>`).join('') : emptyRow(pods ? 5 : 4, '无数据')}</tbody>
        </table></div>`;
    }

    scope.defer(containersRes.subscribe(paintContainers));
    scope.defer(imagesRes.subscribe(paintImages));
    scope.defer(overviewRes.subscribe(paintOverview));
    scope.defer(queryRes.subscribe(paintQuery));

    /* ---- 输出抽屉 ---- */
    function openOutput(title, text, cmdTarget) {
        if (activeDrawer) activeDrawer.destroy();
        const d = activeDrawer = drawer({ title, width: 840,
            onClose: () => { if (activeDrawer === d) activeDrawer = null; } });
        d.body.innerHTML = `
            <div class="kt-toolbar" id="dout-exec-row" ${cmdTarget ? '' : 'hidden'}>
                <div class="kt-toolbar-left"><input class="input mono" id="dout-cmd" placeholder="容器内命令，如：df -h" style="flex:1"></div>
                <div class="kt-toolbar-right"><button type="button" class="btn btn-primary btn-sm" id="dout-run">执行</button></div>
            </div>
            <pre class="code-output" id="dout-body"></pre>`;
        const out = d.body.querySelector('#dout-body');
        out.textContent = text || '—';
        const my = ++outputSeq;
        d.setFooter([{ label: '关闭', onClick: d.close }]);
        if (cmdTarget) {
            const runCmd = async () => {
                const cmd = d.body.querySelector('#dout-cmd').value.trim();
                if (!cmd || !guardWrite('容器命令', 'containers')) return;
                out.textContent = '执行中…';
                const res = await api.docker.exec(st.activeHostId, cmdTarget, cmd).catch(failure);
                if (!d.isOpen || my !== outputSeq) return;
                out.textContent = (res && res.ok) ? res.text || '' : ((res && res.message) || '执行失败');
            };
            scope.on(d.body.querySelector('#dout-run'), 'click', runCmd);
            scope.on(d.body.querySelector('#dout-cmd'), 'keydown', e => { if (e.key === 'Enter') runCmd(); });
        }
        d.open();
        return { d, out, my };
    }

    function writeOutput(handle, text) {
        if (!handle.d.isOpen || handle.my !== outputSeq || !alive()) return;
        handle.out.textContent = text;
    }

    /* ---- 端点管理抽屉 ---- */
    function openHostDrawer() {
        if (!guardAdmin('管理 Docker 端点')) return;
        if (activeDrawer) activeDrawer.destroy();
        const d = activeDrawer = drawer({ title: 'Docker 端点', width: 660,
            subtitle: '本机 socket / SSH 桥接 / 远程 TCP',
            onClose: () => { if (activeDrawer === d) activeDrawer = null; editingHost = null; } });
        d.body.innerHTML = `
            <div class="kt-card"><div class="kt-card-body"><div class="table-wrap"><table class="table">
                <thead><tr><th>名称</th><th>类型</th><th>目标</th><th>Token</th><th>操作</th></tr></thead>
                <tbody id="dh-tbody"></tbody>
            </table></div></div></div>
            <h4 class="kt-card-title" id="dh-form-title" style="margin:14px 0 8px">新增端点</h4>
            <div class="form-row">
                <div class="form-item"><label for="dh-name">名称</label><input class="input" id="dh-name"></div>
                <div class="form-item"><label for="dh-kind">类型</label><select class="select" id="dh-kind" style="width:100%">
                    <option value="pipe">本机 socket（管道/Unix）</option>
                    <option value="ssh">SSH 桥接（推荐远程，复用主机凭据）</option>
                    <option value="tcp">远程 TCP（2375/2376）</option>
                </select></div>
            </div>
            <div class="form-row" id="dh-ssh-row" hidden>
                <div class="form-item"><label for="dh-hostid">关联主机</label><select class="select" id="dh-hostid" style="width:100%"></select>
                    <div class="form-hint">远端需已安装 docker CLI；凭据在「主机管理/凭据台账」维护</div></div>
            </div>
            <div class="form-row" id="dh-tcp-row" hidden>
                <div class="form-item"><label for="dh-host">主机</label><input class="input mono" id="dh-host"></div>
                <div class="form-item"><label for="dh-port">端口</label><input class="input mono" id="dh-port" placeholder="2375"></div>
            </div>
            <div class="form-item"><label for="dh-token">Bearer Token（可空，TCP 网关认证用；加密存储并入台账）</label>
                <input class="input" id="dh-token" type="password" autocomplete="off"></div>`;
        const f = sel => d.body.querySelector(sel);
        function paintTable() {
            f('#dh-tbody').innerHTML = st.hosts.length ? st.hosts.map(h => `
                <tr data-id="${esc(h.id)}">
                    <td><strong>${esc(h.name)}</strong></td>
                    <td>${h.kind === 'tcp' ? 'TCP' : h.kind === 'ssh' ? 'SSH 桥接' : '本机'}</td>
                    <td class="mono cheat-desc">${h.kind === 'tcp' ? esc(`${h.host}:${h.port}`) : h.kind === 'ssh' ? esc((st.hostOptions.find(x => x.id === h.hostId) || {}).name || h.hostId || '未关联') : 'socket'}</td>
                    <td>${h.hasToken ? `<span class="muted">${esc(h.tokenMasked)}</span>` : '<span class="muted">-</span>'}</td>
                    <td><button type="button" class="btn-link" data-hact="edit">编辑</button>
                        <button type="button" class="btn-link" data-hact="test">测试</button>
                        <button type="button" class="btn-link danger" data-hact="del">删除</button></td>
                </tr>`).join('') : '<tr><td colspan="5"><div class="empty">暂无端点</div></td></tr>';
        }
        function fillForm(h) {
            editingHost = h || null;
            const kind = h ? h.kind : 'pipe';
            f('#dh-form-title').textContent = h ? `编辑端点 · ${h.name}` : '新增端点';
            f('#dh-name').value = h ? h.name : '';
            f('#dh-kind').value = kind;
            f('#dh-host').value = h ? h.host || '' : '';
            f('#dh-port').value = h ? h.port || '' : '2375';
            f('#dh-token').value = '';
            f('#dh-hostid').innerHTML = '<option value="">（选择主机）</option>'
                + st.hostOptions.map(x => `<option value="${esc(x.id)}" ${h && h.hostId === x.id ? 'selected' : ''}>${esc(x.name)} · ${esc(x.ip)}${x.hasPassword ? '' : '（无密码，建议先配置）'}</option>`).join('');
            f('#dh-ssh-row').hidden = kind !== 'ssh';
            f('#dh-tcp-row').hidden = kind !== 'tcp';
            d.setDirty(false);
        }
        d.setFooter([
            { label: '取消', onClick: d.requestClose },
            { label: '保存端点', key: 'save', primary: true, busyText: '保存中…', onClick: async () => {
                if (!guardAdmin('保存 Docker 端点')) return;
                const name = f('#dh-name').value.trim();
                if (!name) { toast('请填写端点名称', 'warn'); return; }
                const res = await api.docker.hosts.save({
                    id: editingHost ? editingHost.id : undefined, name,
                    kind: f('#dh-kind').value, host: f('#dh-host').value.trim(), port: f('#dh-port').value.trim(),
                    hostId: f('#dh-hostid').value, token: f('#dh-token').value
                }).catch(failure);
                if (!alive()) return;
                if (!res.ok) return toast(res.message || '保存失败', 'danger');
                toast('端点已保存', 'success');
                const reload = await api.docker.hosts.list().catch(() => null);
                if (!alive()) return;
                if (reload && reload.endpoints) st.hosts = reload.endpoints;
                if (reload && reload.hosts) st.hostOptions = reload.hosts;
                const saved = st.hosts.find(h => h.id === (res.host || {}).id);
                if (saved) st.activeHostId = saved.id;
                paintHostSelect(); paintTable(); fillForm(null);
                d.setDirty(false);
                refreshDocker();
            }}
        ]);
        scope.on(f('#dh-kind'), 'change', e => {
            f('#dh-ssh-row').hidden = e.target.value !== 'ssh';
            f('#dh-tcp-row').hidden = e.target.value !== 'tcp';
        });
        scope.on(f('#dh-tbody'), 'click', async e => {
            const btn = e.target.closest('[data-hact]');
            if (!btn) return;
            const id = btn.closest('tr').dataset.id;
            const host = st.hosts.find(h => h.id === id);
            if (!host) return;
            if (btn.dataset.hact === 'edit') { fillForm(host); return; }
            if (btn.dataset.hact === 'test') {
                const res = await api.docker.hosts.test(id).catch(failure);
                if (!alive()) return;
                toast(res.ok ? res.message : `连接失败：${res.message || ''}`, res.ok ? 'success' : 'danger');
                host.status = res.ok ? 'ok' : 'error';
                paintTable();
                return;
            }
            if (!guardAdmin('删除 Docker 端点')) return;
            if (!await ask({ message: `删除端点「${host.name}」？`, danger: true, confirmText: '删除' })) return;
            const res = await api.docker.hosts.remove(id).catch(failure);
            if (!alive()) return;
            if (res.ok) {
                st.hosts = st.hosts.filter(h => h.id !== id);
                if (st.activeHostId === id) st.activeHostId = (st.hosts.find(h => h.kind === 'pipe') || st.hosts[0] || {}).id || null;
                paintHostSelect(); paintTable(); refreshDocker();
            } else toast(res.message || '删除失败', 'danger');
        });
        applyReadonly(d.body);
        fillForm(null); paintTable(); d.open();
    }

    /* ---- 集群管理抽屉 ---- */
    function openClusterDrawer() {
        if (!guardAdmin('管理 K8s 集群')) return;
        if (activeDrawer) activeDrawer.destroy();
        const d = activeDrawer = drawer({ title: 'K8s 集群配置', width: 600,
            onClose: () => { if (activeDrawer === d) activeDrawer = null; editingCluster = null; } });
        d.body.innerHTML = `
            <div class="kt-card"><div class="kt-card-body"><div class="table-wrap"><table class="table">
                <thead><tr><th>名称</th><th>模式</th><th>跳板主机</th><th>状态</th><th>操作</th></tr></thead>
                <tbody id="kc-tbody"></tbody>
            </table></div></div></div>
            <h4 class="kt-card-title" id="kc-form-title" style="margin:14px 0 8px">新增集群</h4>
            <div class="form-row">
                <div class="form-item"><label for="kc-name">名称</label><input class="input" id="kc-name"></div>
                <div class="form-item"><label for="kc-mode">访问模式</label><select class="select" id="kc-mode" style="width:100%">
                    <option value="local">本机 kubectl（平台机装 kubectl + kubeconfig）</option>
                    <option value="ssh">SSH 跳板机（在装有 kubectl 的主机上执行）</option>
                </select></div>
            </div>
            <div class="form-row" id="kc-host-row" hidden>
                <div class="form-item"><label for="kc-hostid">跳板主机</label><select class="select" id="kc-hostid" style="width:100%"></select></div>
                <div class="form-item"><label for="kc-ns">默认命名空间</label><input class="input mono" id="kc-ns" value="default"></div>
            </div>
            <div class="form-item"><label for="kc-note">备注</label><input class="input" id="kc-note"></div>`;
        const f = sel => d.body.querySelector(sel);
        function paintTable() {
            f('#kc-tbody').innerHTML = st.clusters.length ? st.clusters.map(c => `
                <tr data-id="${esc(c.id)}">
                    <td><strong>${esc(c.name)}</strong></td>
                    <td>${c.mode === 'ssh' ? 'SSH 跳板' : '本机 kubectl'}</td>
                    <td class="muted">${esc((st.kubeHosts.find(h => h.id === c.hostId) || {}).name || '-')}</td>
                    <td>${c.status === 'ok' ? status('ok', '通') : c.status === 'error' ? status('danger', '断') : status('neutral', '未测')}</td>
                    <td><button type="button" class="btn-link" data-cact="edit">编辑</button>
                        <button type="button" class="btn-link danger" data-cact="del">删除</button></td>
                </tr>`).join('') : '<tr><td colspan="5"><div class="empty">暂无集群</div></td></tr>';
        }
        function fillForm(c) {
            editingCluster = c || null;
            const mode = c ? c.mode : 'local';
            f('#kc-form-title').textContent = c ? `编辑集群 · ${c.name}` : '新增集群';
            f('#kc-name').value = c ? c.name : '';
            f('#kc-mode').value = mode;
            f('#kc-hostid').innerHTML = '<option value="">（选择跳板主机）</option>'
                + st.kubeHosts.map(h => `<option value="${esc(h.id)}" ${c && c.hostId === h.id ? 'selected' : ''}>${esc(h.name)} · ${esc(h.ip)}</option>`).join('');
            f('#kc-ns').value = c ? c.namespace || 'default' : 'default';
            f('#kc-note').value = c ? c.note || '' : '';
            f('#kc-host-row').hidden = mode !== 'ssh';
            d.setDirty(false);
        }
        d.setFooter([
            { label: '取消', onClick: d.requestClose },
            { label: '保存集群', key: 'save', primary: true, busyText: '保存中…', onClick: async () => {
                if (!guardAdmin('保存 K8s 集群')) return;
                const res = await api.kube.save({
                    id: editingCluster ? editingCluster.id : undefined,
                    name: f('#kc-name').value, mode: f('#kc-mode').value,
                    hostId: f('#kc-hostid').value, namespace: f('#kc-ns').value, note: f('#kc-note').value
                }).catch(failure);
                if (!alive()) return;
                if (!res.ok) return toast(res.message || '保存失败', 'danger');
                toast('集群已保存', 'success');
                const list = await api.kube.clusters().catch(() => null);
                if (!alive()) return;
                st.clusters = (list && list.clusters) || [];
                if (list && list.hosts && list.hosts.length) st.kubeHosts = list.hosts;
                st.activeClusterId = (res.cluster || {}).id || st.activeClusterId;
                paintClusterSelect(); paintTable(); fillForm(null); d.setDirty(false);
                overviewRes.load();
            }}
        ]);
        scope.on(f('#kc-mode'), 'change', e => { f('#kc-host-row').hidden = e.target.value !== 'ssh'; });
        scope.on(f('#kc-tbody'), 'click', async e => {
            const btn = e.target.closest('[data-cact]');
            if (!btn) return;
            const id = btn.closest('tr').dataset.id;
            const cluster = st.clusters.find(c => c.id === id);
            if (!cluster) return;
            if (btn.dataset.cact === 'edit') { fillForm(cluster); return; }
            if (!guardAdmin('删除 K8s 集群')) return;
            if (!await ask({ message: `删除集群「${cluster.name}」？`, danger: true, confirmText: '删除' })) return;
            const res = await api.kube.remove(id).catch(failure);
            if (!alive()) return;
            if (res.ok) {
                st.clusters = st.clusters.filter(c => c.id !== id);
                if (st.activeClusterId === id) st.activeClusterId = (st.clusters[0] || {}).id || null;
                paintClusterSelect(); paintTable(); overviewRes.load();
            } else toast(res.message || '删除失败', 'danger');
        });
        applyReadonly(d.body);
        fillForm(null); paintTable(); d.open();
    }

    /* ---- 数据刷新 ---- */
    function refreshDocker() {
        containersRes.load();
        if (st.dockerTab === 'images') imagesRes.load();
    }
    async function showDockerInfo() {
        const box = q('#dc-info');
        box.textContent = '读取引擎信息中…';
        const res = await api.docker.info(st.activeHostId).catch(failure);
        if (!alive()) return;
        st.dockerInfo = res || { ok: false, message: '无响应' };
        paintDockerInfo();
    }
    async function dockerRun(action, id, name) {
        if (!guardWrite(`容器 ${action}`, 'containers')) return;
        const verb = { start: '启动', stop: '停止', restart: '重启', remove: '删除' }[action] || action;
        if ((action === 'stop' || action === 'restart' || action === 'remove')
            && !await ask({ message: `确认${verb}「${name}」？${action === 'remove' ? '（容器将被删除，数据卷保留）' : ''}`,
                danger: true, confirmText: verb })) return;
        const res = await api.docker.run(st.activeHostId, action, id, action === 'remove').catch(failure);
        if (!alive()) return;
        toast(res.ok ? `${verb}成功` : ((res.message) || `${verb}失败`), res.ok ? 'success' : 'danger');
        if (res.ok) refreshDocker();
    }
    async function runCompose(action) {
        if (!guardAdmin(`docker compose ${action}`)) return;
        const yaml = q('#dcp-yaml').value;
        const msg = q('#dcp-msg'), out = q('#dcp-out');
        if (!yaml.trim()) { toast('请先填写或载入 compose 内容', 'warn'); return; }
        msg.textContent = `docker compose ${action} 执行中...`;
        const res = await api.docker.compose(yaml, action).catch(failure);
        if (!alive()) return;
        msg.textContent = res.ok ? '执行成功' : ((res.message) || '执行失败');
        out.hidden = !res.output;
        out.textContent = res.output || '';
        if (res.ok && action !== 'ps') refreshDocker();
    }

    /* ---- 事件绑定（全部经 scope，切页自动解绑） ---- */
    scope.on(q('#dh-select'), 'change', e => {
        st.activeHostId = e.target.value;
        st.dockerInfo = null;
        q('#dc-info').textContent = '点「测试」查看引擎状态';
        refreshDocker();
    });
    scope.on(q('#dh-test'), 'click', async () => {
        if (!st.activeHostId) { toast('请先配置端点', 'warn'); return; }
        const res = await api.docker.hosts.test(st.activeHostId).catch(failure);
        if (!alive()) return;
        toast(res.ok ? res.message : `连接失败：${res.message || ''}`, res.ok ? 'success' : 'danger');
        const local = activeHost();
        if (local) local.status = res.ok ? 'ok' : 'error';
        if (res.ok) { await showDockerInfo(); refreshDocker(); }
    });
    scope.on(q('#dh-manage'), 'click', openHostDrawer);
    scope.on(q('#dc-all'), 'change', e => {
        st.showAll = e.target.checked;
        localStorage.setItem(SHOW_ALL_KEY, st.showAll ? '1' : '0');
        refreshDocker();
    });
    scope.on(q('#dc-refresh'), 'click', () => refreshDocker());
    scope.on(q('#di-refresh'), 'click', () => imagesRes.load());

    scope.delegate(q('#dc-tbody'), 'click', '[data-dact]', async (e, btn) => {
        const act = btn.dataset.dact;
        const tr = btn.closest('tr');
        const id = tr.dataset.id, name = tr.dataset.name;
        if (act === 'logs') {
            const h = openOutput(`日志 · ${name}`, '读取中...');
            const res = await api.docker.logs(st.activeHostId, id, 300).catch(failure);
            writeOutput(h, (res && res.ok) ? res.text : ((res && res.message) || '读取失败'));
        } else if (act === 'exec') {
            openOutput(`容器命令 · ${name}`, '输入命令后回车执行', id);
        } else {
            await dockerRun(act, id, name);
        }
    });

    scope.delegate(q('#ds-body'), 'click', '[data-stack]', async (e, btn) => {
        if (!guardWrite('项目级操作', 'containers')) return;
        const action = btn.dataset.stack, project = btn.dataset.project;
        if ((action === 'stop' || action === 'restart')
            && !await ask({ message: `确认${action === 'stop' ? '停止' : '重启'}项目「${project}」的全部容器？`, danger: true, confirmText: '确认' })) return;
        const res = await api.docker.stackRun(st.activeHostId, project, action).catch(failure);
        if (!alive()) return;
        toast(res.ok ? `项目 ${action} 完成` : ((res.message) || '操作失败'), res.ok ? 'success' : 'danger');
        if (res.ok) refreshDocker();
    });

    scope.delegate(q('#di-tbody'), 'click', '[data-iact]', async (e, btn) => {
        const tr = btn.closest('tr');
        if (btn.dataset.iact === 'detail') {
            const ref = btn.dataset.ref;
            const h = openOutput(`镜像详情 · ${ref}`, '读取中...');
            const res = await api.docker.imageDetail(st.activeHostId, ref).catch(failure);
            if (!alive()) return;
            if (res.ok) {
                const lines = [
                    `镜像：${(res.repoTags || []).join(', ') || res.id}`,
                    `大小：${fmtSize(res.size || 0)} · ${res.os || ''}/${res.architecture || ''} · 创建于 ${res.created || '-'}`,
                    `入口：${res.entrypoint || '-'} ${res.cmd || ''}`,
                    `用户：${res.user || '-'} · 工作目录：${res.workingDir || '-'}`,
                    `暴露端口：${(res.exposedPorts || []).join(', ') || '-'}`,
                    '', '── 分层历史（最新在前）──',
                    ...(res.history || []).map(x => `${fmtSize(x.size)}  ${x.createdBy}`)
                ];
                if (res.env && res.env.length) lines.push('', '── Env（前 40 条）──', ...res.env);
                writeOutput(h, lines.join('\n'));
            } else writeOutput(h, res.message || '读取失败');
            return;
        }
        if (!guardAdmin('删除镜像')) return;
        const id = tr.dataset.id;
        if (!await ask({ message: `删除镜像 ${id}？（被容器占用会失败）`, danger: true, confirmText: '删除' })) return;
        const res = await api.docker.run(st.activeHostId, 'image-delete', id, false).catch(failure);
        if (!alive()) return;
        toast(res.ok ? '镜像已删除' : ((res.message) || '删除失败'), res.ok ? 'success' : 'danger');
        if (res.ok) imagesRes.load();
    });

    scope.delegate(q('#dcp-list'), 'click', '[data-act="load"]', async (e, btn) => {
        if (btn.dataset.act !== 'load') return;
        const item = st.composeScripts.find(s => s.id === btn.closest('[data-id]').dataset.id);
        if (!item) return;
        const detail = await api.scripts.detail(item.id).catch(() => null);
        if (!alive()) return;
        q('#dcp-yaml').value = (detail && detail.content) || '';
    });
    scope.on(q('#dcp-up'), 'click', () => runCompose('up'));
    scope.on(q('#dcp-down'), 'click', () => runCompose('down'));
    scope.on(q('#dcp-ps'), 'click', () => runCompose('ps'));

    scope.on(q('#kc-select'), 'change', e => {
        st.activeClusterId = e.target.value;
        st.overview = null;
        renderKubeBody('<div class="empty">选择集群后点「刷新概览」</div>');
    });
    scope.on(q('#kc-refresh'), 'click', () => {
        if (!st.activeClusterId) { renderKubeBody('<div class="empty">请先配置 K8s 集群</div>'); return; }
        overviewRes.load();
    });
    scope.on(q('#kc-test'), 'click', async () => {
        if (!st.activeClusterId) { toast('请先配置集群', 'warn'); return; }
        const res = await api.kube.test(st.activeClusterId).catch(failure);
        if (!alive()) return;
        toast(res.ok ? res.message : `连接失败：${res.message || ''}`, res.ok ? 'success' : 'danger');
    });
    scope.on(q('#kc-manage'), 'click', openClusterDrawer);
    scope.on(q('#kq-go'), 'click', () => {
        if (!st.activeClusterId) { toast('请先配置集群', 'warn'); return; }
        st.kubeQueryResource = q('#kq-res').value;
        queryRes.load();
    });
    scope.delegate(q('#kq-body'), 'click', '[data-klog]', async (e, btn) => {
        if (!btn.dataset.klog) return;
        const h = openOutput(`Pod 日志 · ${btn.dataset.kns}/${btn.dataset.klog}`, '读取中...');
        const res = await api.kube.logs(st.activeClusterId, btn.dataset.klog, btn.dataset.kns, 300).catch(failure);
        writeOutput(h, (res && res.ok) ? res.text : ((res && res.message) || '读取失败'));
    });
    const ktRun = async () => {
        if (!guardAdmin('执行 kubectl')) return;
        const cmd = q('#kt-cmd').value.trim();
        if (!cmd) return;
        const out = q('#kt-out');
        out.hidden = false;
        out.textContent = '执行中…';
        const res = await api.kube.run(st.activeClusterId, cmd).catch(failure);
        if (!alive()) return;
        out.textContent = (res && res.ok) ? res.text : ((res && (res.message || res.error)) || '执行失败');
    };
    scope.on(q('#kt-run'), 'click', ktRun);
    scope.on(q('#kt-cmd'), 'keydown', e => { if (e.key === 'Enter') ktRun(); });

    /* 命令速查：复制 / 送终端（一个委托，切页自动清理，不跨导航累积） */
    scope.delegate(root, 'click', '[data-copy], [data-tokube]', (e, btn) => {
        if (btn.dataset.copy !== undefined) {
            const done = () => toast('命令已复制', 'success');
            const fail = () => toast('复制失败', 'warn');
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(btn.dataset.copy).then(done, fail);
            else fail();
            return;
        }
        if (btn.dataset.tokube !== undefined) {
            if (!canAdmin()) { toast('kubectl 终端仅管理员可用', 'warn'); return; }
            sendToTerminal(btn.dataset.tokube);
        }
    });

    /* 每 10s 静默刷新容器列表（仅 Docker 容器页可见时） */
    scope.setInterval(() => {
        if (st.engine === 'docker' && st.dockerTab === 'containers' && st.activeHostId && !document.hidden) {
            containersRes.refresh();
        }
    }, 10000);
    scope.defer(() => { if (activeDrawer) activeDrawer.destroy(); });

    /* ---- 初始数据加载 ---- */
    st.showAll = localStorage.getItem(SHOW_ALL_KEY) !== '0';
    q('#dc-all').checked = st.showAll;

    try {
        const [dh, ss] = await Promise.all([api.docker.hosts.list(), api.scripts.list()]);
        if (!alive()) return scope.dispose;
        st.hosts = (dh && dh.endpoints) || [];
        st.hostOptions = (dh && dh.hosts) || [];
        st.kubeHosts = st.hostOptions;
        st.composeScripts = (Array.isArray(ss) ? ss : []).filter(s => s.type === 'compose')
            .map(s => ({ id: s.id, name: s.name, desc: s.desc || '' }));
    } catch (err) { st.hosts = []; st.composeScripts = []; }
    try {
        const kc = await api.kube.clusters();
        if (!alive()) return scope.dispose;
        st.clusters = (kc && kc.clusters) || [];
        if (kc && kc.hosts && kc.hosts.length) st.kubeHosts = kc.hosts;
        st.activeClusterId = (st.clusters[0] || {}).id || null;
    } catch (err) { st.clusters = []; }
    try {
        const kr = await api.kube.resources();
        if (!alive()) return scope.dispose;
        st.kubeResources = (kr && kr.resources) || [];
    } catch (err) { /* 演示模式 */ }
    if (!alive()) return scope.dispose;

    st.activeHostId = (st.hosts.find(h => h.kind === 'pipe') || st.hosts[0] || {}).id || null;
    paintHostSelect();
    paintClusterSelect();
    paintComposeScripts();
    q('#kq-res').innerHTML = st.kubeResources.map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join('') || '<option value="pods">pods</option>';

    containersRes.load();
    applyReadonly(root);
    return scope.dispose;
}

/**
 * 系统运维 · 系统设置
 * 数据流：system:env（数据文件/日志目录/驱动可用性）
 *        system:config:get|save（运行参数）
 * 用户与权限已拆至 users.js；备份与外置密钥已并入 ledger.js（凭据台账）
 *
 * UI 内核迁移：模块级 config/env 收进 mount 作用域；裸监听走 scope，
 * 驱动状态用形状+文字+颜色三重编码，不再只靠 text-success/text-danger 颜色。
 */
import { api, demoMode } from '../api.js';
import { toast, demoBanner, applyReadonly, guardAdmin } from '../ui.js';
import { createScope, status, action } from '../kit/index.js';

export function render() {
    return `${demoBanner(demoMode)}
    <div class="page">
        <header class="page-head">
            <div class="page-head-titles">
                <h2>系统设置</h2>
                <p>查看运行环境与依赖驱动状态，调整 SSH 并发与命令安全策略。</p>
            </div>
        </header>

        <section class="kt-card">
            <header class="kt-card-head">
                <div>
                    <h3 class="kt-card-title">运行环境</h3>
                    <p class="kt-card-desc">本地存储与依赖驱动状态（依赖缺失时对应功能给出明确提示，不影响应用启动）</p>
                </div>
            </header>
            <div class="kt-card-body">
                <div class="form-row">
                    <div class="form-item"><label>数据文件</label>
                        <div class="mono muted env-path" id="env-data">-</div></div>
                    <div class="form-item"><label>日志目录</label>
                        <div class="mono muted env-path" id="env-log">-</div></div>
                    <div class="form-item"><label>驱动状态</label>
                        <div class="env-drivers" id="env-drivers">读取中…</div></div>
                </div>
            </div>
        </section>

        <section class="kt-card">
            <header class="kt-card-head">
                <div>
                    <h3 class="kt-card-title">运行参数</h3>
                    <p class="kt-card-desc">控制 SSH 并发上限与命令安全策略，保存后即时生效</p>
                </div>
            </header>
            <div class="kt-card-body">
                <div class="form-item"><label for="cfg-concurrency">SSH 最大并发数</label>
                    <input class="input mono" type="number" id="cfg-concurrency" min="1" max="50">
                    <div class="form-hint">单任务同时连接的主机数量上限（1–50）</div></div>
                <div class="form-item"><label for="cfg-timeout">单命令超时（秒）</label>
                    <input class="input mono" type="number" id="cfg-timeout" min="5" max="600"></div>
                <div class="form-item"><label for="cfg-action">命中高危规则默认动作</label>
                    <select class="select" id="cfg-action">
                        <option value="block">直接拦截并告警</option>
                        <option value="confirm">拦截并要求二次确认</option>
                    </select></div>
                <div class="form-item"><label for="cfg-retention">日志保留天数</label>
                    <input class="input mono" type="number" id="cfg-retention" min="7" max="3650"></div>
                <div class="form-item"><label>白名单模式</label>
                    <div class="row-center">
                        <label class="switch"><input type="checkbox" id="cfg-whitelist"><span class="track"></span></label>
                        <span class="muted env-path">白名单命令跳过敏感词校验，直接放行</span>
                    </div></div>
                <div class="kt-toolbar"><div class="kt-toolbar-left"></div>
                    <div class="kt-toolbar-right">
                        <button type="button" class="btn btn-primary" data-write id="cfg-save">保存配置</button>
                    </div></div>
            </div>
        </section>
    </div>`;
}

export function mount(root) {
    const scope = createScope();
    const q = sel => root.querySelector(sel);
    let env = null;

    const driverItem = (ok, label) => `<div class="env-driver">${status(ok ? 'ok' : 'danger', label + ' · ' + (ok ? '已安装' : '未安装'))}</div>`;

    function paintDrivers() {
        if (!env) return;
        const d = env.drivers || {};
        q('#env-data').textContent = env.dataFile || '-';
        q('#env-log').textContent = env.logDir || '-';
        q('#env-drivers').innerHTML =
            driverItem(d.ssh2, 'ssh2（SSH 执行）') +
            driverItem(d.mysql2, 'mysql2（MySQL）') +
            driverItem(d.oracledb, 'oracledb（Oracle）') +
            driverItem(d.pg, 'pg（PostgreSQL）');
        if (!d.ssh2) {
            q('#env-drivers').insertAdjacentHTML('beforeend',
                `<div class="env-driver-hint">提示：执行远端命令前需安装 ssh2，命令与脚本托管、审计等功能不受影响</div>`);
        }
    }

    const save = action({ button: q('#cfg-save'), busyText: '保存中…' });
    scope.on(q('#cfg-save'), 'click', () => {
        if (!guardAdmin('保存运行参数')) return;
        const patch = {
            maxConcurrency: parseInt(q('#cfg-concurrency').value, 10) || 10,
            cmdTimeout: parseInt(q('#cfg-timeout').value, 10) || 30,
            highRiskAction: q('#cfg-action').value,
            logRetentionDays: parseInt(q('#cfg-retention').value, 10) || 180,
            whitelistEnabled: q('#cfg-whitelist').checked
        };
        return save(() => api.system.saveConfig(patch)).then(({ ok, message }) => {
            if (scope.isDisposed()) return;
            toast(message || (ok ? '配置已保存并即时生效' : '保存失败'), ok ? 'success' : 'danger');
        });
    });

    (async () => {
        try {
            const e = await api.system.env();
            if (scope.isDisposed()) return;
            env = e || null;
            paintDrivers();
        } catch (err) { /* 运行环境读取失败时保留占位 */ }

        try {
            const config = await api.system.getConfig();
            if (scope.isDisposed()) return;
            if (!config) return;
            q('#cfg-concurrency').value = config.maxConcurrency ?? 10;
            q('#cfg-timeout').value = config.cmdTimeout ?? 30;
            q('#cfg-action').value = config.highRiskAction || 'block';
            q('#cfg-retention').value = config.logRetentionDays ?? 180;
            q('#cfg-whitelist').checked = config.whitelistEnabled !== false;
        } catch (err) { /* 读取失败时保留默认值 */ }
    })();

    applyReadonly(root);
    return scope.dispose;
}

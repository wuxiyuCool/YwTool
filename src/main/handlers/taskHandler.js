/**
 * 任务调度与执行 IPC
 * 通道：tasks:list / tasks:detail / tasks:validate / tasks:run
 *
 * 执行链路：命令校验 → 落库(执行中) → SSH 并发执行(带进度推送) → 回写结果 → 审计留痕
 */
const { BrowserWindow } = require('electron');
const store = require('../store');
const audit = require('../auditLogger');
const security = require('../security');
const alerts = require('../alerts');
const ssh = require('../ssh');
const auth = require('../auth');
const { buildScriptCommand } = require('../scriptUtil');

function broadcast(channel, payload) {
    BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) win.webContents.send(channel, payload);
    });
}

function summary(task) {
    const results = task.results || [];
    return {
        id: task.id, cmd: task.cmd, hostCount: task.hostCount, status: task.status,
        operator: task.operator, createdAt: task.createdAt,
        successCount: results.filter(r => r.status === 'success').length,
        failedCount: results.filter(r => r.status === 'failed').length
    };
}

/** 任务失败时写入告警中心（按任务去重，5 分钟内不重复打扰） */
function alertWrite(task, results) {
    const failed = results.filter(r => r.status === 'failed');
    alerts.add({
        level: 'warn',
        title: `任务执行失败：${task.id}`,
        detail: `命令 ${task.cmd} · 失败 ${failed.length} 台：` +
            failed.slice(0, 5).map(r => `${r.hostName}(${(r.error || '未知错误').slice(0, 60)})`).join('、'),
        source: `task:${task.id}`
    });
}

/** 防重复触发锁：同一任务/调度 id 运行中时，runNow / 心跳不再重复投入 */
const runningIds = new Set();

async function runTask(payload) {
    const config = store.get('config');
    // 审计归因以当前登录会话为准（与 dbHandler 一致）；config.currentUser 是种子默认值，从未随登录更新
    const operator = (auth.getSession() || {}).username || 'system';
    const { cmd, hostIds = [], scriptId = null, concurrency, timeout } = payload;

    // 目标主机解析
    const allHosts = store.list('hosts');
    const targets = hostIds.includes('all') ? allHosts : allHosts.filter(h => hostIds.includes(h.id));
    if (!targets.length) return { ok: false, message: '未选择任何目标主机' };

    // 生成实际执行内容
    const script = scriptId ? store.find('scripts', scriptId) : null;
    const remoteCmd = script ? buildScriptCommand(script) : String(cmd || '').trim();
    const label = script ? `[脚本] ${script.name}` : remoteCmd;

    // 1) 执行前安全校验
    // 脚本路径必须同时校验原始脚本内容：heredoc 壳可通过黑名单，但脚本体内的危险命令不能绕过校验
    const check = script
        ? (security.validate(remoteCmd, { source: '平台' }).ok
            ? security.validate(String(script.content || ''), { source: `平台脚本 ${script.name}` })
            : security.validate(remoteCmd, { source: '平台' }))
        : security.validate(remoteCmd, { source: '平台' });
    const taskId = store.nextTaskId();

    if (!check.ok) {
        const blockedTask = store.upsert('tasks', {
            id: taskId, cmd: label, hostIds: targets.map(h => h.id), hostCount: targets.length,
            status: 'blocked', operator, createdAt: store.nowText(),
            results: [], blockReason: check.reason
        });
        return { ok: false, blocked: true, message: check.reason, task: summary(blockedTask) };
    }

    // 2) 落库：执行中
    const task = store.upsert('tasks', {
        id: taskId, cmd: label, hostIds: targets.map(h => h.id), hostCount: targets.length,
        status: 'running', operator, createdAt: store.nowText(),
        concurrency: Number(concurrency) || config.maxConcurrency,
        timeout: Number(timeout) || config.cmdTimeout,
        whitelisted: check.whitelisted, results: []
    });

    broadcast('task:progress', { taskId, phase: 'start', total: targets.length, done: 0, label });

    // 3) 并发执行（整体兜底超时：单台主机建连挂起不得拖死整批任务与 IPC 通道）
    const OVERALL_TIMEOUT_MS = 5 * 60 * 1000;
    const results = await Promise.race([
        ssh.execBatch(targets, remoteCmd, {
            concurrency: task.concurrency,
            timeout: task.timeout,
            onProgress: (done, total, res) => {
                broadcast('task:progress', { taskId, phase: 'running', total, done, host: res.hostName, status: res.status });
            }
        }),
        new Promise(resolve => setTimeout(() => resolve(
            targets.map(h => ({ hostId: h.id, hostName: h.name, ip: h.ip, status: 'failed', error: '整批执行超时（5 分钟兜底），结果未知，须人工核查' }))
        ), OVERALL_TIMEOUT_MS).unref())
    ]);

    // 4) 回写结果与主机状态
    task.results = results;
    task.finishedAt = store.nowText();
    task.status = results.some(r => r.status === 'failed') ? 'failed' : 'success';
    results.forEach(r => {
        const host = store.find('hosts', r.hostId);
        if (host) {
            // 只有 SSH 连接层失败才判 offline；命令非零退出（exitCode!==0 但拿到输出）是主机在线、命令失败
            const cmdFailedOnly = r.status === 'failed' && r.exitCode !== null && r.exitCode !== undefined;
            host.status = r.status === 'success' || cmdFailedOnly ? 'online' : 'offline';
            host.lastConnectedAt = store.nowText();
        }
    });
    setImmediate(() => store.persist());

    // 5) 审计留痕
    audit.write({
        type: '命令', user: operator,
        detail: `${taskId} 在 ${targets.length} 台主机执行 ${label}（成功 ${summary(task).successCount} / 失败 ${summary(task).failedCount}）`,
        result: task.status === 'success' ? 'success' : 'failed'
    });
    if (task.status === 'failed') {
        alertWrite(task, results);
        audit.write({
            type: '告警', user: 'system',
            detail: `${taskId} 存在执行失败主机：${results.filter(r => r.status === 'failed').map(r => r.hostName).join('、')}`,
            result: 'failed'
        });
    }

    broadcast('task:progress', { taskId, phase: 'done', total: targets.length, done: targets.length, status: task.status });
    return { ok: true, task: summary(task), results };
}

function setup(ipcMain) {
    ipcMain.handle('tasks:list', (e, { limit = 100 } = {}) =>
        store.list('tasks').slice(0, limit).map(summary));

    ipcMain.handle('tasks:detail', (e, id) => store.find('tasks', id));

    ipcMain.handle('tasks:validate', (e, { cmd, scriptId }) => {
        const script = scriptId ? store.find('scripts', scriptId) : null;
        const target = script ? buildScriptCommand(script) : String(cmd || '');
        return security.validate(target);
    });

    ipcMain.handle('tasks:run', async (e, payload) => {
        const schedId = String((payload && payload.scheduleId) || '');
        const lockKey = schedId || '__adhoc__' + Date.now();
        // 防重复触发：「立即运行」与调度心跳在同一任务 id 并发时只投入一次
        if (schedId && runningIds.has(schedId)) {
            return { ok: false, message: '任务正在运行中，请等本次执行完成后再试' };
        }
        if (schedId) runningIds.add(schedId);
        try {
            return await runTask(payload);
        } catch (err) {
            return { ok: false, message: '任务执行异常：' + err.message };
        } finally {
            if (schedId) runningIds.delete(schedId);
        }
    });

    /** 结果导出（CSV 文本，交由前端下载） */
    ipcMain.handle('tasks:export', (e, id) => {
        const task = store.find('tasks', id);
        if (!task) return { ok: false, message: '任务不存在' };
        const header = '主机名,IP,状态,退出码,耗时(ms),输出摘要,错误信息\n';
        const body = (task.results || []).map(r => [
            r.hostName, r.ip, r.status, r.exitCode, r.durationMs,
            JSON.stringify((r.output || '').slice(0, 200)), JSON.stringify(r.error || '')
        ].join(',')).join('\n');
        return { ok: true, filename: `${task.id}.csv`, content: header + body };
    });
}

module.exports = { setup, runTask };

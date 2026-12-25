/**
 * ETL 任务管理器（V2）
 * ------------------------------------------------------------------
 * 职责：
 *   - 维护 RunInstance 生命周期（pending → running → done/failed/cancelled）
 *   - 并发池：最多 MAX_CONCURRENT 个任务同时运行，超出排队
 *   - 每任务对应一个 utilityProcess（真进程隔离）
 *   - 进度/状态变更经 onUpdated 回调转发给渲染进程
 *
 * 回退开关：SGOPS_ETL_V2=0 时本模块不被调用（由 etlHandler.js 判断）
 */

const path = require('path');
const { utilityProcess } = require('electron');
const store = require('../store');
const audit = require('../auditLogger');
const auth = require('../auth');

const MAX_CONCURRENT = 4;
const RUN_HISTORY_LIMIT = 100;

const operator = () => (auth.getSession() || {}).username || '-';
const now = () => store.nowText();

/** @type {Map<string, RunInstance>} runId → 实例（内存，重启清空） */
const instances = new Map();

/** @type {Set<string>} 运行中 runId */
const running = new Set();

/** @type {string[]} 等待中 runId（FIFO） */
const queue = [];

/** 变更回调（由 etlHandler 注册，转发给渲染进程） */
let _onUpdated = null;

function setOnUpdated(fn) {
    _onUpdated = fn;
}

function notify(inst) {
    if (typeof _onUpdated === 'function') _onUpdated(exportInst(inst));
}

/** 对外导出的快照（不含 worker 句柄） */
function exportInst(inst) {
    return {
        runId: inst.runId,
        name: inst.name,
        status: inst.status,
        progress: { ...inst.progress },
        result: inst.result ? { ...inst.result } : null,
        createdAt: inst.createdAt,
        startedAt: inst.startedAt,
        endedAt: inst.endedAt,
        task: inst.task
    };
}

/**
 * 创建一个新的 RunInstance，放入队列
 * @param {{name?:string, source, target, mapping, options}} task
 * @returns {string} runId
 */
function createJob(task) {
    const runId = store.uid('etlr_');
    const inst = {
        runId,
        name: task.name || '临时任务',
        status: 'pending',
        progress: { read: 0, written: 0, failed: 0, batches: 0, percent: 0, message: '等待执行' },
        result: null,
        createdAt: now(),
        startedAt: null,
        endedAt: null,
        task,
        _proc: null,         // utilityProcess 句柄
        _cancelFn: null      // 触发取消
    };
    instances.set(runId, inst);
    queue.push(runId);
    notify(inst);
    _drain();
    return runId;
}

/**
 * 取消一个任务
 * @param {string} runId
 */
function cancelJob(runId) {
    const inst = instances.get(runId);
    if (!inst) return { ok: false, message: '任务不存在' };
    if (inst.status === 'done' || inst.status === 'failed' || inst.status === 'cancelled') {
        return { ok: false, message: '任务已结束，无法取消' };
    }
    if (inst.status === 'pending') {
        const idx = queue.indexOf(runId);
        if (idx >= 0) queue.splice(idx, 1);
        inst.status = 'cancelled';
        inst.endedAt = now();
        inst.result = { ok: false, partial: false, read: 0, written: 0, failed: 0, durationMs: 0, errors: [], message: '已取消' };
        inst.progress.message = '已取消';
        _persistRun(inst);
        instances.delete(inst.runId);
        notify(inst);
        return { ok: true };
    }
    // running：向 worker 发取消信号
    if (inst._proc) {
        try { inst._proc.postMessage({ type: 'cancel' }); } catch (e) { /* 进程可能已退出 */ }
    }
    if (typeof inst._cancelFn === 'function') inst._cancelFn();
    return { ok: true };
}

/**
 * 列出所有实例（内存中 + 历史）
 */
function listJobs(limit = 50) {
    // 内存中的实例（含运行中、等待中）
    const mem = [...instances.values()].map(exportInst);
    // 历史（已落库，不在内存）
    const hist = (store.list('etlJobRuns') || []).filter(r => !instances.has(r.runId));
    return [...mem, ...hist].slice(0, limit);
}

function getJob(runId) {
    const inst = instances.get(runId);
    if (inst) return exportInst(inst);
    // 查历史
    const hist = (store.list('etlJobRuns') || []).find(r => r.runId === runId);
    return hist || null;
}

/* ------------------------------------------------------------------
 * 内部：并发池调度
 * ------------------------------------------------------------------ */

function _drain() {
    while (running.size < MAX_CONCURRENT && queue.length > 0) {
        const runId = queue.shift();
        const inst = instances.get(runId);
        if (!inst || inst.status !== 'pending') continue;
        _startWorker(inst);
    }
}

function _startWorker(inst) {
    inst.status = 'running';
    inst.startedAt = now();
    inst.progress.message = '启动任务进程';
    running.add(inst.runId);
    notify(inst);

    const workerPath = path.join(__dirname, 'worker.js');

    let proc;
    try {
        proc = utilityProcess.fork(workerPath, [], {
            serviceName: `etl-worker-${inst.runId}`,
            stdio: 'pipe'
        });
    } catch (err) {
        _onWorkerEnd(inst, { ok: false, message: `无法启动任务进程：${err.message}` });
        return;
    }

    inst._proc = proc;
    let cancelled = false;
    inst._cancelFn = () => { cancelled = true; };

    // 发送任务配置
    proc.postMessage({ type: 'start', runId: inst.runId, task: inst.task });

    proc.on('message', msg => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'progress') {
            inst.progress = {
                read: msg.read || 0,
                written: msg.written || 0,
                failed: msg.failed || 0,
                batches: msg.batches || 0,
                percent: msg.percent || 0,
                message: msg.message || ''
            };
            notify(inst);
        } else if (msg.type === 'done') {
            _onWorkerEnd(inst, msg.result || { ok: false, message: '任务结束但无返回值' });
        } else if (msg.type === 'error') {
            _onWorkerEnd(inst, { ok: false, message: msg.message || '未知错误' });
        }
    });

    proc.on('exit', code => {
        if (inst.status === 'running') {
            if (cancelled) {
                _onWorkerEnd(inst, { ok: false, cancelled: true, message: '已取消' });
            } else {
                _onWorkerEnd(inst, { ok: false, message: `任务进程异常退出（code ${code}）` });
            }
        }
    });

    if (proc.stderr) {
        proc.stderr.on('data', chunk => {
            const text = String(chunk).trim();
            if (text) inst.progress.message = text.slice(0, 200);
        });
    }
}

function _onWorkerEnd(inst, result) {
    if (inst.status !== 'running') return; // 防重入
    running.delete(inst.runId);
    inst._proc = null;
    inst._cancelFn = null;
    inst.endedAt = now();

    if (result.cancelled) {
        inst.status = 'cancelled';
        inst.progress.message = '已取消';
    } else if (result.ok || result.partial) {
        inst.status = 'done';
        inst.progress.percent = 100;
        inst.progress.message = '完成';
    } else {
        inst.status = 'failed';
        inst.progress.message = result.message || '失败';
    }

    inst.result = {
        ok: !!result.ok,
        partial: !!result.partial,
        read: result.read || 0,
        written: result.written || 0,
        failed: result.failed || 0,
        durationMs: result.durationMs || 0,
        errors: result.errors || [],
        message: result.message || ''
    };

    // 落库，然后从内存 Map 中移除（历史已落盘，listJobs/getJob 均可回查）
    _persistRun(inst);
    instances.delete(inst.runId);
    notify(inst);

    // 推进队列
    _drain();
}

function _persistRun(inst) {
    const state = store.load();
    if (!Array.isArray(state.etlJobRuns)) state.etlJobRuns = [];
    state.etlJobRuns.unshift(exportInst(inst));
    if (state.etlJobRuns.length > RUN_HISTORY_LIMIT) state.etlJobRuns.length = RUN_HISTORY_LIMIT;
    store.persist();
    audit.write({
        type: '操作',
        user: (inst.task && inst.task._user) || operator(),
        detail: `ETL 任务「${inst.name}」结束：${inst.status}，读取 ${inst.result.read} 写入 ${inst.result.written} 行`,
        result: inst.status === 'done' ? 'success' : inst.status
    });
}

module.exports = { createJob, cancelJob, listJobs, getJob, setOnUpdated, exportInst };

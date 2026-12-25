/**
 * ETL Worker 进程（utilityProcess）
 * ------------------------------------------------------------------
 * 由 jobManager 通过 utilityProcess.fork() 启动，每个任务独立进程。
 *
 * 通信协议（process.parentPort）：
 *   接收 { type:'start', runId, task }   → 开始执行
 *   接收 { type:'cancel' }              → 设置取消标志
 *   发送 { type:'progress', ... }       → 进度上报
 *   发送 { type:'done', result }        → 成功/失败结束
 *   发送 { type:'error', message }      → 意外异常
 *
 * task.source._resolvedDb / task.target._resolvedDb 是由主进程展开的完整连接参数
 * （含解密密码），本进程不 require store/secrets/auth，可在无桌面会话的环境下运行。
 */

'use strict';

// utilityProcess 中 parentPort 在 process.parentPort
const parentPort = process.parentPort;

// etl.js 已改为懒加载 store/audit/auth（顶层不再 require electron.app）
// 但 dbAdapters.js 顶层无 electron 依赖，可安全 require
const etlEngine = require('../etl');

let cancelFlag = false;

if (parentPort) {
    parentPort.on('message', async (msg) => {
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'cancel') {
            cancelFlag = true;
            return;
        }

        if (msg.type === 'start') {
            const { runId, task } = msg;
            cancelFlag = false;

            try {
                const result = await runWorkerTask(task, runId);
                parentPort.postMessage({ type: 'done', runId, result });
            } catch (err) {
                parentPort.postMessage({
                    type: 'error',
                    runId,
                    message: err.message || String(err)
                });
            }

            // Worker 完成即退出
            process.exit(0);
        }
    });
} else {
    // 非 utilityProcess 环境（调试用），直接退出
    process.exit(1);
}

/**
 * 执行 ETL 任务
 * task.source._resolvedDb / task.target._resolvedDb 已是展开的连接参数
 */
async function runWorkerTask(task, runId) {
    const onProgress = (payload) => {
        if (cancelFlag) return;
        const limit = Number(((task || {}).options || {}).limit) || 0;
        const percent = computePercent(payload, limit);
        parentPort.postMessage({
            type: 'progress',
            runId,
            read: payload.read || 0,
            written: payload.written || 0,
            failed: payload.failed || 0,
            batches: payload.batches || 0,
            percent,
            message: payload.message || ''
        });
    };

    const result = await etlEngine.runEtl(task, {
        onProgress,
        user: task._user || '-',
        cancelSignal: { get cancelled() { return cancelFlag; } }
    });

    return result;
}

function computePercent(payload, limit) {
    if (payload.phase === 'done') return 100;
    if (!limit || !payload.read) return 2;
    return Math.min(98, Math.max(2, Math.round((payload.read / limit) * 100)));
}

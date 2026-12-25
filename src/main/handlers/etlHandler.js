/**
 * ETL V2 IPC 处理器
 * ------------------------------------------------------------------
 * 新增通道（仅在 SGOPS_ETL_V2 != '0' 时注册）：
 *   db:etl:job:create   → 创建任务实例，立即返回 runId
 *   db:etl:job:cancel   → 取消任务
 *   db:etl:job:list     → 列出所有任务（内存+历史）
 *   db:etl:job:detail   → 单个任务详情
 *
 * 进度推送通道（主→渲染）：etl:job:updated
 *
 * 旧 db:etl:run 在 V2 模式下仍保留，但行为改为：
 *   dryRun 仍同步执行（无需任务化）；
 *   正式执行委托给 jobManager，立即返回 { ok:true, async:true, runId }。
 *
 * 回退：SGOPS_ETL_V2=0 → 本模块 setup() 不注册任何通道，dbHandler 保持原有行为。
 *
 * mainWindow 通过懒引用拿到（index.js 先 registerIpc 后 createWindow），
 * 推送时通过 require('../index').getMainWindow() 或在 bindWindow() 后使用。
 */

const { ipcMain } = require('electron');
const auth = require('../auth');
const etl = require('../etl');
const jobManager = require('../etl/jobManager');

const V2_ENABLED = process.env.SGOPS_ETL_V2 !== '0';

/** 懒引用：由 bindWindow 在窗口创建后绑定 */
let _mainWindow = null;

/**
 * 绑定主窗口（供 index.js 在 createWindow 后调用）
 * @param {Electron.BrowserWindow} win
 */
function bindWindow(win) {
    _mainWindow = win;
    if (V2_ENABLED) {
        jobManager.setOnUpdated(inst => {
            if (_mainWindow && !_mainWindow.isDestroyed()) {
                _mainWindow.webContents.send('etl:job:updated', inst);
            }
        });
    }
}

function setup(ipcMain_) {
    if (!V2_ENABLED) return;

    /** 创建任务 */
    ipcMain.handle('db:etl:job:create', async (event, { task } = {}) => {
        const session = auth.getSession();
        if (!session) return { ok: false, message: '未登录' };
        if (!task || !task.source || !task.target) return { ok: false, message: '任务参数不完整' };

        // 在主进程展开连接信息（含解密密码），worker 进程无需 require store/secrets
        const resolved = etl.resolveTask({ ...task, _user: session.username });
        if (!resolved.ok) return { ok: false, message: resolved.message };

        const runId = jobManager.createJob(resolved.task);
        return { ok: true, runId };
    });

    /** 取消任务 */
    ipcMain.handle('db:etl:job:cancel', async (event, { runId } = {}) => {
        if (!runId) return { ok: false, message: 'runId 不能为空' };
        return jobManager.cancelJob(runId);
    });

    /** 列出任务 */
    ipcMain.handle('db:etl:job:list', async (event, { limit } = {}) => {
        return jobManager.listJobs(limit || 50);
    });

    /** 单任务详情 */
    ipcMain.handle('db:etl:job:detail', async (event, { runId } = {}) => {
        if (!runId) return null;
        return jobManager.getJob(runId);
    });
}

/** 在 V2 模式下拦截 db:etl:run，改为异步任务化（dryRun 仍同步） */
async function handleRunV2(event, { task } = {}) {
    if (!V2_ENABLED) return null; // 返回 null 表示让 dbHandler 继续走旧路径

    const options = (task && task.options) || {};
    if (options.dryRun) return null; // dryRun 同步执行，不需要任务化

    // 正式执行：委托给 jobManager
    const session = auth.getSession();
    if (!session) return { ok: false, message: '未登录' };

    const resolved = etl.resolveTask({ ...task, _user: session.username });
    if (!resolved.ok) return { ok: false, message: resolved.message };

    const runId = jobManager.createJob(resolved.task);
    return { ok: true, async: true, runId };
}

module.exports = { setup, handleRunV2, V2_ENABLED };

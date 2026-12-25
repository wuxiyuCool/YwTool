/**
 * 资源加载器：把「加载中 / 成功 / 失败」三态与竞态防护收进一处
 * ------------------------------------------------------------------
 * 解决的 bug 类：
 *   1. 旧代码手写 try/catch + emptyRow(加载失败) + loadingRow(加载中)，
 *      全项目 20+ 处，各写各的，漏一处就是一个静默失败。
 *   2. 快速连点「刷新」或快速切换筛选条件时，先发的慢请求会覆盖
 *      后发的快请求，界面停在过期数据上（竞态）。旧代码无防护。
 *
 * 用法：
 *   const hosts = resource(() => api.hosts.list());
 *   await hosts.load();               // 三态自动维护
 *   table.update({ rows: hosts.data, loading: hosts.loading, error: hosts.error });
 */

export function resource(loader, { initial = null } = {}) {
    let data = initial;
    /* 初始即「加载中」：页面创建 resource 后到 load() 落地之间，
       表格若按 loading=false 渲染会闪一下「暂无数据」。宁可多画一帧骨架屏。 */
    let loading = true;
    let error = null;
    let token = 0;          // 竞态防护：只有最后一次发起的请求能写回
    let disposed = false;
    const listeners = new Set();

    const notify = () => listeners.forEach(fn => {
        try { fn(api); } catch (e) { console.error('[resource] 订阅回调异常', e); }
    });

    const api = {
        get data() { return data; },
        get loading() { return loading; },
        get error() { return error; },
        get ok() { return !loading && !error; },

        /** 发起加载。并发调用时只有最后一次的结果会被采纳 */
        async load(...args) {
            const my = ++token;
            loading = true;
            error = null;
            notify();
            try {
                const result = await loader(...args);
                if (disposed || my !== token) return api;   // 已过期或已卸载：丢弃
                data = result;
                loading = false;
                notify();
            } catch (err) {
                if (disposed || my !== token) return api;
                error = err && err.message ? err.message : String(err);
                loading = false;
                notify();
            }
            return api;
        },

        /** 静默刷新：不清空旧数据、不显示加载态（用于轮询与后台更新） */
        async refresh(...args) {
            const my = ++token;
            try {
                const result = await loader(...args);
                if (disposed || my !== token) return api;
                data = result;
                error = null;
                loading = false;      // 首次就 refresh 时也要退出初始加载态，否则骨架屏永不消失
                notify();
            } catch (err) {
                if (disposed || my !== token) return api;
                error = err && err.message ? err.message : String(err);
                loading = false;
                notify();
            }
            return api;
        },

        /** 本地乐观更新（不等服务端） */
        patch(next) {
            data = typeof next === 'function' ? next(data) : next;
            notify();
        },

        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        dispose() { disposed = true; listeners.clear(); }
    };
    return api;
}

/**
 * 动作执行器：把「禁用按钮 → 调接口 → 提示 → 恢复按钮」收进一处
 * ------------------------------------------------------------------
 * 解决的 bug 类：
 *   旧代码手写 btn.disabled = true; btn.textContent = '执行中...'; try {...} finally {...}
 *   全项目几十处，漏掉 finally 就是按钮永久禁用（用户只能刷新页面）。
 *
 * 用法：
 *   const run = action({ button: btnEl, busyText: '保存中…', success: '已保存' });
 *   await run(() => api.hosts.save(payload));
 */
export function action({ button = null, busyText = null, success = null, fail = '操作失败', onDone = null } = {}) {
    let busy = false;
    return async fn => {
        if (busy) return { ok: false, skipped: true };
        busy = true;
        const prevText = button ? button.textContent : null;
        if (button) { button.disabled = true; if (busyText) button.textContent = busyText; }
        let result;
        try {
            result = await fn();
        } catch (err) {
            result = { ok: false, message: (err && err.message) || String(err) };
        } finally {
            busy = false;
            if (button) { button.disabled = false; if (busyText) button.textContent = prevText; }
        }
        const ok = !!(result && (result.ok === true || result.ok === undefined && !result.message));
        if (onDone) { try { onDone(result, ok); } catch (e) { console.error('[action] onDone 异常', e); } }
        return { ok, result, message: ok ? success : ((result && result.message) || fail) };
    };
}

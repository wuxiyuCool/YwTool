/**
 * 页面生命周期：卸载清理 + 导航令牌
 * ------------------------------------------------------------------
 * 解决的 bug 类：
 *   1. 旧 router 只 mount 不 unmount。页面里的模块级 let（编辑态、过滤词）、
 *      定时器、document 级监听在切页后全部残留，回到页面带着上次的编辑态。
 *   2. 慢页面的 mount 还没跑完就被切走时，它的续写会把旧页面的 DOM
 *      写进新页面（两个页面的渲染互相污染）。
 *
 * 用法（router.js）：
 *   const life = createLifecycle();
 *   const token = life.begin();
 *   await life.leave();                       // 卸上一页
 *   if (!life.isCurrent(token)) return;       // 卸载期间又被切走 → 本次作废
 *   const cleanup = await page.mount(root);
 *   await life.settle(token, { cleanup, unmount: page.unmount });
 */

export function createLifecycle() {
    let token = 0;
    let active = null;      // 当前页面的清理函数

    const run = async fn => {
        if (typeof fn !== 'function') return;
        try { await fn(); } catch (e) { console.error('[page] 清理失败', e); }
    };

    return {
        /** 开始一次导航，返回本次令牌 */
        begin() { return ++token; },

        /** 令牌是否仍然有效（期间没有更新的导航发起） */
        isCurrent(t) { return t === token; },

        /** 卸载当前页面。幂等：没有活跃页面时安全返回 */
        async leave() {
            const fn = active;
            active = null;
            await run(fn);
        },

        /**
         * mount 完成后登记清理。
         * 令牌已过期（mount 期间被切走）→ 立刻执行 cleanup，不登记，返回 false；
         * 否则登记「先 cleanup 再 unmount」，返回 true。
         */
        async settle(t, { cleanup = null, unmount = null } = {}) {
            if (t !== token) { await run(cleanup); return false; }
            active = async () => { await run(cleanup); await run(unmount); };
            return true;
        },

        get hasActive() { return !!active; }
    };
}

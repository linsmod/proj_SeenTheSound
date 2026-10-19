'use strict';

/* ============================================================
 * Views —— 面板视图注册表（content/Views/，一个视图一个文件）
 *
 * 与 VIEW_IMPL 的分工：VIEW_IMPL（dsp-lab 内联）放页面强耦合的三个基础视图
 * （dsplistview/dspview/fnview）；本目录放"机制可视化"这类独立视图，往外迁的时候
 * 逐个搬进来。注册表约定与 VIEW_IMPL 同形，另加两个生命周期钩子：
 *
 *   registerView({
 *     id: 'capview',
 *     mount(p)   → 实例；建 DOM、登记画布
 *     tick(inst) 每帧、**每个实例一次**（页面主循环调用）→ 实例自己判断
 *                el.hidden / isConnected 决定画不画
 *     destroy(p, inst) → 释放（DOM 由 paneDetach 统一清）
 *   })
 *
 * **实例集归本注册表管**：宿主一律走 Views.mount / Views.destroy，不要直接
 * 调 V.mount —— 那样实例就没人记账了。视图过去各自维护一份模块级 LIVE 数组
 * （capview / dspeditview / textview），于是"重挂摘旧实例""destroy 摘自己"
 * 这类记账在三个文件里各写一遍，还各有一种近似但不等价的写法（按 p 扫 /
 * 按实例 indexOf / 忘了摘）。现在只剩这一份，且 key 就是实例本身。
 *
 * 页面接线（dsp-lab.html）：viewerOf 对目录键读 DIR_META.viewtype；
 * 目录的 .dirlist 里写 "dir: <viewtype>" 指到这里；主循环里 Views.tick()。
 * ============================================================ */

(function () {
    const Views = (window.Views = window.Views || {});
    const REG = new Map();
    const INSTS = new Map();      // viewId → 实例数组（稳定数组，不在遍历中重建）

    Views.registerView = function (v) {
        if (!v || !v.id || typeof v.mount !== 'function') throw new Error('registerView: 需要 id 与 mount()');
        try {
            const cs = document.currentScript;
            v.srcFile = v.srcFile || ((cs && cs.src) ? cs.src.split('/').pop() : '');
        } catch (e) { v.srcFile = v.srcFile || ''; }
        if (REG.has(v.id)) console.warn('[Views] 覆盖注册同名视图: ' + v.id);
        REG.set(v.id, v);
        return v;
    };

    Views.get = (id) => REG.get(id) || null;
    Views.all = () => Array.from(REG.values());

    // 挂载并登记。返回的实例就是宿主要存进 p._vi 的东西。
    Views.mount = function (v, p) {
        const inst = v.mount(p);
        // 没实例的视图（纯列表）不记账；**async mount 返回的是 Promise**，那不是实例 ——
        // 记账等于往实例集里塞一个既没有 .p、也没有 destroy 能摘的垃圾（会一直长）。
        if (inst == null || typeof inst.then === 'function') return inst;
        let list = INSTS.get(v.id);
        if (!list) INSTS.set(v.id, list = []);
        // 同一个 p 只留一个实例：重挂前摘掉旧的。视图不必各自记着这件事 ——
        // 以前 capview / dspeditview 各写一遍，且 textview 干脆没写。
        for (let i = list.length - 1; i >= 0; i--) if (list[i] && list[i].p === p) list.splice(i, 1);
        list.push(inst);
        return inst;
    };

    // 摘除并回调视图的 destroy。先摘后调：视图的 destroy 里不该再看见自己。
    Views.destroy = function (v, p, inst) {
        const list = INSTS.get(v.id);
        const i = list ? list.indexOf(inst) : -1;
        if (i >= 0) list.splice(i, 1);
        if (typeof v.destroy === 'function') {
            try { v.destroy(p, inst); } catch (e) { console.warn('[view:' + v.id + '] destroy 失败', e); }
        }
    };

    // 每帧：对每个视图的**每个实例**各调一次 tick(inst)。
    // 复制一份再遍历：回调里 mount/destroy 会改 INSTS。
    Views.tick = function () {
        for (const v of REG.values()) {
            if (typeof v.tick !== 'function') continue;
            const list = INSTS.get(v.id);
            if (!list || !list.length) continue;
            for (const inst of list.slice()) {
                try { v.tick(inst); } catch (e) { console.warn('[view:' + v.id + '] tick 失败', e); }
            }
        }
    };
})();

'use strict';

/* ============================================================
 * _bufpack —— 视图共用的「缓冲 → 图表 view」打包（content/Views/ 内部件，**不注册视图**）
 *
 * 为什么要有这一层：缓冲的"画法"不在缓冲里，而在渲染器（ChartRenderers）里 ——
 * 渲染器只吃一种形状（out/ringMap/chartCount/rows/cols/colors/notes/dims），
 * 数据面（bufview）和采集会话卡（capview 的派生缓冲）都要喂同一种东西。
 * 于是打包只写一份，两边都调它：**加一种画法不用改两个视图**。
 *
 * 用法：const P = window.DSPBufPack;（页面在 Views.js 之后、各视图之前载入本文件）
 *   P.fit(cv)                 量宽建位图（宿主门面缺席也能退化工作）
 *   P.view(b, w, h, env)      一路 vec12 缓冲 → 与链输出同构的 view
 *   P.wave(b, w, h)           自管环（wave.pcm）→ 单行 view
 * ============================================================ */

(function () {
    const P = (window.DSPBufPack = window.DSPBufPack || {});
    const H = () => window.dspHost;

    // 量 CSS 宽 → 建位图（与列表卡的画布同一套口径）。宿主门面不在时退回可用宽度，
    // 视图不该因为少一个门面就白屏。
    P.fit = function (cv) {
        const h = H();
        if (h && typeof h.fitCanvas === 'function') return h.fitCanvas(cv, cv._h);
        const w = Math.max(80, Math.round(cv.getBoundingClientRect().width || 320));
        cv.width = w; cv.height = cv._h;
        return w;
    };

    // 一路 vec12 缓冲（channels × n，通道主序 pc*n + idx）→ 与链输出同构的 view。
    // dims 直接沿用 Buffer 的契约（L2 命名轴），渲染器据此决定标签轴。
    P.view = function (b, w, h, env) {
        return {
            w, h, out: b.buf, ringMap: env.ringMap(), chartCount: b.n,
            rows: b.channels, cols: b.n, colors: env.SEMI_RGB, notes: env.NOTE_NAMES,
            dims: b.dims || null,
        };
    };

    // wave.pcm：自管环按游标排成"旧→新"，±1 平移到 0..1（0.5 = 中线），单行 view。
    // 两个数组按缓冲缓存：50Hz × 多张卡，逐帧新建等于每帧扔一次垃圾。
    const RING = new WeakMap();
    P.wave = function (b, w, h) {
        const n = b.ring ? b.ring.length : 0;
        if (!n) return null;
        let st = RING.get(b);
        if (!st || st.idm.length !== n) {
            st = { idm: new Uint16Array(n), out: new Float32Array(n) };
            for (let i = 0; i < n; i++) st.idm[i] = i;
            RING.set(b, st);
        }
        const out = st.out;
        for (let i = 0; i < n; i++) out[i] = (b.ring[(b.w + i) % n] + 1) / 2;
        return { w, h, out, ringMap: st.idm, chartCount: n, rows: 1, cols: n, colors: [[74, 224, 255]], notes: null };
    };
})();

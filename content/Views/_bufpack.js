'use strict';

/* ============================================================
 * _bufpack —— 视图共用的「缓冲 → 图表 view」打包（content/Views/ 内部件，**不注册视图**）
 *
 * 为什么要有这一层：缓冲的"画法"不在缓冲里，而在渲染器（ChartRenderers）里 ——
 * 渲染器只吃一种形状（out/ringMap/rows/cols/colors/ax/strideRow/strideCol）。
 * 现在画缓冲的地方只有会话卡（capview 的派生缓冲）；打包仍单独放这儿，
 * 是因为"缓冲 → 图表 view"是**缓冲的契约**，不是某个视图的实现细节：
 * 以后缓冲真按会话分叉、或再出现第二个画它的地方，接上就行，不用把这段抄一遍。
 *
 * 用法：const P = window.DSPBufPack;（页面在 Views.js 之后、各视图之前载入本文件）
 *   P.fit(cv)                 量宽建位图（宿主门面缺席也能退化工作）
 *   P.view(b, w, h, env)      缓冲 → view；帧域/自管环由 b.present 决定，调用方不判断
 *   P.rendererOf(b)           这块缓冲该用哪个渲染器（也是 b.present 声明的）
 *   P.windowSec(b, page)      这块缓冲的时间窗（秒）；帧域的列数/帧率由页面给
 * ============================================================ */

(function () {
    const P = (window.DSPBufPack = window.DSPBufPack || {});
    const H = () => window.dspHost;
    const present = (b) => (window.Buffers && window.Buffers.present ? window.Buffers.present(b) : { renderer: 'heatmap', window: 'frame' });

    // 量 CSS 宽 → 建位图（与列表卡的画布同一套口径）。宿主门面不在时退回可用宽度，
    // 视图不该因为少一个门面就白屏。
    P.fit = function (cv) {
        const h = H();
        if (h && typeof h.fitCanvas === 'function') return h.fitCanvas(cv, cv._h);
        const w = Math.max(80, Math.round(cv.getBoundingClientRect().width || 320));
        cv.width = w; cv.height = cv._h;
        return w;
    };

    // 自管环（样本域）：按游标排成"旧→新"，±1 平移到 0..1（0.5 = 中线），单行 view。
    // 两个数组按缓冲缓存：50Hz × 多张卡，逐帧新建等于每帧扔一次垃圾。
    const RING = new WeakMap();
    function ringView(b, w, h) {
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
        return { w, h, out, ringMap: st.idm, rows: 1, cols: n, colors: [[74, 224, 255]],
                 strideRow: n, strideCol: 1 };            // 单行、顺序扫（0.5 = 中线）
    }

    /* 缓冲 → view 的**唯一**入口。哪种形态由缓冲自己声明（b.present.window），
     * 调用方不判断、也不该判断 —— 过去 capview 按 b.ring 分流，而 b.ring 只是
     * "有没有声明 layout"的后果，是分配细节不是语义。 */
    P.view = function (b, w, h, env) {
        if (present(b).window === 'ring') return ringView(b, w, h);
        return {
            w, h, out: b.buf, ringMap: env.ringMap(),
            rows: b.channels, cols: b.n, colors: env.SEMI_RGB,
            // 轴直接沿用 Buffer 的契约；12 音级轴补上行名（行名属于轴，不属于 view）
            ax: withPitchLabels(b.ax, env.NOTE_NAMES),
            strideRow: b.n, strideCol: 1,                  // b.buf 是通道主序 pc*n+idx
        };
    };
    P.rendererOf = (b) => present(b).renderer;
    P.windowKind = (b) => present(b).window;
    // 时间窗：样本域缓冲自己全知道（环长/抽取率）；帧域的列数与帧率是**页面的时钟**，
    // 缓冲不知道 —— 所以那一项由调用方给。时间基只有这一个实现，别再各写一份。
    P.windowSec = (b, page) => {
        if (!b) return NaN;
        if (present(b).window === 'ring') return (b.ring ? b.ring.length / b.hz : NaN);
        return (page && page.CHART_N && page.CHART_HZ) ? page.CHART_N / page.CHART_HZ : NaN;
    };
})();

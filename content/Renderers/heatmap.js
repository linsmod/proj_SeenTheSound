'use strict';

/* ============================================================
 * heatmap —— 热图：rows × 窗口列 的矩阵着色
 *
 * 行按 colors[pc] 着色、亮度编码值（0.12 底亮 + 0.88 值亮）——暗底上 0 值可辨、
 * 满值醒目。列 = 时间（配合 ringMap，右端 = 最新）。任何"通道 × 帧"的环都适用：
 * 链输出（12 音级）与缓冲（原始数据）同构，渲染器不关心数据是谁的。
 * ============================================================ */

(function () {
    const R = window.ChartRenderers;

    R.register({
        id: 'heatmap',
        label: '热图',
        draw(ctx, v) {
            const W = v.w, H = v.h;
            ctx.fillStyle = '#0a1022';
            ctx.fillRect(0, 0, W, H);
            const cw = W / v.chartCount, rh = H / v.rows;
            // 步距由打包方声明（默认行主序）：逻辑 [行, 列] 在内存里怎么摆是 view 的事，
            // 渲染器只按 stride 取数，不假设 out[pc*cols+i]。
            const { sr: sR, sc: sC } = R.strides(v);
            for (let p = 0; p < v.chartCount; p++) {
                const i = v.ringMap[p] * sC;                    // 窗口位 → 绝对下标
                for (let pc = 0; pc < v.rows; pc++) {
                    const val = Math.max(0, Math.min(1, v.out[pc * sR + i]));
                    const c = v.colors[pc];
                    const k = 0.12 + 0.88 * val;
                    ctx.fillStyle = `rgb(${(c[0] * k) | 0},${(c[1] * k) | 0},${(c[2] * k) | 0})`;
                    ctx.fillRect(p * cw, pc * rh, Math.ceil(cw), Math.ceil(rh) - 1);
                }
            }
        },
    });
})();

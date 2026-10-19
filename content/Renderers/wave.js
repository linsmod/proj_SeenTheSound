'use strict';

/* ============================================================
 * wave —— 波形：时间序列单迹（多通道取均值迹）
 *
 * pcm 单通道时就是波形本身；vec12 输入取 12 通道均值（看整体幅度包络）。
 * 值域按 0..1 画（0.5 = 中线）：±1 的波形在打包 view 时先做 (v+1)/2 平移。
 * ============================================================ */

(function () {
    const R = window.ChartRenderers;

    R.register({
        id: 'wave',
        label: '波形',
        draw(ctx, v) {
            const geo = R.drawFrame(ctx, v);
            const { padL, padT, iw, ih } = geo;
            const n = v.chartCount;
            const { sr: sR, sc: sC } = R.strides(v);

            ctx.strokeStyle = 'rgba(74,224,255,0.9)';
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            for (let p = 0; p < n; p++) {
                const i = v.ringMap[p] * sC;
                let s = 0;
                for (let pc = 0; pc < v.rows; pc++) s += Math.max(0, Math.min(1, v.out[pc * sR + i]));
                const val = s / v.rows;
                const x = padL + iw * (p / Math.max(1, n - 1));
                const y = padT + ih * (1 - val);
                if (p) ctx.lineTo(x, y); else ctx.moveTo(x, y);
            }
            ctx.stroke();
        },
    });
})();

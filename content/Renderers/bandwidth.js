'use strict';

/* ============================================================
 * bandwidth —— 带宽条带：整窗 min..max 连成一个闭合形状，一条纯色
 *
 * 和 wave.js 是同一个思路，只是归约不同：
 *   wave      12 行取均值 → 一条迹 → 一个颜色
 *   bandwidth 12 行取 min/max → 一条带 → 一个颜色
 * 所以这里不按行画 12 条：每个像素列把**整窗所有行**扫一遍取 min 和 max，
 * max 线左→右、min 线右→左走一圈，closePath 闭合，填成一个颜色的条带。
 * 只有一条形状，就没有半透明叠加的脏色问题（同 bars.js 的车道不重叠是一个道理）。
 *
 * 两个必须处理的边界：
 *   1. 采样比像素稀（chartCount < 每行列数）时，大量列取不到采样点。
 *      不丢列 —— 改取最近的采样，否则条带会缺头少尾、只剩台阶状残块。
 *   2. min == max（静音/暂停/恒定值）时多边形面积为 0，fill 什么都不画。
 *      所以给每列留 1px 的最小厚度：平的时候也留一条 1px 实线在 min/max 上。
 * ============================================================ */

(function () {
    const R = window.ChartRenderers;

    R.register({
        id: 'bandwidth',
        label: '带宽',
        draw(ctx, v) {
            const geo = R.drawFrame(ctx, v);
            const padL = geo.padL, padT = geo.padT, iw = geo.iw, ih = geo.ih;
            const yOf = (val) => padT + ih * (1 - Math.max(0, Math.min(1, val)));

            const cols = Math.max(1, Math.round(iw));   // 每像素列 = 一组 min/max
            const step = v.chartCount / cols;           // 每列平均装几个采样点
            const { sr: sR, sc: sC } = R.strides(v);
            const top = new Float32Array(cols), bot = new Float32Array(cols);
            let first = -1, pmn = 0, pmx = 0;           // 首个有效列 / 上一列的 min,max

            for (let ci = 0; ci < cols; ci++) {
                let p0 = Math.floor(ci * step);
                let p1 = Math.min(v.chartCount, Math.floor((ci + 1) * step));
                if (p1 <= p0) {                         // 这列不足 1 个采样：取最近的
                    p0 = Math.min(v.chartCount - 1, Math.round(ci * step));
                    p1 = p0 + 1;
                }
                let mn = Infinity, mx = -Infinity;
                for (let pc = 0; pc < v.rows; pc++) {   // 整窗所有行一起扫：一条带，不是一堆带
                    const base = pc * sR;
                    for (let p = p0; p < p1; p++) {
                        const val = v.out[base + v.ringMap[p] * sC];
                        if (val < mn) mn = val;
                        if (val > mx) mx = val;
                    }
                }
                if (mn === Infinity) {                  // 整列 NaN：沿用上一列，上下沿才成对
                    if (first < 0) continue;
                    mn = pmn; mx = pmx;
                } else {
                    if (first < 0) first = ci;
                    pmn = mn; pmx = mx;
                }
                const yT = yOf(mx), yB = yOf(mn);
                top[ci] = yT;
                bot[ci] = Math.max(yB, yT + 1);          // 最小 1px：min==max 时也画得出来
            }
            if (first < 0) return;                      // 整窗没数据：留空，不画垃圾

            // 一个闭合形状：max 线左→右 + min 线右→左
            ctx.beginPath();
            ctx.moveTo(padL + first, top[first]);
            for (let ci = first + 1; ci < cols; ci++) ctx.lineTo(padL + ci, top[ci]);
            for (let ci = cols - 1; ci > first; ci--) ctx.lineTo(padL + ci, bot[ci]);
            ctx.lineTo(padL + first, bot[first]);
            ctx.closePath();
            ctx.fillStyle = 'rgba(74,224,255,0.30)';
            ctx.fill();

            // 两条边各描一遍：max 线（上）、min 线（下）
            ctx.strokeStyle = 'rgba(74,224,255,0.95)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(padL + first, top[first]);
            for (let ci = first + 1; ci < cols; ci++) ctx.lineTo(padL + ci, top[ci]);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(padL + first, bot[first]);
            for (let ci = first + 1; ci < cols; ci++) ctx.lineTo(padL + ci, bot[ci]);
            ctx.stroke();
        },
    });
})();
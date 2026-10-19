'use strict';

/* ============================================================
 * ChartRenderers —— 图表渲染器注册表（content/Renderers/，一个渲染器一个文件）
 *
 * 契约：renderer = { id, label, draw(ctx, view) }
 *   view 由页面打包（makeView）：
 *     { w, h, out, ringMap, colors,
 *       ax: [{name:'ch',size:12,labels:['C',…]},…],  ← 命名轴（行名挂在轴上）
 *       rows, cols,                                 ← 逻辑形状（由轴推出）
 *       strideRow, strideCol }                      ← 内存摆放：out[r*strideRow + c*strideCol]
 *   渲染器只吃 view，不摸任何全局 —— 这是"组件化"的核心约束。
 *   **步距是 view 声明的，不是渲染器假设的**：逻辑 [行,列] 与内存摆法是两件事
 *   （转置布局只是把 strideRow/strideCol 对调），所以渲染器一律按 stride 取数。
 *   旧调用方没给 stride 时按行主序兜底（strideRow=cols, strideCol=1）。
 *
 * 页面侧的职责（注册表不碰 DOC / 存档）：
 *   ChartRenderers.onChange = (ch, id) => { 持久化 + 重绘 }
 * ============================================================ */

(function () {
    const R = (window.ChartRenderers = window.ChartRenderers || {});

    R.defaultId = 'line';
    R.map = {};

    // 行名来自轴：12 音级轴 = 音名，算子可改写成 min/max/delta，没有行名的轴给空串。
    // （渲染器因此不必知道"什么算 12 音级"，那是一条轴的属性，不是画布的属性。）
    R.rowLabel = function (v, i) {
        const a = v && v.ax;
        return (a && a[0] && a[0].labels && a[0].labels[i] != null) ? a[0].labels[i] : '';
    };

    // 步距兜底放一处：老调用方没给 stride 就按行主序（out[r*cols + c]）。
    // 给了 stride 的（makeView / P.view / P.wave）原样用，不做任何假设。
    R.strides = function (v) {
        return {
            sr: (v && v.strideRow != null) ? v.strideRow : v.cols,
            sc: (v && v.strideCol != null) ? v.strideCol : 1,
        };
    };

    R.register = function (r) {
        if (!r || !r.id || typeof r.draw !== 'function') throw new Error('register: 渲染器需要 { id, label, draw }');
        R.map[r.id] = r;
    };
    R.get = function (id) { return R.map[id] || R.map[R.defaultId] || null; };
    R.ids = function () { return Object.keys(R.map); };
    R.next = function (id) {
        const ids = R.ids();
        const i = ids.indexOf(R.get(id).id);
        return ids[(i + 1) % ids.length];
    };

    // 切换：写回图表对象 → 通知页面（持久化 + 重绘是页面的职责）
    R.setOnChart = function (ch, id) {
        ch.render = R.get(id).id;
        if (typeof R.onChange === 'function') R.onChange(ch, ch.render);
    };

    // 播放按钮左边的模式切换钮：文案 = 当前渲染器，点击循环下一个
    /* 渲染方式切换按钮。只有 _chartpane 的 foot 会用（它挂在那一层，click/dblclick
 * 都被 foot 挡住了）。**别拿到别处用** —— 那边若不在 foot 里，click 会照常冒泡上去。 */
    R.makeModeButton = function (ch) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'pb';
        const sync = () => {
            const cur = R.get(ch.render);
            b.textContent = cur.label;
            b.title = '渲染方式：' + cur.label + '（点击切换为' + R.get(R.next(ch.render)).label + '）';
        };
        b.addEventListener('click', () => { R.setOnChart(ch, R.next(ch.render)); sync(); });
        sync();
        return b;
    };

    /* 共享底图：背景 + 横向网格 + 0/0.5/1 刻度。返回几何参数给渲染器继续画。
     * 只要底色不要坐标系（表格类渲染器）→ R.clear；只要几何 → R.frameGeo。 */
    R.BG = '#0a1022';
    R.frameGeo = function (v) {
        const padL = 14, padR = 4, padT = 5, padB = 12;
        return { padL, padR, padT, padB, iw: v.w - padL - padR, ih: v.h - padT - padB };
    };
    R.clear = function (ctx, v) {          // 画布不会自己清：不调 drawFrame 就得自己铺底色
        ctx.fillStyle = R.BG;
        ctx.fillRect(0, 0, v.w, v.h);
    };
    R.drawFrame = function (ctx, v) {
        const g = R.frameGeo(v);
        const W = v.w, H = v.h, padL = g.padL, padR = g.padR, padT = g.padT, ih = g.ih;
        ctx.fillStyle = R.BG;
        ctx.fillRect(0, 0, W, H);
        ctx.font = '9px sans-serif';
        ctx.textAlign = 'left';
        for (let vv = 0; vv <= 1.001; vv += 0.25) {
            const y = Math.round(padT + ih * (1 - vv)) + 0.5;
            ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y);
            ctx.strokeStyle = (vv === 0 || vv === 1) ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.06)';
            ctx.lineWidth = 1; ctx.stroke();
            if (vv === 0 || vv === 0.5 || vv === 1) {
                ctx.fillStyle = 'rgba(114,134,173,0.65)';
                ctx.fillText(vv.toFixed(1), 2, y + 3);
            }
        }
        return g;
    };
})();

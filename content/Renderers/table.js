'use strict';

/* ============================================================
 * table —— 数值表：矩阵窗口摊成 Excel 式的网格
 *
 * 默认摆法：**行 = 帧内那根轴**（12 音级 → C…B；40 个 bin → 无名），
 * **列 = 时间**，最右 = 最新。行头列头都写出来：
 *   行头 = 轴上的行名（12 音级轴是音名，算子可改写成 min/max/delta）
 *   列头 = 相对现在的秒数（-4.0s … 0.0s；格子太窄就隔几个写一个）
 *
 * 什么时候转置（T）：**帧内轴只剩 1~2 行的时候**。那时按默认摆法会得到
 * 1~2 行 × N 列的细长条 —— 时间轴被挤成横着的一排，读不出"随时间怎么变"；
 * 转过来变成 N 行 × 1~2 列，一列一个信号、从上往下读时间线，一眼看完。
 *   12 音级（12 行）→ 不转：行数够，纵向列表本来就比横向好读
 *   bin 多的链（几十行）→ 不转：转了行数爆炸，反而更糟
 *   MinMaxBand（min/max 两行）、标量（1 行）→ 转
 *
 * 与 bars/line/bandwidth 的分工：那三个是"看形状"，这里是"查数值" ——
 * 所以有边框、有表头、数字精确到两位；0/0.5/1 那种刻度**不画**
 * （那是值↔像素的映射，表格用不上）。
 *
 * 画不下怎么办：先压行高（下限 6px），压到下限仍放不下就只画放得下的，
 * 并在末行标出还差几行 —— 静默截断会让人以为数据就这么多。
 * ============================================================ */

(function () {
    const R = window.ChartRenderers;

    // 两个渲染器共用一张表（同一文件注册两个，与 TopK.js 出 TopK/TopKWin/TopKBatch 同做法）：
    //   wantCols = 0 → 铺满时间列；= 1 → 只留最新一列（单帧表，不转置）
    function drawTable(ctx, v, wantCols) {
        R.clear(ctx, v);                              // 只铺底色，不画坐标系
        const geo = R.frameGeo(v);
        const padL = geo.padL, padT = geo.padT, iw = geo.iw, ih = geo.ih;

        const frame = Math.max(1, v.rows);             // 帧内轴的行数
        const lastP = Math.max(0, v.cols - 1);
        const hz = v.hz || 0;                          // 列头换算秒数用；没有就退回帧号

        // 小画布（列表缩略图）把表头和行头让掉，先保证数据格
        const small = ih < 84 || iw < 170;
        const HDR = small ? 9 : 12, GUT = small ? 18 : 34;
        const availH = Math.max(6, ih - HDR);

        // 摆法：行/列各是什么角色，由 T 决定
        const T = wantCols === 0 && frame <= 2;        // 少行 → 转置
        const fitCols = Math.max(1, Math.floor((iw - GUT) / (small ? 20 : 28)));
        const fitRows = Math.max(1, Math.floor(availH / 14));
        const rowsWant = T ? Math.min(v.cols, fitRows) : frame;
        const colsWant = T ? frame
            : Math.min(v.cols, wantCols > 0 ? wantCols : fitCols);

        const rh = Math.max(6, availH / rowsWant);
        const rows = Math.max(1, Math.min(rowsWant, Math.floor(availH / rh)));
        const cols = Math.max(1, colsWant);
        const cw = (iw - GUT) / cols;
        const x0 = padL + GUT, y0 = padT + HDR;
        const one = cols === 1;                        // 只有一列：格子宽 → 字可以大
        const fs = one ? Math.max(9, Math.min(18, Math.round(rh * 0.62)))
            : (small ? 7 : (rh >= 13 ? 10 : (rh >= 10 ? 9 : 8)));

        const LINE = 'rgba(255,255,255,0.10)';
        const HEAD = 'rgba(150,168,200,0.90)';
        const NOW = 'rgba(255,255,255,0.055)';
        const NEUTRAL = [150, 168, 200];

        // ---- 取值 / 取名：只在这里体现"行列谁是时间、谁是帧内轴" ----
        const timeOf = (i, n) => lastP - (n - 1 - i);              // i=0 最老 … i=n-1 最新
        // 小数位跟着跨时长短走：12 列 @50Hz 只跨 0.22s，一位小数会满屏 "-0.2s" 分不出列
        const spanN = Math.max(0, (T ? rows : cols) - 1);
        const dec = (hz && (spanN / hz) < 1) ? 2 : 1;
const timeText = (p) => (hz ? ((p - lastP) / hz).toFixed(dec) + 's' : String(p));
        const LABELS = (v.ax && v.ax[0]) ? v.ax[0].labels : null;
        const frameLab = (f) => (LABELS && LABELS[f] != null) ? LABELS[f] : '';
        const frameRGB = (f) => ((v.colors && v.colors[f]) ? v.colors[f] : NEUTRAL);
        const { sr: sR, sc: sC } = R.strides(v);
        // 屏幕格 (r,c) → 值；越界（窗口装不下的旧帧）给 null
        const cell = (r, c) => {
            const p = T ? timeOf(r, rows) : timeOf(c, cols);
            const f = T ? c : r;
            if (p < 0) return null;
            const raw = v.out[f * sR + v.ringMap[p] * sC];
            return Math.max(0, Math.min(1, isFinite(raw) ? raw : 0));
        };
        const isNow = (r, c) => (T ? r === rows - 1 : c === cols - 1);

        // ---- 表头行：未转置=时间的秒数，转置=帧内轴的名字 ----
        if (HDR >= 9) {
            ctx.font = '8px sans-serif';
            const every = cw < 24 ? Math.ceil(24 / cw) : 1;
            for (let c = 0; c < cols; c++) {
                if (T) {
                    const lab = frameLab(c);
                    if (!lab) continue;
                    ctx.textAlign = 'center';
                    ctx.fillStyle = `rgba(${frameRGB(c).join(',')},0.9)`;
                    ctx.fillText(String(lab), x0 + cw * (c + 0.5), padT + HDR / 2);
                } else {
                    const p = timeOf(c, cols);
                    if (p < 0 || (cols - 1 - c) % every !== 0) continue;
                    ctx.textAlign = 'center';
                    ctx.fillStyle = (c === cols - 1) ? 'rgb(200,224,255)' : HEAD;
                    ctx.fillText(timeText(p), x0 + cw * (c + 0.5), padT + HDR / 2);
                }
            }
        }

        // ---- 表体（裁剪：压到下限仍放不下的部分不画到画布外） ----
        const bodyH = Math.min(rows * rh, availH);
        ctx.save();
        ctx.beginPath();
        ctx.rect(padL - 0.5, y0 - 0.5, iw + 1, bodyH + 1);
        ctx.clip();

        ctx.font = fs + 'px monospace';
        for (let r = 0; r < rows; r++) {
            const cy = y0 + rh * (r + 0.5);
            const rc = T ? NEUTRAL : frameRGB(r);       // 转置后行是时间，不该染成某根轴的颜色
            if (r % 2 === 1) {                          // 隔行浅底，长表不串行
                ctx.fillStyle = 'rgba(255,255,255,0.022)';
                ctx.fillRect(x0, y0 + rh * r, cw * cols, rh);
            }
            if (!T && v.colors && v.colors[r]) {       // 行头带一点行色，和折线图对得上
                ctx.fillStyle = `rgba(${rc.join(',')},0.10)`;
                ctx.fillRect(padL - 0.5, y0 + rh * r, GUT, rh);
            }
            // 行头
            const lab = T ? timeText(timeOf(r, rows)) : frameLab(r);
            if (lab) {
                ctx.textAlign = 'right';
                ctx.fillStyle = T ? HEAD : `rgba(${rc.join(',')},0.95)`;
                ctx.fillText(String(lab), x0 - 3, cy);
            }
            for (let c = 0; c < cols; c++) {
                const val = cell(r, c);
                if (val === null) continue;
                const now = isNow(r, c);
                if (now && !(one && !T)) {             // 最新帧提亮；单帧表它就是全部，不用提亮
                    ctx.fillStyle = NOW;
                    ctx.fillRect(x0 + cw * c, y0 + rh * r, cw, rh);
                }
                ctx.textAlign = 'center';
                ctx.fillStyle = now
                    ? `rgb(${(T ? frameRGB(c) : rc).join(',')})`
                    : (T ? 'rgba(190,208,235,0.80)' : 'rgba(190,208,235,0.80)');
                ctx.fillText(val.toFixed(2), x0 + cw * (c + 0.5), cy);
            }
        }

        // 放不下的行：明说，别让人以为数据就这么多
        if (rows < rowsWant) {
            ctx.textAlign = 'right';
            ctx.fillStyle = HEAD;
            ctx.font = '8px sans-serif';
            ctx.fillText(`↓还差 ${rowsWant - rows} 行`, padL + iw, y0 + bodyH - 6);
        }
        ctx.restore();

        // ---- 边框：外框 + 行线/列线（Excel 的格子线） ----
        ctx.strokeStyle = LINE;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL + 0.5, padT + 0.5); ctx.lineTo(padL + iw + 0.5, padT + 0.5);   // 上沿
        ctx.moveTo(x0 - 0.5, y0 - 0.5); ctx.lineTo(x0 - 0.5, y0 + bodyH + 0.5);        // 行头分隔
        ctx.moveTo(padL + iw + 0.5, padT + 0.5); ctx.lineTo(padL + iw + 0.5, y0 + bodyH + 0.5);
        ctx.moveTo(padL + 0.5, y0 + bodyH + 0.5); ctx.lineTo(padL + iw + 0.5, y0 + bodyH + 0.5);   // 下沿
        for (let c = 1; c < cols; c++) {
            const x = Math.round(x0 + cw * c) + 0.5;
            ctx.moveTo(x, y0 - 0.5); ctx.lineTo(x, y0 + bodyH + 0.5);
        }
        for (let r = 1; r < rows; r++) {
            const y = Math.round(y0 + rh * r) + 0.5;
            ctx.moveTo(x0 - 0.5, y); ctx.lineTo(padL + iw + 0.5, y);
        }
        ctx.stroke();
    }

    R.register({
        id: 'table',
        label: '数值表',
        draw(ctx, v) { drawTable(ctx, v, 0); },          // 0 = 按宽度铺满时间列（少行时自动转置）
    });

    // 单帧表：只留最新一列，历史列一律不画 —— 链本身是逐帧量（标量 / min-max / 任意单值）时，
    // 时间列没有意义，留着只是把当前值挤成一条细缝。格子宽了字也更大。
    R.register({
        id: 'singleframe',
        label: '单帧',
        draw(ctx, v) { drawTable(ctx, v, 1); },
    });
})();
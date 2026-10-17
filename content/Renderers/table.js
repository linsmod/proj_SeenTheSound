'use strict';

/* ============================================================
 * table —— 数值表：矩阵窗口摊成 Excel 式的网格
 *
 * 一行 = 帧内那根轴上的一行（12 音级 → C…B；MinMaxBand → min/max；标量 → 1 行）
 * 一列 = 一个时刻，**最右 = 最新**。行头列头都写出来：
 *   列头 = 相对现在的秒数（-4.0s … 0.0s；格子太窄就隔几个写一个，免得挤成一团）
 *   行头 = v.rowLabels（值的 coords：音名，或算子自己声明的 min/max）
 *
 * 与 bars/line/bandwidth 的分工：那三个是"看形状"，这里是"查数值" ——
 * 所以有边框、有表头、数字精确到两位；反过来说，0/0.5/1 那种刻度**不画**
 * （那是值↔像素的映射，表格用不上）。
 *
 * 画不下怎么办：先压行高（下限 6px，再压就读不出来了），压到下限仍放不下就
 * 只画放得下的行，并在末行标出还差几行 —— 静默截断会让人以为数据就这么多。
 * ============================================================ */

(function () {
    const R = window.ChartRenderers;

    R.register({
        id: 'table',
        label: '数值表',
        draw(ctx, v) {
            R.clear(ctx, v);                              // 只铺底色，不画坐标系
            const geo = R.frameGeo(v);
            const padL = geo.padL, padT = geo.padT, iw = geo.iw, ih = geo.ih;

            const rows = Math.max(1, v.rows);
            const lastP = Math.max(0, v.chartCount - 1);
            const hz = v.hz || 0;                          // 列头换算秒数用；没有就退回帧号

            // 小画布（列表缩略图）把表头和行头让掉，先保证数据格
            const small = ih < 84 || iw < 170;
            const HDR = small ? 9 : 12, GUT = small ? 18 : 34;
            const cols = Math.min(v.chartCount, Math.max(1, Math.floor((iw - GUT) / (small ? 20 : 28))));
            const cw = (iw - GUT) / cols;
            const x0 = padL + GUT, y0 = padT + HDR;
            const availH = Math.max(6, ih - HDR);
            const rh = Math.max(6, availH / rows);         // 先压行高
            const shown = Math.max(1, Math.min(rows, Math.floor(availH / rh)));
            const fs = small ? 7 : (rh >= 13 ? 10 : (rh >= 10 ? 9 : 8));

            const LINE = 'rgba(255,255,255,0.10)';
            const HEAD = 'rgba(150,168,200,0.90)';
            const NOW = 'rgba(255,255,255,0.055)';

            ctx.textBaseline = 'middle';

            // ---- 列头：相对现在的秒数（最右 = 最新） ----
            if (HDR >= 9) {
                ctx.font = '8px sans-serif';
                ctx.textAlign = 'center';
                const every = cw < 24 ? Math.ceil(24 / cw) : 1;
                for (let c = 0; c < cols; c++) {
                    const p = lastP - (cols - 1 - c);
                    if (p < 0 || (cols - 1 - c) % every !== 0) continue;
                    ctx.fillStyle = (c === cols - 1) ? 'rgb(200,224,255)' : HEAD;
                    ctx.fillText(hz ? ((p - lastP) / hz).toFixed(1) + 's' : String(p),
                        x0 + cw * (c + 0.5), padT + HDR / 2);
                }
            }

            // ---- 表格区（裁剪：行高压到下限仍放不下的部分不画到画布外） ----
            const bodyH = Math.min(shown * rh, availH);
            ctx.save();
            ctx.beginPath();
            ctx.rect(padL - 0.5, y0 - 0.5, iw + 1, bodyH + 1);
            ctx.clip();

            ctx.font = fs + 'px monospace';
            for (let r = 0; r < shown; r++) {
                const cy = y0 + rh * (r + 0.5);
                const rc = (v.colors && v.colors[r]) ? v.colors[r] : [150, 168, 200];
                if (r % 2 === 1) {                          // 隔行浅底，长表不串行
                    ctx.fillStyle = 'rgba(255,255,255,0.022)';
                    ctx.fillRect(x0, y0 + rh * r, cw * cols, rh);
                }
                if (v.colors && v.colors[r]) {              // 行头带一点行色，和折线图对得上
                    ctx.fillStyle = `rgba(${rc[0]},${rc[1]},${rc[2]},0.10)`;
                    ctx.fillRect(padL - 0.5, y0 + rh * r, GUT, rh);
                }
                const lab = (v.rowLabels && v.rowLabels[r]) || (v.notes && v.notes[r]);
                if (lab) {
                    ctx.textAlign = 'right';
                    ctx.fillStyle = `rgba(${rc[0]},${rc[1]},${rc[2]},0.95)`;
                    ctx.fillText(String(lab), x0 - 3, cy);
                }
                for (let c = 0; c < cols; c++) {
                    const p = lastP - (cols - 1 - c);
                    if (p < 0) continue;
                    const raw = v.out[r * v.cols + v.ringMap[p]];
                    const val = Math.max(0, Math.min(1, isFinite(raw) ? raw : 0));
                    if (c === cols - 1) {                   // 最新帧提亮，一眼定位"当前"
                        ctx.fillStyle = NOW;
                        ctx.fillRect(x0 + cw * c, y0 + rh * r, cw, rh);
                    }
                    ctx.textAlign = 'center';
                    ctx.fillStyle = (c === cols - 1)
                        ? `rgb(${rc[0]},${rc[1]},${rc[2]})`
                        : 'rgba(190,208,235,0.80)';
                    ctx.fillText(val.toFixed(2), x0 + cw * (c + 0.5), cy);
                }
            }

            // 放不下的行：明说，别让人以为数据就这么多
            if (shown < rows) {
                ctx.textAlign = 'right';
                ctx.fillStyle = HEAD;
                ctx.font = '8px sans-serif';
                ctx.fillText(`↓还差 ${rows - shown} 行`, padL + iw, y0 + bodyH - 6);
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
            for (let r = 1; r < shown; r++) {
                const y = Math.round(y0 + rh * r) + 0.5;
                ctx.moveTo(x0 - 0.5, y); ctx.lineTo(padL + iw + 0.5, y);
            }
            ctx.stroke();
        },
    });
})();
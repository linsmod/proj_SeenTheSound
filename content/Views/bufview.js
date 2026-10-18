'use strict';

/* ============================================================
 * bufview —— 缓冲机制视图（树里点「Buffers 数据面」目录打开）
 *
 * 版式与 dsplistview 一致：**一格一块缓冲** —— 说明条横跨整行，下面每块缓冲一张 .tcard
 * （.tfile / .ttitle / canvas / .tdesc），波形那块占满一行。视图不再自己造盒子，
 * 盒型与网格都由 .bufview / .tcard 的样式给，改观感只动 CSS。
 *
 * 数据面可视化**完全复用 Renderers 注册表**：这里只负责把缓冲打包成 view
 * （out/ringMap/rows/cols 与链输出同构），画交给 ChartRenderers——
 * 热图/波形都是标准渲染器，链输出的卡片上也能切到它们（这就是复用收益）。
 *
 * 说明行实时显示写头（chartWrite / chartSeq）——环形推进与多源逐列对齐的直接读数。
 * mode 循环按钮是本地实现（不接 ChartRenderers.onChange —— 那条链路按 keyOf(ch)
 * 持久化渲染方式，缓冲没有 key，混进去只会白查一遍）。
 * ============================================================ */

(function () {
    const LIVE = [];   // 已挂载实例
    const H = () => window.dspHost;

    const MODES = ['heatmap', 'wave', 'line', 'bars', 'bandwidth'];
    const nextMode = (m) => MODES[(MODES.indexOf(m) + 1) % MODES.length];

    // 量 CSS 宽 → 建位图（与列表卡的画布同一套口径）。宿主门面不在时退回可用宽度，
    // 视图不该因为少一个门面就白屏。
    function fit(cv) {
        const h = H();
        if (h && typeof h.fitCanvas === 'function') return h.fitCanvas(cv, cv._h);
        const w = Math.max(80, Math.round(cv.getBoundingClientRect().width || 320));
        cv.width = w; cv.height = cv._h;
        return w;
    }

    Views.registerView({
        id: 'bufview',

        mount(p) {
            const host = p.el;
            host.textContent = '';
            const inst = { p, parts: [], waves: [] };

            const head = document.createElement('div');
            head.className = 'cmpv-head';
            head.textContent = '数据面：三块 vec12 缓冲同一列节拍（逐列对齐），波形为旁路自管环。图全部由 Renderers 渲染。';
            host.appendChild(head);

            // 一张卡：id 行 / 标题 / 画布 / 说明行（说明每帧刷新成写头读数）
            const mkCard = (idText, titleText, height, wide) => {
                const el = document.createElement('div');
                el.className = 'tcard' + (wide ? ' wide' : '');
                const nf = document.createElement('div'); nf.className = 'tfile'; nf.textContent = idText;
                const tt = document.createElement('div'); tt.className = 'ttitle'; tt.textContent = titleText;
                const cv = document.createElement('canvas'); cv.className = 'mx';
                cv.style.height = height + 'px';
                cv._h = height; cv._w = 0;
                const ds = document.createElement('div'); ds.className = 'tdesc';
                el.append(nf, tt, cv, ds);
                host.appendChild(el);
                return { el, cv, ds };
            };

            for (const b of (window.Buffers ? Buffers.inputs() : [])) {
                const c = mkCard(b.id || '', b.label || b.id || '', 96, false);
                // 渲染方式切换：按钮自带（缓冲没有 key，不接 ChartRenderers.onChange）
                const row = document.createElement('div'); row.className = 'prow';
                const btn = document.createElement('button');
                btn.type = 'button'; btn.className = 'pb'; btn.title = '渲染方式（点击切换）';
                row.appendChild(btn);
                c.el.appendChild(row);
                const part = { b, cv: c.cv, ctx: c.cv.getContext('2d'), cap: c.ds, btn, mode: 'heatmap' };
                btn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    part.mode = nextMode(part.mode);
                    btn.textContent = ChartRenderers.get(part.mode).label;
                });
                btn.textContent = ChartRenderers.get(part.mode).label;
                inst.parts.push(part);
            }

            const wave = window.Buffers ? Buffers.get('wave.pcm') : null;
            if (wave) {
                const c = mkCard('wave.pcm', `${wave.label || 'wave.pcm'} · 自管环（旁路存储，多通道取均值迹）`, 80, true);
                inst.waves.push({ b: wave, cv: c.cv, ctx: c.cv.getContext('2d'), cap: c.ds, idm: null });
            }

            // 全部挂好后再量尺寸：在树上、有布局宽度时量才准（隐藏时留 0，tick 里补量）
            for (const pt of inst.parts) pt.cv._w = fit(pt.cv);
            for (const w of inst.waves) w.cv._w = fit(w.cv);

            LIVE.push(inst);
            return inst;
        },

        tick() {
            const env = window.dspEnv;
            if (!env || !window.Buffers || !window.ChartRenderers) return;
            const now = performance.now();
            for (const inst of LIVE) {
                const el = inst.p.el;
                if (!el || el.hidden || !el.isConnected) continue;   // 隐藏/离树不画
                for (const part of inst.parts) {
                    // 宽度变了（窗口 / 分栏 / 换组）→ 重新量一次。500ms 一次：
                    // 每帧读 getBoundingClientRect 会逼着做一次布局，不值得。
                    if (now - (part.fitAt || 0) > 500) {
                        part.fitAt = now;
                        const w = Math.round(part.cv.getBoundingClientRect().width);
                        if (w > 0 && w !== part.cv._w) part.cv._w = fit(part.cv);
                    }
                    const view = packView(part.b, part.cv._w || 320, part.cv._h, env);
                    ChartRenderers.get(part.mode).draw(part.ctx, view);
                    part.cap.textContent = `写头 ${env.chartWrite()} / seq ${env.chartSeq()} · ${part.b.channels} 音级 × ${part.b.n} 列`;
                }
                for (const w of inst.waves) {
                    if (now - (w.fitAt || 0) > 500) {
                        w.fitAt = now;
                        const cw = Math.round(w.cv.getBoundingClientRect().width);
                        if (cw > 0 && cw !== w.cv._w) w.cv._w = fit(w.cv);
                    }
                    const view = packWave(w, w.cv._w || 320, w.cv._h);
                    if (view) ChartRenderers.get('wave').draw(w.ctx, view);
                    if (w.cap) w.cap.textContent = `${w.b.ring ? w.b.ring.length : 0} 点 · 0.5 = 中线`;
                }
            }
        },

        destroy(p) {
            const i = LIVE.findIndex((inst) => inst.p === p);
            if (i >= 0) LIVE.splice(i, 1);
        },
    });

    /* ---------- view 打包：缓冲 ring 与链输出同构（通道主序 pc*n + idx） ---------- */

    function packView(b, w, h, env) {
        return {
            w, h, out: b.buf, ringMap: env.ringMap(), chartCount: b.n,
            rows: b.channels, cols: b.n, colors: env.SEMI_RGB, notes: env.NOTE_NAMES,
            dims: b.dims || null,               // L2 命名轴：直接沿用 Buffer 的契约
        };
    }

    // wave.pcm：自管环按游标排成"旧→新"，±1 平移到 0..1（0.5 = 中线），单行 view
    function packWave(w, w2, h) {
        const b = w.b;
        const n = b.ring ? b.ring.length : 0;
        if (!n) return null;
        if (!w.idm || w.idm.length !== n) {
            w.idm = new Uint16Array(n);
            for (let i = 0; i < n; i++) w.idm[i] = i;
        }
        const out = new Float32Array(n);
        for (let i = 0; i < n; i++) out[i] = (b.ring[(b.w + i) % n] + 1) / 2;
        return { w: w2, h, out, ringMap: w.idm, chartCount: n, rows: 1, cols: n, colors: [[74, 224, 255]], notes: null };
    }
})();

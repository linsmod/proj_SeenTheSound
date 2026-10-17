'use strict';

/* ============================================================
 * bufview —— 缓冲机制视图（树里点「Buffers 数据面」目录打开）
 *
 * 数据面可视化**完全复用 Renderers 注册表**：这里只负责把缓冲打包成 view
 * （out/ringMap/rows/cols 与链输出同构），画交给 ChartRenderers——
 * 热图/波形都是标准渲染器，链输出的卡片上也能切到它们（这就是复用收益）。
 *
 * 标题行实时显示写头（chartWrite / chartSeq）——环形推进与多源逐列对齐的直接读数。
 * mode 循环按钮是本地实现（不接 ChartRenderers.onChange —— 那条链路按 keyOf(ch)
 * 持久化渲染方式，缓冲没有 key，混进去只会白查一遍）。
 * ============================================================ */

(function () {
    const LIVE = [];   // 已挂载实例

    const MODES = ['heatmap', 'wave', 'line', 'bars', 'bandwidth'];
    const nextMode = (m) => MODES[(MODES.indexOf(m) + 1) % MODES.length];

    Views.registerView({
        id: 'bufview',

        mount(p) {
            const env = window.dspEnv || null;
            const host = p.el;
            host.textContent = '';
            const inst = { p, parts: [], waves: [] };

            const head = document.createElement('div');
            head.className = 'st';
            head.textContent = '数据面：三块 vec12 缓冲同一列节拍（逐列对齐），波形为旁路自管环。图全部由 Renderers 渲染。';
            host.appendChild(head);

            const grid = document.createElement('div');
            grid.style.cssText = 'display:flex;flex-wrap:wrap;gap:14px;margin-top:10px;';
            host.appendChild(grid);

            for (const b of (window.Buffers ? Buffers.inputs() : [])) {
                const block = document.createElement('div');
                block.style.cssText = 'flex:1 1 340px;min-width:320px;';
                const cap = document.createElement('div');
                cap.className = 'st';
                cap.style.display = 'inline-block';
                const btn = document.createElement('button');
                btn.type = 'button'; btn.className = 'pb';
                btn.title = '渲染方式（点击切换）';
                btn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    part.mode = nextMode(part.mode);
                    btn.textContent = ChartRenderers.get(part.mode).label;
                });
                const capRow = document.createElement('div');
                capRow.style.cssText = 'display:flex;gap:6px;align-items:center;margin-bottom:4px;';
                capRow.append(cap, btn);
                block.append(capRow);
                const cv = mkCanvas(380, 96);
                block.appendChild(cv);
                grid.appendChild(block);
                const part = { b, cv, ctx: cv.getContext('2d'), cap, btn, mode: 'heatmap' };
                btn.textContent = ChartRenderers.get(part.mode).label;
                inst.parts.push(part);
            }

            const wave = window.Buffers ? Buffers.get('wave.pcm') : null;
            if (wave) {
                const block = document.createElement('div');
                block.style.marginTop = '12px';
                const cap = document.createElement('div');
                cap.className = 'st';
                cap.style.display = 'inline-block';
                cap.textContent = `${wave.label} · 自管环（旁路存储，多通道取均值迹）`;
                block.appendChild(cap);
                const cv = mkCanvas(620, 80);
                block.appendChild(cv);
                host.appendChild(block);
                inst.waves.push({ b: wave, cv, ctx: cv.getContext('2d'), idm: null });
            }

            const foot = document.createElement('div');
            foot.className = 'tpl-empty';
            foot.textContent = '热图：行=音级（配色同图例），列=时间（右=最新）；三块滚动完全同步 = 多源逐列对齐。'
                + '波形：多通道取均值迹，0.5 = 中线。';
            host.appendChild(foot);

            LIVE.push(inst);
            return inst;
        },

        tick() {
            const env = window.dspEnv;
            if (!env || !window.Buffers || !window.ChartRenderers) return;
            for (const inst of LIVE) {
                const el = inst.p.el;
                if (!el || el.hidden || !el.isConnected) continue;   // 隐藏/离树不画
                for (const part of inst.parts) {
                    const view = packView(part.b, part.cv._w, part.cv._h, env);
                    ChartRenderers.get(part.mode).draw(part.ctx, view);
                    part.cap.textContent = `${part.b.label} · 写头 ${env.chartWrite()} / seq ${env.chartSeq()}`;
                }
                for (const w of inst.waves) {
                    const view = packWave(w, w.cv._w, w.cv._h);
                    if (view) ChartRenderers.get('wave').draw(w.ctx, view);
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

    /* ---------- 骨架 ---------- */

    function mkCanvas(w, h) {
        const cv = document.createElement('canvas');
        const dpr = window.devicePixelRatio || 1;
        cv.width = w * dpr; cv.height = h * dpr;
        cv.style.width = w + 'px'; cv.style.height = h + 'px';
        cv.getContext('2d').scale(dpr, dpr);
        cv._w = w; cv._h = h;
        return cv;
    }
})();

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

    // 打包与量宽都走共用底座（_bufpack）：采集会话卡也要画同一批缓冲，
    // 两处各写一份 packView 迟早会漂（一边加了 dims、另一边忘了）。
    const fit = (cv) => window.DSPBufPack.fit(cv);

    /* 一块基缓冲现在归谁：会话的派生勾选决定"这条会话要不要往它写"，
     * 真在采的那条由 h.caps.running 判定（服务端只有一路采集，其余 standby）。
     * 只读不写 —— 缓冲不持有会话，会话才持有派生；反过来再记一份就又多了一处真相。
     * 放在模块层而非 mount 里：tick 每帧都要读它（节流 500ms），不能只活在一次挂载的闭包里。 */
    function whoOf(bufId) {
        const h = H();
        if (!h || !h.caps) return '未绑定会话';
        const list = h.caps.list().filter((c) => h.caps.derives.some(
            (d) => d.buffer === bufId && c.derives && c.derives[d.key] !== false));
        if (!list.length) return '未绑定会话';
        // 「现在是哪个会话」＝ 正在采的那条。standby 只报个数，不逐个念 —— 一行里念三条就没人看了。
        const run = list.filter((c) => h.caps.running(c));
        if (run.length) {
            const rest = list.length - run.length;
            return run.map((c) => c.id).join(' / ') + '（正在采集）' + (rest ? ` · 另有 ${rest} 条 standby` : '');
        }
        if (list.length === 1) return list[0].id + '（standby）';
        return list.map((c) => c.id).join(' / ') + '（全 standby）';
    }

    Views.registerView({
        id: 'bufview',

        mount(p) {
            const host = p.el;
            host.textContent = '';
            const inst = { p, parts: [], waves: [] };

            const head = document.createElement('div');
            head.className = 'cmpv-head';
            head.textContent = '数据面：三块 vec12 缓冲同一列节拍（逐列对齐），波形为旁路自管环。图全部由 Renderers 渲染。每块标出当前是**哪条采集会话**在写它（会话里没勾的派生不算）。';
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
                const part = { b, cv: c.cv, ctx: c.cv.getContext('2d'), cap: c.ds, btn, mode: 'heatmap', who: whoOf(b.id), whoAt: 0 };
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
                inst.waves.push({ b: wave, cv: c.cv, ctx: c.cv.getContext('2d'), cap: c.ds, idm: null, who: whoOf('wave.pcm'), whoAt: 0 });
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
                        part.who = whoOf(part.b.id);       // 会话可能刚建/刚删/刚切设备：跟着这 500ms 一起刷
                    }
                    const view = window.DSPBufPack.view(part.b, part.cv._w || 320, part.cv._h, env);
                    ChartRenderers.get(part.mode).draw(part.ctx, view);
                    part.cap.textContent = `写头 ${env.chartWrite()} / seq ${env.chartSeq()} · ${part.b.channels} 音级 × ${part.b.n} 列 · 会话 ${part.who}`;
                }
                for (const w of inst.waves) {
                    if (now - (w.fitAt || 0) > 500) {
                        w.fitAt = now;
                        const cw = Math.round(w.cv.getBoundingClientRect().width);
                        if (cw > 0 && cw !== w.cv._w) w.cv._w = fit(w.cv);
                        w.who = whoOf('wave.pcm');
                    }
                    const view = window.DSPBufPack.wave(w.b, w.cv._w || 320, w.cv._h);
                    if (view) ChartRenderers.get('wave').draw(w.ctx, view);
                    if (w.cap) w.cap.textContent = `${w.b.ring ? w.b.ring.length : 0} 点 · 0.5 = 中线 · 会话 ${w.who}`;
                }
            }
        },

        destroy(p) {
            const i = LIVE.findIndex((inst) => inst.p === p);
            if (i >= 0) LIVE.splice(i, 1);
        },
    });

    /* view 打包与量宽都在 _bufpack（会话卡画的是同一批缓冲，共用一份口径）。 */
})();

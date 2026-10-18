'use strict';

/* ============================================================
 * dsplistview —— 列表视图：把一串条目摆成卡片网格（每个 DSP 卡片自带实时预览画布）
 *
 * **一个视图，两种条目来源**（这是它跟 dspview 的分界）：
 *   · 目录键（content/xxx/）      → 条目 = 该目录下的文件（目录列表）
 *   · 对比视图键（*.cmpv）        → 条目 = 它列出来的 targets（对比列表）
 * 两者渲染完全共用同一套卡片：DSP 条目出预览画布 + 参数条，.cmpv 条目只出虚线卡（它自己
 * 不跑链路）。所以对比视图**不是一个独立视图**，只是这个视图的另一种来源 —— 旧代码里
 * renderList / renderCmpvList 两份几乎重复，就是这个合并要消掉的东西。
 *
 * 来源用「一个 async 函数返回条目数组」表达，新增第三种来源（比如搜索结果）只写那一个函数。
 *
 * 契约：mount(p) → 往 p.el 摆 DOM；画布走 dspHost.addChart 登记给页面主循环。
 * p = { key, el, token, sel, charts }（pane 由宿主页面持有）。
 * ============================================================ */

(function () {
    const H = () => window.dspHost;
    const B = () => window.DSPChartPane;

    /* ---- 条目来源：p.key → { head, items:[{ file, item|null, cmpv }] }
     * cmpv = 这一格要画成"对比卡"（虚线、无画布）；item = null 是目标缺失占位。
     */
    async function sourceOf(p) {
        const h = H();
        if (h.isCmpvFile(p.key)) return cmpvSource(p);
        const dir = h.dirOf(p.key);
        const items = h.itemsOf(dir).map((t) => ({ file: t.file, item: t, cmpv: Array.isArray(t.targets) }));
        return { head: null, items };
    }

    // 对比视图：读它列的目标文件。个别目标不在 → 原位占一张缺失卡；全都找不到才只给一句提示。
    async function cmpvSource(p) {
        const h = H();
        const viewState = await h.getItem(p.key);
        const targets = (viewState && Array.isArray(viewState.targets)) ? viewState.targets : [];
        const items = [];
        for (const tf of targets) items.push({ file: tf, item: await h.getItem(tf), cmpv: false });
        const missing = items.filter((x) => !x.item).length;
        const head = `${(viewState && (viewState.title || viewState.name)) || h.stemOf(p.key)} · 对比 ${targets.length} 项`
            + (missing ? ` · 缺失 ${missing}` : '');
        // asyncLoad：这次渲染跨了 await，期间可能切走了 → 画完整屏要补一次位图
        return { head, items, missing, targets, asyncLoad: true };
    }

    /* ---- 三种卡片 ---- */

    // DSP 条目：路径 / 标题 / 管道摘要 / 实时画布 / 参数条 + 播放按钮 / 说明
    function dspCard(p, e) {
        const h = H(), Bz = B();
        const t = e.item;
        const stages = h.stagesOfItem(t);
        const card = document.createElement('div');
        card.className = 'tcard' + (t.file === p.sel ? ' sel' : '');
        card.dataset.file = t.file;      // 单击选中时就地刷高亮用
        const nf = document.createElement('div'); nf.className = 'tfile'; nf.textContent = t.file;
        const tt = document.createElement('div'); tt.className = 'ttitle'; tt.textContent = t.title;
        const pp = document.createElement('div'); pp.className = 'pipe'; pp.textContent = h.pipeSummary({ stages });
        const cv = document.createElement('canvas'); cv.className = 'mx';
        const ds = document.createElement('div'); ds.className = 'tdesc';
        ds.textContent = t.desc || '（无说明）';
        card.append(nf, tt, pp, cv);
        card.title = t.file + '\n单击：选中；双击：打开这一条（链路视图）';
        card.addEventListener('click', (ev) => { if (ev.detail > 1) return; Bz.setSel(p, t.file); });
        card.addEventListener('dblclick', () => h.open({ file: t.file }));
        p.el.appendChild(card);
        const ch = Bz.newChart({ file: t.file, stages, cv, height: Bz.LIST_C_H, pipeEl: pp, card });
        Bz.chartFoot(card, t, ch);
        card.appendChild(ds);
        Bz.finish(p, cv, ch, Bz.LIST_C_H);
    }

    // .cmpv 条目：双击才打开它（打开后就是它自己的目标列表）。它不跑链路 → 没有画布、参数条。
    function cmpvCard(p, e) {
        const h = H(), Bz = B();
        const t = e.item;
        const n = Array.isArray(t.targets) ? t.targets.length : 0;
        const card = document.createElement('div');
        card.className = 'tcard cmpv' + (t.file === p.sel ? ' sel' : '');
        card.dataset.file = t.file;
        const nf = document.createElement('div'); nf.className = 'tfile'; nf.textContent = t.file;
        const tt = document.createElement('div'); tt.className = 'ttitle'; tt.textContent = t.title || h.stemOf(t.file);
        const pp = document.createElement('div'); pp.className = 'pipe'; pp.textContent = `对比 ${n} 项`;
        const ds = document.createElement('div'); ds.className = 'tdesc';
        ds.textContent = t.desc || '（无说明）';
        card.append(nf, tt, pp, ds);
        card.title = t.file + '\n单击：选中；双击：打开这份对比（被引用的 DSP 文件不动）';
        card.addEventListener('click', (ev) => { if (ev.detail > 1) return; Bz.setSel(p, t.file); });
        card.addEventListener('dblclick', () => h.open({ file: t.file }));
        p.el.appendChild(card);
    }

    // 目标已被删 / 改名时的原位占位（不可点、不跑链路）
    function missingCard(e, host) {
        const card = document.createElement('div');
        card.className = 'tcard missing';
        card.dataset.file = e.file;
        const nf = document.createElement('div'); nf.className = 'tfile'; nf.textContent = e.file;
        const tt = document.createElement('div'); tt.className = 'ttitle'; tt.textContent = '（缺失）';
        const ds = document.createElement('div'); ds.className = 'tdesc';
        ds.textContent = '目标文件不在了（已删除或改名）';
        card.append(nf, tt, ds);
        card.title = e.file + '\n目标文件不存在';
        host.appendChild(card);
    }

    const empty = (host, text) => {
        const e = document.createElement('div'); e.className = 'tpl-empty';
        e.textContent = text;
        host.appendChild(e);
    };

    Views.registerView({
        id: 'dsplistview',

        async mount(p) {
            const h = H();
            const host = p.el, tok = p.token;
            host.textContent = '';
            const tip = document.createElement('div'); tip.className = 'tpl-empty'; tip.textContent = '读取 ' + p.key + ' …';
            host.appendChild(tip);

            const src = await sourceOf(p);
            // 期间标签被重挂 / 关掉 → 这次渲染作废（token 是这条 pane 每挂一次就换一个的代号）
            if (p.token !== tok) return;
            host.textContent = '';

            if (src.head) {
                const head = document.createElement('div');
                head.className = 'cmpv-head';
                head.textContent = src.head;
                head.title = '来自 ' + p.key;
                host.appendChild(head);
            }
            if (!src.items.length) {
                const dir = h.dirOf(p.key);
                empty(host, src.targets ? '这份对比里还没有目标'
                    : (dir === h.DIR_DSP
                        ? dir + ' 下还没有文件（右键这一行「新建 DSP」，或在 content/Modules/ 的某一行上右键「从模板新建」）'
                        // 目录一律可开 → 源码目录（Functions / Views / Renderers…）也会走到这儿。
                        // 它们的内容是 .js，不是列表条目：说明清楚"去哪儿看"，别让人以为目录是空的。
                        : dir + ' 没有可列出的内容条目（.json / .cmpv）；源码与配置文件请从左栏展开这个目录查看'));
                return;
            }
            // 对比列表全都缺失时只给一句提示，不铺一屏占位卡
            if (src.targets && src.missing === src.items.length) {
                empty(host, '这份对比里引用的文件都不在了');
                return;
            }
            for (const e of src.items) {
                if (!e.item) missingCard(e, host);            // 个别缺失 → 原位占位
                else if (e.cmpv) cmpvCard(p, e);
                else dspCard(p, e);
            }
            if (src.asyncLoad) B().refitIfVisible(p);
        },
    });
})();
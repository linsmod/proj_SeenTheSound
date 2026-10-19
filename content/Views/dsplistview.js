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
 * ---------- 往卡片里加控件的唯一规则 ----------
 * 卡片整体：单击 = 选中，双击 = 打开。卡片里**每一个**控件都照这条来：
 *   · click   **不要挡**，让它冒泡 —— 点了哪张卡的控件，那张卡就该选中。
 *   · dblclick 挡掉 —— 双击控件绝不能打开这一条。
 * 挡 click 有两个坏处，少一个都够踩：点控件不选中；而且 stopPropagation 挡得住冒泡、
 * **挡不住浏览器累加它的全局连击计数**，点几下控件之后那次真正的卡片 click 的
 * ev.detail 已经被抬到 2/3…，于是选中被 `ev.detail > 1` 那类守卫悄悄吞掉。
 * （本文件与 _chartpane 的 foot 都栽过；树的 caret 在 dsp-lab.html 里也留了同样的警告。）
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

    /* ---- 卡片右上角：这一格占几列 ----
     * 网格是 auto-fill + minmax(280px,1fr)，列数由容器宽决定。想让某条链看细一点，
     * 就让它横跨几列（图跟着变宽，画布按 refitAll 重建位图）。
     *
     * 一条规则（与 _chartpane 的 foot 同一课）：
     *   click   **一律冒泡** —— 点占格按钮也算点中了这张卡，顺带选中它。
     *          stopPropagation 挡得住冒泡、挡不住浏览器累加全局连击计数，所以挡 click
     *          只会把"点过控件之后那次真正的点击"连带废掉，不挡才是对的。
     *   dblclick 挡住 —— 双击占格按钮不该打开这一条。
     */
    function spanControl(p, t, card) {
        const h = H();
        const wrap = document.createElement('span');
        wrap.className = 'span-ctl';
        wrap.title = '这一格占几列（画布跟着变宽）';
        for (let n = 1; n <= h.SPAN_MAX; n++) {
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'span-btn'; b.textContent = String(n);
            b.dataset.n = String(n);
            b.addEventListener('click', () => {
                h.setSpan(t.file, n);                       // 记意图（存档）
                // **必须落到这张卡的元素上**：--span 是内联自定义属性，clampSpans 只夹
                // 已存在的值、不会凭空写。早先这里只调 setSpan + clampSpans，宽度永远不动 ——
                // 按钮亮了、卡片没变，因为只有 dspCard 建卡时写过一次。
                card.style.setProperty('--span', String(n));
                h.clampSpans();                             // 按容器实际列数夹一遍
                h.refitAll();                  // 卡片变宽 → 位图按新宽重建，否则图会拉糊
                paintSpanButtons(wrap, t.file, h);
            });
            wrap.appendChild(b);
        }
        wrap.addEventListener('dblclick', (ev) => ev.stopPropagation());   // 只挡双击；单击照常冒泡去选中卡片
        paintSpanButtons(wrap, t.file, h);
        return wrap;
    }
    function paintSpanButtons(wrap, file, h) {
        const cur = h.spanOf(file);
        for (const b of wrap.children) b.classList.toggle('on', b.dataset.n === String(cur));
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
        // 占格控件塞进标题行（已有的一行，不新增行），用绝对定位贴右上角
        tt.style.position = 'relative';
        tt.appendChild(spanControl(p, t, card));
        card.title = t.file + '\n单击：选中；双击：打开这一条（链路视图）';
        // 单击 = 选中，双击 = 打开。**别加 `if (ev.detail > 1) return`**（树的三角已经栽过一次，
        // 见 dsp-lab.html 里 caret 那段注释）：浏览器把 500ms 内的连击记成 detail=2/3…，
        // 而那个计数**不要求落在同一个目标上** —— card2 → card1 → card2 快速轮一圈，
        // 第三下就拿到 detail=2 被静默吞掉；可 dblclick 又要求前后是同一个节点，于是**也不会触发**。
        // 结果是快速轮着点卡片时选中完全不动。选中跟着每一次点击走，"打开"交给 dblclick。
        card.addEventListener('click', () => Bz.setSel(p, t.file));
        card.addEventListener('dblclick', () => h.open({ file: t.file }));
        p.el.appendChild(card);
        card.style.setProperty('--span', String(h.spanOf(t.file)));   // 生效值稍后由 clampSpans 夹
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
        card.addEventListener('click', () => Bz.setSel(p, t.file));     // 同 dspCard：不用 detail 挡（见那里）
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
            // 按容器实际列数夹一遍占格宽度（此时卡片都在树上了，列数才算得出来）。
            // 没夹的话，一张 span 3 的卡在只有 2 列的窄屏里会让网格凭空开隐式列、把布局撑破。
            H().clampSpans();
            if (src.asyncLoad) B().refitIfVisible(p);
        },
    });
})();
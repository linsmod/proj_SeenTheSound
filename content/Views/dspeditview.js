'use strict';

/* ============================================================
 * dspeditview —— 编辑器视图：一份关联草稿的标题 / 说明 / 级联 / 逐级出图，保存才写回
 *
 * **它不是"右栏专属视图"**：p.key 是一条 DOC 条目的 id（自由探索草稿用 SCRATCH_ID），
 * 打开方式与其它视图完全一样 —— open({ file: id, viewer: 'dspeditview', slot })，slot 可以是
 * 右栏（默认落点）也可以是中栏。它只是**默认**被放在右栏，因为右栏窄、正适合密集的表单与级联卡。
 *
 * 与宿主的分工（编辑器尤其明显）：
 *   草稿的**是什么**（DOC 条目 / 草稿表 / 写回 / 落盘）是文档模型的事，全在页面（dspHost.edit）；
 *   草稿的**长什么样**（空态、标题说明、逐级卡、画布、工具条）是本视图的事。
 *
 * 逐级出图：一张卡 = 一级 = 一张图，第 k 张跑前 k 级。卡头（收起也在）管编排：启用 / 换算子 /
 * 参数 hint / 上移下移删除；卡身管作用：参数控件 + 该级画布。收起时头部足以判断这一级是什么。
 *
 * 输出图 = 上半身那块大画布：数值上等于末级卡，但不随收起/展开、不随滚动移出视野，
 * 单独留着当"当前这一格的最终结果"。
 * ============================================================ */

(function () {
    const H = () => window.dspHost;
    const E = () => window.dspHost.edit;
    const OUT_C_H = 132;      // 输出图画布高（与中栏卡片一致）
    const CARD_C_H = 132;     // 逐级卡里那张画布的高
    const LIVE = [];          // 已挂载的实例（与 bufview 同一套：每帧挨个问要不要画）

    // 算子下拉：按 category 分组的 optgroup（◇ = plain/sink，⧉ = vector）
    function opSelect(ops, cur, tip) {
        const sel = document.createElement('select');
        sel.className = 'sel';
        sel.title = tip;
        const cats = new Map();
        for (const key of Object.keys(ops)) {
            const op = ops[key];
            const c = op.category || '其他';
            if (!cats.has(c)) cats.set(c, []);
            cats.get(c).push([key, op]);
        }
        for (const [cat, arr] of cats) {
            const g = document.createElement('optgroup');
            g.label = cat;
            for (const [key, op] of arr) {
                const o = document.createElement('option');
                o.value = key;
                o.textContent = (op.plain ? '◇ ' : (op.kind === 'vector' ? '⧉ ' : '')) + op.label;
                o.title = op.description || '';
                g.appendChild(o);
            }
            sel.appendChild(g);
        }
        if (cur != null && ops[cur]) sel.value = cur;
        else if (cur != null) {
            // 存档里写了个注册表里没有的 id（模块被删/改名）：照样列出来，别让下拉显示成别的算子
            const o = document.createElement('option');
            o.value = cur;
            o.textContent = `${cur}（未注册）`;
            sel.insertBefore(o, sel.firstChild);
            sel.value = cur;
        }
        return sel;
    }

    Views.registerView({
        id: 'dspeditview',

        mount(p) {
            const h = H();
            const host = p.el;
            host.textContent = '';

            /* ---- DOM（视图自建，跟 dsplistview / dspview 一个规矩；页面不再留静态骨架） ---- */
            const body = document.createElement('div'); body.className = 'lbody';
            const etop = document.createElement('div'); etop.className = 'etop';
            const dirtyEl = document.createElement('span'); dirtyEl.className = 'dirty';
            etop.appendChild(dirtyEl);

            const idle = document.createElement('div'); idle.className = 'idle';
            idle.appendChild(document.createTextNode('左栏点文件行、或双击中间卡片 → 在这里编辑那一条'));
            idle.appendChild(document.createElement('br'));
            const scratchBtn = document.createElement('button');
            scratchBtn.type = 'button'; scratchBtn.className = 'lbtn primary';
            scratchBtn.textContent = '＋ 自由探索';
            scratchBtn.title = '临时拼一条链试效果：不落盘，按「保存」会另存为一条「我的图」';
            scratchBtn.addEventListener('click', () => E().openScratch());
            idle.appendChild(scratchBtn);

            const erow = document.createElement('div'); erow.className = 'erow';
            const ordEl = document.createElement('span'); ordEl.className = 'ord';
            const titleEl = document.createElement('input');
            titleEl.type = 'text'; titleEl.className = 'ttl'; titleEl.maxLength = 60; titleEl.placeholder = '标题';
            erow.append(ordEl, titleEl);

            const descEl = document.createElement('textarea');
            descEl.className = 'dsc'; descEl.rows = 1; descEl.maxLength = 400;
            descEl.placeholder = '说明（鼠标悬停中间卡片时显示）';
            descEl.addEventListener('input', () => { const d = E().draft(p.key); if (!d) return; d.desc = descEl.value.slice(0, 400); E().dirty(); });
            titleEl.addEventListener('input', () => { const d = E().draft(p.key); if (!d) return; d.title = titleEl.value.slice(0, 60); E().dirty(); });

            const rohint = document.createElement('div'); rohint.className = 'rohint';
            const pipe = document.createElement('div'); pipe.className = 'pipe';
            const cv = document.createElement('canvas'); cv.className = 'mx';

            const tools = document.createElement('div'); tools.className = 'ltools';
            const mkBtn = (txt, title, fn, cls) => {
                const b = document.createElement('button');
                b.type = 'button'; b.className = 'lbtn' + (cls ? ' ' + cls : ''); b.textContent = txt; b.title = title;
                b.addEventListener('click', fn);
                tools.appendChild(b);
                return b;
            };
            const saveBtn = mkBtn('💾 保存', '把所有格子待写回的草稿一次性写回中间卡片，并存到服务端 content/ViewState/$dsp-lab.json', () => E().save(), 'primary');
            const addBtn = mkBtn('+ 加一级', '在链尾追加一级（上限 8 级，12 音级 × 250 点远超够用）', () => addStage(p, inst), 'edit-only');
            mkBtn('清空', '清空级联 = 不做任何变换（保存后该格将与 0 号输入同图）', () => {
                const d = E().draft(p.key); if (!d) return;
                d.stages.length = 0; inst.sync(true);
            }, 'edit-only');

            const charts = document.createElement('div'); charts.className = 'lcharts';
            body.append(etop, idle, erow, descEl, rohint, pipe, cv, tools, charts);
            host.appendChild(body);

            /* ---- 运行时 ---- */
            const inst = { p, out: null, cards: [], sync, setDirty, tick };

            // 输出图：跑完整条链，独立于逐级卡
            const out = {
                stages: [], out: h.newWindowBuf(h.CHART_N), w: 0, h: OUT_C_H, hidden: false,
                cv, ctx: cv.getContext('2d'), editOut: true,       // editOut：不参与暂停/快照（编辑器恒实时）
            };
            inst.out = out;
            out.w = h.fitCanvas(cv, OUT_C_H);
            h.addChart(p, out);

            /* ---- 逐级卡 ---- */
            function rebuildCards() {
                const d = E().draft(p.key);
                const S = d ? d.stages : [];
                out.stages = S.slice();
                for (const c of inst.cards) h.dropChart(p, c);
                inst.cards = [];
                charts.textContent = '';
                const last = S.length;
                const ops = h.ops();
                // 只画第 1..N 级（第 0 级是原始输入，不在这里重复出图）
                for (let k = 1; k <= last; k++) {
                    const st = S[k - 1];
                    const collapsed = !!st.collapsed;    // 缺省见页面的 labDefaultCollapse：只展开末级
                    const card = document.createElement('div');
                    card.className = 'lcard' + (collapsed ? ' collapsed' : '');

                    const hd = document.createElement('div');
                    hd.className = 'lcard-hd';
                    const caret = document.createElement('button');
                    caret.type = 'button'; caret.className = 'caret'; caret.textContent = '▾';
                    caret.title = '收起/展开这一级（收起后仍保留标题、参数与全部编排按钮）';
                    hd.appendChild(caret);

                    const en = document.createElement('input');
                    en.type = 'checkbox'; en.className = 'en'; en.checked = st.on;
                    en.title = '启用/停用这一级（停用不参与执行，出图与上一级相同）';
                    en.addEventListener('change', () => { st.on = en.checked; sync(false); });
                    hd.appendChild(en);

                    const sel = opSelect(ops, st.id, ops[st.id] ? (ops[st.id].plain ? '自管输入输出（plain/sink，老路径不可比）'
                        : (ops[st.id].kind === 'vector' ? '整条 12 音级一起算（跨音级上下文）' : '逐音级独立映射')) : '');
                    sel.addEventListener('change', () => { st.id = sel.value; st.p = {}; sync(true); });
                    hd.appendChild(sel);

                    // 参数 hint：收起后唯一能看到参数的地方
                    const opEl = document.createElement('span');
                    opEl.className = 'op';
                    hd.appendChild(opEl);

                    const opsBox = document.createElement('span');
                    opsBox.className = 'sops';
                    const mkOp = (txt, title, fn, cls) => {
                        const b = document.createElement('button');
                        b.type = 'button'; b.textContent = txt; b.title = title;
                        if (cls) b.className = cls;
                        b.addEventListener('click', fn);
                        opsBox.appendChild(b);
                        return b;
                    };
                    mkOp('↑', '上移一级（改变执行顺序）', () => {
                        if (k <= 1) return;
                        [S[k - 2], S[k - 1]] = [S[k - 1], S[k - 2]];
                        sync(true);
                    }).disabled = k === 1;
                    mkOp('↓', '下移一级（改变执行顺序）', () => {
                        if (k > last) return;
                        [S[k], S[k - 1]] = [S[k - 1], S[k]];
                        sync(true);
                    }).disabled = k === last;
                    mkOp('✕', '删除这一级', () => { S.splice(k - 1, 1); sync(true); }, 'del');
                    hd.appendChild(opsBox);

                    const bd = document.createElement('div');
                    bd.className = 'lcard-body';
                    // 参数跟图走：控件在本级卡片里、画布正上方，改完立刻看结果
                    const ctl = document.createElement('div');
                    ctl.className = 'lctl';
                    bd.appendChild(ctl);
                    const pcv = document.createElement('canvas');
                    pcv.className = 'mx';
                    bd.appendChild(pcv);
                    card.append(hd, bd);
                    charts.appendChild(card);

                    // 只刷 hint 不重建卡片，否则拖动滑杆时焦点/拖拽会被打断
                    const spec = (ops[st.id] ? ops[st.id].params : []).map((s) => ({ ...s, dst: st.p, ctxFn: () => h.stageCtx(S.slice(0, k), k - 1) }));
                    h.buildParams(ctl, spec, () => sync(false), () => ({ input: h.frameInput(S) }));

                    const ch = {
                        stages: S.slice(0, k),             // 前 k 级；元素是同一批对象引用，改参数即时生效
                        stagesRef: S,                      // 记住建卡时的级联数组：折叠/hint 刷新只读它
                        out: h.newWindowBuf(h.CHART_N),
                        w: 0, h: CARD_C_H,
                        cv: pcv, ctx: pcv.getContext('2d'),
                        card, caret, opEl, enEl: en, selEl: sel, labK: k, editOut: true,
                    };
                    caret.addEventListener('click', () => {
                        st.collapsed = !st.collapsed;
                        applyCollapse(ch);
                        E().dirty();                                        // 折叠态也是存档内容，跟着草稿走
                        if (!ch.hidden) ch.w = h.fitCanvas(pcv, CARD_C_H);   // 收起时 display:none 无布局宽度，展开必须重量
                        label();                                           // 收起后头部仍要显示 title + 参数 hint
                    });
                    if (!collapsed) ch.w = h.fitCanvas(pcv, CARD_C_H);
                    else pcv.style.height = CARD_C_H + 'px';              // 但 CSS 高照样定死，避免展开瞬间被撑一下
                    h.addChart(p, ch);
                    inst.cards.push(ch);
                }
                label();
            }

            // 收起态只由各级的 collapsed 决定。越界保护：cards 与当前级联由 rebuild 保持同长，
            // 这里再兜一层 —— 任何漏 rebuild 的路径都只该丢一张图，不该把整页打挂
            function applyCollapse(ch) {
                const st = ch.stagesRef[ch.labK - 1];
                if (!st) { ch.hidden = true; return; }
                ch.card.classList.toggle('collapsed', !!st.collapsed);
                ch.hidden = ch.card.classList.contains('collapsed');
            }
            // 只刷 hint / 勾选 / skip 标记，不重建 DOM（拖参数滑杆、启停切换时用）
            function label() {
                const d = E().draft(p.key);
                out.stages = d ? d.stages.slice() : [];
                for (const ch of inst.cards) {
                    applyCollapse(ch);
                    const st = ch.stagesRef[ch.labK - 1];
                    if (!st) continue;
                    const fp = h.fmtParams(st.p);
                    ch.opEl.textContent = fp ? `(${fp})` : '—';
                    ch.enEl.checked = st.on;
                    ch.card.classList.toggle('skip', !st.on);
                }
            }

            /* 唯一的编辑收口：空态切换 + 刷标题说明/管道摘要 + 重建或只刷标签。
             * 页面侧的 refreshDirty / saveDoc 等都通过 dspHost.edit 回调本函数。 */
            function sync(rebuild) {
                const d = E().draft(p.key);
                const scratch = d && d.id === E().scratchId();
                host.classList.toggle('idle', !d);
                // 自由探索草稿：提示它不落盘（按「保存」会另存为一条「我的图」）
                rohint.textContent = scratch ? '自由探索：临时链，不落盘 —— 按「保存」会另存为一条「我的图」。' : '';
                pipe.textContent = d ? h.pipeSummary({ stages: d.stages }) : '';
                out.hidden = !d;                 // 空态时画布不参与绘制（display:none 画了也白画）
                if (d) {
                    ordEl.textContent = E().ordOf(d.id);
                    // 正在输入的那个框跳过回写，避免打字被自己打断
                    if (document.activeElement !== titleEl) titleEl.value = d.title;
                    if (document.activeElement !== descEl) descEl.value = d.desc;
                }
                saveBtn.hidden = false;           // 自由探索也允许保存（= 另存为我的图）
                E().dirty();
                if (rebuild) rebuildCards();
                else label();
            }

            // 追加一级：算子下拉按 category 分组（注册表里有什么就能选什么，旧逻辑只复制上一级算子）
            async function addStage(pp, in_) {
                const d = E().draft(pp.key);
                if (!d) return;
                const S = d.stages;
                if (S.length >= E().maxStages()) return;              // 12 音级 × 250 点，8 级已远超需要
                const ops = H().ops();
                const sel = opSelect(ops, S.length ? S[S.length - 1].id : 'pow', '');
                sel.style.cssText = 'width:100%;padding:4px;background:#0e1630;color:#cbeeff;border:1px solid rgba(255,255,255,0.2);border-radius:5px;font-size:12px;';
                const ok = await E().ask({
                    title: `追加第 ${S.length + 1} 级`,
                    bodyNode: sel,
                    buttons: [{ text: '追加', cls: 'primary', value: true }, { text: '取消', value: false }],
                });
                if (!ok || !ops[sel.value]) return;
                // 新增的一级默认收起：它在链中间/末尾但不是"末级默认展开"那条，除非整条链只有它
                S.push({ id: sel.value, on: true, p: {}, collapsed: S.length !== 0 });
                in_.sync(true);
            }

            // 状态位文案由页面算（存档口径在那边），这里只负责显示
            function setDirty(text, title) {
                dirtyEl.textContent = text;
                dirtyEl.hidden = !text;
                dirtyEl.title = title || '';
            }

            /* 每帧：把"收起 = 不画"这条状态重新按一遍。
             * 为什么需要：面板的 pane 切走/切回时 syncPaneVisibility 会把**所有**画布 hidden 置位，
             * 切回来再全部放开 —— 收起的级也会被一起放开。逐帧兜住，成本是几次 classList 读。 */
            function tick() {
                if (!host.isConnected || host.hidden) return;
                for (const ch of inst.cards) {
                    const st = ch.stagesRef[ch.labK - 1];
                    if (st && st.collapsed && !ch.hidden) ch.hidden = true;
                }
            }

            LIVE.push(inst);
            return inst;
        },

        destroy(p, inst) {
            if (!inst) return;
            const h = H();
            if (inst.out) h.dropChart(p, inst.out);
            for (const c of inst.cards || []) h.dropChart(p, c);
            const i = LIVE.indexOf(inst);
            if (i >= 0) LIVE.splice(i, 1);
        },

        // 每帧：各实例自己决定画不画（隐藏 / 离树的跳过）
        tick() {
            for (const inst of LIVE) inst.tick();
        },
    });
})();
'use strict';

/* ============================================================
 * dspeditview —— 编辑器视图：一份关联草稿的标题 / 说明 / 级联 / 逐级出图，保存才写回
 *
 * **它不是"右栏专属视图"**：p.key 是那一条的**文件路径**（content/My Modules/<id>.json），
 * 与其它所有视图同一种身份（早期版本这里装的是裸 id，现在已经统一，页面那边负责翻译成条目 id），
 * 打开方式与其它视图完全一样 —— open({ file, viewer: 'dspeditview', slot })，slot 可以是
 * 右栏（默认落点）也可以是中栏。它只是**默认**被放在右栏，因为右栏窄、正适合密集的表单与级联卡。
 *
 * 与宿主的分工（编辑器尤其明显）：
 *   草稿的**是什么**（DOC 条目 / 草稿表 / 写回 / 落盘）是文档模型的事，全在页面（dspHost.edit）；
 *   草稿的**长什么样**（空态、标题说明、逐级卡、画布、工具条）是本视图的事。
 *
 * 逐级出图：一张卡 = 一级 = 一张图，第 k 张跑前 k 级。卡头（收起也在）管编排：启用 / 换算子 /
 * 参数 hint / 上移下移插入删除；卡身管作用：参数控件 + 该级画布。收起时头部足以判断这一级是什么。
 * 换算子（OpPicker 触发器）与插入一级（同一个浮层、open(anchor) 就地弹）看到的是同一份算子清单。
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

    // 算子选择触发器：OpPicker（GroupedMenu 的算子特例）—— 弹出部分是分组菜单而不是
    // 原生 <select> 的系统层。分组名 / ◇⧉ 前缀 / 行内提示都由页面的 window.dspOps hook 给，
    // 视图不认注册表形状；「+」插入一级弹的是同一份清单（见 openInsertMenu）。
    function opPick(cur, onChange, tip) {
        const U = window.UIControls;
        const w = U.WIDGETS.OpPicker(
            { triggerClass: 'sel', title: tip || '', placeholder: '选算子' },
            { get: () => cur, commit: (v) => onChange(v), ctx: () => ({}) }
        );
        return w.el;
    }

    Views.registerView({
        id: 'dspeditview',

        mount(p) {
            const h = H();
            const host = p.el;
            host.textContent = '';

            /* ---- DOM（视图自建，跟 dsplistview / dspview 一个规矩；页面不再留静态骨架） ---- */
            // 不给"未保存"文字提示：脏标记在标签条（黄点）与左树（✎）各有一份，
            // 面板里再顶一行等于同一件事说三遍。
            const body = document.createElement('div'); body.className = 'lbody';
            const erow = document.createElement('div'); erow.className = 'erow';
            const ordEl = document.createElement('span'); ordEl.className = 'ord';
            const titleEl = document.createElement('input');
            titleEl.type = 'text'; titleEl.className = 'ttl'; titleEl.maxLength = 60; titleEl.placeholder = '标题';
            erow.append(ordEl, titleEl);

            const descEl = document.createElement('textarea');
            descEl.className = 'dsc'; descEl.rows = 1; descEl.maxLength = 400;
            descEl.placeholder = '说明（鼠标悬停中间卡片时显示）';
            // 改标题/说明也要走 sync：横幅的显隐取决于"有没有待保存改动"，只 dirty() 不够
            descEl.addEventListener('input', () => { const d = E().draft(p.key); if (!d) return; d.desc = descEl.value.slice(0, 400); sync(false); });
            titleEl.addEventListener('input', () => { const d = E().draft(p.key); if (!d) return; d.title = titleEl.value.slice(0, 60); sync(false); });

            const pipe = document.createElement('div'); pipe.className = 'pipe';
            const cv = document.createElement('canvas'); cv.className = 'mx';

            /* 只读来源提示：**浮在 pane 内**的 NoticeBar 控件（不占布局，不挤动编辑器排版）。
             * 两份状态挂在 pane 上（p._roDismissed / p._roArmed）：
             *   · 它描述的是"这个 pane 的打开目标"（来源只读、是否已按过保存），不是编辑器内容；
             *   · 视图会被 paneMount 重建，挂在闭包里的"已关闭/已点亮"会被重置；
             *   · 页面在保存时也要点亮它 —— 双方经同一个对象交接，不用互相暴露方法。
             * 只读会话本来就是会话级的（不落盘），所以这两份状态也不必写进 $appState.json。 */
            const NoticeBar = (window.UIControls && UIControls.WIDGETS) ? UIControls.WIDGETS.NoticeBar : null;
            const roBar = NoticeBar ? NoticeBar(
                { text: '', actionText: '另存为…', actionTitle: '把当前内容存成一条新的「我的模块」（模板本身不动）', dismissTitle: '关掉这条提示（本次会话内不再显示）' },
                {
                    onAction: () => {
                        // 从横幅自己发起另存为：先把自己收掉。
                        // 不依赖弹框那边的 _roEmbedded 兜底 —— 弹框没载入 / 提前返回时
                        // 横幅会一直浮着，看着像"点了没反应"。
                        p._roDismissed = true; p._roArmed = false;
                        roBar.hide();
                        if (h.edit.saveAs) h.edit.saveAs(p.key);
                    },
                    onDismiss: () => { p._roDismissed = true; p._roArmed = false; },
                },
            ) : null;
            if (roBar) {
                host.style.position = 'relative';      // 控件的定位祖先 = 这个 pane（只在编辑器上设，不动全局）
                host.appendChild(roBar.el);
            }

            const tools = document.createElement('div'); tools.className = 'ltools';
            const mkBtn = (txt, title, fn, cls) => {
                const b = document.createElement('button');
                b.type = 'button'; b.className = 'lbtn' + (cls ? ' ' + cls : ''); b.textContent = txt; b.title = title;
                b.addEventListener('click', fn);
                tools.appendChild(b);
                return b;
            };
            // 工具条不留「保存」：Ctrl/Cmd+S、左树那一行的右键「保存」、关标签时的「保存并关闭」
            // 都已经覆盖了同一个动作，再摆一个按钮只会让人猜"这三个有没有区别"。
            // （没写进正式文件的改动本来就会自动落到 content/Unsaved/，保存是"提升"不是"抢救"。）
            const addBtn = mkBtn('+ 加一级', '在链尾追加一级（上限 8 级，12 音级 × 250 点远超够用）；想插在中间就点某一级卡头的「+」', (ev) => openInsertMenu(ev, -1), 'edit-only');
            mkBtn('清空', '清空级联 = 不做任何变换（保存后该格将与 0 号输入同图）', () => {
                const d = E().draft(p.key); if (!d) return;
                d.stages.length = 0;
                // 收起态不在这儿动：csFit 对 n=0 一概不动（0 表示"级数未知"，不是"空链"）。
                // 真清空之后再加级，长度自检会自然把旧的那条作废。
                inst.sync(true);
            }, 'edit-only');

            const charts = document.createElement('div'); charts.className = 'lcharts';
            body.append(erow, descEl, pipe, cv, tools, charts);
            host.appendChild(body);

            /* ---- 运行时 ---- */
            const inst = { p, out: null, cards: [], sync, tick };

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
                // 长度自检：记着的收起态若与当前级数对不上（内容在别处改过 / 换了草稿），整条作废、全展开。
                h.cs.fit(p.key, last);
                const ops = h.ops();
                // 只画第 1..N 级（第 0 级是原始输入，不在这里重复出图）
                for (let k = 1; k <= last; k++) {
                    const st = S[k - 1];
                    // 收起态住在 view.viewstate：stage 对象上已经没有这个字段了。没记过 = 展开。
                    const collapsed = h.cs.at(p.key, k - 1);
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

                    const sel = opPick(st.id, (v) => { st.id = v; st.p = {}; sync(true); },
                        ops[st.id] ? (ops[st.id].plain ? '自管输入输出（plain/sink，老路径不可比）'
                            : (ops[st.id].kind === 'vector' ? '整条 12 音级一起算（跨音级上下文）' : '逐音级独立映射')) : '');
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
                    // 换序同理：收起位是跟着位置走的（记住的是"这一格"，不是"这个算子"）
                    mkOp('↑', '上移一级（改变执行顺序）', () => {
                        if (k <= 1) return;
                        [S[k - 2], S[k - 1]] = [S[k - 1], S[k - 2]];
                        h.cs.swap(p.key, k - 2, k - 1);
                        sync(true);
                    }).disabled = k === 1;
                    mkOp('↓', '下移一级（改变执行顺序）', () => {
                        if (k > last) return;
                        [S[k], S[k - 1]] = [S[k - 1], S[k]];
                        h.cs.swap(p.key, k - 1, k);
                        sync(true);
                    }).disabled = k === last;
                    // 插入：与"上移下移"互补 —— 那两个只换位置，这个才改级数。
                    // 不弹模态：就地弹出算子菜单（与卡头"换算子"同一个 GroupedMenu 浮层、同一份清单），贴点击位置弹
                    mkOp('+', '在这一级之前插入一级（弹出算子菜单，点一下就插到这里）', (ev) => openInsertMenu(ev, k - 1));
                    // 删一级要连带搬走它的收起位：下标会跟着移位，少搬一步就整串错位
                    // （第 3 级的状态掉到第 4 级头上）
                    mkOp('✕', '删除这一级', () => { S.splice(k - 1, 1); h.cs.remove(p.key, k - 1); sync(true); }, 'del');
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
                        h.cs.set(p.key, k - 1, !h.cs.at(p.key, k - 1));   // 视图状态自带存档，内容不被判脏
                        // **先把 ch.hidden 按新状态刷一遍，再重量画布**：下面那行读的正是 ch.hidden。
                        // 早先这一步漏了（applyCollapse 只在末尾的 label() 里做），
                        // 于是量尺寸读到的是点击**之前**的值 —— 展开一路恰好跳过量宽（ch.hidden 还是 true），
                        // ch.w 停在建卡时的 0，body 打开了画布却没有宽度，看上去就是"点了没反应"。
                        applyCollapse(ch);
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

            // 收起态只由 view.viewstate 里那条数组决定。越界保护：cards 与当前级联由 rebuild 保持同长，
            // 这里再兜一层 —— 任何漏 rebuild 的路径都只该丢一张图，不该把整页打挂
            function applyCollapse(ch) {
                const st = ch.stagesRef[ch.labK - 1];
                if (!st) { ch.hidden = true; return; }
                ch.card.classList.toggle('collapsed', h.cs.at(p.key, ch.labK - 1));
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
             * 页面侧的 refreshDirty / saveViewState 等都通过 dspHost.edit 回调本函数。 */
            function sync(rebuild) {
                const d = E().draft(p.key);
                pipe.textContent = d ? h.pipeSummary({ stages: d.stages }) : '';
                out.hidden = !d;                 // 空态时画布不参与绘制（display:none 画了也白画）
                // 只读来源提示条：readonly / from 由 draftOf 的 cloneEntry 一路带过来，
                // 另存为成功之后页面会把它们摘掉并再 sync 一次，提示自然消失。
                // 只在**有待保存的改动**或**按过保存**时出现：刚打开、什么都没改就不占地方
                // （否则"打开一个模板"就先挂一条警告，反而像出错了）。
                const ro = (d && d.readonly) ? String(d.from || '') : '';
                const needSave = !!(h.edit.dirtyOf && h.edit.dirtyOf(p.key));
                if (roBar) {
                    // 只留一句：来源路径在标题下方/树里都看得到，不必在提示条里再念一遍
                    if (ro) roBar.set('文件只读，你可以另存为');
                    if (ro && !p._roDismissed && !p._roEmbedded && (needSave || !!p._roArmed)) roBar.show();
                    else roBar.hide();
                }
                if (d) {
                    ordEl.textContent = E().ordOf(d.id);
                    // 正在输入的那个框跳过回写，避免打字被自己打断
                    if (document.activeElement !== titleEl) titleEl.value = d.title;
                    if (document.activeElement !== descEl) descEl.value = d.desc;
                }
                E().dirty();
                if (rebuild) rebuildCards();
                else label();
            }

            /* 插入 / 追加一级：就地弹算子菜单（OpPicker 的浮层），不再走模态。
             * ev  = 点击事件：at 取光标位置，菜单贴点击处弹（与右键菜单同一个口径）
             * at  = 插入位（0 起）；-1 = 链尾（工具栏「+ 加一级」）。
             * get() 给 null：插入时没有"当前值"，菜单里不该有选中项 —— 高亮一行会让人
             * 以为那就是默认值（其实是上一级的算子），点了反而要改。 */
            function openInsertMenu(ev, at) {
                const U = window.UIControls;
                if (!U || !U.WIDGETS.OpPicker) return;
                const d = E().draft(p.key);
                if (!d) return;
                const S = d.stages || (d.stages = []);
                if (S.length >= E().maxStages()) return;                  // 12 音级 × 250 点，8 级已远超需要
                const pos = (typeof at === 'number' && at >= 0) ? Math.max(0, Math.min(at, S.length)) : S.length;
                // 不挂 el（触发器），只拿 open(anchor, at) 当菜单用 —— 浮层与卡头"换算子"完全同一个
                U.WIDGETS.OpPicker({}, {
                    get: () => null,
                    commit: (v) => insertStage(v, pos),
                    ctx: () => ({}),
                }).open(ev.currentTarget, { x: ev.clientX, y: ev.clientY });
            }

            function insertStage(id, at) {
                const d = E().draft(p.key);
                if (!d) return;
                const S = d.stages || (d.stages = []);
                if (S.length >= E().maxStages()) return;
                // 插入位再钳一次：菜单开着的时候链可能被改过（卡头换算子 / 删除都重建卡片）
                const pos = Math.max(0, Math.min(at, S.length));
                // 新增的一级默认收起：它在链中间/末尾但不是"末级默认展开"那条，除非整条链只有它
                // （这一句要在 splice 之前求值，那时 S.length 还是插入前的级数）
                const autoCollapse = S.length !== 0;
                // stage 形状由宿主按投影表造（视图不拼 id/on/p）：{id,on,p}，一个视图字段都不带。
                // 收起位是同一批下标，同一个 pos 一并插进去 —— 后面的级照旧保住各自的状态。
                S.splice(pos, 0, h.newStage(id));
                h.cs.insert(p.key, pos, autoCollapse);
                sync(true);
            }

            /* 每帧：把"收起 = 不画"这条状态重新按一遍。
             * 为什么需要：面板的 pane 切走/切回时 syncPaneVisibility 会把**所有**画布 hidden 置位，
             * 切回来再全部放开 —— 收起的级也会被一起放开。逐帧兜住，成本是几次 classList 读。 */
            function tick() {
                if (!host.isConnected || host.hidden) return;
                for (const ch of inst.cards) {
                    const st = ch.stagesRef[ch.labK - 1];
                    if (st && h.cs.at(p.key, ch.labK - 1) && !ch.hidden) ch.hidden = true;
                }
            }

            // 首挂就把目标灌进来：标题 / 说明 / 序号在 sync 里回填，级联卡由 rebuildCards 建。
            // 打开路径（editorOpen → open → centerActivate → paneMount）上没有人调 syncEditors，
            // 不在这儿自灌的话，新开的编辑器要等下一次保存 / 改名 / 合并才有内容。
            // 注：此刻 p._vi 还没被宿主赋值（mountView 是 p._vi = V.mount(p)），sync 里的
            // E().dirty() 找不到本实例 —— 脏标记不归面板管（标签黄点 / 树上 ✎），这里无需补。
            inst.sync(true);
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
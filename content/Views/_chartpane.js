'use strict';

/* ============================================================
 * _chartpane —— 视图共用的「图表底座」（content/Views/ 内部件，**不注册视图**）
 *
 * dsplistview / dspview 都要干同一件事：一张画布 + 一条参数条 + 一排播放按钮，
 * 再把画布登记给页面主循环去做环形推进。这套东西抄一遍就是两份漂移，所以放这里共用。
 * 文件名带下划线 = 内部件：它不进文件树（服务端跳过 `_` 开头的 .js），也不是一个可打开的视图。
 *
 * 与宿主的分工：
 *   底座只做 **DOM 与登记**；凡是"要读数据 / 要存状态 / 要改文档"的都走 window.dspHost。
 *   画布的真正推进与绘制在页面主循环里（addChart 登记 → loop() 逐帧推进 → drawChart）。
 *
 * 用法：const B = window.DSPChartPane;（宿主页面在 Views.js 之后、视图之前载入本文件）
 * ============================================================ */

(function () {
    const B = (window.DSPChartPane = window.DSPChartPane || {});
    // 门面是页面在启动时挂上的，模块加载期拿不到 → 每次调用现取
    const H = () => window.dspHost;

    B.LIST_C_H = 76;      // 列表卡片里的画布高（thumb）
    B.ONE_C_H = 200;      // 单文件大图的画布高

    /* 一块图表（= 主循环认识的那种 ch）。
     * 注意 out/w/h/render 这些字段是主循环的契约，字段名别改；其余字段（pipeEl/card/pbar…）是本底座自己用的。 */
    B.newChart = function (opts) {
        const h = H();
        return {
            file: opts.file, stages: opts.stages,
            out: h.newWindowBuf(h.CHART_N),
            w: 0, h: opts.height,
            cv: opts.cv, ctx: opts.cv.getContext('2d'),
            pipeEl: opts.pipeEl || null, card: opts.card || null,
            isView: true,
            render: h.renderOf(opts.file),
        };
    };

    /* 条目底部那条 = 参数条 + 播放按钮（画面在上、控件在下）。
     * 参数改的是内存里这一条链：模板是只读文件（要固化就「从模板新建」）；
     * 我的模块直接改到 DOC 那一格上，没写进正式文件的改动落在 content/Unsaved/ 里，
     * 按「保存」才写回文件。 */
    B.chartFoot = function (host, t, ch) {
        const h = H();
        const foot = document.createElement('div'); foot.className = 'foot';
// 脚上的交互与卡片的关系，只有**一条**规则：
//   click   **一律冒泡** —— 点了哪张卡的控件，那张卡就选中。
//          早先这里连 click 一起挡了，结果点参数条/播放钮都不选中；而 stopPropagation
//          只挡冒泡、**挡不住浏览器累加它的全局连击计数** —— 点几下控件之后，那次卡片
//          click 的 ev.detail 已经被抬到 2/3…，于是"选中"被守卫悄悄吞掉。控件没吃掉点击，
//          是它抬高了计数、把后面真正的点击连带废掉。
//   dblclick 挡住 —— 双击控件不该打开这条（它是 click 的另一个事件，挡 click 挡不住它）。
// 挂在 foot 这一个祖先上：里面有参数条**自建**的 select/input、模式按钮、播放/复位、
// 延迟明细小字，全是后加的控件；挂在祖先上一次管住全部，将来再加也不会漏。
// 卡片本体（画布/标题/说明）不在 foot 里，双击照常打开。
foot.addEventListener('dblclick', (ev) => ev.stopPropagation());
        const pbar = document.createElement('div'); pbar.className = 'pbar';
        pbar.title = h.isDspFile(t.file)
            ? '改的是这一条的参数，按「保存」才写回文件'
            : '调的是内存里的预览参数，不写回 content/Modules/ 里的文件';
        const prow = document.createElement('div'); prow.className = 'prow';
        const playBtn = document.createElement('button');
        playBtn.type = 'button'; playBtn.className = 'pb';
        playBtn.addEventListener('click', () => h.setPaused(t.file, !h.isPaused(t.file)));
        const rstBtn = document.createElement('button');
        rstBtn.type = 'button'; rstBtn.className = 'pb'; rstBtn.textContent = '↺';
        rstBtn.title = '把调过的参数还原成文件里写的那些';
        rstBtn.addEventListener('click', () => h.resetItemParams(t));
        prow.append(h.makeModeButton(ch), playBtn, rstBtn);
        foot.append(pbar, prow);
        host.appendChild(foot);
        ch.pbar = pbar; ch.playBtn = playBtn;
        h.buildParams(pbar, h.chartParamSpecs(ch), () => {
            if (ch.pipeEl) ch.pipeEl.textContent = h.pipeSummary(ch);   // 大图没有摘要行了（与级联卡重复）；列表卡还有
            h.paramsChanged(t);
        }, () => ({ input: h.frameInput(ch.stages) }));
        // 管线分段耗时（⑤链 / ⑥端到端）：页面主循环 2Hz 节流写这块文本；
        // 隐藏/暂停的图主循环不画 → 不会出现假数据。挂 ch 上（ch.pperf），视图自己不更新它。
        // 放参数条（pbar 会换行）而不是按钮行（prow 定宽可能被卡片裁掉），窄卡也看得见。
        // **可点击**：弹出分段延迟明细表（showPipeLatency，页面提供）。
        const perf = document.createElement('span');
        perf.className = 'pperf';
        perf.style.cssText = 'margin-left:auto;font:10px monospace;color:#7f92bd;white-space:nowrap;cursor:pointer;';
        perf.title = '点击：管线分段延迟明细表';
        perf.addEventListener('click', () => { if (h.showPipeLatency) h.showPipeLatency(ch); });
        pbar.appendChild(perf);
        ch.pperf = perf;
        h.renderPlayBtn(ch);
        return foot;
    };

    /* 视图重建出来的画布要接回存档里的暂停状态：置 paused（主循环跳过）+ 把快照画回位图 */
    B.bindPause = function (ch) {
        const h = H();
        ch.paused = h.isPaused(ch.file);
        if (ch.paused) h.paintShot(ch);
        h.renderPlayBtn(ch);
    };

    /* dsplistview 卡片：单击 = 只选中（不切视图），双击才打开这一条的链路视图。
     * 选中态是 pane 自己的（同一条 DSP 在别的标签里选中与这里无关）。 */
    B.setSel = function (p, file) {
        if (file === p.sel) return;
        p.sel = file;
        if (!p.el) return;
        for (const c of p.el.children) {
            if (c.classList && c.classList.contains('tcard')) c.classList.toggle('sel', c.dataset.file === p.sel);
        }
    };

    /* 挂完一块画布的收尾：量尺寸 → 接暂停状态 → 登记主循环。
     * 顺序与原来逐个视图里的写法一致（先量尺寸再 bindPause，快照才不会画进 0 宽的位图）。
     * 这里**不** refitAll —— 一屏十几张卡，逐张重排等于把位图重建十几遍；
     * 需要补位图（异步加载完才挂的视图）由视图在整屏画完后调一次 refitIfVisible。 */
    B.finish = function (p, cv, ch, height) {
        const h = H();
        ch.w = h.fitCanvas(cv, height);
        B.bindPause(ch);
        h.addChart(p, ch);
    };

    /* 异步挂载的补位图：这次渲染发生在切走之后时，容器当时是 0 宽量的，切回来得重建一次。 */
    B.refitIfVisible = function (p) {
        const h = H();
        if (h.paneVisible(p.key)) h.refitAll();
    };
})();
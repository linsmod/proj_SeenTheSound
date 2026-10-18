'use strict';

/* ============================================================
 * dspview —— 单个文件的链路视图：大画布 + 逐级算子铭牌 + 参数条/播放条
 *
 * 与 dsplistview 的分工：那一个是"一屏很多条、每条一格小画布"，这一个把**一条**摊开讲：
 * 文件标题/说明、整条链的实时大图、每一级的算子铭牌（kind / 参数），底部是共享的参数条。
 *
 * **没有入口按钮行**：保存 / 编辑 / 复制 / 删除 / 从模板新建都在左树那一行的右键菜单里，
 * 回列表与关标签是标签条自己的事。同一个动作在两个地方都能按，只会让人猜"这两个有没有区别"。
 *
 * 只读与否由文件所在目录决定（页面的规矩）：content/Modules/ 是出厂预设，
 * 参数照改但落不了盘，要固化就走右键「从模板新建」。
 *
 * 契约：mount(p) → 往 p.el 摆 DOM；画布走 dspHost.addChart 登记给页面主循环。
 * ============================================================ */

(function () {
    const H = () => window.dspHost;
    const B = () => window.DSPChartPane;

    // 每一级的铭牌：序号 + 算子名 + 参数串 + kind 字形。tooltip 说清这一级是"逐音级 / 整条 / 自管"。
    function stageChips(host, stages) {
        const h = H();
        const ops = h.ops();
        const stbox = document.createElement('div'); stbox.className = 'stages';
        stages.forEach((s, i) => {
            const chip = document.createElement('span');
            chip.className = 'st' + (s.on ? '' : ' off');
            const op = ops[s.id];
            if (!op) {                                   // 磁盘上写了个注册表里没有的 id：照原样显示，别抛
                chip.textContent = `${h.ordLabel(i + 1)} ${s.id}（未注册）`;
                stbox.appendChild(chip);
                return;
            }
            const fp = h.fmtParams(s.p);
            chip.textContent = `${h.ordLabel(i + 1)} ${op.label}${fp ? '(' + fp + ')' : ''}`
                + `${op.kind === 'vector' ? ' ⧉' : (op.plain ? ' ◇' : '')}`;
            chip.title = (op.plain ? '自管输入输出（plain/sink）' : (op.kind === 'vector' ? '整条 12 音级一起算（跨音级上下文）' : '逐音级独立映射'))
                + (s.on ? '' : ' · 这一级已停用');
            stbox.appendChild(chip);
        });
        host.appendChild(stbox);
        return stbox;
    }

    // （这里原本有一行入口按钮：保存 / 编辑 / 复制 / 删除 / 从模板新建 / 回列表 / 关闭。
    //   全删了 —— 条目级动作在左树那一行的右键菜单里，回列表与关标签归标签条，
    //   同一个动作两个入口只会让人猜"有没有区别"。见文件头。）

    Views.registerView({
        id: 'dspview',

        async mount(p) {
            const h = H(), Bz = B();
            const file = p.key, tok = p.token, host = p.el;
            host.textContent = '';
            const load = document.createElement('div'); load.className = 'tpl-empty'; load.textContent = '读取 ' + file + ' …';
            host.appendChild(load);
            const t = await h.getItem(file);
            // 期间标签被重挂 / 关掉 → 这次渲染作废
            if (!t || p.token !== tok) return;
            const stages = h.stagesOfItem(t);
            host.textContent = '';

            const nf = document.createElement('div'); nf.className = 'vfile'; nf.textContent = file;
            const vh = document.createElement('div'); vh.className = 'vh'; vh.textContent = t.title;
            const vd = document.createElement('div'); vd.className = 'vdesc'; vd.textContent = t.desc || '（无说明）';
            // 管道摘要不进大图：下面的级联卡逐级带同名参数（① 输入源(src=…)），再放一行整链摘要是纯重复。
            // 列表卡片没有级联卡，摘要保留在那里。
            const cv = document.createElement('canvas'); cv.className = 'mx';
            host.append(nf, vh, vd, cv);

            const ch = Bz.newChart({ file, stages, cv, height: Bz.ONE_C_H, card: host });
            Bz.chartFoot(host, t, ch);                       // 参数条 + 播放/还原：与列表卡片同一套
            stageChips(host, stages);

            Bz.finish(p, cv, ch, Bz.ONE_C_H);
            Bz.refitIfVisible(p);        // 这次渲染跨了 await（切走时容器是 0 宽量的），补一次位图
        },
    });
})();
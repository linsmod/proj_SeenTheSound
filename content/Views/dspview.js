'use strict';

/* ============================================================
 * dspview —— 单个文件的链路视图：大画布 + 逐级算子铭牌 + 入口按钮 + 参数条/播放条
 *
 * 与 dsplistview 的分工：那一个是"一屏很多条、每条一格小画布"，这一个把**一条**摊开讲：
 * 文件标题/说明、整条链的实时大图、每一级的算子铭牌（kind / 参数），底部是共享的参数条。
 *
 * 只读与否由文件所在目录决定（页面的规矩）：
 *   content/My Modules/   可改可存 → 保存 / 编辑 / 复制 / 删除
 *   content/Modules/ 只读     → 从模板新建
 * 具体动作都走 dspHost 的条目级接口，视图本身不碰文档模型。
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

    // 入口按钮一行：我的模块给"保存/编辑/复制/删除"，模板只给"从模板新建"；末尾是"回列表 / 关闭"。
    function entryTools(host, t, dir) {
        const h = H();
        const tools = document.createElement('div'); tools.className = 'vtools';
        const mk = (txt, title, fn, cls) => {
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'lbtn' + (cls ? ' ' + cls : ''); b.textContent = txt; b.title = title;
            b.addEventListener('click', fn);
            tools.appendChild(b);
            return b;
        };
        const id = h.stemOf(t.file);
        if (dir === h.DIR_DSP) {
            mk('💾 保存', '把这一条（含调过的参数）写回 ' + t.file, () => h.saveDspFile(t), 'primary');
            mk('✎ 编辑', '在右栏编辑器里改标题 / 说明 / 级联', () => h.editDsp(id));
            mk('复制', '克隆成新的一条', () => h.cloneAsNew(id));
            mk('删除', '从 content/My Modules/ 里删掉这一条', () => h.deleteChart(id), 'danger');
        } else {
            mk('从模板新建', '按当前这份（含你调过的参数）克隆一份可编辑的「我的模块」', () => h.newFromStagesFile(t), 'primary');
        }
        mk('← 列表', '回到 ' + dir + ' 的列表视图', () => h.open({ file: dir }));
        mk('✕ 关闭', '回到默认目录列表（content/Modules/）', () => h.open({ file: '' }));
        host.appendChild(tools);
        return tools;
    }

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
            entryTools(host, t, h.dirOf(file));

            Bz.finish(p, cv, ch, Bz.ONE_C_H);
            Bz.refitIfVisible(p);        // 这次渲染跨了 await（切走时容器是 0 宽量的），补一次位图
        },
    });
})();
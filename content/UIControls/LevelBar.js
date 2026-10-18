'use strict';

/* ============================================================
 * LevelBar —— 只读电平条控件（设备表 devicelistview 的「实时电平」列在用）
 *
 * 与参数控件（NumberBox / DropdownList…）的差别只有一条：**没有 get/commit 契约** ——
 * 它不采集用户输入，读数由宿主推进来。工厂返回的实例上有：
 *
 *   set(snapshot)   snapshot = { db, peakDb, err, t }（/api/levels/stream 的单设备条目；
 *                   t = 快照出生时刻 epoch ms，给了就顺带显示数据龄）
 *                   或 null（空态：显示 —）。条宽按 [minDb, maxDb] 线性映射，
 *                   颜色按 warmDb/hotDb 分三档；tooltip 带峰值口径与数据来源。
 *   refresh()       清回空态（显示件没有"回读"可言，给调用方一个明确的复位口）。
 *
 * spec.control 可覆盖：minDb/maxDb（条宽 dB 范围，默认 -60/0 dBFS）、
 * warmDb/hotDb（配色分档，默认 -18/-6）、fractionDigits（文本小数位，默认 1）。
 *
 * 样式自注入一次（#lvlbar-css）：控件要能脱离页面 CSS 独立工作 ——
 * 显示件没有可写的值，页面不需要为它记任何东西。
 * ============================================================ */

(function () {
    const UIControls = window.UIControls;
    if (!UIControls) throw new Error('LevelBar 需要先载入 UIControls.js');

    (function injectCss() {
        if (document.getElementById('lvlbar-css')) return;
        const st = document.createElement('style');
        st.id = 'lvlbar-css';
        st.textContent = '.lvl{position:relative;min-width:120px;height:16px;background:rgba(255,255,255,.06);'
            + 'border-radius:3px;overflow:hidden;display:flex;align-items:center}'
            + '.lvl-bar{position:absolute;left:0;top:0;bottom:0;width:0;background:#3f8f5f;transition:width .12s linear}'
            + '.lvl-bar.warm{background:#b0893f}.lvl-bar.hot{background:#b04f3f}'
            + '.lvl-txt{position:relative;z-index:1;font:10px/16px monospace;padding:0 6px;color:#cfe0f5;white-space:nowrap}';
        document.head.appendChild(st);
    })();

    UIControls.registerControl('LevelBar', function (spec, api) {
        const c = (spec && spec.control) || {};
        const num = (v, d) => (typeof v === 'number' && isFinite(v)) ? v : d;
        const min = num(c.minDb, -60);
        const max = num(c.maxDb, 0);
        const warm = num(c.warmDb, -18);
        const hot = num(c.hotDb, -6);
        const digits = Math.max(0, Math.round(num(c.fractionDigits, 1)));

        const wrap = document.createElement('div');
        wrap.className = 'lvl';
        wrap.style.cursor = 'pointer';
        const bar = document.createElement('div');
        bar.className = 'lvl-bar';
        const txt = document.createElement('span');
        txt.className = 'lvl-txt';
        wrap.append(bar, txt);

        let lastSnap = null;                     // 最近一次 set 的快照（宿主点击弹明细用）
        const set = (d) => {
            if (!d || d.db == null) {
                txt.textContent = '—';
                bar.style.width = '0%';
                bar.className = 'lvl-bar';
                wrap.title = (d && d.err) ? '打不开这条设备的监视流：' + d.err : '还没有数据（服务端 10Hz 广播）';
                return;
            }
            const db = d.db, pk = d.peakDb;
            // 数据龄 = 快照出生（d.t，服务端 epoch ms）→ 本格上屏。控件只算"给我的快照多老了"，
            // 不关心它从哪来。时钟域：跨机部署时 Date.now 与服务端时钟有偏移，龄值只能当参考。
            const age = (d.t != null) ? Math.max(0, Date.now() - d.t) : null;
            const frac = Math.max(0, Math.min(1, (db - min) / (max - min)));
            bar.style.width = (frac * 100).toFixed(1) + '%';
            bar.className = 'lvl-bar' + (db > hot ? ' hot' : (db > warm ? ' warm' : ''));
            txt.textContent = db.toFixed(digits) + ' dB'
                + (age != null ? ' · ' + Math.round(age) + 'ms' : '');
            wrap.title = 'RMS ' + db.toFixed(digits) + ' dBFS，峰值 '
                + (pk == null ? '—' : pk.toFixed(digits) + ' dBFS')
                + '\n来自 /api/levels/stream（旁路监视流，线性域现算）'
                + (age != null ? `\n数据龄 ${Math.round(age)} ms（服务端打戳 → 本格上屏；同机部署时钟偏差≈0）` : '');
        };
        set(null);
        wrap.title += '\n点击：这条旁路的延迟构成';
        wrap.addEventListener('click', () => {
            wrap.dispatchEvent(new CustomEvent('levelbar-click', { detail: { snapshot: lastSnap }, bubbles: true }));
        });

        return { el: wrap, set, refresh: () => set(null), get last() { return lastSnap; } };
    });
})();

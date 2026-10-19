'use strict';

/* ============================================================
 * capview —— 采集会话（虚拟节点 content/CapSessions/…）
 *
 * 两种 key：
 *   content/CapSessions/           → 清单：一格一个会话 + 「新建会话」
 *   content/CapSessions/<id>       → 单个会话的编辑卡（设备 / 增益 / 并行派生 / 派生的 buffer id + 图）
 *
 * 与 content/Captures/*.cap 的分工：.cap 是"这样采"的**配置模板**（可命名、可版本管理），
 * session 是"正在这么采"的**运行时实例**（自己的派生开关 + 自动生成的缓冲区命名空间）。
 *
 * 数据全在 view.captures（$appState.json 的视图状态），本视图只经 dspHost 读写：
 *   h.caps.*  会话 CRUD / running / 派生表 / buffer id
 *   h.devices() / h.switchDevice()
 *
 * 版式**不走新样式**：清单与会话卡都用既有那套——
 *   · 卡片 = .tcard，pane = .dsplist（与「我的模块」列表同一套：同尺寸、同盒型、同悬停）
 *   · 说明行 = .cmpv-head；路径行 = .tfile；标题 = .ttitle；副行 = .tdesc；等宽副行 = .pipe
 *   · 参数行 = .ctl（顶栏参数条同一个类：label 与控件同排）
 *   · 按钮 = .lbtn；小字 = .cap-note；buffer id = .cap-id（等宽青色）
 * 所以样式改动只动 CSS，视图不自己发明观感。
 * ============================================================ */

(function () {
    const H = () => window.dspHost;
    const P = () => window.DSPBufPack;
    // 已挂载的会话卡（只为了 tick 里有东西可画）。框架的 tick() 不回传实例
    // （Views.js："实例集合由各视图自管"），所以这层自管是约定内的；
    // 但**身份用返回的 inst 本身**，不拿 p 当钥匙 —— p._vi 记的就是它。
    let LIVE = [];
    const el = (tag, cls, text) => {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    };

    // 设备下拉的选项：系统默认 + 运行时枚举到的每个输入设备
    function deviceOptions(h) {
        const out = [{ v: 'default', t: '系统默认' }];
        for (const d of (h.devices() || [])) {
            out.push({ v: d.index, t: `#${d.index} ${d.name}${d.hostapi ? ' · ' + d.hostapi : ''}` });
        }
        return out;
    }

    function deviceText(c) {
        if (c.device === 'default') return '系统默认';
        if (typeof c.device === 'number') return '#' + c.device;
        return String(c.device);
    }

    function badge(on) {
        return el('span', 'badge ' + (on ? 'on' : 'off'), on ? 'running' : 'standby');
    }

    /* ---- 会话清单：一格一条，与「我的模块」列表同一种卡片 ---- */
    function mountList(p) {
        const h = H();
        const host = p.el;
        host.textContent = '';

        host.appendChild(el('div', 'cmpv-head',
            '采集会话：dev → capSession → 并行派生。每块缓冲的 id 是 <会话>/<基缓冲>（如 capSession0/spec.level），'
            + '勾选哪项就派生哪块；图形在会话卡里直接画。'));

        const list = h.caps.list();
        if (!list.length) {
            // 正常情况下到不了这儿：capsOf() 至少会造出默认会话 capSession0。
            host.appendChild(el('div', 'tpl-empty', '会话表读不到（宿主门面缺席？）。默认会话 capSession0 应当总是存在。'));
            return;
        }
        for (const c of list) {
            const card = el('div', 'tcard');
            card.appendChild(el('div', 'tfile', h.caps.keyOf(c.id)));
            const title = el('div', 'ttitle', c.label);
            title.appendChild(badge(h.caps.running(c)));
            card.appendChild(title);
            const onDerives = h.caps.derives.filter((d) => c.derives[d.saveKey] !== false);
            const onLabels = onDerives.map((d) => d.label);
            card.appendChild(el('div', 'tdesc', `设备 ${deviceText(c)} · 增益 ${c.gain} · 派生 ${onLabels.length ? onLabels.join(' / ') : '（全关）'}`));
            // 派生的 buffer id 用等宽副行（.pipe 是既有约定），一行读完
            const ids = onDerives.map((d) => h.caps.bufferId(c.id, d.buffer));
            if (ids.length) card.appendChild(el('div', 'pipe', ids.join(' · ')));
            card.title = '点击打开这个会话';
            card.addEventListener('click', () => h.open({ file: h.caps.keyOf(c.id) }));
            host.appendChild(card);
        }
    }

    /* ---- 单个会话的编辑卡 ---- */
/* 单个会话的编辑卡。
     *
     * **建一次，之后只更新受影响的区域。** 早先每次状态变化都整卡重建
     * （host.textContent = ''），于是换设备后焦点和滚动位置丢失、勾一次派生所有
     * 复选框闪一下 —— 而用户正手握着的那个 input 就是被销毁的那个。
     * 现在规则是 1:1：改什么只刷新哪一块。
     *   改名 / 增益 → 只写状态，DOM 本来就是对的
     *   设备       → 只刷徽标与启用按钮（running 是派生的）
     *   勾派生     → 只刷图区（复选框自己已经是对的状态，不该重建自己）
     */
    function buildSessionCard(h, c, p) {
        const host = p.el;
        const pk = P();
        const inst = { p, parts: [] };

        const card = el('div', 'tcard wide');
        card.appendChild(el('div', 'tfile', h.caps.keyOf(c.id)));
        const title = el('div', 'ttitle', c.label);
        const badgeEl = badge(false);
        title.appendChild(badgeEl);
        card.appendChild(title);

        // 名称：就地改名（与编辑器改标题同一个手感：input 事件即写）
        const rName = el('label', 'ctl', '名称 ');
        const nameIn = document.createElement('input');
        nameIn.type = 'text'; nameIn.maxLength = 40; nameIn.value = c.label;
        nameIn.addEventListener('input', () => { h.caps.update(c.id, { label: nameIn.value.slice(0, 40) }); });
        rName.appendChild(nameIn);
        card.appendChild(rName);

        // 设备
        const rDev = el('label', 'ctl', '设备 ');
        const sel = document.createElement('select');
        for (const o of deviceOptions(h)) {
            const op = document.createElement('option');
            op.value = String(o.v); op.textContent = o.t;
            if (String(c.device) === String(o.v)) op.selected = true;
            sel.appendChild(op);
        }
        sel.addEventListener('change', () => {
            const v = sel.value;
            h.caps.update(c.id, { device: v === 'default' ? 'default' : Number(v) });
            refreshBadge();                 // 换设备只影响"是不是 running"
        });
        rDev.appendChild(sel);
        card.appendChild(rDev);

        // 增益
        const rGain = el('label', 'ctl', '增益 ');
        const gain = document.createElement('input');
        gain.type = 'number'; gain.step = '0.1'; gain.min = '0.000001'; gain.max = '10000';
        gain.value = String(c.gain);
        gain.addEventListener('change', () => {
            let g = Number(gain.value);
            if (!Number.isFinite(g) || g <= 0) g = 1;
            g = Math.min(1e4, Math.max(1e-6, g));
            gain.value = String(g);
            h.caps.update(c.id, { gain: g });     // 只写状态：输入框的值已经是我们要的
        });
        rGain.appendChild(gain);
        card.appendChild(rGain);

        // 并行派生：勾选即"启用这条派生"，缓冲区 id 由会话 id 自动生成。
        card.appendChild(el('div', 'cap-note', '并行派生（勾上的会立刻画在下面；buffer id 由会话 id 生成）'));
        const derivedBox = el('div', 'cap-derived');
        card.appendChild(derivedBox);
        const noteEl = el('div', 'cap-note');
        card.appendChild(noteEl);
        const bufsBox = el('div', 'cap-bufs');
        card.appendChild(bufsBox);

        // 时间窗、画法、时间基一律问缓冲自己（b.present / pk.windowSec），
        // **别在视图里写 5s/2s 这种常数，也别按 b.ring 分流** —— ring 只是
        // "有没有声明 layout"的后果，是分配细节，拿它当语义迟早对不上。
        const secNum = (x) => (Number.isFinite(x) && x > 0 ? x.toFixed(1) + 's' : '—');
        const winOf = (b) => secNum(pk.windowSec(b, h));

        // 勾选区：只在校验/整体刷新时重建，日常勾选不动它（否则会销毁用户刚点的那个框）
        function refreshDerives() {
            derivedBox.textContent = '';
            for (const d of h.caps.derives) {
                const line = el('label', 'ctl');
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = c.derives[d.saveKey] !== false;
                cb.addEventListener('change', () => {
                    const next = Object.assign({}, c.derives, { [d.saveKey]: cb.checked });
                    h.caps.update(c.id, { derives: next });
                    refreshGraphs();
                });
                line.append(cb, el('span', '', d.label), el('span', 'cap-id', h.caps.bufferId(c.id, d.buffer)),
                    el('span', 'cap-note', d.note));
                derivedBox.appendChild(line);
            }
        }

        // 图区：勾上/取消派生只动这一块
        function refreshGraphs() {
            inst.parts = [];
            bufsBox.textContent = '';
            for (const d of h.caps.derives) {
                if (c.derives[d.saveKey] === false) continue;
                const ref = h.caps.bufferId(c.id, d.buffer);
                // 解析走门面（和链输入同一条路），不再自己 Buffers.get —— 视图不该知道
                // 会话命名空间怎么落到具体缓冲上，那条规则只有 bufOf 一份。
                const b = h.caps.resolve(ref);
                if (!b) continue;
                const wrap = el('div', 'cap-buf');
                wrap.appendChild(el('div', 'tfile', ref + ' · 窗口 ' + winOf(b)));
                const cv = document.createElement('canvas');
                cv.className = 'mx'; cv.style.height = '72px'; cv._h = 72; cv._w = 0;
                wrap.appendChild(cv);
                bufsBox.appendChild(wrap);
                inst.parts.push({ b, cv, ctx: cv.getContext('2d') });
            }
            if (inst.parts.length) {
                // 为什么两张图滚速不一样：它们的时间基本来就不同（帧域按列、样本域按样本）。
                // 写在这儿，免得把"尺度不同"看成"掉帧 / 重复写"。
                // 窗口长度从**已经建好的图**上读（同一个 windowSec），不再硬编码缓冲 id 另算一遍。
                const ringPart = inst.parts.find((x) => pk.windowKind(x.b) === 'ring');
                noteEl.textContent = `时间窗：帧域 ${winOf(inst.parts[0].b)}（${h.CHART_N} 列 × ${h.CHART_HZ}Hz）`
                    + (ringPart ? ` · 样本域 ${winOf(ringPart.b)}（自管环）—— 两种尺度，滚动速度自然不同` : '');
            } else {
                noteEl.textContent = '并行派生全关：没有图可画（勾上任意一项就会画出来）';
            }
            // 挂在树上之后再量宽：此时才有布局宽度（隐藏时留 0，tick 里补量）
            for (const pt of inst.parts) pt.cv._w = pk.fit(pt.cv);
        }

        // 启用 / 说明
        const foot = el('div', 'cap-foot');
        const act = el('button', 'lbtn', '启用此会话');
        act.type = 'button';
        act.title = '把服务端采集源切到这个会话的设备/增益（只切并启用这一路）';
        act.addEventListener('click', () => { h.caps.activate(c.id); refreshBadge(); });
        foot.appendChild(act);
        foot.appendChild(el('span', 'cap-note', '服务端目前只有一路采集：只有 running 的会话真的有数据，其余是 standby'));
        card.appendChild(foot);

        // running 是**派生**的：徽标与启用按钮都可能因别处改动而变化，统一在这里刷
        function refreshBadge() {
            const on = h.caps.running(c);
            badgeEl.className = 'badge ' + (on ? 'on' : 'off');
            badgeEl.textContent = on ? 'running' : 'standby';
            act.textContent = on ? '已在采集中' : '启用此会话';
            act.disabled = on;
        }

        host.appendChild(card);
        refreshDerives();
        refreshGraphs();
        refreshBadge();
        return { inst, refreshAll: () => { refreshDerives(); refreshGraphs(); refreshBadge(); } };
    }

    function mountOne(p, id) {
        const h = H();
        const c = h.caps.get(id);
// 同一条 key 重挂：先撤掉旧实例，别让 tick 画已经离树的那块
        const stale = LIVE.findIndex((x) => x.p === p);
        if (stale >= 0) LIVE.splice(stale, 1);
        const inst = { p, parts: [] };

        if (!c) {
            p.el.textContent = '';
            p.el.appendChild(el('div', 'tpl-empty', `会话 ${id} 已经不存在了（可能被删掉了）`));
            LIVE.push(inst);              // 空卡也要登记：它同样占着 p.el
            return inst;
        }
        const ui = buildSessionCard(h, c, p);
        LIVE.push(ui.inst);
        return ui.inst;
    }

    Views.registerView({
        id: 'capview',

        // 返回值会被宿主存进 p._vi —— 返回真实例，别再给个 {} 占位。
        mount(p) {
            const h = H();
            const key = String(p.key || '');
            const id = h.caps.idOf(key);
            if (!id) {
                mountList(p);
                const inst = { p, parts: [], list: true };
                const stale = LIVE.findIndex((x) => x.p === p);
                if (stale >= 0) LIVE.splice(stale, 1);
                LIVE.push(inst);
                return inst;
            }
            return mountOne(p, id);
        },

        // 派生缓冲的图每帧跟一次数据面：打包走 _bufpack、画交 ChartRenderers，
        // 所以会话卡里看到的与数据面是同一块环、同一套画法。
        tick() {
            const env = window.dspEnv;
            const pk = P();
            if (!env || !pk || !window.ChartRenderers) return;
            const now = performance.now();
            for (const inst of LIVE) {
                const hostEl = inst.p.el;
                if (!hostEl || hostEl.hidden || !hostEl.isConnected) continue;   // 隐藏/离树不画
                for (const part of inst.parts) {
                    if (now - (part.fitAt || 0) > 500) {        // 宽度变了再重量（每帧读 rect 会逼布局）
                        part.fitAt = now;
                        const w = Math.round(part.cv.getBoundingClientRect().width);
                        if (w > 0 && w !== part.cv._w) part.cv._w = pk.fit(part.cv);
                    }
                    const w = part.cv._w || 320;
                    const view = pk.view(part.b, w, part.cv._h, env);
                    if (view) ChartRenderers.get(pk.rendererOf(part.b)).draw(part.ctx, view);
                }
            }
        },

        // 框架把 p._vi 原样回传（Views.js 的 destroy(p, inst) 契约）——
        // 直接用它摘除，不必再按 p 线性扫一遍。
        destroy(p, inst) {
            const i = LIVE.indexOf(inst);
            if (i >= 0) { LIVE.splice(i, 1); return; }
            const byP = LIVE.findIndex((x) => x.p === p);   // 兜底：宿主没回传实例时
            if (byP >= 0) LIVE.splice(byP, 1);
        },
    });
})();

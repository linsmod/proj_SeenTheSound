'use strict';

/* ============================================================
 * capview —— 采集会话（虚拟节点 content/CapSessions/…）
 *
 * 两种 key：
 *   content/CapSessions/           → 清单：一格一个会话 + 「新建会话」
 *   content/CapSessions/<id>       → 单个会话的编辑卡（设备 / 增益 / 并行派生 / 派生的 buffer id + 图 + 属性表）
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
 * 唯一的例外是每块缓冲下面那张属性表：它是 content/UIControls/PropertyGrid.js 这个
 * **控件**，样式由控件自带（与 LevelBar / NoticeBar 同一路），视图只喂行。
 * 所以样式改动仍然只动 CSS —— 只是那部分 CSS 住在控件自己的文件里。
 * ============================================================ */

(function () {
    const H = () => window.dspHost;
    const P = () => window.DSPBufPack;
    // 属性表控件（只读显示件）。控件没载入时**照旧画图**，只是少一张表 ——
    // 少一张表好过整张会话卡白掉。
    const C = () => (window.UIControls && window.UIControls.WIDGETS ? window.UIControls.WIDGETS.PropertyGrid : null);
    // 实例集归 Views 注册表管（Views.mount 登记 / Views.tick 逐实例回调 /
    // Views.destroy 摘除）—— 视图里不再各养一份 LIVE，那是三份近似不等价的记账。
    // 所以本视图的 tick 只管"把这一张卡画出来"，不负责枚举。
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

    /* 时间窗、画法、时间基一律问缓冲自己（b.present / pk.windowSec），
     * **别在视图里写 5s/2s 这种常数，也别按 b.ring 分流** —— ring 只是
     * "有没有声明 layout"的后果，是分配细节，拿它当语义迟早对不上。 */
    const secNum = (x) => (Number.isFinite(x) && x > 0 ? x.toFixed(1) + 's' : '—');
    const winOf = (h, b) => secNum(P().windowSec(b, h));

    // 轴：'ch[12] × t[250]'（与 fnview 参数/缓冲铭牌那套 dims 写法同口径）。
    // 没声明 layout 的自管缓冲压根没有 ax —— 那是"没有这根轴"，不是"轴长为 0"。
    const axText = (a) => (Array.isArray(a) && a.length)
        ? a.map((x) => x.name + '[' + x.size + ']').join(' × ') : null;

    /* 一块缓冲的属性表：**声明的**（注册表模块写下的字段）与**实况的**（现在实际多大）
     * 摆在一张表里。实况项的值写成函数 → 属性表每次重画才问，所以"刚建好还没数据"
     * "换设备重建过环"这类变化在勾完派生后自己会跟上，不必手动重挂卡片。
     *
     * 行的分组按"读的人会先问什么"排：这块是什么 → 什么形状 → 画成什么样 → 能不能当输入。 */
    function bufProps(h, ref, b) {
        const pk = P();
        const ring = !!b.ring;
        return [
            { label: '缓冲 id', value: ref, mono: true },
            { label: '标签', value: b.label },
            { label: '来源', value: b.srcFile ? 'Buffers/' + b.srcFile : null, mono: true },

            { sep: '形状' },
            { label: '轴', value: axText(b.ax), mono: true },
            { label: '存储', value: ring ? `自管环 Float32[${b.ring.length}]` : `Float32[${b.buf ? b.buf.length : 0}]`, mono: true },
            { label: 'dtype', value: b.dtype || 'f32', mono: true },
            { label: '值域', value: b.range, mono: true },
            { label: '单位', value: b.unit, wrap: true },

            { sep: '呈现' },
            { label: '渲染器', value: pk.rendererOf(b), mono: true },
            { label: '时间基', value: pk.windowKind(b) === 'ring' ? 'ring · 样本域' : 'frame · 帧域', mono: true },
            { label: '窗口', value: () => winOf(h, b), mono: true },
            ...(b.binLen ? [{ label: '有效通道', value: () => String(b.binLen()), mono: true }] : []),

            { sep: '接入' },
            { label: 'role', value: b.role === 'input' ? 'input · 链输入' : ((b.role || 'aux') + ' · 仅存储'), mono: true },
            { label: '变长', value: !!b.variadic, mono: true },
            { label: '写入', value: b.writeColumn ? 'writeColumn · 列节拍' : (b.onStream ? 'onStream · 随流' : null), mono: true },
            ...(ring ? [{ label: '写游标 w', value: () => `${b.w | 0} / ${b.ring.length}`, mono: true }] : []),
            ...(b.avail ? [{ label: '可用性', value: () => (b.avail() ? '可用' : '不可用'), hint: '缓冲自己报的运行期可用性（avail()）' }] : []),

            { sep: '备注' },
            { label: 'note', value: b.note, wrap: true },
        ];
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

        // 时间窗 / 画法 / 时间基的口径见文件头 secNum·winOf·bufProps 上面那段
        // （这几个已提到模块作用域：属性表也要问同一份 windowSec，别再抄一遍）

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
                wrap.appendChild(el('div', 'tfile', ref + ' · 窗口 ' + winOf(h, b)));
                const cv = document.createElement('canvas');
                cv.className = 'mx'; cv.style.height = '72px'; cv._h = 72; cv._w = 0;
                wrap.appendChild(cv);
                // 图下面那张属性表：这块缓冲**是什么形状、画成什么样、能不能当输入**。
                // 它是只读显示件（没载入就少一张表），tick 里低频重问实况项。
                const PG = C();
                const pg = PG ? PG({ props: bufProps(h, ref, b) }) : null;
                if (pg) { pg.el.classList.add('cap-props'); wrap.appendChild(pg.el); }
                bufsBox.appendChild(wrap);
                inst.parts.push({ b, ref, cv, pg, ctx: cv.getContext('2d') });
            }
            if (inst.parts.length) {
                // 为什么两张图滚速不一样：它们的时间基本来就不同（帧域按列、样本域按样本）。
                // 写在这儿，免得把"尺度不同"看成"掉帧 / 重复写"。
                // 窗口长度从**已经建好的图**上读（同一个 windowSec），不再硬编码缓冲 id 另算一遍。
                const ringPart = inst.parts.find((x) => pk.windowKind(x.b) === 'ring');
                noteEl.textContent = `时间窗：帧域 ${winOf(h, inst.parts[0].b)}（${h.CHART_N} 列 × ${h.CHART_HZ}Hz）`
                    + (ringPart ? ` · 样本域 ${winOf(h, ringPart.b)}（自管环）—— 两种尺度，滚动速度自然不同` : '');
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
        if (!c) {
            p.el.textContent = '';
            p.el.appendChild(el('div', 'tpl-empty', `会话 ${id} 已经不存在了（可能被删掉了）`));
            return { p, parts: [] };
        }
        return buildSessionCard(h, c, p).inst;
    }

    Views.registerView({
        id: 'capview',

        // 返回值会被宿主存进 p._vi，并由注册表登记为实例 —— 返回真实例，别再给 {} 占位。
        mount(p) {
            const h = H();
            const key = String(p.key || '');
            const id = h.caps.idOf(key);
            if (!id) { mountList(p); return { p, parts: [], list: true }; }
            return mountOne(p, id);
        },

        // 派生缓冲的图每帧跟一次数据面：打包走 _bufpack、画交 ChartRenderers，
        // 所以会话卡里看到的与数据面是同一块环、同一套画法。
        // 框架逐实例回调，这里只管画**这一张**卡。
        tick(inst) {
            const env = window.dspEnv;
            const pk = P();
            if (!env || !pk || !window.ChartRenderers) return;
            const hostEl = inst.p.el;
            if (!hostEl || hostEl.hidden || !hostEl.isConnected) return;   // 隐藏/离树不画
            const now = performance.now();
            for (const part of inst.parts) {
                if (now - (part.fitAt || 0) > 500) {        // 宽度变了再重量（每帧读 rect 会逼布局）
                    part.fitAt = now;
                    const w = Math.round(part.cv.getBoundingClientRect().width);
                    if (w > 0 && w !== part.cv._w) part.cv._w = pk.fit(part.cv);
                    // 属性表跟着同一拍子重问：窗口 / 有效通道 / 写游标 / avail() 都是实况项，
                    // 勾完派生时缓冲往往还没收到第一条流，那会儿量出来的是 0。
                    // 2Hz 足够 —— 这些数变到肉眼能分辨要几秒，60fps 重问只是白烧 DOM。
                    if (part.pg) part.pg.set(bufProps(H(), part.ref, part.b));
                }
                const w = part.cv._w || 320;
                const view = pk.view(part.b, w, part.cv._h, env);
                if (view) ChartRenderers.get(pk.rendererOf(part.b)).draw(part.ctx, view);
            }
        },

// 实例集由注册表摘，这里没有要额外释放的东西（DOM 由 paneDetach 统一清）。
        destroy() {},
    });
})();

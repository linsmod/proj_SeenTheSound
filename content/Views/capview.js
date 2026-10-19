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
    const LIVE = [];          // 已挂载的会话卡（只为了 tick 里有东西可画）
    const P = () => window.DSPBufPack;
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
    function mountOne(p, id, rerender) {
        const h = H();
        const c = h.caps.get(id);
        const host = p.el;
        // 同一条 key 重挂（勾/取消派生、换设备都会 rerender）：先撤掉旧实例，别让 tick 画已经离树的那块
        const stale = LIVE.findIndex((x) => x.p === p);
        if (stale >= 0) LIVE.splice(stale, 1);
        const inst = { p, parts: [] };
        host.textContent = '';

        if (!c) {
            host.appendChild(el('div', 'tpl-empty', `会话 ${id} 已经不存在了（可能被删掉了）`));
            return;
        }

        const card = el('div', 'tcard wide');
        card.appendChild(el('div', 'tfile', h.caps.keyOf(c.id)));
        const title = el('div', 'ttitle', c.label);
        title.appendChild(badge(h.caps.running(c)));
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
            rerender();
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
            h.caps.update(c.id, { gain: g });
        });
        rGain.appendChild(gain);
        card.appendChild(rGain);

        // 并行派生：勾选即"启用这条派生"，缓冲区 id 由会话 id 自动生成。
        // 勾上/取消都会 rerender，下面的图立刻跟着增删。
        card.appendChild(el('div', 'cap-note', '并行派生（勾上的会立刻画在下面；buffer id 由会话 id 生成）'));
        const box = el('div', 'cap-derived');
        for (const d of h.caps.derives) {
            const line = el('label', 'ctl');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = c.derives[d.saveKey] !== false;
            cb.addEventListener('change', () => {
                const next = Object.assign({}, c.derives, { [d.saveKey]: cb.checked });
                h.caps.update(c.id, { derives: next });
                rerender();
            });
            line.append(cb, el('span', '', d.label), el('span', 'cap-id', h.caps.bufferId(c.id, d.buffer)),
                el('span', 'cap-note', d.note));
            box.appendChild(line);
        }
        card.appendChild(box);

        // 派生缓冲的即时图形：勾上的派生各画一张。
        // 数据与数据面**是同一块环** —— 服务端目前只有一路采集，会话还没在服务端分叉，
        // 这里如实照同一块画。等真分叉了，只要把 b 换成会话自己那块，画法与打包一行都不用改。
        const bufs = el('div', 'cap-bufs');
        // 时间窗按各缓冲自己的口径算，**别在视图里写 5s/2s 这种常数**：
        //   帧域（vec12）：一列 = 一个节拍 → 窗 = CHART_SEC（宿主给的常数）
        //   样本域（wave.trace 的自管环）：窗 = 环长 / 抽取率 → 换采样设备也跟着变
        const secNum = (x) => (Number.isFinite(x) && x > 0 ? x.toFixed(1) + 's' : '—');
        const winOf = (b) => (b.ring ? secNum(b.ring.length / b.hz) : secNum(h.CHART_SEC));
        for (const d of h.caps.derives) {
            if (c.derives[d.saveKey] === false) continue;
            const ref = h.caps.bufferId(c.id, d.buffer);
            // 解析走门面（和链输入同一条路），不再自己 Buffers.get —— 视图不该知道
            // 会话命名空间怎么落到具体缓冲上，那条规则只有 bufOf 一份。
            const b = h.caps.resolve(ref);
            if (!b) continue;
            const wrap = el('div', 'cap-buf');
            wrap.appendChild(el('div', 'tfile', ref
                + (b.ring ? ' · 自管环' : '') + ' · 窗口 ' + winOf(b)));
            const cv = document.createElement('canvas');
            cv.className = 'mx'; cv.style.height = '72px'; cv._h = 72; cv._w = 0;
            wrap.appendChild(cv);
            bufs.appendChild(wrap);
            inst.parts.push({ b, cv, ctx: cv.getContext('2d'), ring: !!b.ring });
        }
        if (inst.parts.length) {
            // 为什么两张图滚速不一样：它们的时间窗本来就不同（帧域按列、样本域按样本）。
            // 写在这儿，免得把"尺度不同"看成"掉帧 / 重复写"。
            // 窗口长度从**已经建好的图**上读（复用同一个 winOf），不再硬编码 'wave.trace'
            // 另算一遍 —— 那是第二份实现，改一处忘一处就漂移。
            const ringPart = inst.parts.find((x) => x.ring);
            card.appendChild(el('div', 'cap-note',
                `时间窗：帧域 ${secNum(h.CHART_SEC)}（${h.CHART_N} 列 × ${h.CHART_HZ}Hz）`
                + (ringPart ? ` · 样本域 ${winOf(ringPart.b)}（自管环）—— 两种尺度，滚动速度自然不同` : '')));
            card.appendChild(bufs);
        } else {
            card.appendChild(el('div', 'cap-note', '并行派生全关：没有图可画（勾上任意一项就会画出来）'));
        }

        // 启用 / 说明
        const foot = el('div', 'cap-foot');
        const act = el('button', 'lbtn', h.caps.running(c) ? '已在采集中' : '启用此会话');
        act.type = 'button';
        act.disabled = h.caps.running(c);
        act.title = '把服务端采集源切到这个会话的设备/增益（只切并启用这一路）';
        act.addEventListener('click', () => h.caps.activate(c.id));
        foot.appendChild(act);
        foot.appendChild(el('span', 'cap-note', '服务端目前只有一路采集：只有 running 的会话真的有数据，其余是 standby'));
        card.appendChild(foot);

        host.appendChild(card);

        // 全部挂好后再量尺寸：在树上、有布局宽度时量才准（隐藏时留 0，tick 里补量）
        for (const pt of inst.parts) pt.cv._w = P().fit(pt.cv);
        LIVE.push(inst);
    }

    Views.registerView({
        id: 'capview',

        mount(p) {
            const h = H();
            const key = String(p.key || '');
            const id = h.caps.idOf(key);
            const rerender = () => {
                if (id) mountOne(p, id, rerender);
                else mountList(p);
            };
            rerender();
            return {};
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
                    const view = part.ring ? pk.wave(part.b, w, part.cv._h)
                        : pk.view(part.b, w, part.cv._h, env);
                    if (view) ChartRenderers.get(part.ring ? 'wave' : 'heatmap').draw(part.ctx, view);
                }
            }
        },

        destroy(p) {
            const i = LIVE.findIndex((x) => x.p === p);
            if (i >= 0) LIVE.splice(i, 1);
        },
    });
})();

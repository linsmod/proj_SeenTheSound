'use strict';

/* ============================================================
 * capview —— 采集会话（虚拟节点 content/CapSessions/…）
 *
 * 两种 key：
 *   content/CapSessions/           → 清单：一格一个会话 + 「新建会话」
 *   content/CapSessions/<id>       → 单个会话的编辑卡（设备 / 增益 / 并行派生 / 生成的 buffer id）
 *
 * 与 content/Captures/*.cap 的分工：.cap 是"这样采"的**配置模板**（可命名、可版本管理），
 * session 是"正在这么采"的**运行时实例**（自己的派生开关 + 自动生成的缓冲区命名空间）。
 *
 * 数据全在 view.captures（$appState.json 的视图状态），本视图只经 dspHost 读写：
 *   h.caps.*  会话 CRUD / running / 派生表 / buffer id
 *   h.devices() / h.deviceState() / h.switchDevice()
 * 服务端目前只有一路采集，所以只有与当前采集源一致的那个会话真有数据，其余是 standby ——
 * 界面上如实标出来，不做"看起来能配、其实不生效"的假象。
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

    // 一张会话卡的行：左侧标签、右侧控件
    function row(labelText) {
        const r = el('div', 'cap-row');
        r.appendChild(el('label', '', labelText));
        return r;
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

        const cardEl = el('div', 'tcard');
        cardEl.appendChild(el('div', 'tfile', h.caps.keyOf(c.id)));

        // 标题 + 状态
        const head = el('div', 'cap-head');
        const title = document.createElement('input');
        title.type = 'text'; title.className = 'ttl'; title.maxLength = 40; title.value = c.label;
        title.addEventListener('input', () => { h.caps.update(c.id, { label: title.value.slice(0, 40) }); });
        head.append(title, badge(h.caps.running(c)));
        cardEl.appendChild(head);

        // 设备
        const rDev = row('设备');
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
        cardEl.appendChild(rDev);

        // 增益
        const rGain = row('增益');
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
        cardEl.appendChild(rGain);

        // 并行派生：勾选即"启用这条派生"，缓冲区 id 由会话 id 自动生成
        const rDer = row('并行派生');
        const box = el('div', 'cap-derived');
        for (const d of h.caps.derives) {
            const line = el('div', 'row');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = c.derives[d.key] !== false;
            const idSpan = el('span', 'cap-id', h.caps.bufferId(c.id, d.buffer));
            cb.addEventListener('change', () => {
                const next = Object.assign({}, c.derives, { [d.key]: cb.checked });
                h.caps.update(c.id, { derives: next });
                rerender();                    // 勾上/取消 = 下面那张图立刻增删，不用等刷新
            });
            idSpan.style.opacity = cb.checked ? '1' : '0.35';
            line.append(cb, el('span', '', d.label), idSpan, el('span', 'cap-note', d.note));
            box.appendChild(line);
        }
        rDer.appendChild(box);
        cardEl.appendChild(rDer);

        // 派生缓冲的即时图形：勾上的派生各画一张。
        // 数据与「数据面 Buffers」**是同一块环** —— 服务端目前只有一路采集，会话还没在服务端分叉，
        // 这里如实照同一块画，不假装各有一份存储。等真分叉了，只要把 b 换成会话自己那块，
        // 画法与打包一行都不用改（DSPBufPack 只认缓冲的形状，不认它从哪来）。
        const rBuf = row('派生缓冲');
        const bufs = el('div', 'cap-bufs');
        for (const d of h.caps.derives) {
            if (c.derives[d.key] === false) continue;
            const b = window.Buffers ? Buffers.get(d.buffer) : null;
            if (!b) continue;
            const wrap = el('div', 'cap-buf');
            wrap.appendChild(el('div', 'tfile', h.caps.bufferId(c.id, d.buffer) + (b.ring ? ' · 自管环' : '')));
            const cv = document.createElement('canvas');
            cv.className = 'mx'; cv.style.height = '72px'; cv._h = 72; cv._w = 0;
            wrap.appendChild(cv);
            bufs.appendChild(wrap);
            inst.parts.push({ b, cv, ctx: cv.getContext('2d'), ring: !!b.ring });
        }
        if (inst.parts.length) { rBuf.appendChild(bufs); cardEl.appendChild(rBuf); }
        else cardEl.appendChild(el('div', 'cap-note', '并行派生全关：没有图可画（勾上任意一项就会画出来）'));

        // 启用 / 说明
        const foot = el('div', 'cap-foot');
        const act = el('button', 'lbtn', h.caps.running(c) ? '已在采集中' : '启用此会话');
        act.type = 'button';
        act.disabled = h.caps.running(c);
        act.title = '把服务端采集源切到这个会话的设备/增益（只切并启用这一路）';
        act.addEventListener('click', () => h.caps.activate(c.id));
        foot.appendChild(act);
        foot.appendChild(el('span', 'cap-note', '服务端目前只有一路采集：只有 running 的会话真的有数据，其余是 standby'));
        cardEl.appendChild(foot);

        host.appendChild(cardEl);

        // 全部挂好后再量尺寸：在树上、有布局宽度时量才准（隐藏时留 0，tick 里补量）
        for (const pt of inst.parts) pt.cv._w = P().fit(pt.cv);
        LIVE.push(inst);
    }

    /* ---- 会话清单 ---- */
    function mountList(p, rerender) {
        const h = H();
        const host = p.el;
        host.textContent = '';

        const head = el('div', 'cmpv-head',
            '采集会话：dev → capSession → 并行派生。每块缓冲的 id 是 <会话>/<基缓冲>（如 capSession0/spec.fft），'
            + '勾选哪项就派生哪块；图形在会话卡里直接画。');
        host.appendChild(head);

        const list = h.caps.list();
        if (!list.length) {
            // 正常情况下到不了这儿：capsOf() 至少会造出默认会话 capSession0。
            host.appendChild(el('div', 'tpl-empty', '会话表读不到（宿主门面缺席？）。默认会话 capSession0 应当总是存在。'));
            return;
        }
        for (const c of list) {
            const cardEl = el('div', 'tcard');
            cardEl.appendChild(el('div', 'tfile', h.caps.keyOf(c.id)));
            const headRow = el('div', 'cap-head');
            headRow.append(el('div', 'ttitle', c.label), badge(h.caps.running(c)));
            cardEl.appendChild(headRow);
            const on = h.caps.derives.filter((d) => c.derives[d.key] !== false).map((d) => d.label);
            cardEl.appendChild(el('div', 'tdesc', `设备 ${deviceText(c)} · 增益 ${c.gain} · 派生 ${on.length ? on.join(' / ') : '（全关）'}`));
            // 派生的 buffer id 就列在卡里 —— 缓冲有主，这张清单就是"谁在写哪几块"。
            // Buffers 目录本身退成纯脚本目录（那几块基缓冲的实现），不再另开总览视图。
            for (const d of h.caps.derives) {
                if (c.derives[d.key] === false) continue;
                cardEl.appendChild(el('div', 'cap-id', h.caps.bufferId(c.id, d.buffer)));
            }
            cardEl.title = '点击打开这个会话';
            cardEl.addEventListener('click', () => h.open({ file: h.caps.keyOf(c.id) }));
            host.appendChild(cardEl);
        }
    }

    Views.registerView({
        id: 'capview',

        mount(p) {
            const h = H();
            const key = String(p.key || '');
            const id = h.caps.idOf(key);
            const rerender = () => {
                if (id) mountOne(p, id, rerender);
                else mountList(p, rerender);
            };
            rerender();
            return {};
        },

        // 派生缓冲的图每帧跟一次数据面：打包走 _bufpack、画交 ChartRenderers，
        // 所以会话卡里看到的和「数据面」里看到的必然一致（同一块环、同一套画法）。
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

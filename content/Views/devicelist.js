'use strict';

/* ============================================================
 * devicelistview —— 音频输入设备清单（content/Devices/ 的目录列表视图）
 *
 * 设备**不落盘**。EXT_TYPES 里给 .sad 留了位置（kind=device），但那只是给"用户手写的设备
 * 备注/快照"留的入口；清单本身一律现问运行时 —— 硬件会插拔，落一份文件就等于留一份会过期的
 * 快照，没过两天树里那份 .sad 和真实硬件就对不上了。
 *
 * 以前设备只有一个命令行开关 `--device`（手敲索引），用户看不见也换不了；
 * 这一层把它变成能枚举、能看清（hostapi / 输入声道数 / 默认采样率）、能一键切换的一等角色。
 *
 * 切换走 POST /api/capture：服务端**就地换掉 Capture 底下的流、CAP 对象本身不变** ——
 * 所以 /stream 上已经在跑的 SSE 下一帧就跟着换设备，不必刷新页面。
 * （换来这一点的前提是别在切换时新建 Capture：已经握在手里的 SSE 引用会一直吃旧设备的音频。）
 *
 * 实时电平列：服务端为**每台**输入设备开一条轻量旁路流（LevelsMonitor，线性 PCM 上现算
 * RMS/峰值 dB），/api/levels/stream 10Hz 广播全量快照。主采集一次只绑一个源，所以这是
 * "每行都有真电平"的唯一通路。SSE 挂视图生命周期：mount 订阅（服务端首个订阅者才开流）、
 * destroy 退订（最后一个订阅者走后服务端延迟收摊）。
 *
 * 契约：mount(p) → 往 p.el 摆 DOM，返回 inst（存进 p._vi）。p = { key, el, token }。
 * ============================================================ */

(function () {
    const ok2 = (b) => { try { return b.ok !== false; } catch (e) { return false; } };

    /* ---- 实时电平：一个页面一条 SSE，多个视图实例共享（引用计数，最后一个实例走才断） ---- */
    let levelES = null;
    const INSTANCES = new Set();       // mount 中的视图实例（各带 refs: index → {wrap,bar,txt}）

    // 表格单元格里的一格电平条：宽度按 [-60, 0] dBFS 线性映射，颜色分三档
    function paintCell(ref, d) {
        if (!d || d.db == null) {
            ref.txt.textContent = '—';
            ref.bar.style.width = '0%';
            ref.bar.className = 'lvl-bar';
            ref.wrap.title = (d && d.err) ? '打不开这条设备的监视流：' + d.err : '还没有数据（服务端 10Hz 广播）';
            return;
        }
        const db = d.db, pk = d.peakDb;
        const frac = Math.max(0, Math.min(1, (db + 60) / 60));
        ref.bar.style.width = (frac * 100).toFixed(1) + '%';
        ref.bar.className = 'lvl-bar' + (db > -6 ? ' hot' : (db > -18 ? ' warm' : ''));
        ref.txt.textContent = db.toFixed(1) + ' dB';
        ref.wrap.title = 'RMS ' + db.toFixed(1) + ' dBFS，峰值 ' + (pk == null ? '—' : pk.toFixed(1) + ' dBFS')
            + '\n来自 /api/levels/stream（旁路监视流，线性域现算）';
    }

    function ensureLevels() {
        if (levelES) return;
        levelES = new EventSource('/api/levels/stream');
        levelES.onmessage = (ev) => {
            const snap = JSON.parse(ev.data);
            if (!snap || !Array.isArray(snap.devices)) return;
            for (const inst of INSTANCES) {
                for (const d of snap.devices) {
                    const ref = inst.refs.get(d.index);
                    if (ref) paintCell(ref, d);
                }
            }
        };
    }
    function releaseLevels() {
        if (INSTANCES.size > 0 || !levelES) return;
        levelES.close();
        levelES = null;
    }

    // 采集绑定变了（本视图切换 / 树右键切换 / 服务器重启后 SSE 重连）→ 已打开的设备表
    // 自己重拉重画，● 标记不用等用户再点一次。事件 detail.source = 发出方自己，
    // 自己发的（refresh/切换处理器已经自己 load+draw 过）就跳过，别画两遍。
    window.addEventListener('devices-changed', (ev) => {
        const src = ev.detail && ev.detail.source;
        for (const inst of INSTANCES) {
            if (inst === src || typeof inst.refresh !== 'function') continue;
            inst.refresh();
        }
    });

    // 样式只注一次：这是视图文件，不该反过来要求页面 CSS 记得我
    (function injectCss() {
        if (document.getElementById('lvl-css')) return;
        const st = document.createElement('style');
        st.id = 'lvl-css';
        st.textContent = '.lvl{position:relative;min-width:120px;height:16px;background:rgba(255,255,255,.06);'
            + 'border-radius:3px;overflow:hidden;display:flex;align-items:center}'
            + '.lvl-bar{position:absolute;left:0;top:0;bottom:0;width:0;background:#3f8f5f;transition:width .12s linear}'
            + '.lvl-bar.warm{background:#b0893f}.lvl-bar.hot{background:#b04f3f}'
            + '.lvl-txt{position:relative;z-index:1;font:10px/16px monospace;padding:0 6px;color:#cfe0f5;white-space:nowrap}';
        document.head.appendChild(st);
    })();

    async function load() {
        try {
            const res = await fetch('/api/devices', { cache: 'no-store' });
            const d = await res.json().catch(() => null);
            return d || { ok: false, error: '后端没回 JSON', devices: [] };
        } catch (e) {
            return { ok: false, error: '拉 /api/devices 失败：' + ((e && e.message) || e), devices: [] };
        }
    }

    async function switchTo(device) {
        try {
            const res = await fetch('/api/capture', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ device: device }),
            });
            const d = await res.json().catch(() => null);
            return d || { ok: false, error: '后端没回 JSON' };
        } catch (e) {
            return { ok: false, error: '切换请求失败：' + ((e && e.message) || e) };
        }
    }

    const btn = (txt, title) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'lbtn'; b.textContent = txt; b.title = title || '';
        return b;
    };

    Views.registerView({
        id: 'devicelistview',
        async mount(p) {
            const host = p.el, tok = p.token;
            const inst = { refs: new Map() };    // index → 电平格引用；draw() 重建表格时重填
            host.textContent = '';
            const tip = document.createElement('div');
            tip.className = 'tpl-empty';
            tip.textContent = '正在枚举音频输入设备 …';
            host.appendChild(tip);

            let data = await load();
            if (p.token !== tok) return;      // 期间标签被重挂 / 关掉 → 这次渲染作废
            INSTANCES.add(inst);
            ensureLevels();                   // 订阅电平流：服务端首个订阅者到来才开设备流
            // 广播驱动的自刷新（devices-changed 的监听器调它；自己发的广播走 detail.source 跳过）
            inst.refresh = async () => {
                const d2 = await load();
                if (p.token !== tok) return;
                data = d2;
                draw();
            };

            // 画一屏。data 是最近一次 load()/switchTo() 的结果，切换成功后重新拉一遍再画。
            const draw = () => {
                host.textContent = '';
                inst.refs.clear();            // 行重建 = 引用全换：清了重填，SSE 照旧按 index 找到新格子

                const head = document.createElement('div');
                head.className = 'vtools';
                const refresh = btn('重新枚举', '再问一次系统当前的设备清单（插拔过硬件后用）');
                // 广播 devices-changed（带 source=本实例）：树里的设备叶子重建，别的设备表实例
                // 自刷；本实例已经 load+draw 过，监听器按 detail.source 跳过自己。
                refresh.onclick = async () => {
                    data = await load();
                    draw();
                    window.dispatchEvent(new CustomEvent('devices-changed', { detail: { source: inst } }));
                };
                head.appendChild(refresh);

                // 当前采集会话绑的是谁 —— 这是"设备"和"采集"分开的那个接缝，得说清楚。
                // 三种源互斥：设备 / 测试音 / 文件（解码器）。label 由服务端拼好，
                // 前端不要自己判断 file/tone/current 哪个有值 —— 那是同一个状态的三种写法，
                // 两边各判一次迟早会不一致（就会出现"显示测试音、实际在读文件"）。
                const cur = data.current;
                const st = document.createElement('span');
                st.className = 'st';
                st.textContent = '正在采集：' + (data.label || data.kind || '未知');
                head.appendChild(st);
                if (data.gain != null && data.gain !== 1) {
                    const g = document.createElement('span');
                    g.className = 'st';
                    g.textContent = '增益 ×' + data.gain;
                    head.appendChild(g);
                }
                if (data.err) {
                    const bad = document.createElement('span');
                    bad.className = 'st st-bad'; bad.textContent = '采集异常：' + data.err;
                    head.appendChild(bad);
                }
                if (data.fs) {
                    const fs = document.createElement('span');
                    fs.className = 'st'; fs.textContent = '采样率 ' + data.fs + ' Hz';
                    head.appendChild(fs);
                }
                host.appendChild(head);

                if (!ok2(data)) {
                    const e = document.createElement('div');
                    e.className = 'tpl-empty';
                    e.textContent = '枚举失败：' + (data.error || '未知原因');
                    host.appendChild(e);
                    return;
                }
                if (!data.devices.length) {
                    const e = document.createElement('div');
                    e.className = 'tpl-empty';
                    e.textContent = '没有枚举到任何音频输入设备。';
                    host.appendChild(e);
                    return;
                }

                const tbl = document.createElement('table');
                tbl.className = 'src-tbl';
                const hr = tbl.insertRow();
                for (const h of ['', '索引', '设备名', '接口', '输入声道', '默认采样率', '实时电平', '']) {
                    const th = document.createElement('th'); th.textContent = h; hr.appendChild(th);
                }
                for (const d of data.devices) {
                    const tr = tbl.insertRow();
                    const put = (txt, cls) => {
                        const td = tr.insertCell();
                        if (cls) td.className = cls;
                        td.textContent = txt == null ? '' : String(txt);
                        return td;
                    };
                    // kind 由服务端判（device / tone / file），前端只拿它高亮，不自己看谁有值
                    const on = data.kind === 'device' && (d.index === cur || (cur == null && d.default));
                    put(on ? '●' : '', 'mono');
                    put(d.index, 'mono');
                    put(d.name);
                    put(d.hostapi || '—', 'mono');
                    put(d.maxIn, 'mono');
                    put(d.defaultRate ? (d.defaultRate + ' Hz') : '—', 'mono');
                    // 实时电平格：SSE 帧按 index 找到这里；先画一个"还没数据"的初值
                    const lv = document.createElement('div');
                    lv.className = 'lvl';
                    const bar = document.createElement('div'); bar.className = 'lvl-bar';
                    const txt = document.createElement('span'); txt.className = 'lvl-txt';
                    lv.append(bar, txt);
                    const lvtd = tr.insertCell();
                    lvtd.appendChild(lv);
                    const ref = { wrap: lv, bar, txt };
                    inst.refs.set(d.index, ref);
                    paintCell(ref, null);
                    const td = tr.insertCell();
                    const b = btn(on ? '当前' : '切到它', on ? '已经绑在这个设备上' : '把采集会话换到这个设备');
                    b.disabled = !!on;
                    b.onclick = async () => {
                        b.disabled = true; b.textContent = '切换中 …';
                        const r = await switchTo(d.index);
                        // 切换完重新问一遍：current 由后端说了算，不在页面里自己猜。
                        // 顺序有讲究：先 draw 再插提示行 —— 反过来会被 draw() 整个冲掉
                        //（那行"已切到设备"以前从来没显示出来过）。广播带 source=本实例，
                        // 树标记重建、别的设备表实例自刷，本实例不重画。
                        data = await load();
                        draw();
                        const note = document.createElement('div');
                        note.className = 'tpl-empty';
                        note.textContent = (r && r.ok)
                            ? '已切到设备 #' + d.index + '（' + d.name + '）'
                            : '切换失败：' + ((r && r.error) || '未知原因');
                        host.insertBefore(note, host.firstChild);
                        window.dispatchEvent(new CustomEvent('devices-changed', { detail: { source: inst } }));
                    };
                    td.appendChild(b);
                }
                host.appendChild(tbl);

                const foot = document.createElement('div');
                foot.className = 'tpl-empty';
                foot.textContent = '设备清单来自 /api/devices（sounddevice 实时枚举），切换走 POST /api/capture —— '
                    + '采集对象不变，已打开的 /stream 会直接跟着换源，不用刷新页面。'
                    + '实时电平来自 /api/levels/stream：每台设备一条旁路监视流（线性域 RMS/峰值，10Hz），'
                    + '与主采集互不相干；打不开的设备（独占/蓝牙）在格子里显示 —。'
                    + '要把某个设备的参数命名下来反复用，在 content/Captures/ 里建一份采集配置；'
                    + '要从音频文件取样，去 content/Decoders/ 建一份解码配置。三者都是同一个「换源」动作。';
                host.appendChild(foot);
            };

            draw();
            return inst;
        },

        // pane 摘除 / 换 view：退订电平流。最后一个实例走才真正断开（服务端还有延迟收摊兜底）
        destroy(p, inst) {
            if (inst) INSTANCES.delete(inst);
            releaseLevels();
        },
    });
})();
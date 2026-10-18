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
 * 契约：mount(p) → 往 p.el 摆 DOM。p = { key, el, token }。
 * ============================================================ */

(function () {
    const ok2 = (b) => { try { return b.ok !== false; } catch (e) { return false; } };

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
            host.textContent = '';
            const tip = document.createElement('div');
            tip.className = 'tpl-empty';
            tip.textContent = '正在枚举音频输入设备 …';
            host.appendChild(tip);

            let data = await load();
            if (p.token !== tok) return;      // 期间标签被重挂 / 关掉 → 这次渲染作废

            // 画一屏。data 是最近一次 load()/switchTo() 的结果，切换成功后重新拉一遍再画。
            const draw = () => {
                host.textContent = '';

                const head = document.createElement('div');
                head.className = 'vtools';
                const refresh = btn('重新枚举', '再问一次系统当前的设备清单（插拔过硬件后用）');
                refresh.onclick = async () => { data = await load(); draw(); };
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
                for (const h of ['', '索引', '设备名', '接口', '输入声道', '默认采样率', '']) {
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
                    const td = tr.insertCell();
                    const b = btn(on ? '当前' : '切到它', on ? '已经绑在这个设备上' : '把采集会话换到这个设备');
                    b.disabled = !!on;
                    b.onclick = async () => {
                        b.disabled = true; b.textContent = '切换中 …';
                        const r = await switchTo(d.index);
                        // 切换完重新问一遍：current 由后端说了算，不在页面里自己猜。
                        data = await load();
                        const note = document.createElement('div');
                        note.className = 'tpl-empty';
                        note.textContent = (r && r.ok)
                            ? '已切到设备 #' + d.index + '（' + d.name + '）'
                            : '切换失败：' + ((r && r.error) || '未知原因');
                        host.insertBefore(note, host.firstChild);
                        draw();
                    };
                    td.appendChild(b);
                }
                host.appendChild(tbl);

                const foot = document.createElement('div');
                foot.className = 'tpl-empty';
                foot.textContent = '设备清单来自 /api/devices（sounddevice 实时枚举），切换走 POST /api/capture —— '
                    + '采集对象不变，已打开的 /stream 会直接跟着换源，不用刷新页面。'
                    + '要把某个设备的参数命名下来反复用，在 content/Captures/ 里建一份采集配置；'
                    + '要从音频文件取样，去 content/Decoders/ 建一份解码配置。三者都是同一个「换源」动作。';
                host.appendChild(foot);
            };

            draw();
        },
    });
})();
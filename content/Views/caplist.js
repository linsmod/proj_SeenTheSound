'use strict';

/* ============================================================
 * caplistview —— 采集配置清单（content/Captures/ 的目录列表视图）
 *
 * 一份 .cap 描述「这样采」：哪个源 + 多少增益。点「启用」把它应用到**正在跑的**采集会话上
 * （POST /api/capture/load → 服务端 CAP.apply，就地换流，CAP 对象不变）。
 * 所以已打开的 /stream 下一帧就跟着换源，页面上所有图继续滚，不必刷新。
 *
 * 这里刻意**不显示"当前正在用的是哪一份"**：那个状态由服务端 CAP 说了算（进程内唯一对象），
 * 页面上猜一份出来当真相，插拔一下硬件就会骗人。当前状态看 Devices 视图。
 *
 * 与 devicelistview 的分工：
 *   Devices/   硬件清单 + CAP 的运行时现状（这一瞬在采什么）
 *   Captures/  可命名、可版本管理的采集配置（要采成什么样）
 *
 * 契约：mount(p) → 往 p.el 摆 DOM。p = { key, el, token }。
 * ============================================================ */

(function () {
    const H = () => window.dspHost;

    const btn = (txt, title) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'lbtn'; b.textContent = txt; b.title = title || '';
        return b;
    };

    // device 字段 → 人话。口径与 server.py 的 _cap_source 一致，别各说各的。
    function sayDevice(d) {
        if (d === null || d === undefined) return '系统默认输入';
        if (typeof d === 'number') return '设备 #' + d;
        if (typeof d === 'string') {
            const s = d.trim();
            if (!s || s.toLowerCase() === 'default') return '系统默认输入';
            if (s.toLowerCase().startsWith('tone:')) return '内置测试音 ' + s.slice(5) + ' Hz（不经硬件）';
        }
        return String(d);
    }

    Views.registerView({
        id: 'caplistview',
        async mount(p) {
            const h = H();
            const host = p.el, tok = p.token;
            host.textContent = '';
            const tip = document.createElement('div');
            tip.className = 'tpl-empty';
            tip.textContent = '读取 ' + p.key + ' …';
            host.appendChild(tip);

            const dir = h.dirOf(p.key);
            const items = h.itemsOf(dir);
            if (p.token !== tok) return;
            host.textContent = '';

            const head = document.createElement('div');
            head.className = 'vtools';
            const st = document.createElement('span');
            st.className = 'st';
            st.textContent = '采集配置 ' + items.length + ' 份 · 启用后作用于运行中的采集会话';
            head.appendChild(st);
            host.appendChild(head);

            if (!items.length) {
                const e = document.createElement('div');
                e.className = 'tpl-empty';
                e.textContent = dir + ' 下还没有 .cap 配置。新建一份（内容见该目录的 $schema.json）就能在这里点“启用”。';
                host.appendChild(e);
                return;
            }

            for (const t of items) {
                const cfg = t.raw || t.item || {};
                const card = document.createElement('div');
                card.className = 'tcard';

                const nm = document.createElement('div');
                nm.className = 'tfile';
                nm.textContent = t.title || t.name;
                nm.title = t.file;
                card.appendChild(nm);

                const meta = document.createElement('div');
                meta.className = 'st';
                meta.textContent = sayDevice(cfg.device)
                    + ' · 增益 ' + (cfg.gain == null ? '1' : cfg.gain)
                    + (cfg.fs ? ' · fs ' + cfg.fs + '（该字段不生效，fs 是进程级）' : '');
                card.appendChild(meta);

                if (t.desc) {
                    const ds = document.createElement('div');
                    ds.className = 'tpl-empty';
                    ds.textContent = t.desc;
                    card.appendChild(ds);
                }

                const bar = document.createElement('div');
                bar.className = 'vtools';
                const go = btn('启用这份', '把这组采集参数应用到正在跑的采集会话上');
                go.onclick = async () => {
                    go.disabled = true; go.textContent = '应用中 …';
                    let msg = '', bad = false;
                    try {
                        const res = await fetch('/api/capture/load', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ cap: t.name }),
                        });
                        const d = await res.json().catch(() => null);
                        if (d && d.ok) {
                            msg = '已启用：' + (d.tone != null ? '测试音 ' + d.tone + 'Hz'
                                : (d.device == null ? '系统默认输入' : '设备 #' + d.device))
                                + '，增益 ' + d.gain + '（fs ' + d.fs + ' 不变）';
                        } else {
                            bad = true;
                            msg = '启用失败：' + ((d && d.error) || '未知原因');
                        }
                    } catch (e) {
                        bad = true;
                        msg = '启用请求失败：' + ((e && e.message) || e);
                    }
                    const note = document.createElement('div');
                    note.className = 'tpl-empty';
                    note.textContent = msg;
                    if (bad) note.style.color = '#e88';
                    host.insertBefore(note, host.firstChild);
                    go.disabled = false; go.textContent = '启用这份';
                };
                bar.appendChild(go);
                card.appendChild(bar);

                host.appendChild(card);
            }

            const foot = document.createElement('div');
            foot.className = 'tpl-empty';
            foot.textContent = '启用走 POST /api/capture/load：采集会话（CAP）就地换源，不重启进程，'
                + '已打开的 /stream 不断。采样率/声道不在 .cap 里设 —— 它们是进程级决定，'
                + '换 fs 等于重开服务。';
            host.appendChild(foot);
        },
    });
})();
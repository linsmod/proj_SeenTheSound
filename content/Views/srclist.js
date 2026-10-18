'use strict';

/* ============================================================
 * srclist —— 源配置清单：一个视图注册成两个 id（caplistview / declistview）
 *
 * 两类源配置形状不同、动作完全相同，所以**共用一个实现**而不是写两遍：
 *   content/Captures/*.cap   dir: devicelistview 旁边那个  —— 采信配置：哪个硬件 / 测试音 + 增益
 *   content/Decoders/*.dec                                —— 解码配置：哪个音频文件 + 循环
 * 两者点「启用」都走 POST /api/source/load → 服务端 CAP.apply（就地换源，CAP 对象不变），
 * 所以已打开的 /stream 下一帧就跟着换源，页面上所有图继续滚，不必刷新。
 *
 * 为什么三类角色归约成一个动作：设备、采集配置、解码器说到底都是"下一个样本从哪来"。
 * 真要并发多路源时这里得改（一条 /stream 只带一路），但那是加法，不是重写。
 *
 * 刻意**不显示"当前启用的是哪一份"**：那是运行时的 CAP 状态，归 Devices 视图管；
 * 而且同一个源可以由一次性的 /api/capture 请求临时换上来，并没有对应的配置名。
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

    // 每种源一行摘要 + 空态提示
    function sayOf(kind, cfg) {
        if (kind === 'dec') {
            return (cfg.file ? String(cfg.file) : '（未指定 file）')
                + ' · ' + (cfg.loop === false ? '播到头停住' : '循环播放');
        }
        return sayDevice(cfg.device) + ' · 增益 ' + (cfg.gain == null ? '1' : cfg.gain);
    }

    function emptyFor(kind, dir) {
        return dir + ' 下还没有' + (kind === 'dec' ? ' .dec 配置' : ' .cap 配置')
            + '。新建一份（字段见该目录的 $schema.json）就能在这里点“启用”。';
    }

    async function mountSrcList(p, kind) {
        const h = H();
        const host = p.el, tok = p.token;
        host.textContent = '';
        const tip = document.createElement('div');
        tip.className = 'tpl-empty';
        tip.textContent = '读取 ' + p.key + ' …';
        host.appendChild(tip);

        const dir = h.dirOf(p.key);              // content/Captures/ 或 content/Decoders/
        const dirname = dir.replace(/^content\//, '').replace(/\/$/, '');
        const items = h.itemsOf(dir);
        if (p.token !== tok) return;
        host.textContent = '';

        const head = document.createElement('div');
        head.className = 'vtools';
        const st = document.createElement('span');
        st.className = 'st';
        st.textContent = (kind === 'dec' ? '解码配置 ' : '采集配置 ') + items.length + ' 份 · 启用后作用于运行中的采集会话';
        head.appendChild(st);
        host.appendChild(head);

        if (!items.length) {
            const e = document.createElement('div');
            e.className = 'tpl-empty';
            e.textContent = emptyFor(kind, dir);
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
            meta.textContent = sayOf(kind, cfg)
                + (cfg.gain != null && kind === 'dec' ? ' · 增益 ' + cfg.gain : '');
            card.appendChild(meta);

            if (t.desc) {
                const ds = document.createElement('div');
                ds.className = 'tpl-empty';
                ds.textContent = t.desc;
                card.appendChild(ds);
            }

            const bar = document.createElement('div');
            bar.className = 'vtools';
            const go = btn('启用这份', '把这组参数应用到正在跑的采集会话上');
            go.onclick = async () => {
                go.disabled = true; go.textContent = '应用中 …';
                let msg = '', bad = false;
                try {
                    const res = await fetch('/api/source/load', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ dir: dirname, name: t.name }),
                    });
                    const d = await res.json().catch(() => null);
                    if (d && d.ok) {
                        msg = '已启用：' + (d.label || d.name) + '，增益 ' + d.gain
                            + '（fs ' + d.fs + ' 不变）';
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
        foot.textContent = kind === 'dec'
            ? '启用走 POST /api/source/load：文件会被整段读进内存并重采样到进程 fs，'
              + '采集会话（CAP）就地换源，不重启进程，已打开的 /stream 不断。'
              + '实时采集不能回放，文件源能 —— 要反复对比同一段音频时这就是那个差别。'
            : '启用走 POST /api/source/load：采集会话（CAP）就地换源，不重启进程，'
              + '已打开的 /stream 不断。采样率/声道不在配置里设 —— 它们是进程级决定，换 fs 等于重开服务。';
        host.appendChild(foot);
    }

    Views.registerView({ id: 'caplistview', mount: (p) => mountSrcList(p, 'cap') });
    Views.registerView({ id: 'declistview', mount: (p) => mountSrcList(p, 'dec') });
})();
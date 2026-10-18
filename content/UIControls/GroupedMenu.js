'use strict';

/* ============================================================
 * GroupedMenu —— 分组弹出菜单（触发器 + 浮层）
 *
 * 与 DropdownList 的分工（同一个"选一个值"的两种形态）：
 *   DropdownList  原生 <select>：弹出层由系统画，分组只能是 optgroup，行内放不下提示
 *   GroupedMenu   浮层自己画：分组标题、行内 title、置灰理由都能摆；弹出部分可以直接
 *                当菜单用（编辑器"插入一级"复用的就是它，不另弹模态）
 *
 * spec（normalizeParam 的产物 + 两个扩展键）：
 *   options       [{ v, t, disabled?, group?, title? }] 或 (ctx) => 数组（fn 同 DropdownList）
 *                 group 相同的项归一组，分组按首次出现排序；没写 group 的项平铺在最前面
 *   placeholder   没有当前值时触发器上显示的字（缺省 '—'）
 *   triggerClass  触发器额外类名（调用方拿去套自己的壳，如编辑器卡头的 .sel）
 *
 * api：get() / commit(v) / ctx() —— 与其它控件一致，数据在调用方，控件不持有
 *
 * 返回 { el, refresh(), open(anchor, at), close(), describe(v), options() }
 *   el      触发器按钮，点它开关浮层。**调用方也可以不挂它**，只拿 open(anchor) 当菜单用
 *           （插入一级就是这种：锚点是卡头的「+」，commit 里做插入而不是改值）
 *   open()   at = {x, y} 时菜单贴这个坐标弹（点击位置）：右边不够左翻（右沿贴光标）、
 *           下方不够上翻、都救了才收回视口内；不给 at 才贴 anchor 下方
 *
 * 浮层**不滚动**：一列放不下就按分组切多列（分组不拆散），列数逐个试到能装进视口为止。
 * ============================================================ */

(function () {
    const UIControls = window.UIControls;
    if (!UIControls) throw new Error('GroupedMenu 需要先载入 UIControls.js');

    // 模块级单例浮层：一个页面同时只该开着一个菜单（与树的右键菜单 .cmenu 同一个道理）。
    // 挂 body 上 —— 卡片 / 右栏都是滚动容器，浮层当子元素会被 overflow 裁掉。
    let panel = null, owner = null;

    function ensurePanel() {
        if (panel) return panel;
        panel = document.createElement('div');
        panel.className = 'gmenu';
        panel.hidden = true;
        document.body.appendChild(panel);
        // 点浮层外面 = 关。触发器 / 打开时的锚点不拦 —— 它们自己会决定开还是关
        document.addEventListener('click', (ev) => {
            if (panel.hidden) return;
            if (panel.contains(ev.target)) return;                              // 菜单里：行自己处理
            if (owner && owner.anchor && owner.anchor.contains(ev.target)) return;
            close();
        });
        document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !panel.hidden) close(); });
        return panel;
    }

    function close() { if (panel) panel.hidden = true; owner = null; }

    UIControls.registerControl('GroupedMenu', function (spec, api) {
        const ctx = api.ctx || function () { return {}; };
        let cur = [];                       // 归一后的选项（refresh 时重解析）

        const resolve = () => {
            let o = spec.options;
            if (typeof o === 'function') {
                try { o = o(ctx()); } catch (e) { o = null; }                  // fn options 算炸 → 当空表
            }
            cur = (Array.isArray(o) ? o : []).filter((x) => x && x.v != null);
        };

        const describe = (v) => {
            const o = cur.find((x) => x.v === v);
            return o ? ((o.t != null) ? o.t : String(v)) : String(v);
        };

        // 触发器是按钮而不是 select：弹出层要自己画，select 的原生层里插不进手
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'gmenu-trigger' + (spec.triggerClass ? ' ' + spec.triggerClass : '');
        const syncLabel = () => {
            const v = api.get();
            el.textContent = (v == null || v === '') ? (spec.placeholder || '—') : describe(v);
            if (spec.title != null) el.title = spec.title;
        };
        el.addEventListener('click', (ev) => {
            // 自己开着的再点一下 = 关；没开 / 别人开着的 → 开（换成自己的选项）
            if (panel && !panel.hidden && owner && owner.el === el) close();
            // at = 点击位置：菜单贴光标弹（与页面右键菜单同一个口径），anchor 仍传自己 ——
            // 外面点击判断要靠它认出"点在触发器上"，才能正确切换开关
            else open(el, { x: ev.clientX, y: ev.clientY });
        });

        const render = () => {
            panel.textContent = '';
            if (!cur.length) {
                const e = document.createElement('div');
                e.className = 'gmenu-empty';
                e.textContent = spec.emptyText || '（没有可选项）';
                panel.appendChild(e);
                return;
            }
            const v0 = api.get();
            // 块 = 一个分组（标题 + 它的行）；没写 group 的项合成最前面一块。分列时不拆块。
            const head = [], gs = [];
            for (const o of cur) {
                if (o.group == null) { head.push(o); continue; }
                let g = gs.find((x) => x.name === o.group);
                if (!g) { g = { name: o.group, items: [] }; gs.push(g); }
                g.items.push(o);
            }
            const mkRow = (o) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'gmenu-item' + (o.v === v0 ? ' cur' : '');
                b.textContent = (o.t != null) ? o.t : String(o.v);
                if (o.disabled) {
                    b.disabled = true;
                    b.title = o.title || '当前不可选';
                } else {
                    if (o.title) b.title = o.title;
                    // 先关再 commit：commit 往往跟着重建卡片（触发器节点没了也不要紧，已经不需要它）
                    b.addEventListener('click', (ev) => { ev.stopPropagation(); close(); api.commit(o.v); });
                }
                return b;
            };
            const mkGrp = (name) => {
                const h = document.createElement('div');
                h.className = 'gmenu-grp';
                h.textContent = name;
                return h;
            };
            // 块用元素而不是 fragment：分列时 appendChild 直接把块搬过去，不用重建 DOM
            const blks = [];
            if (head.length) {
                const d = document.createElement('div');
                d.className = 'gmenu-blk';
                for (const o of head) d.appendChild(mkRow(o));
                blks.push(d);
            }
            for (const g of gs) {
                const d = document.createElement('div');
                d.className = 'gmenu-blk';
                d.appendChild(mkGrp(g.name));
                for (const o of g.items) d.appendChild(mkRow(o));
                blks.push(d);
            }

            const cols = document.createElement('div');
            cols.className = 'gmenu-cols';
            panel.appendChild(cols);
            // 量高：open() 里已把面板显形（display:none 下 offsetHeight 全是 0，量不出来）
            const probe = document.createElement('div');
            probe.className = 'gmenu-col';
            for (const d of blks) probe.appendChild(d);
            cols.appendChild(probe);
            const hs = blks.map((d) => d.offsetHeight);
            const total = probe.offsetHeight;
            probe.remove();

            // 不滚动 → 分列。列数从 1 往上试：贪心按"平均列高"切块，直到最高那列装得进视口
            const avail = Math.max(160, (window.innerHeight || 768) - 24);
            const layout = (n) => {
                const target = total / n, out = [[]];
                let h = 0;
                for (let i = 0; i < blks.length; i++) {
                    if (out[out.length - 1].length && h + hs[i] > target * 1.08 && out.length < n) { out.push([]); h = 0; }
                    out[out.length - 1].push(i);
                    h += hs[i];
                }
                return out;
            };
            let n = 1, plan = layout(1);
            while (n < blks.length) {
                const maxH = Math.max.apply(null, plan.map((c) => c.reduce((s, i) => s + hs[i], 0)));
                if (maxH <= avail) break;
                n++;
                plan = layout(n);
            }
            for (const c of plan) {
                const col = document.createElement('div');
                col.className = 'gmenu-col';
                for (const i of c) col.appendChild(blks[i]);
                cols.appendChild(col);
            }
        };

        function open(anchor, at) {
            ensurePanel();
            resolve();                       // 每次开都重解析：fn options（可用性随流变）要跟得上
            panel.hidden = false;            // 先显形：render 里要量块高，隐藏状态下量不到
            render();
            owner = { el, anchor: anchor || el };
            // 定位口径与页面右键菜单 openMenuAt 一致：右沿对齐 anchor 右沿、越界收回视口、下方不够上翻
            const r = (anchor || el).getBoundingClientRect();
            const vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
            let left, top;
            if (at) {                                            // 贴坐标弹（点击位置）
                // 右边不够 → 左翻：面板右沿贴光标（而不是被视口右沿裁一刀）；左翻也超界才收回视口内
                left = at.x + panel.offsetWidth > vw ? at.x - panel.offsetWidth : at.x;
                left = Math.max(4, Math.min(vw - panel.offsetWidth - 4, left));
                top = at.y + panel.offsetHeight > vh ? Math.max(4, at.y - panel.offsetHeight - 4) : at.y;
            } else {
                left = Math.max(4, Math.min(vw - panel.offsetWidth - 4, r.right - panel.offsetWidth));
                top = r.bottom + 4 + panel.offsetHeight > vh ? Math.max(4, r.top - panel.offsetHeight - 4) : r.bottom + 4;
            }
            panel.style.left = left + 'px';
            panel.style.top = top + 'px';
        }

        resolve();
        syncLabel();

        return {
            el,
            refresh: () => { resolve(); syncLabel(); },
            open, close, describe,
            options: () => cur.slice(),
        };
    });
})();

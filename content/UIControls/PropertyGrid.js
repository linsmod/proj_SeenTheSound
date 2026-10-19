'use strict';

/* ============================================================
 * PropertyGrid —— 属性表（只读显示件，不是参数控件）
 *
 * 回答"这是什么 / 什么形状 / 装了多少 / 能不能当输入用"。
 * 这类信息散在注册表条目的各个字段里（Buffers 的 layout/present/role…），
 * 以前只能点开源码去读 —— 现在摆成一张紧凑的键值表，跟着对象走。
 *
 * 与参数控件（NumberBox / DropdownList…）的差别只有一条：**没有 get/commit 契约**，
 * 它不采集用户输入，值由宿主给 —— 与 LevelBar / NoticeBar 同一路显示件。
 *
 * 用法：
 *   const pg = UIControls.WIDGETS.PropertyGrid({ caption: '属性', props: [...] });
 *   host.appendChild(pg.el);
 *   pg.set(props)      换一份属性（行结构不变时只改文本，不重建 DOM）
 *   pg.refresh()       按 spec.props 重画
 *
 * props 三种写法，按"手边有什么"选：
 *   [ ['label', v], { label, value, mono?, wrap?, hint? }, { sep: '小标题' } ]
 *   { label: v, mono: true }        对象即行序（key 的插入序）
 *   { label: () => v }              值写成函数 = 惰性，**每次重画才问**
 *                                  （运行期实况项：窗口、有效通道、可用性…）
 *
 *   mono  等宽：id / 形状 / 枚举这类"照抄进代码"的字段
 *   wrap  长句铺开而不是单行截断（默认单行 + title 给全文）
 *   hint  这一行的额外提示，挂在整行上（title）
 *
 * 值格式化（spec.control.raw 放行原样，其余都过 fmt）：
 *   null/undefined → '—'；boolean → 'true'/'false'；两项数字数组 → 'a ~ b'
 *   （与 fnview 参数表的范围列同口径）；函数 → 'ƒ()'
 *   —— 有 writeColumn 这类钩子时看的是"有没有"，不是它的源码。
 *
 * 为什么值得做成控件而不是视图里写个 for 循环：
 *   · 它不是 capview 独有的 —— 缓冲 / 算子 / 视图 / 控件四类注册表条目的铭牌
 *     （fnview 的 renderBufView/renderCtlView…）都是同一张表，迟早都要用；
 *   · **就地更新**这条规矩得有个统一的落点：行结构没变时只改 textContent，
 *     否则每帧重建 DOM 会把用户正指着的那一行闪没（与 capview 只刷受影响区域同理）。
 *
 * 样式自注入一次（#propgird-css）：显示件要能脱离页面 CSS 独立工作。
 * ============================================================ */

(function () {
    const UIControls = window.UIControls;
    if (!UIControls) throw new Error('PropertyGrid 需要先载入 UIControls.js');

    const CSS = `
.pg { display: flex; flex-direction: column; font-size: 11px; color: #bcc8e8; }
.pg[hidden] { display: none; }
.pg-cap { font-size: 10px; color: #5a6c94; margin-bottom: 2px; }
.pg-row { display: flex; align-items: baseline; gap: 6px; padding: 1px 4px; border-radius: 3px; }
.pg-row:hover { background: rgba(255,255,255,0.04); }
.pg-k { flex: 0 0 5.2em; min-width: 0; color: #8fa2c8; overflow-wrap: anywhere; }
/* 值默认**单行截断**：窄栏里十几行属性要是一律折行，表会撑得比图还高；
   完整文本挂在值自己的 title 上。wrap:true 才让它铺开（单位 / note 这类长句）。 */
.pg-v { flex: 1 1 auto; min-width: 0; color: #e8eefc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pg-v.wrap { white-space: normal; overflow: visible; overflow-wrap: anywhere; }
.pg-v.mono { font-family: Consolas, monospace; color: #9fe8ff; }
.pg-sep { margin-top: 4px; padding: 3px 4px 0; border-top: 1px solid rgba(255,255,255,0.08);
          font-size: 10px; color: #5a6c94; }
.pg-sep:first-child { margin-top: 0; border-top: 0; padding-top: 0; }
.pg-empty { padding: 6px 4px; color: #5a6c94; }
`;

    let styled = false;
    function ensureStyle() {
        if (styled || document.getElementById('propgird-css')) { styled = true; return; }
        styled = true;
        const st = document.createElement('style');
        st.id = 'propgird-css';
        st.textContent = CSS;
        document.head.appendChild(st);
    }

    // 值 → 文本。**不做 JSON.stringify**：属性表是给人读的，
    // 一个对象属性要么给个能读的短文本，要么留 null 让它显示 '—'。
    function fmt(v) {
        if (v === null || v === undefined || v === '') return '—';
        if (typeof v === 'boolean') return v ? 'true' : 'false';
        if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '—';
        if (typeof v === 'function') return 'ƒ()';
        if (Array.isArray(v)) {
            // 两项数字按"范围"显示：range / [min,max] 在别的视图里都是 'a ~ b'（fnview 参数表口径）
            if (v.length === 2 && v.every((x) => typeof x === 'number')) return v[0] + ' ~ ' + v[1];
            return v.length ? v.map(fmt).join(' · ') : '—';
        }
        return String(v);
    }

    // 行归一：三种写法 → { kind:'sep'|'row', ... }。
    // 数组元素按 ['label', v] / {label,value} / {sep} 认；对象整体则按 key 逐条当行。
    function norm(props) {
        const out = [];
        const one = (r) => {
            if (r == null || r === false) return;                  // false/null 行直接跳过（条件展开写法）
            if (typeof r === 'string') { out.push({ kind: 'row', label: r, value: '' }); return; }
            if (Array.isArray(r)) { one({ label: r[0], value: r[1] }); return; }
            if (typeof r !== 'object') return;
            if (r.sep != null) { out.push({ kind: 'sep', text: String(r.sep) }); return; }
            if (r.label == null) return;
            out.push({
                kind: 'row', label: String(r.label), value: r.value,
                mono: !!r.mono, wrap: !!r.wrap, hint: r.hint == null ? '' : String(r.hint),
            });
        };
        if (Array.isArray(props)) props.forEach(one);
        else if (props && typeof props === 'object') {
            for (const k of Object.keys(props)) one({ label: k, value: props[k] });
        }
        return out;
    }

    // 行结构签名：只含"变了就得重建 DOM"的那些字段。
    // **不含 value** —— 值每帧都在变，重建的理由只有"这张表换了个形状"。
    const sigOf = (rows) => rows.map((r) => (r.kind === 'sep' ? 'S:' + r.text
        : 'R:' + r.label + '|' + (r.mono ? 1 : 0) + (r.wrap ? 1 : 0) + '|' + r.hint)).join('\n');

    UIControls.registerControl('PropertyGrid', function (spec, api) {
        const S = spec || {}, A = api || {};
        ensureStyle();

        const el = document.createElement('div');
        el.className = 'pg';
        let capEl = null;
        if (S.caption) {
            capEl = document.createElement('div');
            capEl.className = 'pg-cap';
            capEl.textContent = S.caption;
            el.appendChild(capEl);
        }
        const body = document.createElement('div');
        body.className = 'pg-body';
        el.appendChild(body);

        let live = [];          // 当前这一批行（值可能是函数，重画时才求值）
        let sig = null;         // 已建 DOM 对应的结构签名
        let built = [];         // 已建的行节点，set 时按位置就地改文本

        const render = () => {
            const rows = norm(typeof live === 'function' ? live() : live);
            const s = sigOf(rows);
            if (s !== sig) { build(rows); sig = s; }
            for (let i = 0; i < rows.length; i++) {
                const r = rows[i], node = built[i];
                if (!node || r.kind === 'sep') continue;
                let v = r.value;
                if (typeof v === 'function') {
                    try { v = v(); } catch (err) { v = null; }      // 实况项取不到值 → 退成 '—'，不炸整张表
                }
                const txt = S.control && S.control.raw ? String(v) : fmt(v);
                if (node.v.textContent !== txt) node.v.textContent = txt;
                node.v.title = r.hint || txt;
                node.row.title = r.hint || '';
            }
        };

        function build(rows) {
            body.textContent = '';
            built = [];
            if (!rows.length) {
                const e = document.createElement('div');
                e.className = 'pg-empty';
                e.textContent = S.empty || '（没有属性）';
                body.appendChild(e);
                return;
            }
            for (const r of rows) {
                if (r.kind === 'sep') {
                    const d = document.createElement('div');
                    d.className = 'pg-sep';
                    d.textContent = r.text;
                    body.appendChild(d);
                    built.push(null);
                    continue;
                }
                const row = document.createElement('div');
                row.className = 'pg-row';
                const k = document.createElement('span');
                k.className = 'pg-k';
                k.textContent = r.label;
                const v = document.createElement('span');
                v.className = 'pg-v' + (r.mono ? ' mono' : '') + (r.wrap ? ' wrap' : '');
                row.append(k, v);
                if (typeof A.onRowClick === 'function') {
                    row.style.cursor = 'pointer';
                    row.addEventListener('click', (ev) => A.onRowClick(r, ev));
                }
                body.appendChild(row);
                built.push({ row, v });
            }
        }

        function set(props) { live = props == null ? [] : props; render(); }

        set(S.props);
        return {
            el,
            set,
            refresh: () => { live = S.props == null ? [] : S.props; render(); },
            rows: () => norm(typeof live === 'function' ? live() : live),
            describe: (v) => fmt(v),
        };
    });
})();

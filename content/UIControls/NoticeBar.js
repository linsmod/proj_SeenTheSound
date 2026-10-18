'use strict';

/* ============================================================
 * NoticeBar —— 浮动提示条（控件，不是参数控件）
 *
 * 用它：宿主把一个 position:relative 的容器当"浮动范围"，控件自己贴右上角：
 *   const nb = UIControls.WIDGETS.NoticeBar(spec, api);
 *   host.appendChild(nb.el);          // host 必须是定位祖先（.tabpane 已声明 relative）
 *   nb.set('…'); nb.show(); / nb.hide();
 *
 * spec：
 *   text         提示正文（可后改，见 set()）
 *   actionText   右侧动作按钮的字（不给 = 没有动作按钮）
 *   actionTitle  动作按钮的 title
 *   dismissible  是否给关闭 ×（缺省 true）
 * api：
 *   onAction()   点动作按钮
 *   onDismiss()  点关闭 ×（宿主自己记"已关闭"，控件不持有业务状态）
 *
 * 为什么做成控件而不是往视图布局里塞一行：
 *   · 它是**浮层**——不该挤动编辑器自己的排版（标题 / 图 / 级联卡的位置保持不变）；
 *   · 归属是"这个 pane 的打开目标"，不是视图内容；样式与行为独立，换页面也能直接用；
 *   · 状态（已关闭 / 被保存点亮）留在宿主的 pane 对象上，控件只负责显示。
 * ============================================================ */

(function () {
    const UIControls = window.UIControls;
    if (!UIControls) throw new Error('NoticeBar 需要先载入 UIControls.js');

    const CSS = `
/* 右下角：顶部留给标题/说明这些要输入的控件，浮层不该挡住它们 */
.nb { position: absolute; bottom: 10px; right: 12px; z-index: 6; max-width: calc(100% - 24px); box-sizing: border-box;
      display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 5px;
      background: rgba(40,30,12,0.94); border: 1px solid rgba(255,179,71,0.45); box-shadow: 0 4px 14px rgba(0,0,0,0.45);
      font-size: 11px; color: #ffcf8a; }
.nb[hidden] { display: none; }
.nb .nb-t { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nb .nb-a { flex: none; padding: 2px 10px; border-radius: 5px; border: 1px solid rgba(255,179,71,0.55);
            background: rgba(255,179,71,0.14); color: #ffdca8; font-size: 11px; cursor: pointer; }
.nb .nb-a:hover { background: rgba(255,179,71,0.26); color: #fff; }
.nb .nb-x { flex: none; background: none; border: 0; color: #ffcf8a; font-size: 15px; line-height: 1;
            padding: 0 3px; cursor: pointer; opacity: 0.7; }
.nb .nb-x:hover { opacity: 1; color: #fff; }
`;

    let styled = false;
    function ensureStyle() {
        if (styled) return;
        styled = true;
        const st = document.createElement('style');
        st.textContent = CSS;
        document.head.appendChild(st);
    }

    UIControls.registerControl('NoticeBar', function (spec, api) {
        const S = spec || {}, A = api || {};
        ensureStyle();

        const el = document.createElement('div');
        el.className = 'nb';
        el.hidden = true;

        const t = document.createElement('span');
        t.className = 'nb-t';
        t.textContent = S.text || '';
        el.appendChild(t);

        if (S.actionText) {
            const a = document.createElement('button');
            a.type = 'button';
            a.className = 'nb-a';
            a.textContent = S.actionText;
            if (S.actionTitle) a.title = S.actionTitle;
            a.addEventListener('click', () => { if (typeof A.onAction === 'function') A.onAction(); });
            el.appendChild(a);
        }
        if (S.dismissible !== false) {
            const x = document.createElement('button');
            x.type = 'button';
            x.className = 'nb-x';
            x.textContent = '×';
            x.title = S.dismissTitle || '关闭这条提示';
            x.addEventListener('click', () => {
                el.hidden = true;
                if (typeof A.onDismiss === 'function') A.onDismiss();
            });
            el.appendChild(x);
        }

        return {
            el,
            set(text) { t.textContent = String(text == null ? '' : text); },
            show() { el.hidden = false; },
            hide() { el.hidden = true; },
            visible() { return !el.hidden; },
            refresh() {},
            describe: (v) => String(v == null ? '' : v),
        };
    });
})();

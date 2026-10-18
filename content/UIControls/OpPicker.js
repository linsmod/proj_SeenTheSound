'use strict';

/* ============================================================
 * OpPicker —— 算子选择菜单（GroupedMenu 的特例）
 *
 * 与 InputSourcePicker ← DropdownList 完全同一个套路：控件不认识业务，只认宿主 hook。
 *   window.dspOps(ctx) → [{ v, t, group, disabled?, title? }]
 * 页面把 OPS 注册表按 category 摊平（◇ plain/sink / ⧉ vector 的前缀、分组名、行内提示
 * 都归页面）—— 这里只负责把 hook 的结果接进 GroupedMenu。宿主没接 → 空表 + 一句提示。
 *
 * 弹出部分就是 GroupedMenu 那个浮层本身，所以：
 *   · 卡头"换算子" = 挂上 el 当触发器用，commit 改 st.id
 *   · 卡头「+」插入一级 = 不挂 el，拿 open(anchor) 就地弹同一个菜单，commit 做插入
 * 两处看到的菜单内容完全一致（同一份 window.dspOps）。
 * ============================================================ */

(function () {
    const UIControls = window.UIControls;
    if (!UIControls) throw new Error('OpPicker 需要先载入 UIControls.js');
    if (!UIControls.WIDGETS.GroupedMenu) throw new Error('OpPicker 需要先载入 GroupedMenu.js');

    UIControls.registerControl('OpPicker', function (spec, api) {
        const opts = (ctx) => {
            let list = null;
            try { list = (window.dspOps && window.dspOps(ctx)) || null; } catch (e) { list = null; }
            return Array.isArray(list) ? list : [];
        };
        return UIControls.WIDGETS.GroupedMenu(Object.assign({}, spec, {
            options: opts,
            emptyText: spec.emptyText || '（宿主没有提供算子清单：window.dspOps）',
        }), api);
    });
})();

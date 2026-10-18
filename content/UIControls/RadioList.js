'use strict';

/* ============================================================
 * RadioList —— 单选按钮组（2~4 个互斥选项）
 *
 * 与 DropdownList 的取舍：选项就两三个时，radio 一眼可见、不用点开下拉再找；
 * 面板上改口径（"出 min/max 两行" 还是 "出极差一行" 这类二选一）几乎总是这种形状。
 * 选项一多就换 DropdownList（参数条一行放不下那么多项）。
 *
 * spec = normalizeParam 的产物；options 与 DropdownList 完全同一套契约：
 *   静态数组或 (ctx) => 数组；[{ v: 值, t: 显示文本, disabled: true|false }, ...]
 *
 * 工厂：(spec, api) → { el, refresh(), describe(v), options() }
 *   api.get() / api.commit(v) / api.ctx() 的语义与 DropdownList 相同（控件不持有数据）。
 *
 * 三处与 DropdownList 不同，都是"成组"逼出来的：
 *   1. **name 每次实例化都唯一**：同页可能有几十个实例（每个图表 / 每个级各一份），
 *      同名 radio 会被浏览器当成一组，在**另一个面板**点一下就把这边取消选中。
 *      名字带自增序号，组只在本控件内部互斥。
 *   2. **每项自带 <label>**（点文字也能选中），因此本工厂带 `group = true`，
 *      buildParams 据此把外层从 <label> 换成 <div> —— label 不可嵌套。
 *   3. 值在选项外/落在 disabled 项上 → 显示回落到第一个可用项，**不回写**（同 DropdownList）。
 * ============================================================ */

(function () {
    const UIControls = window.UIControls;
    if (!UIControls) throw new Error('RadioList 需要先载入 UIControls.js');

    let uid = 0;                       // 组名自增：见文件头第 1 点

    function RadioList(spec, api) {
        const ctx = api.ctx || function () { return {}; };
        const el = document.createElement('span');
        el.className = 'rd';
        const name = 'rd' + (++uid);    // 本实例独占的组名
        const inputs = [];
        let cur = [];

        const resolve = () => {
            let o = spec.options;
            if (typeof o === 'function') {
                try { o = o(ctx()); } catch (e) { o = null; }   // fn options 算炸 → 当空表，不炸控件
            }
            cur = (Array.isArray(o) ? o : []).filter((x) => x && x.v != null);
        };

        const sync = () => {
            const v = api.get();
            const hit = cur.find((o) => o.v === v && !o.disabled);
            const shown = hit ? v : ((cur.find((o) => !o.disabled) || { v: '' }).v);
            for (const it of inputs) it.input.checked = (it.input.value === shown);
        };

        const rebuild = () => {
            resolve();
            // 换 children 要整棵摘掉：textContent='' 只清文本节点，label 得逐个 removeChild
            while (el.firstChild) el.removeChild(el.firstChild);
            inputs.length = 0;
            for (const o of cur) {
                const lab = document.createElement('label');
                lab.className = 'rdi';
                const inp = document.createElement('input');
                inp.type = 'radio';
                inp.name = name;
                inp.value = o.v;
                if (o.disabled) inp.disabled = true;
                const tx = document.createElement('span');
                tx.textContent = (o.t != null) ? o.t : String(o.v);
                lab.appendChild(inp);
                lab.appendChild(tx);
                el.appendChild(lab);
                inputs.push({ input: inp, v: o.v });
            }
            sync();
        };
        rebuild();

        // radio 只在被点中那项上派发 change（取消选中不派发），所以直接读 checked 的那个
        el.addEventListener('change', () => {
            const hit = inputs.find((it) => it.input.checked);
            if (hit) api.commit(hit.input.value);   // option 原始 v，不做任何钳位
        });

        return {
            el,
            refresh: rebuild,
            options: () => cur.slice(),
            describe: (v) => {
                const o = cur.find((o) => o.v === v);
                return o ? ((o.t != null) ? o.t : String(o.v)) : String(v);
            },
        };
    }

    RadioList.group = true;             // 告诉 buildParams：外层别再套 <label>
    UIControls.registerControl('RadioList', RadioList);
})();
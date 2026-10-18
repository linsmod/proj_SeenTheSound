'use strict';

/* ============================================================
 * SaveFileDialog —— 给文件起名的最小对话框（独立控件，不是参数控件）
 *
 * 它不读 paramSchema（那不是"一个参数值"），而是"问一句话然后拿回答案"：
 *   UIControls.WIDGETS.SaveFileDialog(spec, api).open(anchor) → Promise<string|null>
 *   字符串 = 确认后的名字（**不含扩展名**）；null = 取消 / Esc / 点遮罩。
 *
 * spec：
 *   title        标题（缺省 '保存为'）
 *   label        输入框上方那行说明（缺省由 dir + ext 拼出来）
 *   value        初始名字
 *   dir          目标目录，**只用于显示** —— 本控件不改目录；选目录是另一件事
 *   ext          扩展名，只用于显示（如 '.json'）；提交值不带它
 *   submitText / cancelText / maxLength
 * api：
 *   validate(name) → 错误串。返回非空就留在对话框里把原因显示出来（不关窗、不抛异常）。
 *   submit(name)   → 可选：异步提交（如先落盘再关）。给了就由它决定成败：
 *                    返回 false / 抛错 → 留在窗里；成功则 resolve(name)。
 *
 * 为什么独立成一个控件：
 *   · 页面里的 ask() 只该管"按钮式确认"（是/否）。带输入、带校验、带异步提交的是另一类东西，
 *     塞进去会让那个通用模态长出业务分支；
 *   · 样式自带（一次性注入 <style>），宿主不必为它写 CSS，换页面也能直接用；
 *   · 同时只开一个：再开一个会把上一个按"取消"收掉，不留两个遮罩。
 * ============================================================ */

(function () {
    const UIControls = window.UIControls;
    if (!UIControls) throw new Error('SaveFileDialog 需要先载入 UIControls.js');

    const CSS = `
.sfd-mask { position: fixed; inset: 0; z-index: 70; display: flex; align-items: center; justify-content: center; background: rgba(4,8,18,0.62); }
.sfd-mask[hidden] { display: none; }
.sfd-panel { box-sizing: border-box; background: #0e1630; color: #bcc8e8; border: 1px solid rgba(255,255,255,0.22); border-radius: 8px; padding: 14px 16px 12px; min-width: 340px; max-width: 460px; box-shadow: 0 12px 40px rgba(0,0,0,0.6); }
.sfd-t { font-size: 14px; font-weight: 700; color: #e8eefc; margin-bottom: 6px; }
.sfd-notice { margin: -2px 0 8px; padding: 5px 8px; border-radius: 5px; background: rgba(255,179,71,0.10); border: 1px solid rgba(255,179,71,0.35); color: #ffcf8a; font-size: 11px; line-height: 1.4; }
.sfd-lab { font-size: 11px; color: #8fa2c8; margin-bottom: 4px; font-family: Consolas, monospace; }
.sfd-input { width: 100%; box-sizing: border-box; background: #070c1a; color: #e8eefc; border: 1px solid rgba(255,255,255,0.25); border-radius: 4px; padding: 5px 7px; font: 12px/1.4 Consolas, monospace; }
.sfd-input:focus { outline: none; border-color: #4ae0ff; }
.sfd-err { min-height: 15px; margin-top: 4px; font-size: 11px; color: #ff8a9b; }
.sfd-f { display: flex; gap: 8px; justify-content: flex-end; margin-top: 8px; }
.sfd-f button { padding: 4px 12px; border-radius: 4px; border: 1px solid rgba(255,255,255,0.25); background: #16233f; color: #bcc8e8; font-size: 12px; cursor: pointer; }
.sfd-f button:hover { filter: brightness(1.15); }
.sfd-f button.primary { background: #1d4f7a; border-color: #4ae0ff; color: #eaf6ff; }
.sfd-f button[disabled] { opacity: 0.55; cursor: default; }
`;

    // 模块级单例：一个页面同时只开一个（与 GroupedMenu 同一个口径）
    let host = null, cur = null;

    function ensureHost() {
        if (host) return host;
        const st = document.createElement('style');
        st.textContent = CSS;
        document.head.appendChild(st);
        host = document.createElement('div');
        host.className = 'sfd-mask';
        host.hidden = true;
        document.body.appendChild(host);
        // 点遮罩 = 取消（点面板内部不算）
        host.addEventListener('click', (ev) => { if (ev.target === host) finish(null); });
        document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && host && !host.hidden) finish(null); });
        return host;
    }

    function finish(value) {
        if (!cur) return;
        const done = cur.resolve;
        cur = null;
        host.hidden = true;
        host.textContent = '';
        done(value);
    }

    UIControls.registerControl('SaveFileDialog', function (spec, api) {
        const S = spec || {}, A = api || {};

        // 给"控件必须有个 el"的通用装配留个占位；本控件是弹窗，用 put（挂触发器）没有意义
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'sfd-trigger';
        el.hidden = true;

        function open() {
            ensureHost();
            if (cur) finish(null);                    // 上一个按"取消"收掉
            host.textContent = '';

            const panel = document.createElement('div');
            panel.className = 'sfd-panel';

            const t = document.createElement('div');
            t.className = 'sfd-t';
            t.textContent = S.title || '保存为';

            // 宿主可以把"屏幕上那条浮动提示"并进来（同一条消息只说一次，别浮着一条又弹一个框）
            let notice = null;
            if (S.notice) {
                notice = document.createElement('div');
                notice.className = 'sfd-notice';
                notice.textContent = String(S.notice);
            }

            const lab = document.createElement('div');
            lab.className = 'sfd-lab';
            const dir = S.dir || '';
            const ext = S.ext || '';
            lab.textContent = S.label || ((dir ? dir : '') + '文件名' + (ext ? '（' + ext + '）' : ''));

            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'sfd-input';
            input.value = S.value || '';
            input.spellcheck = false;
            if (S.maxLength) input.maxLength = S.maxLength;

            const err = document.createElement('div');
            err.className = 'sfd-err';

            const foot = document.createElement('div');
            foot.className = 'sfd-f';
            const okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'primary';
            okBtn.textContent = S.submitText || '保存';
            const noBtn = document.createElement('button');
            noBtn.type = 'button';
            noBtn.textContent = S.cancelText || '取消';
            foot.append(okBtn, noBtn);

            let busy = false;
            const submit = async () => {
                if (busy) return;
                const name = input.value.trim();
                const msg = (typeof A.validate === 'function') ? (A.validate(name) || '') : '';
                if (msg) { err.textContent = String(msg); input.focus(); return; }
                if (typeof A.submit !== 'function') { finish(name); return; }
                busy = true; okBtn.disabled = true; err.textContent = '';
                try {
                    const ok = await A.submit(name);
                    if (ok === false) { busy = false; okBtn.disabled = false; err.textContent = '保存失败，详见状态栏'; input.focus(); return; }
                    finish(name);
                } catch (e) {
                    busy = false; okBtn.disabled = false;
                    err.textContent = String((e && e.message) || e).slice(0, 120);
                    input.focus();
                }
            };

            okBtn.addEventListener('click', submit);
            noBtn.addEventListener('click', () => finish(null));
            input.addEventListener('keydown', (ev) => {
                ev.stopPropagation();                       // 别让页面的全局快捷键（Ctrl+S / Esc）接手
                if (ev.key === 'Enter') { ev.preventDefault(); submit(); }
                else if (ev.key === 'Escape') { ev.preventDefault(); finish(null); }
            });

            panel.append(t);
            if (notice) panel.appendChild(notice);
            panel.append(lab, input, err, foot);
            host.appendChild(panel);
            host.hidden = false;
            input.focus();
            input.select();

            return new Promise((resolve) => { cur = { resolve }; });
        }

        return { el, open, refresh() {}, describe: (v) => String(v == null ? '' : v) };
    });
})();

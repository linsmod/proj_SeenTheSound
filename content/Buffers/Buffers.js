'use strict';

/* ============================================================
 * Buffers —— 数据面缓冲注册表（content/Buffers/，一个缓冲一个文件）
 *
 * 与 Functions / UIControls 同一套玩法：页面 <script> 逐个载入，
 * 各文件 registerBuffer({...}) 把自己挂进注册表；currentScript 记来源归属。
 *
 * 契约：
 *   id            唯一名（与 /api/sources 的 id 对齐，如 'sfm.flatness'）
 *   label         选择器 / 元数据视图显示名
 *   layout        可选 { channels, n }；给了就分配 mod.buf（Float32Array, 通道主序 pc*n+idx）。
 *                 **它只是分配细节**，不是形状契约 —— 契约是下面推出的 mod.ax。
 *   axis          帧内轴名（如 'ch' / 'bin'）；配合 layout 推出 mod.ax = [帧内轴, t]。
 *                 页面喂进链的 INPUT 就是取 mod.ax[0] 盖到帧值上。
 *   不给 layout = 自管缓冲（如 wave.trace 的变长环），没有 mod.ax
 *   present      可选 { renderer, window }：这块缓冲**怎么呈现**。
 *                 renderer = 交给哪个渲染器（'heatmap' / 'wave' / …，见 ChartRenderers）
 *                 window   = 'frame'（帧域，一列一个节拍，窗 = 列数/帧率）
 *                          | 'ring' （样本域，自管环，窗 = 环长/抽取率）
 *                 不声明就是默认帧域热图。以前视图是靠"有没有 mod.ring"猜的 —— 那是
 *                 **分配细节**（ring 只在不声明 layout 时才存在），拿它当语义判据迟早错。
 *   dtype/range/unit   元数据（fnview 展示）
 *   role          'input' = 可当链输入 | 'aux' = 仅存储
 *   variadic      帧长是否随源变（spec.raw 的 bin 数）。全局默认源要求定长，
 *                 链级源只标注"变长"不拦 —— 两处口径不同，所以这是个独立字段，
 *                 不塞进轴里（它是"喂进来几根"，不是"是什么形状"）。
 *   writeColumn(idx, env)   tick 缓冲必须：页面的列节拍（50Hz）对每列调一次，
 *                         从 env（freqData/pcBins/span/winK…）折叠/合成写入自己的第 idx 列
 *   onStream(msg, env)      可选：消费随流原始字段（解码/置可用性），每条 SSE 消息分发一次
 *   avail()                 可选：返回 false 时输入选择器置灰（运行期不可用的缓冲，如已弃用的派生）
 *
 * 页面保留的东西（故意不下放）：
 *   · 列节拍 chartWrite/chartSeq —— 多缓冲必须逐列对齐，自检的环形映射全押在这上面
 *   · 频谱解码（msg.s → freqData）与 pcBins 分拣 —— 多缓冲共享同一口径
 * ============================================================ */

(function () {
    const Buffers = (window.Buffers = window.Buffers || {});
    const REG = new Map();

    // 裸全局调用（与 Functions 的 registerFunction 同款惯例）：缓冲模块里直接 registerBuffer({...})
    window.registerBuffer = function (mod) { return Buffers.registerBuffer(mod); };

    Buffers.registerBuffer = function (mod) {
        if (!mod || !mod.id) throw new Error('registerBuffer: 模块缺少 id');
        try {
            const cs = document.currentScript;
            mod.srcFile = mod.srcFile || ((cs && cs.src) ? cs.src.split('/').pop() : '');
        } catch (e) { mod.srcFile = mod.srcFile || ''; }
        if (mod.layout) {
            mod.channels = mod.layout.channels | 0;
            mod.n = mod.layout.n | 0;
            mod.buf = new Float32Array(mod.channels * mod.n);   // 通道主序：pc*n + idx
            // 轴由 layout（分配）+ axis（帧内轴名）推出 —— 第二根恒是时间轴 t，
            // 所以缓冲模块只说"这根帧内轴叫什么"，不重复声明整个形状。
            mod.ax = mod.ax || axes([ax(mod.axis, mod.channels), ax('t', mod.n)]);
        }
        if (REG.has(mod.id)) console.warn('[Buffers] 覆盖注册同名缓冲: ' + mod.id);
        REG.set(mod.id, mod);
        return mod;
    };

    Buffers.get = (id) => REG.get(id) || null;
    Buffers.all = () => Array.from(REG.values());
    // 呈现方式（视图用它决定画法与时间基）。没声明 = 默认帧域热图。
    Buffers.present = (b) => (b && b.present) || { renderer: 'heatmap', window: 'frame' };
    // 能当链输入的（role=input）。是否再要求定长由调用方自己判 —— 顶栏全局默认要求
    // 定长（variadic 的源不能当默认），单条链的源选择器只标注不拦。
    Buffers.chainInputs = () => Buffers.all().filter((b) => b.role === 'input');
    // 列节拍：tick 缓冲逐个写新列。顺序 = 注册顺序，同一列内各缓冲看到同一个 env
    Buffers.writeColumn = function (idx, env) {
        for (const b of REG.values()) if (b.writeColumn) b.writeColumn(idx, env);
    };
    // 随流：声明了 onStream 的缓冲各自消费原始字段
    Buffers.onMessage = function (msg, env) {
        for (const b of REG.values()) if (b.onStream) b.onStream(msg, env);
    };
})();

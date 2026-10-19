'use strict';

/* ============================================================
 * TopK 一族：按**分数**选出最大的 k 个通道，**保留原位置**，其余通道置 0。
 *
 * 三个独立算子（不是一个 + mode 下拉）：
 *   TopK       id=TopK       单帧：分数 = 当前帧的值，只有 K 一个参数
 *   TopKWin    id=TopKWin    环形/滚动窗：分数 = 最近 span 帧的聚合，每帧重算
 *   TopKBatch  id=TopKBatch  攒批：分数 = 不相交的第 k 批（每 span 帧一批），期内冻结
 *
 * 为什么要三个 id（而不是一个 mode 参数）：
 *   paramSchema 是扁平的，UI 没有条件显隐 —— 单 id 的话，"当前帧"模式的面板上
 *   也会冒出"跨度/节拍/聚合"，全是废参数。三个 id 各自只带自己用得上的参数。
 *   三者的**输出契约完全相同**（位置保持），所以共用下面同一份选择核心。
 *
 * 输出契约 = 位置保持：输出长度 = 输入长度，选中通道留分数、未选中清零。
 * 交错输入 → 交错输出；下游按通道下标取数（runColumn 的 out[pc]=r[pc]）不会错位。
 *
 * 为什么不是"前 k 个值排到前面"：那样丢掉通道身份、长度也对不上，
 * 画出来永远是顶部连续 K 个颜色。
 *
 * 写法要点（也是给其它模块的样板）：
 *   · 端口写入走 DSP_PORTS[name].value（描述符与数据分两个槽）
 *   · wired 由编译期决定，运行期不再判断"线有没有接"
 *   · 不就地改 fs.INPUT，避免污染上游
 *   · 跨帧工作区挂 ST（key 以 fs.FN_KEY 打头），不要每帧 new
 * ============================================================ */

var copyOut = function (fs, which, data) {
    var p = fs.DSP_PORTS && fs.DSP_PORTS[which];
    var sw = fs.FN_SWITCHES && fs.FN_SWITCHES[which];
    if (p && p.wired && sw && sw.enabled) p.value = data;
};

/* ---------- 共用核心 ----------
 * 1) k 防御：非法 / 缺省 → paramSchema 默认值；取整 + 超出输入长度截断
 * 2) 选择：按分数降序排下标（并列取小下标 → 逐帧确定不抖动），前 k 个即选中通道
 * 3) 输出：选中位置留分数、其余清零；rest 是互补的那份
 */
function topKApply(fs, arr, n, k, score, emit) {
    var compact = (emit === 'compact');
    var out = arr.slice();
    var rest = arr.slice();

    // 紧凑：只要选中的 k 个，长度变 k（K=1 → 一行）。行名从输入轴的 labels 取（音名），没有就用下标。
    function compactOut(idx) {
        var srcAx = axOf(arr);
        var name0 = srcAx && srcAx[0] ? srcAx[0].name : 'ch';
        var names = srcAx && srcAx[0] ? srcAx[0].labels : null;
        var labels = new Array(k);
        var c = new Float64Array(k);
        for (var j2 = 0; j2 < k; j2++) {
            c[j2] = score[idx[j2]];
            labels[j2] = (names && names[idx[j2]] != null) ? String(names[idx[j2]]) : String(idx[j2]);
        }
        stampAx(c, axis1(name0, k, labels));     // 行名 = 选中通道名，渲染器的行头直接可用
        return c;
    }

    if (k === 0) {                                       // 不需要排序，选中集恒空
        for (var z = 0; z < n; z++) out[z] = 0;
        copyOut(fs, 'dupOut', out);
        copyOut(fs, 'dupRest', rest);
        return compact ? compactOut([]) : out;
    }

    var idx = new Array(n);
    for (var i = 0; i < n; i++) idx[i] = i;
    idx.sort(function (a, b) { var d = score[b] - score[a]; return d !== 0 ? d : a - b; });

    var j = 0;
    for (; j < k; j++) { out[idx[j]] = score[idx[j]]; rest[idx[j]] = 0; }   // 选中
    for (; j < n; j++) out[idx[j]] = 0;                                     // 未选中

    copyAx(arr, out);                     // 位置保持 → 出口与输入同形、同名（音名一并带走）
    copyOut(fs, 'dupRest', rest);
    copyOut(fs, 'dupOut', out);
    return compact ? compactOut(idx) : out;
}

function topKClampK(args, n) {
    var k = Number(args.K);
    if (!isFinite(k)) k = 10;
    k = Math.round(k);
    if (k < 0) k = 0;
    return k > n ? n : k;
}

/* ---------- 三个算子共用的参数表 ----------
 * frame 变体只有 K；两个窗口变体再加"跨度口径 / 跨度 / 聚合"。
 * 注意 DropdownList 提交的是字符串，所以数值项一律走 NumberBox，别塞进 options。
 */
function topKSchema(withWindow) {
    var ps = [{
        name: 'K',
        label: 'K',
        type: 'number',
        default: 10,
        control: {
            type: 'NumberBox',
            fractionDigits: 0,               // 整数：显示与存档都取整
            step: 1,
            min: 1,
            max: (ctx) => ctx.input.length,  // 上限跟输入长度走（UI 重建时求值；存档清洗跳过 fn 边界）
        },
    }];
    // 输出形态：位置保持（其余置 0，形状不变）还是紧凑（只留选中的 k 个）。
    // 这一级以前是个没接线的废参数（自检里断言过"无 axis/emit 废参数"），现在接上真实行为：
    // 紧凑输出把长度变成 k、行名带上被选中的通道名，于是 K=1 就是**一行**（行头就是那个通道名）。
    ps.push({
        name: 'emit', label: '输出形态', type: 'select', default: 'keep',
        control: {
            type: 'DropdownList',
            options: [{ v: 'keep', t: '位置保持（其余置 0）' }, { v: 'compact', t: '紧凑（只留选中的）' }],
        },
    });
    if (withWindow) {
        // 沿哪根轴选：只对**二维表**（有 t 轴）才有意义，所以放窗口族里，不放单帧版。
        ps.push({
            name: 'dim', label: '沿哪根轴选', type: 'select', default: 'ch',
            control: { type: 'DropdownList', options: topKDimOptions },
        });
        ps.push({
            name: 'spanMode', label: '跨度口径', type: 'select', default: 'num',
            control: {
                type: 'DropdownList',
                options: [{ v: 'num', t: '固定帧数' }, { v: 'as-is', t: 'as-is（整窗有多少帧算多少）' }],
            },
        });
        ps.push({
            name: 'span', label: '时间跨度帧', type: 'number', default: 25,   // 50Hz → 0.5s
            control: { type: 'NumberBox', fractionDigits: 0, step: 1, min: 0, max: 250 },
        });
        ps.push({
            name: 'agg', label: '跨帧聚合', type: 'select', default: 'max',
            control: { type: 'DropdownList', options: [{ v: 'max', t: '峰值 max' }, { v: 'mean', t: '均值 mean' }] },
        });
    }
    return ps;
}

var TOPK_IO = { in: { rank: 1 }, out: { rank: 1 } };   // 帧内轴名随源走（ch / bin），故只约束"是条一维数值轴"
var TOPK_CATEGORY = '选择';
var TOPK_PORTS = {
    dupRest: {
        defaultPin: 'dsppin-S0',
        conflictPolicy: 'CW-next',
        defaultEnabled: false,
        switchable: true,
        hint: '复制未选中通道（原值保留，选中位置为 0）',
    },
    dupOut: {
        defaultPin: 'dsppin-S1',
        conflictPolicy: 'CW-next',
        defaultEnabled: false,
        switchable: true,
        hint: '复制选中通道（分数保留，其余位置为 0；= 返回值）',
    },
};
// 东南西北 ESWN 四边
// XY绝对位置 eg. X30Y120
// TLRB绝对位置 eg. T120L30
// 相对于底边 eg. T120L30,F1B,

/* ---------- 1) TopK：单帧 ---------- */
registerFunction({
    id: 'TopK',
    kind: 'plain',
    io: TOPK_IO,

    label: 'TopK（当前帧）',
    description: '在当前帧里选出分数最大的 k 个通道。输出形态可选"位置保持"（其余置 0，形状不变）或"紧凑"（只留选中的 k 个，行名=通道名，K=1 即一行）。只认当前帧，不读历史',
    category: TOPK_CATEGORY,
    tags: '选择 最大 前k topk topn top 通道 channel 位置保持 紧凑 compact 单帧 frame',

    paramSchema: topKSchema(false),

    f: (fs) => {
        var arr = fs.INPUT, n = arr.length, args = fs.FS_ARGS || {};
        return topKApply(fs, arr, n, topKClampK(args, n), arr, args.emit);
    },

    copyOutSchema: TOPK_PORTS,
});

/* ---------- 2/3 的共用：窗口分数 ---------- */

// 滚动窗的表缓冲（读 fs.FN_IN 的 [t, ch] 表）：帧数会变，按 cap*n 预留最大值复用
function topKWindow(fs, need) {
    var rec = ST(fs, (fs.FN_KEY || 'TopKWin') + '/win', null);
    if (!rec.value || rec.value.length < need) rec.value = new Float64Array(need);
    return rec.value;
}

// 逐通道分数暂存：通道数变了就重开（与 Lowpass 同策略）
function topKScratch(fs, n) {
    var rec = ST(fs, (fs.FN_KEY || 'TopKWin') + '/scr', null);
    if (!rec.value || rec.value.length !== n) rec.value = new Float64Array(n);
    return rec.value;
}

// 攒批态：一批的累加缓冲 + 冻结的那一批（批内帧都读它 → 结果自然冻结）+ 已填帧数
function topKBatch(fs) {
    var rec = ST(fs, (fs.FN_KEY || 'TopKBatch') + '/batch', null);
    if (!rec.value) rec.value = { acc: null, frozen: null, filled: 0, ready: false, span: -1 };
    return rec.value;
}

// 逐帧分数暂存（沿时间轴选时用），按最大帧数预留
function topKFrameScratch(fs, need) {
    var rec = ST(fs, (fs.FN_KEY || 'TopKWin') + '/fscr', null);
    if (!rec.value || rec.value.length < need) rec.value = new Float64Array(need);
    return rec.value;
}

/* 跨度：
 *   滚动窗：固定跨度超出"已到帧"时收缩到已有帧 —— 否则表尾会读到越界数据。
 *   分批：  **批大小必须稳定**：预热期若跟着已到帧收缩，攒批缓冲会每帧重置、分批永远攒不满
 *           （实测踩到的坑）。as-is 在分批下取满窗 cap = 「整窗一批」，仍是常量。
 */
function topKSpan(args, available, cap, batched) {
    var s;
    if (args.spanMode === 'as-is') s = batched ? cap : available;
    else {
        s = Math.round(Number(args.span));
        if (!isFinite(s) || s < 1) s = 25;                 // 0 / 非法 → 默认 25
    }
    s = Math.max(1, s);
    return batched ? s : Math.max(1, Math.min(s, Math.max(1, available)));
}



/* 取参与本次运算的"块"（行=切片、列=帧内位置）与它在表里的偏移。
 * 两种时间模式统一成同一种块，之后沿哪根轴选就与时间模式无关了。
 * 不可用（未开窗 / 帧长对不上 / 首批未攒够）→ null，由调用方退化为当前帧。 */
function topKBlock(fs, arr, n, args, batched) {
    var fr = fs.FN_IN;
    if (!fr || !fr.count || fr.n !== n) return null;

    var span = topKSpan(args, fr.count, fr.cap, batched);
    var mean = args.agg === 'mean';
    var names = axNames(fr.ax);         // ['t', …帧轴]，轴名来自值的轴

    if (batched) {
        var b = topKBatch(fs);
        if (b.span !== span || !b.acc || b.acc.length < span * n) {
            b.acc = new Float64Array(span * n);
            b.frozen = new Float64Array(span * n);
            b.filled = 0; b.ready = false; b.span = span;
        }
        var boff = b.filled * n;
        for (var i = 0; i < n; i++) b.acc[boff + i] = arr[i];
        b.filled++;
        if (b.filled >= span) {               // 攒满：冻结这一批，批内所有帧都读它 → 结果整批不变
            b.frozen.set(b.acc);
            b.filled = 0; b.ready = true;
        }
        if (!b.ready) return null;            // 首批未满 → 退化当前帧，画面不留空洞
        return { block: b.frozen, off: 0, rows: span, mean: mean, names: names };
    }

    var tab = fr.read(topKWindow(fs, fr.count * n));    // [t, ch]，老→新；只看表尾 span 帧
    return { block: tab, off: (tab.count - span) * n, rows: span, mean: mean, names: axNames(axOf(tab)) };
}

/* 沿帧内轴选（默认）：分数 = 每个帧内位置在其余轴上的聚合；输出是稀疏选中集。 */
function topKChannelScore(fs, blk, n) {
    var b = blk.block, off = blk.off, rows = blk.rows, mean = blk.mean;
    var s = topKScratch(fs, n);
    for (var c = 0; c < n; c++) {
        var acc = 0, mx = -Infinity;
        for (var r = 0; r < rows; r++) {
            var v = b[off + r * n + c];
            if (v > mx) mx = v;
            acc += v;
        }
        s[c] = mean ? acc / rows : mx;
    }
    return s;
}

/* 沿时间轴选：分数 = 每帧在其余轴上的聚合 → 选出 k 个最"热"的切片；
 * 输出是这些切片沿帧内轴的聚合（**包络**，不是稀疏选中集 —— 没有"未选中"的对应物）。
 * 沿哪根轴由 args.dim 决定，轴名来自值的 dims（不写死 'ch'/'t'）。 */
function topKAlongTime(fs, arr, n, k, blk) {
    var b = blk.block, off = blk.off, rows = blk.rows, mean = blk.mean;
    var fsc = topKFrameScratch(fs, rows);
    for (var r = 0; r < rows; r++) {
        var acc = 0, mx = -Infinity;
        for (var c = 0; c < n; c++) {
            var v = b[off + r * n + c];
            if (v > mx) mx = v;
            acc += v;
        }
        fsc[r] = mean ? acc / n : mx;
    }
    var idx = new Array(rows);
    for (var i = 0; i < rows; i++) idx[i] = i;
    idx.sort(function (x, y) { var d = fsc[y] - fsc[x]; return d !== 0 ? d : x - y; });   // 并列取小下标
    if (idx.length > k) idx.length = k;

    var out = arr.slice();
    for (var c2 = 0; c2 < n; c2++) {
        if (!idx.length) { out[c2] = 0; continue; }
        var a2 = 0, m2 = -Infinity;
        for (var q = 0; q < idx.length; q++) {
            var v2 = b[off + idx[q] * n + c2];
            if (v2 > m2) m2 = v2;
            a2 += v2;
        }
        out[c2] = mean ? a2 / idx.length : m2;
    }
    stampAx(out, axOf(arr));              // 同上：行名（音名）随位置一起保留
    copyOut(fs, 'dupOut', out);                        // 包络没有互补面，dupRest 不写
    return out;
}

/* 沿哪根轴取 top-k —— 选项从「值真实拥有的轴」枚举，不是写死的 ch/t。
 * ctx.winAx = 跨帧窗口表的轴（如 [t, ch]）；只有 ctx.ax 时按约定补出时间轴。
 *
 * 下拉项就只显示轴名（t / ch / bin）：轴名本身已是全项目统一的词汇（Buffer 轴、view 轴、
 * io 规格都在用），语义解释属于算子的 description，不该塞进通用组件的每一项里。
 *
 * 轴序约定（与 fs.FN_IN.ax 一致）：['t', …帧内轴]，**帧内轴在最后** —— 所以"哪根是帧内轴"
 * 由位置决定，不用猜名字。 */
function topKDimOptions(ctx) {
    const dims = (ctx && Array.isArray(ctx.winAx) && ctx.winAx.length) ? axNames(ctx.winAx)
        : (ctx && Array.isArray(ctx.ax) && ctx.ax.length) ? ['t'].concat(axNames(ctx.ax))
        : ['ch'];
    return dims.map((d) => ({ v: d, t: d }));
}

var TOPK_TAGS = '选择 最大 前k topk topn top 通道 channel 位置保持 峰值 peak 窗口 时间 t轴 轴 dim axis';

function topKWindowed(batched, id, label, desc, tags, state) {
    return {
        id: id,
        kind: 'plain',
        io: TOPK_IO,
        needsFrames: true,                            // 读只读输入历史 → 编译期按 winCap 自动开窗

        label: label,
        description: desc,
        category: TOPK_CATEGORY,
        tags: tags,
        paramSchema: topKSchema(true),
        state: state,
        copyOutSchema: TOPK_PORTS,

        f: (fs) => {
            var arr = fs.INPUT, n = arr.length, args = fs.FS_ARGS || {};
            var k = topKClampK(args, n);
            var blk = topKBlock(fs, arr, n, args, batched);
            if (!blk) return topKApply(fs, arr, n, k, arr, args.emit);  // 退化：按当前帧

            var names = blk.names;
            var last = names[names.length - 1];                    // 帧内轴（表最后一根）
            var want = String(args.dim == null ? last : args.dim);
            var axis = (names.indexOf(want) >= 0) ? names.indexOf(want) : names.length - 1;

            // 沿帧内轴 → 选中集（位置保持 or 紧凑，看 emit）；沿时间轴 → 包络（无"未选中"对应物，emit 不适用）
            if (axis === names.length - 1) return topKApply(fs, arr, n, k, topKChannelScore(fs, blk, n), args.emit);
            return topKAlongTime(fs, arr, n, k, blk);
        },
    };
}

/* ---------- 2) TopKWin：环形 / 滚动窗（每帧重算） ---------- */
registerFunction(topKWindowed(false, 'TopKWin', 'TopK（滚动窗）',
    '在最近若干帧的窗口里取 top-k。输出形态可选"位置保持"（其余置 0，形状不变）或"紧凑"（只留选中的 k 个，行名=通道名）。'
    + 'dim 选帧内轴 → 选出最热的 k 个通道；dim 选时间轴 → 选出最热的 k 帧，输出这些帧沿帧内轴的聚合（包络，emit 不适用）。跨度可固定也可 as-is 整窗',
    TOPK_TAGS + ' 环形 滚动 ring rolling',
    [{ key: '/win', shape: 'Float64Array(count*n)', note: '滚动窗的表缓冲（读 fs.FN_IN 的 [t,ch] 表，按最大长度预留复用）' },
     { key: '/scr', shape: 'Float64Array(n)', note: '逐通道分数暂存；通道数变了就重开' }]));

/* ---------- 3) TopKBatch：攒批（每 span 帧一批，期内冻结） ---------- */
registerFunction(topKWindowed(true, 'TopKBatch', 'TopK（攒批）',
    '按不相交的批取 top-k。输出形态可选"位置保持"（其余置 0）或"紧凑"（只留选中的 k 个，行名=通道名）。'
    + '每 span 帧攒满一批才算一次，批内帧沿用上一批。'
    + 'dim 选帧内轴 → 批内最热的 k 个通道；dim 选时间轴 → 批内最热的 k 帧的包络。跨度可固定也可 as-is 整窗',
    TOPK_TAGS + ' 批 batch 分批 节拍',
    [{ key: '/batch', shape: '{ acc: Float64Array(span*n), filled, s, ready, span }', note: '攒批缓冲：一批攒满才算一次，span 变了就重攒' },
     { key: '/scr', shape: 'Float64Array(n)', note: '逐通道分数暂存；通道数变了就重开' }]));
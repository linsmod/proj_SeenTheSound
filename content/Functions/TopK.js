'use strict';

/* ============================================================
 * TopK：按**分数**选出最大的 k 个通道，**保留原位置**，其余通道置 0。
 *
 * 输出契约 = 位置保持：输出长度 = 输入长度，选中通道留分数、未选中清零。
 * 交错输入 → 交错输出，每个通道的颜色/位置不乱串；可选把「选中 / 未选中」写到端口。
 *
 * 为什么不是"前 k 个值排到前面"：下游按通道下标取数（runColumn 的 out[pc]=r[pc]），
 * 紧凑的排序数组会丢掉通道身份、长度也不对 → 画出来永远是连续 K 个颜色。
 *
 * 分数从哪来 = axis（两条都是命名轴，所以"选哪条轴"是显式参数，不用猜）：
 *   ch（默认）  当前帧的值                     —— 逐帧 TopK，不碰历史
 *   t           最近 span 帧的聚合（max/mean）  —— 跨帧 TopK，读只读输入历史 fs.FN_IN
 *
 * t 模式的历史是 read() 出来的二维表 [t, ch]（含当前帧）；预热期 count < span 时
 * 按"已有帧"算，不外推、不补零。
 *
 * 写法要点（也是给其它模块的样板）：
 *   · 先声明函数，再挂元数据 —— 反过来会被 `TopK = function(){}` 把元数据冲掉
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

// t 模式的窗口表缓冲：帧数会变（预热期），按 cap*n 预留最大值再复用，避免每帧 new
function topKWindow(fs, need) {
    var rec = ST(fs, (fs.FN_KEY || 'TopK') + '/win', null);
    if (!rec.value || rec.value.length < need) rec.value = new Float64Array(need);
    return rec.value;
}

// t 模式的逐通道分数缓冲：长度变了重开（与 Lowpass 同策略）
function topKScratch(fs, n) {
    var rec = ST(fs, (fs.FN_KEY || 'TopK') + '/scr', null);
    if (!rec.value || rec.value.length !== n) rec.value = new Float64Array(n);
    return rec.value;
}

/* 分数：ch 模式就是当前帧本身（不复制）；t 模式返回每通道的窗口聚合。
 * 没有可用历史（未开窗 / 通道数对不上）→ 返回 null，由调用方退化为当前帧。 */
function topKScore(fs, arr, n, args) {
    if (args.axis !== 't') return arr;

    var fr = fs.FN_IN;
    if (!fr || !fr.count || fr.n !== n) return null;

    var span = Math.round(Number(args.span));
    if (!isFinite(span) || span < 1) span = 25;
    if (span > fr.count) span = fr.count;

    var tab = fr.read(topKWindow(fs, fr.count * fr.n));   // [t, ch]，老→新
    var base = (tab.count - span) * n;                   // 只看最近 span 帧（表尾）
    var s = topKScratch(fs, n);
    var mean = args.agg === 'mean';

    for (var c = 0; c < n; c++) {
        var acc = 0, mx = -Infinity;
        for (var t = 0; t < span; t++) {
            var v = tab[base + t * n + c];
            if (v > mx) mx = v;
            acc += v;
        }
        s[c] = mean ? acc / span : mx;
    }
    return s;
}

function TopK(fs) {
    var arr = fs.INPUT;
    var n = arr.length;
    var args = fs.FS_ARGS || {};

    // k 防御：非法 / 缺省 → paramSchema 的默认值；取整 + 超出范围截断
    var k = Number(args.K);
    if (!isFinite(k)) k = 10;
    k = Math.round(k);
    if (k < 0) k = 0;
    if (k > n) k = n;

    var score = topKScore(fs, arr, n, args) || arr;   // t 模式没历史 → 退化按当前帧

    // 两份副本：out = 选中通道留分数、其余 0；rest = 未选中通道留原值、其余 0
    var out = arr.slice();
    var rest = arr.slice();

    // k=0：不需要排序，选中集恒空 → out 全 0，rest 就是原数组
    if (k === 0) {
        for (var z = 0; z < n; z++) out[z] = 0;
        copyOut(fs, 'dupOut', out);
        copyOut(fs, 'dupRest', rest);
        return out;
    }

    // 按分数降序排「下标」（并列取小下标，逐帧确定不抖动），前 k 个即选中通道
    var idx = new Array(n);
    for (var i = 0; i < n; i++) idx[i] = i;
    idx.sort(function (a, b) { var d = score[b] - score[a]; return d !== 0 ? d : a - b; });

    var j = 0;
    for (; j < k; j++) { out[idx[j]] = score[idx[j]]; rest[idx[j]] = 0; }   // 选中
    for (; j < n; j++) out[idx[j]] = 0;                                     // 未选中

    stampShape(out, dimsOf(arr), shapeOf(arr));            // 位置保持 → 出口与输入同形
    copyOut(fs, 'dupRest', rest);
    copyOut(fs, 'dupOut', out);
    return out;
}

TopK.id = 'TopK';
TopK.kind = 'plain';                       // 自己读 fs、自己返回（不走 scalar/vector 适配器）
TopK.io = { in: 'num[]', out: 'num[]' };   // 帧内轴名随源走（ch / bin），故只约束"是条一维数值轴"
TopK.needsFrames = true;                   // t 模式要读只读输入历史 → 编译期自动开窗（见 Compile）
TopK.description = '按分数选出最大的 k 个通道并保留原位置（其余置 0）：axis=ch 取当前帧，axis=t 取最近 span 帧的聚合';
TopK.category = '选择';
TopK.tags = '选择 最大 前k topk topn top 通道 channel 位置保持 峰值 peak 窗口 时间 t轴 axis';
TopK.paramSchema = [
    {
        name: 'K',
        label: 'K',
        type: 'number',
        default: 10,
        control: {
            type: 'NumberBox',
            fractionDigits: 0,               // 整数：显示与存档都取整
            step: 1,                         // 可为 fn
            min: 1,                          // 可为 fn
            max: (ctx) => ctx.input.length,  // 上限跟输入长度走（UI 重建时求值；存档清洗跳过 fn 边界）
        },
    },
    {
        name: 'axis',
        label: '分数轴',
        type: 'select',
        default: 'ch',
        control: {
            type: 'DropdownList',
            options: [{ v: 'ch', t: '当前帧（通道内）' }, { v: 't', t: '最近 N 帧（跨帧峰值）' }],
        },
    },
    {
        name: 'span',
        label: '时间跨度帧',
        type: 'number',
        default: 25,                        // 50Hz → 0.5s
        control: { type: 'NumberBox', fractionDigits: 0, step: 1, min: 1, max: 250 },
    },
    {
        name: 'agg',
        label: '跨帧聚合',
        type: 'select',
        default: 'max',
        control: {
            type: 'DropdownList',
            options: [{ v: 'max', t: '峰值 max' }, { v: 'mean', t: '均值 mean' }],
        },
    },
];

// 私有工作区声明（元数据视图用）：ST 的 key 相对 fs.FN_KEY。纯声明，运行期不读。
TopK.state = [
    { key: '/win', shape: 'Float64Array(count*n)', note: 't 模式的窗口表缓冲（读 fs.FN_IN 的 [t,ch] 表，按最大长度预留复用）' },
    { key: '/scr', shape: 'Float64Array(n)', note: 't 模式逐通道分数暂存；通道数变了就重开' },
];

// 东南西北 ESWN 四边
// XY绝对位置 eg. X30Y120
// TLRB绝对位置 eg. T120L30
// 相对于底边 eg. T120L30,F1B,
TopK.copyOutSchema = {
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

if (typeof registerFunction === 'function') registerFunction(TopK);
else DSPFunctions.push(TopK);
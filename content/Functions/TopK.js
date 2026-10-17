'use strict';

/* ============================================================
 * TopK：选出最大的 k 个「通道」，**保留其原位置**，其余通道置 0。
 *
 * 输出契约 = 位置保持：输出长度 = 输入长度，选中通道留原值、未选中清零。
 * 交错输入 → 交错输出，每个通道的颜色/位置不乱串；可选把「选中 / 未选中」写到端口。
 *
 * 为什么不是"前 k 个值排到前面"：下游按通道下标取数（runColumn 的 out[pc]=r[pc]），
 * 紧凑的排序数组会丢掉通道身份、长度也不对 → 画出来永远是连续 K 个颜色。
 *
 * 写法要点（也是给其它模块的样板）：
 *   · 先声明函数，再挂元数据 —— 反过来会被 `TopK = function(){}` 把元数据冲掉
 *   · 端口写入走 DSP_PORTS[name].value（描述符与数据分两个槽）
 *   · wired 由编译期决定，运行期不再判断"线有没有接"
 *   · 不就地改 fs.INPUT，避免污染上游
 * ============================================================ */

var copyOut = function (fs, which, data) {
    var p = fs.DSP_PORTS && fs.DSP_PORTS[which];
    var sw = fs.FN_SWITCHES && fs.FN_SWITCHES[which];
    if (p && p.wired && sw && sw.enabled) p.value = data;
};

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

    // 两份副本：out = 选中的通道留原值、其余 0；rest = 未选中的留原值、其余 0
    var out = arr.slice();
    var rest = arr.slice();

    // k=0：不需要排序，选中集恒空 → out 全 0，rest 就是原数组
    if (k === 0) {
        for (var z = 0; z < n; z++) out[z] = 0;
        copyOut(fs, 'dupOut', out);
        copyOut(fs, 'dupRest', rest);
        return out;
    }

    // 按值降序排「下标」（并列取小下标，结果逐帧确定不抖动），前 k 个即选中通道
    var idx = new Array(n);
    for (var i = 0; i < n; i++) idx[i] = i;
    idx.sort(function (a, b) { var d = arr[b] - arr[a]; return d !== 0 ? d : a - b; });

    var j = 0;
    for (; j < k; j++) rest[idx[j]] = 0;       // 选中 → 从 rest 清掉
    for (; j < n; j++) out[idx[j]] = 0;        // 未选中 → 从 out 清掉

    copyOut(fs, 'dupRest', rest);
    copyOut(fs, 'dupOut', out);
    return out;
}

TopK.id = 'TopK';
TopK.kind = 'plain';                       // 自己读 fs、自己返回（不走 scalar/vector 适配器）
TopK.io = { in: 'num[]', out: 'num[]' };
TopK.description = '选出最大的 k 个通道（保留原位置，其余置 0）；可选把选中 / 未选中通道写到端口';
TopK.category = '选择';
TopK.tags = '选择 最大 前k topk topn top 通道 channel 位置保持';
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
        hint: '复制选中通道（原值保留，其余位置为 0；= 返回值）',
    },
};

if (typeof registerFunction === 'function') registerFunction(TopK);
else DSPFunctions.push(TopK);

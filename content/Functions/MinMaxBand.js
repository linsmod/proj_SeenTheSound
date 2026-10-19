'use strict';

/* ============================================================
 * MinMaxBand —— 帧内 min/max 归约：整条向量 → [min, max] 两个数（或极差一个数）
 *
 * 归约的是**帧内**那根轴（12 音级、N 个 bin 都行），时间轴不归约：
 * 每帧出 k 个数（k = out 口径决定），画布把这 k 行沿时间铺开，就是一条 min..max 包络带
 * （配 Renderers/bandwidth.js），或者一张 k 格数值表（配 Renderers/table.js）。
 *
 * out 两个口径（同一对 (mn, mx)，只是取什么）：
 *   delta   出 1 行 mx − mn      —— 动态范围就这一个数，默认口径，配 table 看趋势最利落
 *   minMax  出 2 行 [mn, mx]     —— 带子的上下沿，要"看形状"（bandwidth 的包络带）才切它
 *   delta 下接 bandwidth 只会得一条 1px 细线（渲染器扫全行取 min/max，单行必 min==max），
 *   所以"看形状"仍用 minMax；"看极差随时间怎么走"才切 delta。
 *   delta 也**不自反**：[d] 的极差是 0 而不是 d，链上重复插两级不会跑偏但也不会是它自己。
 *
 * 三个刻意的选择：
 *   1. 不 clamp —— 沿用 groupReduce 的口径"值域约束归链的末端"（页面写回时夹 0~1）。
 *   2. NaN 不参与比较（NaN 的两个比较都为 false，自动跳过）；整帧无有效数时给 [0,0]
 *      表示"无信号"，而不是把 NaN 漏进画布 —— 一个 NaN 会把 canvas 的整条路径断掉。
 *   3. 不用 ST / 不碰 fs：本算子没有跨帧状态。只为省一次 2 元素分配而挂 ST，
 *      会让页面按源码检出 needsFs → 旧整窗批算路径被判"不可比"，
 *      白白失去 _equiv 的逐点对照；16 字节的分配不值这个代价。
 *
 * 为什么没有配套 Template：旧的整窗批算路径（dsp-lab 的 computeChart）要求 vector 算子
 * **就地改写**输入数组，改不了长度，所以本算子在旧路径上根本没有基准可比。
 * 放进 Modules 只会让 _equiv 报"不一致"（那是旧路径的局限，不是算子的错），故不配模板。
 * ============================================================ */

registerFunction({
  id: 'minmaxband',
  kind: 'vector',
  io: { in: { rank: 1 }, out: { rank: 1 } },   // 入任意长度（12 音级 / N bin 都行），出 2（minMax）或 1（delta）

  label: 'MinMax 带',
  description: '把当前帧归约成 [min, max]（看动态范围的两条沿，配"带宽"出整条包络带）或极差一行（配"数值表"看它随时间怎么走）',
  category: '归约',
  tags: 'minmax min max 带 区间 范围 跨度 包络 归约 折叠 reduce band range envelope dynamic 差值 极差 delta',

  // 只有一个枚举参数 → 用 radio（两项一眼可见，不用点开下拉找）
  paramSchema: [
    {
      name: 'out', label: '输出', type: 'radio', default: 'delta',
      control: {
        type: 'RadioList',
        options: [{ v: 'minMax', t: 'min / max' }, { v: 'delta', t: '差值' }],
      },
    },
  ],

  f: (a, p) => {
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < a.length; i++) {
      const v = a[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    if (mn === Infinity) { mn = 0; mx = 0; }   // 空帧 / 全 NaN：给 0，别把 NaN 漏进画布
    const delta = !!(p && p.out === 'delta');
    const o = new Float64Array(delta ? 1 : 2);
    if (delta) o[0] = mx - mn;
    else { o[0] = mn; o[1] = mx; }
    // 盖章：轴名 band + 行名 min/max（delta 下是 delta）—— 渲染器的行头就靠轴上的 labels
    stampAx(o, axis1('band', o.length, delta ? ['delta'] : ['min', 'max']));
    return o;
  },
});
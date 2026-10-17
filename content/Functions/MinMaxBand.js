'use strict';

/* ============================================================
 * MinMaxBand —— 帧内 min/max 归约：整条向量 → [min, max] 两个数
 *
 * 归约的是**帧内**那根轴（12 音级、N 个 bin 都行），时间轴不归约：
 * 每帧出 2 个数，画布把这两行沿时间铺开，就是一条 min..max 包络带
 * （配 Renderers/bandwidth.js），或者一张两格数值表（配 Renderers/table.js）。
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
 * 放进 Templates 只会让 _equiv 报"不一致"（那是旧路径的局限，不是算子的错），故不配模板。
 * ============================================================ */

registerFunction({
  id: 'minmaxband',
  kind: 'vector',
  io: { in: 'num[]', out: 'num[]' },   // 入任意长度（12 音级 / N bin 都行），出恒为 2

  label: 'MinMax 带',
  description: '把当前帧归约成 [min, max] 两个数：看音级带/动态范围。配"带宽"渲染器出整条包络带，配"数值表"看当前这两个数',
  category: '归约',
  tags: 'minmax min max 带 区间 范围 跨度 包络 归约 折叠 reduce band range envelope dynamic',

  paramSchema: [],

  f: (a) => {
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < a.length; i++) {
      const v = a[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    if (mn === Infinity) { mn = 0; mx = 0; }   // 空帧 / 全 NaN：给 0，别把 NaN 漏进画布
    const o = new Float64Array(2);
    o[0] = mn;
    o[1] = mx;
    // 盖章：轴名 band + 长度 2 + 行名 min/max（渲染器的行头就靠 coords）
    stampShape(o, ['band'], [2], ['min', 'max']);
    return o;
  },
});
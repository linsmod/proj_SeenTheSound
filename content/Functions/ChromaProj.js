'use strict';

/* ============================================================
 * ChromaProj —— 音级投影（chroma projection）：bin 级输入 → 12 音级
 *
 * 通用术语：把频谱按"音级等价类"（跨八度）分组聚合，得到 chroma 向量
 * （MIR 标准名 chromagram / pitch class profile）。本算子是 groupReduce
 * （通用分组归并）在音级分组这一特化点上的算子封装：
 *
 *   f = (a, p, fs) => groupReduce(a, fs.PC_BINS, p.mode)
 *
 * mode：
 *   mean  均值 —— 平滑但弱 bin 稀释强 bin（峰不突出）
 *   max   最大 —— 峰值口径，尖峰保真；对孤立 bin 噪声敏感
 *
 * fs.PC_BINS（页面喂的分组表，pc[12] × bin[]）：bin → 最近 MIDI 音号 → 音级，
 * 与三个 vec12 缓冲共享同一分拣口径；键盘范围外（note 21~108 之外）的 bin 不进任何组。
 *
 * f 引用了 fs（读 PC_BINS/ST）→ needsFs 自动检出 → 旧整窗批算路径不可比，
 * 自检对含本算子的图按 needsFs 待遇跳过（变长输入的旧路径基准不存在）。
 * ============================================================ */

registerFunction({
  id: 'chroma-proj',
  kind: 'vector',
  io: { in: { rank: 1 }, out: { rank: 1, axis: 'ch' } },

  label: '音级投影 (chroma)',
  description: '把 bin 级输入按音级映射聚合成 12 通道 chroma 向量：mean 平滑（弱 bin 稀释峰）或 max 保峰。应紧跟 input(src=spec.raw)',
  category: '输入',
  tags: 'chroma chromagram 色谱 投影 projection 音级 聚合 折叠 分组 aggregate mean max pc pitch-class binning',

  paramSchema: [
    { name: 'mode', label: '归并', type: 'select', def: 'mean',
      control: { type: 'DropdownList', options: [{ v: 'mean', t: '均值' }, { v: 'max', t: '最大值' }] } },
  ],

  // 私有工作区声明：输出暂存（每帧复用，避免 50Hz × 每链一次的分配）
  state: [
    { key: '/out', shape: 'Float64Array(12)', note: '投影结果暂存；下游拿到的是副本，复用安全' },
  ],

  f: (a, p, fs) => {
    const rec = ST(fs, fs.FN_KEY + '/out', null);
    let o = rec.value;
    if (!o || o.length !== 12) o = rec.value = new Float64Array(12);
    const r = groupReduce(a, fs.PC_BINS, p.mode);
    for (let pc = 0; pc < 12; pc++) o[pc] = r[pc];
    // 出口形状与 bin 级输入不同（变维），搬运规则不会替我们盖 —— 本级显式声明出口是 12 音级
    stampAx(o, axis1('ch', 12));
    return o;
  },
});

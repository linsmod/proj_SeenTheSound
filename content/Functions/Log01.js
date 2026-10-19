'use strict';

/* ============================================================
 * Log01 —— 在 0~1 上做 log，再线性重映射回 0~1
 *
 * 和 Log.js 的区别就是"会不会掉出 0~1"：
 *   Log    : log(x+1e-3)            → ≈ [-6.9, 0]，必须再归一化
 *   Log01  : (log(e+(1-e)x) - log e) / -log e  → [0, 1]，端点严格 0→0、1→1
 * 内部取 e=1e-3，所以 x=0 时分子为 0、分母为 -log(1e-3)，曲线在 0 附近仍是有限值。
 *
 * 这就是 matrix.md 里"归一化后 log"那一格：输入已经是 0~1（比例/概率/视觉权重）时用它，
 * 拉伸低值但不破坏 0~1 的边界。
 * ============================================================ */

registerFunction({
  id: 'log01',
  kind: 'scalar',
  io: { in: { rank: 1 }, out: { rank: 1 } },

  label: 'log(0~1)',
  description: '在 0~1 上做 log 后线性重映射回 0~1（0→0、1→1），拉伸低值且不越界',
  category: '曲线',
  tags: 'log 0~1 归一化后',

  f: (x) => { const e = 1e-3; return (Math.log(e + (1 - e) * x) - Math.log(e)) / -Math.log(e); },

  paramSchema: [],
});

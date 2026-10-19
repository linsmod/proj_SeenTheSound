'use strict';

/* ============================================================
 * GroupReduce —— 通用分组归并（纯函数库，不注册算子）
 *
 * groupReduce(values, groups, mode)：
 *   values   源轴数值（如 spec.raw 的一列 bin 电平）
 *   groups   分组表：Array(组数) × Array<int>（组内源轴下标，jagged）。
 *            例：PC_BINS（音级分组，pc[12] × bin[]）——分组键决定"这是什么聚合"
 *   mode     归并函数名：'mean' | 'max'（可扩展）
 *   返回     Float64Array(组数)，每组一个归并值。不 clamp —— 值域约束归链的末端。
 *
 * 设计：折叠的唯一实现。算子（ChromaProj）与缓冲写入（spec.level 的音级折叠）
 * 都调它 —— 保证"算子视角"与"缓冲视角"的同口径折叠逐位一致。
 * 分组的泛化路径：换一张 groups 表（等频分桶 / 频带 / 自定义边界）即为别的聚合，
 * 本函数不改。空组 / 越界下标一律给 0（不 throw —— 实时链路里归并失败 = 静默零）。
 * ============================================================ */

function groupReduce(values, groups, mode) {
  const n = groups ? groups.length : 0;
  const out = new Float64Array(n);
  for (let g = 0; g < n; g++) {
    const idx = groups[g];
    if (!idx || !idx.length) { out[g] = 0; continue; }
    if (mode === 'max') {
      let m = 0;
      for (let k = 0; k < idx.length; k++) {
        const v = values[idx[k]] || 0;
        if (v > m) m = v;
      }
      out[g] = m;
    } else {                                          // 'mean'（缺省）
      let s = 0;
      for (let k = 0; k < idx.length; k++) s += (values[idx[k]] || 0);
      out[g] = s / idx.length;
    }
  }
  return out;
}

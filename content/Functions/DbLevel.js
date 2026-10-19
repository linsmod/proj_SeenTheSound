'use strict';

/* ============================================================
 * DbLevel —— 频谱电平 → dBFS → 归一化电平（整帧归一，输出标量）
 *
 * 输入是**显示域**的频谱值（spec.level / spec.raw 的 0..1 = 服务端 u8 字节映射，
 * [-100, -30] dBFS 线性刻度，见 server.py 的 MIN_DB/MAX_DB），不是线性幅度 ——
 * 所以这里做的不是 RMS，而是把刻度换算回 dBFS 再按 floor 重归一化：
 *
 *   db  = dbMin + v × (dbMax − dbMin)      v = 帧 max / mean（口径参数）
 *   out = (db − floor) / (dbMax − floor)   floor..dbMax → 0..1（上屏契约）
 *
 * 输出标量（1 行）：单帧表（singleframe 渲染器）看数值，默认渲染器看走势。
 * 想要真·线性域的 RMS/峰值 dB，走设备表的「实时电平」列 —— 那是服务器旁路流
 * （/api/levels/stream）在线性 PCM 上现算的，跟这条链的显示域口径不是一回事。
 * ============================================================ */

registerFunction({
  id: 'DbLevel',
  kind: 'plain',
  io: { in: { rank: 1 }, out: { scalar: true } },

  label: '分贝电平',
  description: '帧内 max/mean → dBFS（按显示域刻度 dbMin..dbMax 换算）→ 按 floor 归一化到 0..1。输入应为 spec.level / spec.raw 这类 u8 频谱的 0..1 值',
  category: '度量',
  tags: 'db dBFS 分贝 电平 level 响度 rms 峰值 频谱',

  paramSchema: [
    {
      name: 'mode', label: '口径', type: 'select', default: 'max',
      control: {
        type: 'DropdownList',
        options: [{ v: 'max', t: '峰值（最强 bin）' }, { v: 'mean', t: '均值（整体响度）' }],
      },
    },
    {
      name: 'floor', label: '下限 (dBFS)', type: 'number', default: -80,
      control: { type: 'NumberBox', step: 1, min: -120, max: -31 },
    },
    {
      name: 'dbMin', label: '刻度下限 (dBFS)', type: 'number', default: -100,
      control: { type: 'NumberBox', step: 1, min: -140, max: -60 },
    },
    {
      name: 'dbMax', label: '刻度上限 (dBFS)', type: 'number', default: -30,
      control: { type: 'NumberBox', step: 1, min: -40, max: 0 },
    },
  ],

  f: (fs) => {
    const a = fs.INPUT;
    const args = fs.FS_ARGS || {};
    const num = (v, d) => (isFinite(Number(v)) ? Number(v) : d);
    const dbMin = num(args.dbMin, -100);
    const dbMax = num(args.dbMax, -30);
    const floor = Math.min(num(args.floor, -80), dbMax - 1);   // floor ≥ dbMax 时除零，钳住
    if (!a || !a.length) return 0;
    let v = 0;
    if (args.mode === 'mean') {
      let s = 0;
      for (let i = 0; i < a.length; i++) s += (a[i] || 0);
      v = s / a.length;
    } else {
      for (let i = 0; i < a.length; i++) { const x = a[i] || 0; if (x > v) v = x; }
    }
    const db = dbMin + v * (dbMax - dbMin);
    return Math.max(0, Math.min(1, (db - floor) / (dbMax - floor)));
  },
});

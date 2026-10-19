#!/usr/bin/env node
'use strict';
/* chromagram.js —— 由音级表推出 chromagram。
 *
 * 这是"表间依赖"的例子，而依赖是**运行时**才发现的：
 *
 *     const pcs = await ctx.resolve('DataTables/pitchClassTransposed');
 *
 * 没有 needs、没有依赖顺序、也没有把上游当 argv 传进来 —— 引擎负责
 * "找谁生产这个 key"，找不到就现场把那张表构建出来。
 * key 不带扩展名：扩展名只是格式，不是身份。
 *
 * 代价是：如果整轮 `dt.js "DataTables/*.dt"` 里没有 pitchClass.dt，
 * resolve 会直接报"没有表生产 xxx"，而不是像以前那样靠排序碰巧对上。
 */

const kit = require('./dtkit');

// 伪频谱：给每个音级一个确定性的强度（这里只是造数据，不是真做 STFT）
const WEIGHT = [0.9, 0.3, 0.7, 0.35, 0.6, 0.8, 0.4, 0.75, 0.25, 0.65, 0.45, 0.55];

module.exports = async function chromagram(argv, ctx) {
    const outPath = argv[0];
    if (!outPath) throw new Error('用法：chromagram(argv) 需要 <输出文件>');

    // 上游：引擎去找 pitchClassTransposed，必要时先把 pitchClass.dt 构建出来
    const pcs = (await ctx.resolve('DataTables/pitchClassTransposed'))[0];

    const rows = pcs.map((pc, i) => [pc, Number(WEIGHT[i].toFixed(4)), i * 20 + 40]);

    kit.writeTable(outPath, {
        fmt: 'jsonl',
        head: 'no',
        cols: [{ name: 'pitch_class' }, { name: 'intensity' }, { name: 'onset_ms' }],
        rows,
        table: 'chromagram',
        source: 'DataTables/chromagram.dt',
    });
    console.error(`[chromagram] ${rows.length} 个音级 → ${outPath}`);
};

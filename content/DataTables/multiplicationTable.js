#!/usr/bin/env node
'use strict';
/* multiplicationTable 的生成器。
 *
 * 生成器是**普通模块**：导出��个函数，argv 是 --- run --- 里除脚本自身以外的参数。
 * 由 dt.js 在**同一进程内** require 进来调用 —— 所以这里能
 *   const DT = require('./dt.js')  然后 DT.resolve('别的表') 拿上游数据，
 * 缓存也在内存里真共享（子进程就做不到这件事）。
 *
 * 写完即止；对不对由 dt.js 复验产物时兜底（列数 / 类型 / 形状 / 唯一性），
 * 所以生成器不必自己复述一遍约束。
 */

const kit = require('./dtkit');

const N = 9;

module.exports = function multiplicationTable(argv) {
    const out = argv[0];
    if (!out) throw new Error('用法：multiplicationTable(argv) 需要 <输出文件>');

    const cols = Array.from({ length: N }, (_, i) => `x${i + 1}`);
    const rows = [];
    for (let y = 1; y <= N; y++) {
        const row = [];
        for (let x = 1; x <= N; x++) row.push(x * y);
        rows.push(row);
    }

    kit.writeTable(out, {
        fmt: 'jsonl',
        head: 'yes',
        cols: cols.map((name) => ({ name })),
        rows,
        table: 'multiplicationTable',
        source: 'DataTables/multiplicationTable.dt',
    });
    console.error(`[multiplicationTable] 写出 ${rows.length}×${cols.length} → ${out}`);
};

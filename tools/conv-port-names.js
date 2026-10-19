#!/usr/bin/env node
'use strict';

/* ============================================================
 * conv-port-names —— 端口/缓冲改名的一次性转换（线下跑，运行期不认旧名）
 *
 * 改名表（量名，不是算法/形状）：
 *   spec.fft    → spec.level       （存的是电平，FFT 只是算法）
 *   sfm.matrix  → sfm.flatness     （存的是平坦度，matrix 只是摆法）
 *   wave.pcm    → wave.trace       （存的是轨迹，pcm 只是编码）
 *   gate.grid   → 已弃用：不映射，报告出来人工决定（该缓冲模块已移除）
 *
 * 改什么：
 *   · content 下所有 .json 里任何**字符串值**等于旧 id，或以 "/<旧 id>" 结尾（会话命名空间写法）
 *   · view.captures[].derives 的键：fft→level、matrix→flatness、gate 删掉、wave 不变
 *
 * 用法：
 *   node tools/conv-port-names.js           只报告
 *   node tools/conv-port-names.js --write   真写
 * ============================================================ */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = path.join(ROOT, 'content');
const WRITE = process.argv.includes('--write');

const RENAME = {
    'spec.fft': 'spec.level',
    'sfm.matrix': 'sfm.flatness',
    'wave.pcm': 'wave.trace',
};
const DERIVE_KEYS = { fft: 'level', matrix: 'flatness', wave: 'wave', gate: null };   // null = 删掉
const GONE = new Set(['gate.grid']);            // 已弃用：不映射，只报告

function walk(dir, out) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) { walk(p, out); continue; }
        if (ent.name.endsWith('.json')) out.push(p);
    }
    return out;
}

// 一个字符串值：旧 id → 新 id（裸写法与会话写法都认）
function mapStr(v) {
    if (typeof v !== 'string' || !v) return null;
    if (RENAME[v]) return RENAME[v];
    const i = v.lastIndexOf('/');
    if (i > 0) {
        const base = v.slice(i + 1);
        if (RENAME[base]) return v.slice(0, i + 1) + RENAME[base];
    }
    return null;
}

function mapDerives(d) {
    let changed = false;
    const out = {};
    for (const [k, v] of Object.entries(d)) {
        const nk = Object.prototype.hasOwnProperty.call(DERIVE_KEYS, k) ? DERIVE_KEYS[k] : k;
        if (nk === null) { changed = true; continue; }        // gate：去掉
        if (nk !== k) changed = true;
        out[nk] = v;
    }
    return changed ? out : null;
}

function walkJson(node, hits) {
    if (Array.isArray(node)) {
        for (const x of node) walkJson(x, hits);
        return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
        if (typeof v === 'string') {
            const nv = mapStr(v);
            if (nv != null) { node[k] = nv; hits.push(`${v} → ${nv}`); }
            else if (GONE.has(v) || [...GONE].some((g) => v.endsWith('/' + g))) hits.push(`!! ${v}（已弃用，未映射）`);
        } else if (k === 'derives' && v && typeof v === 'object' && !Array.isArray(v)) {
            const nd = mapDerives(v);
            if (nd) { node[k] = nd; hits.push('derives 键名更新'); }
        } else {
            walkJson(v, hits);
        }
    }
}

function main() {
    console.log(`# 模式: ${WRITE ? '写入' : '只报告（加 --write 才写）'}\n`);
    let files = 0, edits = 0;
    for (const file of walk(CONTENT, [])) {
        let j;
        try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { continue; }
        const hits = [];
        walkJson(j, hits);
        if (!hits.length) continue;
        files++; edits += hits.length;
        const rel = path.relative(ROOT, file).replace(/\\/g, '/');
        console.log(`  ${WRITE ? '改' : '将改'}  ${rel}`);
        for (const h of hits) console.log(`        ${h}`);
        if (WRITE) fs.writeFileSync(file, JSON.stringify(j, null, 2), 'utf8');
    }
    if (!files) console.log('  没有需要转换的名字。');
    else console.log(`\n# 合计 ${files} 个文件、${edits} 处。${WRITE ? '' : '确认无误后加 --write。'}`);
}

main();

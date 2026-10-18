#!/usr/bin/env node
'use strict';

/* ============================================================
 * conv-input-src —— 把「输入源」从基缓冲 id 搬成会话命名空间
 *
 * 运行时现在只认 capSessionN/<基缓冲>（dsp-lab.html 的 bufOf：非会话写法一律 null）。
 * 存量文件里写的还是 p.src: "spec.fft" 这种基缓冲 id —— 这不该在运行时兼容：
 * 两套口径同时活着，就永远分不清"这条链到底吃哪一路采集"。
 * 所以转换放在**线下**：跑一次这个脚本，之后代码里不再有迁移分支。
 *
 * 用法：
 *   node tools/conv-input-src.js                        只报告（默认，不写任何文件）
 *   node tools/conv-input-src.js --write                真的写回
 *   node tools/conv-input-src.js --session=capSession2  指定落到哪条会话
 *                                                        （默认取 $appState 里的第一条）
 *
 * 改哪里：
 *   · content/ 下所有 .json 里 stages[].p.src（id 为 input 的那几级）
 *   · content/$appState.json 的 view.input（顶栏全局默认源）
 * 映射表从 dsp-lab.html 的 CAP_DERIVES 现读，不在这里抄一份（抄了就会漂）。
 * ============================================================ */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = path.join(ROOT, 'content');
const APP_STATE = path.join(CONTENT, '$appState.json');
const WRITE = process.argv.includes('--write');
const wantSession = (process.argv.find((a) => a.startsWith('--session=')) || '').split('=')[1] || '';

// ---- 派生表：从页面源码里读（唯一的真相在那儿） ----
function deriveBuffers() {
    const src = fs.readFileSync(path.join(ROOT, 'dsp-lab.html'), 'utf8');
    const start = src.indexOf('const CAP_DERIVES');
    if (start < 0) throw new Error('dsp-lab.html 里找不到 CAP_DERIVES');
    const block = src.slice(start, src.indexOf('];', start));
    const out = new Set();
    for (const m of block.matchAll(/buffer:\s*'([^']+)'/g)) out.add(m[1]);
    return out;
}

// ---- 会话：$appState.json 的 view.captures ----
function readState() {
    try { return JSON.parse(fs.readFileSync(APP_STATE, 'utf8')); } catch (e) { return null; }
}
function sessionsOf(state) {
    const caps = (state && state.view && Array.isArray(state.view.captures)) ? state.view.captures : [];
    return caps.map((c) => c && c.id).filter(Boolean);
}

// ---- 遍历 content/ 下的 .json（跳过 $ 开头的元文件，单独处理） ----
function walk(dir, out) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) { walk(p, out); continue; }
        if (!ent.name.endsWith('.json')) continue;
        out.push(p);
    }
    return out;
}

function main() {
    const derives = deriveBuffers();
    const state = readState();
    const sessions = sessionsOf(state);
    const session = wantSession || sessions[0] || 'capSession0';
    const mapTo = (base) => `${session}/${base}`;

    console.log(`# 映射目标会话: ${session}${wantSession ? '（--session 指定）' : '（$appState 第一条）'}`);
    console.log(`# 可映射的基缓冲: ${[...derives].join(', ')}`);
    console.log(`# 模式: ${WRITE ? '写入' : '只报告（加 --write 才写）'}\n`);

    const changed = [];
    const unmappable = [];

    for (const file of walk(CONTENT, [])) {
        if (path.basename(file).startsWith('$')) continue;      // $appState 单独处理
        let j;
        try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { continue; }
        if (!Array.isArray(j.stages)) continue;
        let hit = 0;
        for (const s of j.stages) {
            if (!s || s.id !== 'input' || !s.p || typeof s.p.src !== 'string') continue;
            const src = s.p.src;
            if (!src || src.includes('/')) continue;             // 空 / 已是会话写法
            if (!derives.has(src)) { unmappable.push([rel(file), src]); continue; }
            s.p.src = mapTo(src);
            hit++;
        }
        if (hit) {
            changed.push([rel(file), hit]);
            if (WRITE) fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n', 'utf8');
        }
    }

    // 顶栏全局默认源
    let stateChanged = false;
    if (state && state.view && typeof state.view.input === 'string') {
        const src = state.view.input;
        if (!src || src.includes('/')) {
            // 空 / 已是会话写法：不动
        } else if (derives.has(src)) {
            state.view.input = mapTo(src);
            stateChanged = true;
            if (WRITE) fs.writeFileSync(APP_STATE, JSON.stringify(state, null, 2), 'utf8');
        } else {
            unmappable.push(['content/$appState.json', src]);
        }
    }

    for (const [f, n] of changed) console.log(`  ${WRITE ? '改' : '将改'}  ${f}  (${n} 级)`);
    if (stateChanged) console.log(`  ${WRITE ? '改' : '将改'}  content/$appState.json  (view.input)`);
    if (!changed.length && !stateChanged) console.log('  没有需要转换的输入源。');

    if (unmappable.length) {
        console.log('\n# 无法映射（不是这四类派生，留着没动 —— 需要人工决定）:');
        for (const [f, v] of unmappable) console.log(`  ${f}: ${v}`);
    }
    if (!WRITE && (changed.length || stateChanged)) console.log('\n# 这是预演。确认无误后加 --write 写入。');
}

const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

main();

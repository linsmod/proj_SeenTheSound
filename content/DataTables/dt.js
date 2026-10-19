#!/usr/bin/env node
'use strict';
/* ============================================================
 * dt.js —— .dt（Data Table spec）的解析 / 校验 / 执行器
 *
 *   node dt.js show  <file.dt>...      列出表、列、约束
 *   node dt.js check <file.dt>...      只校验规范，不跑生成器
 *   node dt.js run   <file.dt>...      校验 → 生成 → 复验产物 → 写内联表的产物
 *
 * 路径基准：.dt 里的路径相对于**内容根** = .dt 所在目录的上一级
 *          （content/DataTables/x.dt 里的 "DataTables/x.jsonl" → content/DataTables/x.jsonl）
 *          可用 --root 覆盖。
 *
 * 零依赖：只用 node 内置模块。
 * ============================================================ */

const fs = require('fs');
const path = require('path');
const kit = require('./dtkit');

const FORMATS = new Set(['jsonl', 'lines', 'csv']);
const TYPES = new Set(['number', 'string', 'boolean']);
const FLAGS = new Set(['not-null', 'unique']);
const SECTIONS = new Set(['columns', 'keys', 'shape', 'data', 'run', 'request', 'params', 'map']);
const HEADER_KEYS = new Set(['name', 'hint', 'version', 'outfmt', 'outhead', 'out', 'cache', 'ttl', 'skip', 'marker']);
const PROGRAMS = new Set(['nodejs']);
const DATA_EXT = /\.(jsonl|csv|txt)$/;

// ---------------------------------------------------------------- 口径

/* 三件事有默认值，所以大多数表不必写：
 *   outfmt  产物格式，默认 jsonl（只认 jsonl / csv / lines）
 *   outhead 产物要不要表头行，默认 yes（lines 是纯文本、没有表头可言，强制 no）
 *   out     **产物落在哪，所有表都必须写** —— 没有例外。
 *
 * `out` 从 --- run --- 挪到表头是有意的：产物路径是"这张表的输出"，不是"生成器的参数"。
 * 内联表同样要有 out —— 内联的 data 只是配置（可读的种子），交付物永远是 out 指的那个文件。
 */
/* 路径一律用 / 分隔再比较。Windows 上 path.resolve 给的是 \，
 * 不归一化的话 needs 的匹配会莫名其妙对不上。 */
const norm = (p) => String(p).split(path.sep).join('/');

/* 把表解析成一组确定的设置。注意它**不是**取数据的那支 ——
 * 取数据是 resolve()（见 engine）。这里只管"这张表声明了什么"。 */
function spec(t, root) {
    const H = t.header;
    const outfmt = H.outfmt || 'jsonl';
    const outhead = outfmt === 'lines' ? 'no' : (H.outhead || 'yes');
    const out = H.out || '';
    return {
        fmt: outfmt,
        head: outhead,
        out,
        marker: H.marker || 'yes',
        /* 产物的绝对路径也在这儿算，别处不再各拼一次 path.resolve(root, out) */
        abs: root && out ? norm(path.resolve(root, out)) : '',
        /* 去掉扩展名的身份。扩展名只是格式，不是表名的一部分 ——
         * DT.resolve() 收的就是这个 key。 */
        key: root && out ? norm(path.resolve(root, stripExt(out))) : '',
    };
}

/* foo.jsonl → foo ；DataTables/a.b.csv → DataTables/a.b */
const stripExt = (p) => String(p).replace(/\.(jsonl|csv|txt)$/i, '');

// ---------------------------------------------------------------- 解析

function parse(text, file) {
    const errors = [];
    const tables = [];
    let t = null, section = null;

    lines(text).forEach((raw, i) => {
        const line = raw.trimEnd();
        const at = (n) => `${file}:${n}`;

        if (!line.trim() || /^\s*#/.test(line)) return;             // 空行 / 注释

        let m;
        if ((m = /^=====\s*(.+?)\s*=====$/.exec(line))) {            // 新表
            if (t) errors.push({ at: at(i + 1), msg: `表 ${t.name} 缺 --- end ---` });
            t = { file, name: m[1], header: {}, sections: {}, _line: i + 1 };
            tables.push(t); section = null; return;
        }
        if (!t) { errors.push({ at: at(i + 1), msg: '内容出现在任何 ===== 表头之前' }); return; }

        if ((m = /^---\s*(.+?)\s*---$/.exec(line))) {                // 分节开关
            const name = m[1];
            if (name === 'end') { t = null; section = null; return; }
            if (!SECTIONS.has(name)) {
                errors.push({ at: at(i + 1), msg: `未知分节 --- ${name} ---（可用：${[...SECTIONS].join(' / ')}）` });
                section = null; return;
            }
            if (t.sections[name]) errors.push({ at: at(i + 1), msg: `分节 --- ${name} --- 重复` });
            t.sections[name] = []; section = name; return;
        }

        if (section) { t.sections[section].push(line); return; }     // 分节正文原样收

        if ((m = /^([A-Za-z_][\w-]*)\s*=\s*(.*)$/.exec(line))) {    // 表头字段
            const k = m[1], v = m[2].trim();
            if (!HEADER_KEYS.has(k)) { errors.push({ at: at(i + 1), msg: `未知表头字段 ${k}` }); return; }
            if (k in t.header) errors.push({ at: at(i + 1), msg: `表头字段 ${k} 重复` });
            t.header[k] = v; return;
        }
        errors.push({ at: at(i + 1), msg: `既不是表头字段也不是分节：${line.trim()}` });
    });
    if (t) errors.push({ at: `${file}:${t._line}`, msg: `表 ${t.name} 缺 --- end ---` });
    return { tables, errors };
}

const lines = (text) => text.split(/\r?\n/);

// ------------------------------------------------------------ 分节取值

/* 列与参数现在共用 decls() 那一条语法，见下面"配置解析"。
 * 列定义：名字 | 类型 | 标记… | desc="说明"
 * 标记可逗号/空格分隔；说明必须写成 desc="…"（不再有"最后裸引号串"这种特例）。 */


/* ============================================================
 * 配置解析 —— 全 .dt 只有这两种形态，别的地方不再自己写正则。
 *
 *   键值型：key = value        header / shape / keys / map / run / request
 *   声明型：名字 | 类型 | 属性  columns / params
 *
 * 早先是四套各写各的：kvOf、kvAll、requestOf 里两条手写正则、paramsOf。
 * 同一个形状四种写法，最典型的后果是 paramsOf 得单独去剥 "params = " 前缀
 * （因为 columns 不用剥），于是它悄悄解析失败、{参数} 原样进了 URL。
 * ============================================================ */

/** 认引号的分隔：`desc="含,逗号的说明"` 不会被切开。 */
function splitTop(s, sep) {
    const out = [];
    let cur = '', q = false;
    for (const ch of String(s)) {
        if (ch === '"') { q = !q; cur += ch; }
        else if (ch === sep && !q) { out.push(cur); cur = ''; }
        else cur += ch;
    }
    out.push(cur);
    return out.map((x) => x.trim()).filter(Boolean);
}

/** 键值型分节。get 单值 / all 重复值 / toObj 摊平 —— 同一处解析。 */
function section(lines) {
    const pairs = [];
    for (const raw of lines || []) {
        const m = /^([A-Za-z_][\w-]*)\s*=\s*(.*)$/.exec(String(raw).trim());
        if (m) pairs.push([m[1], m[2].trim()]);
    }
    return {
        pairs,
        all: (k) => pairs.filter(([a]) => a === k).map(([, v]) => v),
        get: (k) => { const hit = pairs.find(([a]) => a === k); return hit && hit[1]; },
        has: (k) => pairs.some(([a]) => a === k),
        keys: () => pairs.map(([a]) => a),
        toObj: () => Object.fromEntries(pairs),
    };
}

/** 属性分隔：逗号和空格都算，但引号里的不算。
 *  所以 `not-null,unique`、`not-null, unique`、`not-null unique` 等价，
 *  而 `desc="相对湿度 %"` 不会被从中间切开。 */
function attrTokens(s) {
    const out = [];
    let cur = '', q = false;
    for (const ch of String(s)) {
        if (ch === '"') { q = !q; cur += ch; continue; }
        if (!q && (ch === ',' || /\s/.test(ch))) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

/** 声明型分节。columns 和 params 共用同一条语法。
 *  名字 | 类型 | 属性…
 *  属性 = 裸标记（not-null、unique）或 键=值（desc="…"、default=…），
 * 标记之间可以逗号、空格或换行分隔。 */
function decls(lines) {
    return (lines || []).filter((l) => String(l).trim() && !/^\s*#/.test(l)).map((raw) => {
        const slots = splitTop(raw, '|');
        const flags = [], attrs = {};
        for (const slot of slots.slice(2)) {
            for (const sub of attrTokens(slot)) {
                const m = /^([A-Za-z_][\w-]*)\s*=\s*(.*)$/.exec(sub);
                if (m) attrs[m[1]] = /^".*"$/.test(m[2]) ? m[2].slice(1, -1) : m[2];
                else flags.push(sub);
            }
        }
        return { name: slots[0] || '', type: slots[1] || '', flags, attrs, raw: String(raw) };
    });
}

/* columns 用；flags 只认 not-null/unique，desc 取 attrs.desc。
 * 不再有"多出来一格"的检查 —— 统一语法下 `名字 | 类型 | not-null | unique | desc="…"`
 * 是完全合法的，格数不再有歧义，早先那个检查反而会误伤。 */
function columnsOf(t) {
    return decls(t.sections.columns).map((d) => ({
        name: d.name, type: d.type, flags: d.flags, desc: d.attrs.desc || '',
    }));
}

/** params 用；读 attrs.default。 */
function paramsOf(t) {
    const o = {};
    for (const d of decls(t.sections.params)) o[d.name] = d.attrs.default || '';
    return o;
}

// -------------------------------------------------------------- 校验

function validate(t) {
    const e = [];
    const H = t.header, S = t.sections, R = spec(t);
    const add = (m) => e.push({ at: `${t.file}:${t._line}`, msg: `[${t.name}] ${m}` });

    if (H.name !== t.name) add(`表头 name="${H.name}" 与 ===== ${t.name} ===== 不一致`);
    if (H.outfmt !== undefined && !FORMATS.has(H.outfmt)) add(`outfmt="${H.outfmt}" 只认 ${[...FORMATS].join(' / ')}`);
    if (H.outhead !== undefined && !['yes', 'no'].includes(H.outhead)) add(`outhead="${H.outhead}" 只认 yes/no`);
    if (R.fmt === 'lines' && H.outhead === 'yes') add('outfmt=lines 是纯文本、没有表头可写，别写 outhead=yes');
    if (H.version !== undefined && !/^\d+$/.test(H.version)) add(`version="${H.version}" 应为整数`);
    if (H.cache === 'ttl' && !(Number(H.ttl) > 0)) add('cache=ttl 必须配一个正数 ttl');
    if (H.cache !== undefined && !['ttl', 'off'].includes(H.cache)) add(`cache 只认 ttl / off`);
    // 每张表都要有产物：内联表也不例外（内联 data 是配置，交付物是 out）
    if (!R.out) add('缺 out —— 每张表都要声明产物落在哪');
    else if (!DATA_EXT.test(R.out)) add(`out="${R.out}" 认不出数据后缀（.jsonl / .csv / .txt）`);
    else if (R.fmt === 'csv' && !R.out.endsWith('.csv')) add(`outfmt=csv 但 out="${R.out}" 不是 .csv`);
    else if (R.fmt === 'lines' && R.out.endsWith('.csv')) add(`outfmt=lines 但 out="${R.out}" 是 .csv`);

    // 列
    if (!S.columns || !S.columns.length) add('缺 --- columns ---');
    const cols = columnsOf(t);
    for (const c of cols) {
        if (!c.type) { add(`列定义至少要 "名字 | 类型"：${c.name}`); continue; }
        if (!/^[A-Za-z_]\w*$/.test(c.name)) add(`列名 "${c.name}" 不合法（字母/下划线开头）`);
        if (!TYPES.has(c.type)) add(`列 ${c.name} 的类型 "${c.type}" 只认 ${[...TYPES].join(' / ')}`);
        for (const f of c.flags) if (!FLAGS.has(f)) add(`列 ${c.name} 的标记 "${f}" 只认 ${[...FLAGS].join(' / ')}`);
    }
    const dup = [...new Set(cols.map((c) => c.name).filter((n, i, a) => a.indexOf(n) !== i))];
    if (dup.length) add(`列名重复：${dup.join(', ')}`);
    if (R.fmt === 'lines' && cols.length > 1) add(`outfmt=lines 只能单列，当前 ${cols.length} 列`);

    // 数据来源：有且只有一个，三选一 —— 内联种子 / 远程 / 生成器。
    // 内联是**配置**，不是免于产出。
    const inline = !!(S.data && S.data.some((l) => l.trim() && !/^\s*#/.test(l)));
    const gen = !!(S.run && S.run.length);
    const remote = !!(S.request && S.map);
    const sources = [inline && '--- data ---', gen && '--- run ---', remote && '--- request ---'].filter(Boolean);
    if (sources.length > 1) add(`一张表只能有一个数据来源，现在有 ${sources.join(' + ')}`);
    if (sources.length === 0) add('既没有 --- data ---（内联种子）、--- request ---（远程）也没有 --- run ---（生成器）');
    if (S.request && !S.map) add('有 --- request --- 就必须同时有 --- map ---（怎么把响应映射成行）');
    if (S.map && !S.request) add('有 --- map --- 就必须同时有 --- request ---');

    if (gen) {
        const run = section(S.run);
        if (!PROGRAMS.has(run.get('program'))) add(`run.program="${run.get('program')}" 只认 ${[...PROGRAMS].join(' / ')}`);
        if (!run.all('argv').length) add('--- run --- 没有任何 argv');
    }

    // 形状
    const shape = section(S.shape).toObj();
    if (S.shape && S.shape.length) {
        if (shape.rows !== undefined && shape.rows !== 'auto' && !/^\d+$/.test(shape.rows))
            add(`shape.rows="${shape.rows}" 应为整数或 auto`);
        if (shape.columns !== undefined && Number(shape.columns) !== cols.length)
            add(`shape.columns=${shape.columns} 与实际 ${cols.length} 列不符`);
        for (const k of ['min_rows', 'max_rows']) {
            if (shape[k] !== undefined && !/^\d+$/.test(shape[k])) add(`shape.${k}="${shape[k]}" 应为整数`);
        }
        if (shape.min_rows && shape.max_rows && Number(shape.min_rows) > Number(shape.max_rows))
            add(`min_rows(${shape.min_rows}) > max_rows(${shape.max_rows})`);
    }

    // 主键
    const keys = section(S.keys).toObj();
    if (keys.primary) {
        const c = cols.find((x) => x.name === keys.primary);
        if (!c) add(`keys.primary="${keys.primary}" 不是已声明的列`);
        else if (!c.flags.includes('unique')) add(`keys.primary="${keys.primary}" 必须同时声明 unique`);
    }

    return { cols, shape, errors: e };
}

// ------------------------------------------------------- 数据读 / 写 / 验

function splitCsv(line) {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (q) {
            if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
            else if (c === '"') q = false;
            else cur += c;
        } else if (c === '"') q = true;
        else if (c === ',') { out.push(cur); cur = ''; }
        else cur += c;
    }
    out.push(cur);
    return out;
}

const cell = (v) => (v === null || v === undefined ? '' : String(v));
const csvCell = (v) => {
    const s = cell(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/* CSV 里全是文本，类型**由 columns 定**，读回来时按声明还原。
 * 没有这一步，一份 number/boolean 的表就没法用 csv —— 校验只会报"应为 number"。
 * 认得的写法：number 走 Number() 且要有限；boolean 认 true/false/1/0/yes/no。 */
function coerceCsv(rows, cols) {
    const bad = [];
    const out = rows.map((r) => r.map((v, j) => {
        const c = cols[j];
        if (!c || v === '' || v === undefined) return v;
        if (c.type === 'number') {
            const n = Number(v);
            if (Number.isFinite(n)) return n;
            bad.push(`${c.name}: "${v}" 不是数字`); return v;
        }
        if (c.type === 'boolean') {
            const s = String(v).trim().toLowerCase();
            if (['true', '1', 'yes'].includes(s)) return true;
            if (['false', '0', 'no'].includes(s)) return false;
            bad.push(`${c.name}: "${v}" 不是布尔`); return v;
        }
        return v;
    }));
    if (bad.length) throw new Error(`csv 取值与 columns 类型不符 —— ${bad.slice(0, 3).join('；')}${bad.length > 3 ? ` …共 ${bad.length} 处` : ''}`);
    return out;
}

/** 从 --- data --- 分节解析内联行。
 *  **内联段里永远不含表头行** —— 表头由 columns 生成，写档时补上。
 *  （早先这里按 head=yes 先 shift 一行，结果把唯一一行数据当表头吃掉了。）
 *  所以内联表和生成表落出来的文件是同一种形状，复验路径也就一致。 */
function parseInline(t, cols, fmt) {
    const raw = (t.sections.data || [])
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));
    if (!raw.length) return [];
    if (fmt === 'lines') return raw.map((l) => [l]);
    if (fmt === 'csv') return coerceCsv(raw.map(splitCsv), cols);
    return raw.map((l, i) => {
        try { return JSON.parse(l); }
        catch (err) { throw new Error(`[${t.name}] data 第 ${i + 1} 行不是合法 JSON —— ${err.message}`); }
    });
}

/** 把一份产物文件读成 { head, rows }，并顺手核对表头与 columns 是否一致。 */
function readData(file, t, cols, fmt, head) {
    /* 先摘产物头。这行不是数据 —— 摘掉才谈得上"读回产物并复验"，
     * 否则 round-trip 会被自己写的注释行绊一跤。 */
    let sawMarker = false;
    let lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    while (lines.length && kit.isMarker(lines[0])) { lines.shift(); sawMarker = true; }
    const raw = lines.filter((l) => l.trim() !== '');
    const wantHead = head === 'yes';
    if (fmt === 'lines') return { head: [], rows: raw.map((l) => [l]), marker: sawMarker };

    let hdr = [], rows;
    if (fmt === 'csv') {
        rows = raw.map(splitCsv);
        if (wantHead) hdr = rows.shift() || [];
        rows = coerceCsv(rows, cols);
    } else {
        rows = raw.map((l, i) => {
            try { return JSON.parse(l); }
            catch (err) { throw new Error(`第 ${i + 1} 行不是合法 JSON —— ${err.message}`); }
        });
        if (wantHead) hdr = rows.shift() || [];
    }
    if (wantHead && hdr.length) {
        const bad = hdr.findIndex((n, i) => cols[i] && n !== cols[i].name);
        if (bad >= 0)
            throw new Error(`表头第 ${bad + 1} 列 "${hdr[bad]}" ≠ columns 的 "${cols[bad] && cols[bad].name}"`);
    }
    return { head: hdr, rows, marker: sawMarker };
}

/* 内联表的落盘。**格式不在这里定** —— 交给 dtkit，跟生成器写产物用的是同一份实现，
 * 否则"产物头长什么样"会在两个地方各长出一个样子。 */
function writeData(file, t, cols, rows, R, source) {
    return kit.writeTable(file, {
        fmt: R.fmt,
        head: R.head,
        cols,
        rows,
        table: t.name,
        source,
        noMarker: R.marker === 'off',
    });
}

/* 产物头是"这份文件是机器产的、来自哪张表"的唯一凭据，所以它也得被复验：
 * 生成器自己写文件，绕过 dtkit 很容易漏掉这一行。
 * 内联表在 check 模式下验的是内存里的种子、根本没有产物文件，所以跳过。
 * check 和 run 都要查 —— 产物就躺在磁盘上，check 没理由假装看不见。 */
function checkMarker(t, R, got, inline) {
    if (inline || R.marker !== 'yes') return null;
    return got.marker ? null
        : `[${t.name}] 产物 ${R.out} 缺 "# Auto generated by dt.js" 产物头（生成器请用 dtkit.writeTable 写，或把 marker 设为 off）`;
}

/** 对数据本身验型：行数 / 列数 / 类型 / not-null / unique。 */
function checkRows(t, cols, rows, shape, where) {
    const e = [];
    const add = (m) => e.push(`[${t.name}] ${where} ${m}`);
    if (!Array.isArray(rows) || !Array.isArray(rows[0]) && rows.length && typeof rows[0] !== 'string')
        e.push(`[${t.name}] ${where} 不是二维数组`);

    if (shape.rows !== undefined && shape.rows !== 'auto' && rows.length !== Number(shape.rows))
        add(`行数 ${rows.length} ≠ shape.rows=${shape.rows}`);
    if (shape.min_rows !== undefined && rows.length < Number(shape.min_rows))
        add(`行数 ${rows.length} < min_rows=${shape.min_rows}`);
    if (shape.max_rows !== undefined && rows.length > Number(shape.max_rows))
        add(`行数 ${rows.length} > max_rows=${shape.max_rows}`);

    rows.forEach((r, i) => {
        if (!Array.isArray(r)) { add(`第 ${i + 1} 行不是数组`); return; }
        if (r.length !== cols.length) add(`第 ${i + 1} 行 ${r.length} 个值，columns 声明 ${cols.length} 个`);
        cols.forEach((c, j) => {
            const v = r[j];
            const empty = v === undefined || v === null || v === '';
            if (empty) { if (c.flags.includes('not-null')) add(`第 ${i + 1} 行 ${c.name} 为空但声明 not-null`); return; }
            if (c.type === 'number' && typeof v !== 'number') add(`第 ${i + 1} 行 ${c.name}=${JSON.stringify(v)} 应为 number`);
            if (c.type === 'string' && typeof v !== 'string') add(`第 ${i + 1} 行 ${c.name}=${JSON.stringify(v)} 应为 string`);
            if (c.type === 'boolean' && typeof v !== 'boolean') add(`第 ${i + 1} 行 ${c.name} 应为 boolean`);
        });
    });

    for (const c of cols) {
        if (!c.flags.includes('unique')) continue;
        const j = cols.indexOf(c), seen = new Map();
        rows.forEach((r, i) => {
            const v = r[j];
            if (v === undefined || v === null || v === '') return;
            const k = String(v);
            if (seen.has(k)) add(`列 ${c.name} 声明 unique，但第 ${i + 1} 行与第 ${seen.get(k) + 1} 行重复（"${k}"）`);
            else seen.set(k, i);
        });
    }
    return e;
}

// ------------------------------------------------------------ 跑生成器

function stamp(now, k) {
    const p = (n) => String(n).padStart(2, '0');
    switch (k) {
        case 'yy': return p(now.getFullYear() % 100);
        case 'MM': return p(now.getMonth() + 1);
        case 'dd': return p(now.getDate());
        case 'yyyyMMdd': return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
        case 'yyMMdd': return `${p(now.getFullYear() % 100)}${p(now.getMonth() + 1)}${p(now.getDate())}`;
        default: return `{${k}}`;
    }
}

/** --- params --- 的声明：`name | 类型 | default=值` */
/** --- params --- 分节 → { 名字: 默认值 }。
 *  两种写法都收：`region | string | default=cn` 和 `params = region | string | default=cn`。
 *  之前只认前一种，而 .dt 里写的是后一种 —— 于是 params 表恒为空，
 *  `{region}` 原样进了 URL。fixture 模式下永远看不出来，一走真 HTTP 就露馅。 */
function paramsOf(t) {
    const o = {};
    for (const raw of t.sections.params || []) {
        const line = String(raw).replace(/^\s*params\s*=\s*/, '');
        const m = /^\s*([A-Za-z_]\w*)\s*\|\s*(\w+)\s*\|?\s*(.*)$/.exec(line);
        if (!m) continue;
        const d = /default\s*=\s*(.*)$/.exec(m[3]);
        o[m[1]] = d ? d[1].trim() : '';
    }
    return o;
}

/** {region} → --- params --- 的默认值；{yyMMdd} 之类 → 日期。都不认就原样留着。 */
function fill(t, s, now) {
    const P = paramsOf(t);
    return String(s).replace(/\{(\w+)\}/g, (m, k) =>
        (k in P ? P[k] : stamp(now, k) === m ? m : stamp(now, k)));
}

/** --- request --- 分节 → 一份 JSON（$request 占位符展开成它）。 */
function requestOf(t, now) {
    const S = t.sections;
    if (!S.request) return null;
    const r = section(S.request);

    /* query / headers 都从 section() 拿，不再自己写正则扫全文 ——
     * 之前这两条是唯一绕过 kvOf 的地方，也是 $request 载荷被切碎的源头。 */
    const q = new URLSearchParams();
    for (const line of r.all('query')) {
        for (const pair of splitTop(line, '&')) {
            const i = pair.indexOf('=');
            const k = i < 0 ? pair : pair.slice(0, i);
            const v = i < 0 ? '' : pair.slice(i + 1);
            q.append(k.trim(), fill(t, v, now));
        }
    }

    const headers = {};
    for (const line of r.all('headers')) {
        /* 只在每段都像 "键: 值" 时才按逗号切，否则 Accept: text/html,application/json
         * 会被撕成两个头。 */
        const parts = line.split(/[;,]/);
        const groups = parts.every((p) => !p.trim() || /^\s*[A-Za-z0-9-]+\s*:/.test(p)) ? parts : [line];
        for (const g of groups) {
            const i = g.indexOf(':');
            if (i < 0) continue;
            const k = g.slice(0, i).trim();
            if (k) headers[k] = g.slice(i + 1).trim();
        }
    }
    return {
        method: r.get('method') || 'GET',
        /* url 里也允许 {参数}，不然只有 query 能带参数，很别扭 */
        url: fill(t, r.get('url') || '', now) || undefined,
        query: Object.fromEntries(q.entries()),
        headers,
        auth: r.get('auth'),
        fixture: r.get('fixture'),                       // 有 fixture 就离线重放（见 fetchOnce）
        params: paramsOf(t),
        connection_timeout: Number(r.get('connection_timeout') || 1000),
        timeout: Number(r.get('timeout') || 5000),
    };
}

function expandArgv(t, root, now) {
    const reqJson = JSON.stringify(requestOf(t, now) || {});
    const P = paramsOf(t);
    /* **先切分，后替换**。
     * 顺序反了就是灾难：$request 展开出来是一段 JSON，里面只要有一个空格，
     * 按空白切分就会把它撕成碎片，生成器那边 JSON.parse 直接炸。
     * （旧代码正是反的，一走真 HTTP、请求里带空格就现形。） */
    return section(t.sections.run).all('argv')
        .flatMap((a) => String(a).split(/\s+/).filter(Boolean))     // 一个 argv 行可以带 "-o 路径"
        .map((a) => a.replace(/\$request/g, reqJson)
            .replace(/\{(\w+)\}/g, (m, k) => (k in P ? P[k] : stamp(now, k))));
}

/* ---------------------------------------------------------------- 远程表
 *
 * --- request --- / --- map --- 是**固定逻辑**：任何一张远程表都是同一套流程
 * —— 发请求、照 map 表达式映射成行、按表头的格式落盘。它不属于某一张表，
 * 那个 remote.js 因此只是把引擎的活儿抄了一遍，而每张远程表都还得在
 * --- run --- 里原样写一遍 argv 样板。现在并进引擎，表里只留声明。
 * -------------------------------------------------------------------- */

/* map 表达式求值：`$.x` → `($).x`、`->` → `=>`，以 job / $ 为词法环境。
 * 这些表达式来自本地 .dt，与 .dt 本身同一信任级别，不是外部输入。 */
const evaluate = (expr, job, $) => {
    const src = String(expr).replace(/\$\./g, '($).').replace(/->/g, '=>');
    return new Function('job', '$', `return (${src});`)(job, $);
};

/* 详细日志：把发出去的和收回来的都摊开写清楚。
 * Authorization / Cookie 这类一律打码 —— 日志是要落盘给人看的，
 * 令牌不该跟着进文件。真要看原值，去看 .dt 本身。 */
const SECRET = /^(authorization|proxy-authorization|cookie|x-api-key)$/i;
const mask = (k, v) => (SECRET.test(k) && v ? `${String(v).slice(0, 7)}…${String(v).slice(-4)}（已打码）` : v);
const headerLines = (h) => {
    const ks = Object.keys(h || {});
    return ks.length ? ks.map((k) => `    ${k}: ${mask(k, h[k])}`).join('\n') : '    （无）';
};
const bar = (t) => `───── ${t} ${'─'.repeat(Math.max(2, 58 - t.length))}`;
/* 响应体可能很大；全写会淹掉日志，超过就截断并说明截了多少。 */
const showBody = (s, limit = 4000) => (s.length <= limit ? s
    : `${s.slice(0, limit)}\n…（共 ${s.length} 字节，截断显示前 ${limit}）`);

/** 日志既打 stderr 也写文件；多行的**每一行**都要前缀，否则落盘后对不齐。 */
function makeLogger(file) {
    const buf = [];
    const log = (m) => {
        for (const line of String(m).split('\n')) {
            const s = `[remote] ${line}`;
            console.error(s);
            buf.push(s);
        }
    };
    log.flush = () => {
        if (!file || !buf.length) return;
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.appendFileSync(file, buf.map((l) => `${new Date().toISOString()} ${l}`).join('\n') + '\n');
        } catch { /* 日志写不下去，不该让整张表失败 */ }
    };
    return log;
}

async function fetchOnce(req, log) {
    if (req.fixture) {
        const p = path.resolve(ENGINE.root, req.fixture);
        log(`走 fixture（离线）：${req.fixture}`);
        const txt = fs.readFileSync(p, 'utf8');
        log(bar('响应体 · 离线重放'));
        log(showBody(txt));
        return JSON.parse(txt);
    }
    if (!req.url) throw new Error('--- request --- 既没有 url 也没有 fixture');

    const url = new URL(req.url);
    for (const [k, v] of Object.entries(req.query || {})) url.searchParams.set(k, v);

    /* auth = bearer:TOKEN / basic:user:pass / 任意原始值。
     * 之前 auth 被解析出来了却没人用 —— 请求根本没带 Authorization。 */
    const headers = Object.assign({}, req.headers);
    if (req.auth) {
        const i = String(req.auth).indexOf(':');
        const scheme = i < 0 ? '' : String(req.auth).slice(0, i);
        const rest = i < 0 ? '' : String(req.auth).slice(i + 1);
        if (/^bearer$/i.test(scheme)) headers.Authorization = `Bearer ${rest}`;
        else if (/^basic$/i.test(scheme)) headers.Authorization = `Basic ${Buffer.from(rest, 'utf8').toString('base64')}`;
        else headers.Authorization = String(req.auth);
    }

    log(bar('请求'));
    log(`  ${req.method || 'GET'} ${url}`);
    log(headerLines(headers));

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), req.timeout || 5000);
    const t0 = Date.now();
    try {
        const res = await fetch(url, { method: req.method || 'GET', headers, signal: ac.signal });
        const text = await res.text();
        log(bar(`响应 ${res.status} ${res.statusText || ''}`.trimEnd()));
        log(`  耗时 ${Date.now() - t0} ms   ${text.length} 字节`);
        log(headerLines(Object.fromEntries(res.headers.entries())));
        log(bar('响应体'));
        log(showBody(text));
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
        return JSON.parse(text);
    } catch (err) {
        if (err.name === 'AbortError') throw new Error(`请求超时（${req.timeout || 5000}ms）：${url}`);
        if (err instanceof SyntaxError) throw new Error(`响应不是合法 JSON：${err.message}`);
        /* Node 把网络错误统一报成一句没用的 "fetch failed"，真因在 cause 里。 */
        const why = (err.cause && (err.cause.code || err.cause.message)) || '';
        if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(why)) throw new Error(`连不上 ${url.origin}（${why}）—— 接口起了吗？`);
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

/** 远程表：发请求 → 按 map 映射成行 → 落盘。 */
async function buildRemote(job) {
    const { t, cols, R, root, target, src } = job;
    const req = requestOf(t, ENGINE.now);
    const map = section(t.sections.map).toObj();
    // 表达式里的 job 是这张表的对象（job.columns / job.name），不是列数组本身
    const jobRef = {
        name: t.name,
        columns: cols.map((c) => [c.name, c.type, c.flags.join(','), c.desc || '']),
        params: paramsOf(t),
    };

    const logPath = section(t.sections.request).get('log');
    const log = makeLogger(logPath ? path.resolve(root, fill(t, logPath, ENGINE.now)) : null);
    try {
        const resp = await fetchOnce(req, log);
        const items = evaluate(map.rows, jobRef, resp);
        if (!Array.isArray(items)) throw new Error(`rows 表达式求出来不是数组：${JSON.stringify(items)}`);
        const headRow = map.tbhead ? evaluate(map.tbhead, jobRef, resp) : jobRef.columns.map((c) => c[0]);
        const rows = items.map((it) => evaluate(map.row, jobRef, it));

        kit.writeTable(target, {
            fmt: R.fmt, head: R.head,
            cols: headRow.map((name) => ({ name })),
            rows, table: t.name, source: src,
            noMarker: R.marker === 'off',
        });
        log(`${items.length} 条 × ${headRow.length} 列 → ${R.out}`);
    } catch (err) {
        log(`失败：${err.message}`);
        throw err;
    } finally {
        log.flush();
    }
}

/* ---------------------------------------------------------------- engine
 *
 * resolve(key) 是生成器调用的唯一入口，职责很窄：**找对人去要数据**。
 *   key 不带扩展名 —— 扩展名只是格式，不是身份。
 * 命中不命中、留多久，全交给 dtcache；构建的活儿（跑生成器、内联落盘、
 * 复验）都在 buildTable() 里。
 * -------------------------------------------------------------------- */

// 引擎状态放在模块作用域：生成器和 dt.js 是同一个 require 到的模块实例，
// 所以这里存的东西生成器那边也看得见 —— 内存缓存靠的就是这个。
/* 引擎状态放在模块作用域：生成器和 dt.js 是同一个 require 到的模块实例，
 * 所以这里存的东西生成器那边也看得见 —— 内存缓存靠的就是这个。
 *   dirs    已经打开过的 .dt 所在目录，resolve 找不到人时去这些地方翻
 *   scanned 扫过的 .dt 文件，别重复读
 *   quiet   扫描时顺带发现的解析错误（不该因为"路过"就报出来） */
let ENGINE = freshEngine(process.cwd(), new Date());

function freshEngine(root, now) {
    return { root, now, registry: new Map(), building: new Set(), dirs: new Set(), scanned: new Set(), quiet: [] };
}

function initEngine(root, now) {
    ENGINE = freshEngine(root, now);
}
const register = (job) => {
    ENGINE.registry.set(job.R.key, job);
    ENGINE.dirs.add(path.dirname(job.R.abs || job.R.key));
    return job;
};

/** 解析一个 .dt 并把里面的表登记进引擎。返回 jobs 供命令行遍历，errors 自己报。 */
function load(file, root) {
    const abs = path.resolve(file);
    const r = root ? path.resolve(root) : path.dirname(path.dirname(abs));
    const src = norm(path.relative(r, abs));
    const { tables, errors } = parse(fs.readFileSync(abs, 'utf8'), file);
    const jobs = tables.map((t) => {
        const { cols, shape, errors: ve } = validate(t);
        const R = spec(t, r);
        const job = {
            t, cols, shape, ve, R, src, root: r, target: R.abs,
            inline: !!(t.sections.data && t.sections.data.some((l) => l.trim() && !/^\s*#/.test(l))),
        };
        register(job);
        return job;
    });
    return { jobs, errors };
}

/** 组装递给 builder 的那个 DT。
 *
 *  builder 不该再关心"写到哪、用什么格式、表头要不要写、产物头怎么写" ——
 *  这些 .dt 里都声明过了，或者引擎本来就知道。builder 只交出行。
 *  顺带把 `out` 重复传给 argv 的问题也消掉了。 */
function makeDT(job) {
    return {
        table: job.t,
        job,
        out: job.R.out,          // 相对内容根的产物路径
        abs: job.R.abs,          // 绝对路径
        key: job.R.key,          // 不带扩展名的身份，可传给别人 resolve
        cols: job.cols,
        params: paramsOf(job.t), // --- params --- 的默认值
        resolve: resolve_,       // (key) => rows，运行时拉上游
        cache,
        section, decls, spec,

        /** 交出行就完事；格式、表头、产物头都用表里的声明。
         *  opts.cols 只在产物表头与 columns 不同时才需要（比如 map 自己算的）。 */
        write(rows, opts) {
            kit.writeTable(job.target, {
                fmt: job.R.fmt,
                head: job.R.head,
                cols: (opts && opts.cols) || job.cols.map((c) => ({ name: c.name })),
                rows,
                table: job.t.name,
                source: job.src,
                noMarker: job.R.marker === 'off',
            });
        },
    };
}

/** key → 表。注册表里没有就去**已经打开过的那些 .dt 所在的目录**里找。
 *
 *  命令行只要给一个 .dt，所以上游很可能压根没被加载 —— 这时候扫描目录、
 *  谁生产这个 key 就加载谁，是"程序自己处理"能成立的前提。 */
function lookup(key) {
    const k = norm(path.resolve(ENGINE.root, key));
    if (ENGINE.registry.has(k)) return ENGINE.registry.get(k);

    const byName = [...ENGINE.registry.values()].filter((j) => path.basename(j.R.key) === k || j.t.name === key);
    if (byName.length > 1) throw new Error(`"${key}" 匹配到多张表：${byName.map((j) => j.t.name).join('、')}`);
    if (byName.length === 1) return byName[0];

    for (const dir of ENGINE.dirs) {
        let names;
        try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.dt')); } catch { continue; }
        for (const n of names) {
            const f = path.join(dir, n);
            if (ENGINE.scanned.has(f)) continue;
            ENGINE.scanned.add(f);
            const { jobs, errors } = load(f, ENGINE.root);
            for (const j of jobs) if (ENGINE.registry.has(j.R.key) === false) register(j);
            if (errors.length) ENGINE.quiet.push(...errors);
            if (ENGINE.registry.has(k)) return ENGINE.registry.get(k);
            const hit = [...ENGINE.registry.values()].filter((j) => path.basename(j.R.key) === k || j.t.name === key);
            if (hit.length === 1) return hit[0];
        }
    }
    return null;
}

/** 构建一张表并复验，返回 rows。内联表也走这里 —— 一样要落盘。 */
async function buildTable(job) {
    const { t, cols, shape, R, src, root, target, inline } = job;
    if (ENGINE.building.has(R.key)) {
        throw new Error(`自己依赖自己：${t.name} 正在构建中就 resolve 了 ${path.basename(R.key)}`);
    }
    ENGINE.building.add(R.key);
    try {
        const remote = !!(t.sections.request && t.sections.map);
        if (remote) {
            /* 远程表：请求和映射都是引擎的固定逻辑，表里不用再写 --- run --- 样板 */
            await buildRemote(job);
        } else if (!inline) {
            const run = section(t.sections.run);
            const argv = expandArgv(t, root, ENGINE.now);
            const script = argv.shift();
            if (!script) throw new Error('--- run --- 没有可执行的脚本');
            const abs = path.resolve(root, script);
            if (!fs.existsSync(abs)) throw new Error(`生成器不存在：${script}`);
            /* 进程内 require，不用 spawn：这样生成器 require 回来的 DT 和这里
             * 是同一个实例，缓存才真在内存里共享。 */
            const mod = require(abs);
            const fn = typeof mod === 'function' ? mod : (mod && mod.default);
            if (typeof fn !== 'function') throw new Error(`${script} 要导出一个函数（module.exports = async (argv, ctx) => {...}）`);
            /* ctx 把引擎递进去：生成器不用去猜 require('./dt.js') 的相对路径
             * —— 它未必跟 dt.js 放在一个目录里。 */
            await fn(argv, {
                table: job.t,
                job,
                resolve: resolve_,
                cache,
                spec, section, decls,
            });
        } else {
            writeData(target, t, cols, parseInline(t, cols, R.fmt), R, src);
        }
        if (!fs.existsSync(target)) throw new Error(`没有产出 ${R.out}`);

        const got = readData(target, t, cols, R.fmt, R.head);
        const errs = checkRows(t, cols, got.rows, shape, `产物 ${R.out}`);
        if (errs.length) throw new Error(errs[0]);
        const me = checkMarker(t, R, got, inline);
        if (me) throw new Error(me);

        return { rows: got.rows, head: got.head, table: t.name, key: R.key, out: R.out, abs: R.abs };
    } finally {
        ENGINE.building.delete(R.key);
    }
}

/** 生成器调它拿上游数据。key 不带扩展名。 */
async function resolve_(key) {
    const job = lookup(key);
    if (!job) throw new Error(`没有表生产 "${key}" —— 它不在本次加载的 .dt 里`);
    /* 缓存里存的是 buildTable 的整个结果（不是光 rows）—— 命令行和生成器
     * 共用同一个 key，存两种形状的话谁先跑谁把别人的读法弄坏。 */
    const r = await resolveJob(job);
    return r.rows;
}

/** 命令行"跑全部"用这个：跟生成器走同一条路，不另开一套。 */
function resolveJob(job) {
    const pol = cache.policy(job.t.header);
    return cache.fetch(job.R.key, pol, () => buildTable(job));
}

const cache = require('./dtcache');

// ---------------------------------------------------------------- CLI

function usage() {
    console.log('用法：node dt.js <file.dt>...   [--root 目录] [--now ISO] [--check] [--show]');
    console.log();
    console.log('  只需要给 .dt。校验、构建、还是复用缓存，程序自己判断。');
    console.log('  --check  只校验，不构建、不落盘（CI 用）');
    console.log('  --show   只打印表结构，不构建');
    console.log();
    console.log('例：');
    console.log('  node dt.js DataTables/chromagram.dt');
    console.log('  node dt.js "DataTables/*.dt"');
}

async function main() {
    const argv = process.argv.slice(2);
    /* 只有一个必填参数：**一个 .dt 文件**。没有 show/check/run 子命令 ——
     * 格式既然是定死的，程序自己就能判断该校验、该构建还是该用缓存。
     * 子命令曾经让人以为"忘了写 run"是个错误，其实它压根不是必需的。 */
    const o = { files: [], root: null, now: new Date(), check: false, show: false };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--root') o.root = argv[++i];
        else if (argv[i] === '--now') o.now = new Date(argv[++i]);
        else if (argv[i] === '--check') o.check = true;
        else if (argv[i] === '--show') o.show = true;
        else if (argv[i] === '-h' || argv[i] === '--help') { usage(); return; }
        else if (/^[-]/.test(argv[i])) { console.error(`不认识的选项 ${argv[i]}`); usage(); process.exit(2); }
        else o.files.push(argv[i]);
    }
    if (!o.files.length) { usage(); process.exit(2); }
    o.mode = o.show ? 'show' : o.check ? 'check' : 'run';
    let fail = 0;
    const bad = (m) => { console.error('✗ ' + m); fail++; };


    /* 自己展开通配符。PowerShell / cmd 对原生命令的 `*` 处理各不相同，
     * 指望 shell 展开的话，同一条命令换个壳就不一样了。 */
    const expand = (p) => {
        if (!/[*?]/.test(p)) return [p];
        const dir = path.resolve(path.dirname(p) || '.');
        const re = new RegExp('^' + path.basename(p).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
        let names;
        try { names = fs.readdirSync(dir); } catch { return [p]; }
        return names.filter((n) => re.test(n)).sort()
            .map((n) => path.join(path.dirname(p) || '.', n));
    };
    const files = [...new Set(o.files.flatMap(expand))];

    /* 收齐所有文件里的表，一次性注册进引擎。
     * 注册表就是"谁生产什么"的答案 —— resolve() 靠它找人，不用预先声明依赖。
     * 引擎**只能初始化一次**：initEngine 会清空注册表，放循环里就只剩最后一张表了。 */
    const jobs = [];
    let engineRoot = null;
    for (const f of files) {
        const abs = path.resolve(f);
        if (!fs.existsSync(abs)) { bad(`找不到 ${f}`); continue; }
        const root = o.root ? path.resolve(o.root) : path.dirname(path.dirname(abs));
        if (engineRoot === null) { engineRoot = root; initEngine(root, o.now); }
        const got = load(abs, root);
        got.errors.forEach((er) => bad(`${er.at}  ${er.msg}`));
        jobs.push(...got.jobs);
    }

    for (const job of jobs) {
        const { t, cols, shape, ve, R, root, target, inline } = job;
        {
            if (t.header.skip === 'yes') { console.log(`· ${t.name}（skip=yes，跳过）`); continue; }
            ve.forEach((er) => bad(`${er.at}  ${er.msg}`));

            if (o.mode === 'show') {
                console.log(`\n${t.name}   ${t.hint || ''}`);
                console.log(`  来源 ${inline ? '内联种子 data' : '生成器 run'}   产物 ${R.out}`);
                console.log(`  格式 ${R.fmt}   表头 ${R.head === 'yes' ? '有' : '无'}   缓存 ${(cache.policy(t.header).mode)}${t.header.ttl ? ' ' + t.header.ttl + 's' : ''}`);
                for (const c of cols) console.log(`  · ${c.name.padEnd(16)} ${c.type.padEnd(8)} ${c.flags.join(',') || '—'}${c.desc ? '   ' + c.desc : ''}`);
                if (shape.rows !== undefined) console.log(`  形状 rows=${shape.rows} columns=${shape.columns || cols.length}`);
                continue;
            }
            if (ve.length) continue;

            /* check 是**只读**的：内联种子在内存里验、生成表读磁盘上的产物，
             * 都不触发构建 —— CI 里跑一次 check 不该凭空产出文件。
             * 构建交给 run，而且走的是 resolve() 那条路。 */
            if (o.mode === 'check') {
                let n;
                try {
                    if (inline) {
                        const rows = parseInline(t, cols, R.fmt);
                        const re = checkRows(t, cols, rows, shape, '内联种子');
                        if (re.length) { re.forEach(bad); continue; }
                        n = rows.length;
                    } else {
                        if (!fs.existsSync(target)) { bad(`[${t.name}] 产物 ${R.out} 还不存在（先 run 一次）`); continue; }
                        const got = readData(target, t, cols, R.fmt, R.head);
                        const re = checkRows(t, cols, got.rows, shape, `产物 ${R.out}`);
                        if (re.length) { re.forEach(bad); continue; }
                        const me = checkMarker(t, R, got, inline);
                        if (me) { bad(me); continue; }
                        n = got.rows.length;
                    }
                    console.log(`✓ ${t.name.padEnd(22)} ${String(n).padStart(4)} 行 × ${String(cols.length).padStart(2)} 列  → ${R.out}`);
                } catch (err) { bad(`[${t.name}] ${err.message}`); continue; }
                continue;
            }

            try {
                const res = await resolveJob(job);
                console.log(`✓ ${t.name.padEnd(22)} ${String(res.rows.length).padStart(4)} 行 × ${String(cols.length).padStart(2)} 列  → ${R.out}`);
            } catch (err) {
                /* 错误消息里常常已经带了出错的表名（上游 resolve 失败时尤其如此），
                 * 再包一层就成了 [weatherCities] [weatherCities]。 */
                bad(/^\[/.test(err.message) ? err.message : `[${t.name}] ${err.message}`);
            }
        }
    }
    if (fail) { console.error(`\n${fail} 处不合规`); process.exit(1); }
    console.log('\n全部通过');
}

/* 先赋值再跑 main。生成器 require 回来拿到的是这个对象 —— 要是 main() 先跑，
 * 它同步 require 到的是还没填充的空 exports。 */
module.exports = {
    parse, validate, spec,
    resolve: resolve_,        // 生成器调的：给 key（不带扩展名），拿 rows
    columnsOf, paramsOf, section, decls, checkRows, parseInline, readData, writeData,
    splitCsv, requestOf, stamp,
    cache, initEngine, load, register, lookup,
};

if (require.main === module) main();

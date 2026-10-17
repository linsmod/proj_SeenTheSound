'use strict';

/* ============================================================
 * 底层能力自测：端口 / 寄存器 / 可重入子链 / 跳转 / 错误隔离 / 形状校验
 * 运行： node content/Functions/_smoke.js
 * ============================================================ */

const fs_ = require('fs');
const vm = require('vm');
const path = require('path');

const HERE = __dirname;
// 运行时 + 编译器先上，再自动载入目录下所有模块（文件名不以 _ 开头）
for (const f of ['Processor.js', 'Compile.js']) {
  vm.runInThisContext(fs_.readFileSync(path.join(HERE, f), 'utf8'), { filename: f });
}
for (const f of fs_.readdirSync(HERE).filter((x) => x.endsWith('.js') && !x.startsWith('_')).sort()) {
  if (f === 'Processor.js' || f === 'Compile.js') continue;
  vm.runInThisContext(fs_.readFileSync(path.join(HERE, f), 'utf8'), { filename: f });
}

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra === undefined ? '' : '  → ' + JSON.stringify(extra)}`); }
}
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function mkFS() { return createFrameState({ now: (() => { let t = 0; return () => ++t; })() }); }
function runChain(insts, input, opts) {
  const st = mkFS();
  st.DSP_ARR = [compileProcessor(insts, 'test', opts)];
  st.INPUT = input;
  return { out: DSPRun(st), st, proc: st.DSP_ARR[0] };
}

/* ---------- 1. TopK：返回值 + 端口 ---------- */
console.log('TopK / 端口');
{
  const r = runChain(
    [{ mod: getFunction('TopK'), inst: { args: { K: 3 }, wired: { dupOut: true, dupRest: true }, switches: { dupOut: true, dupRest: true } } }],
    Float64Array.from([0.1, 0.9, 0.4, 0.7, 0.2]),
  );
  const b = r.proc.instances[0];
  ok('位置保持：仅选中的 3 个通道留原值', eq(Array.from(r.out), [0, 0.9, 0.4, 0.7, 0]), Array.from(r.out));
  ok('端口 dupOut = 返回值（选中通道）', eq(Array.from(b.ports.dupOut.value), [0, 0.9, 0.4, 0.7, 0]));
  ok('端口 dupRest = 未选中通道', eq(Array.from(b.ports.dupRest.value), [0.1, 0, 0, 0, 0.2]));
  ok('端口描述符没被数据覆盖', b.ports.dupOut.wired === true && b.ports.dupOut.pin === 'dsppin-S1');

  // 连跑两帧：端口状态不该被重置（functions 是稳定数组，不是每帧重新绑定）
  r.st.INPUT = Float64Array.from([1, 2, 3]);
  DSPRun(r.st);
  ok('第二帧端口仍然有效（K=3 全选）', eq(Array.from(b.ports.dupOut.value), [1, 2, 3]), b.ports.dupOut.value && Array.from(b.ports.dupOut.value));

  // 未接线 → 不写
  const r2 = runChain([{ mod: getFunction('TopK'), inst: { args: { K: 1 } } }], Float64Array.from([5, 6]));
  ok('未接线的端口不写入', r2.proc.instances[0].ports.dupOut.value === undefined);

  // K 缺省 = 10：长度不变（位置保持），只有 10 个通道非零
  const r3 = runChain([{ mod: getFunction('TopK'), inst: {} }], Float64Array.from(Array.from({ length: 20 }, (_, i) => i)));
  ok('K 缺省 = 10（长度不变、10 个通道非零）', r3.out.length === 20 && Array.from(r3.out).filter((v) => v !== 0).length === 10, r3.out.length);
}

/* ---------- 2. 寄存器：跨级接线 ---------- */
console.log('寄存器 / 接线');
{
  registerFunction({
    id: 'W', kind: 'plain', io: { in: 'num[]', out: 'num[]' },
    f: (fs) => { fs.write('mid', fs.INPUT.reduce((a, b) => a + b, 0)); return fs.INPUT; },
  });
  registerFunction({
    id: 'R', kind: 'plain', io: { in: 'num[]', out: 'scalar' },
    f: (fs) => fs.read('mid') * 2,
  });
  const r = runChain([{ mod: getFunction('W') }, { mod: getFunction('R') }], Float64Array.from([1, 2, 3]));
  ok('write → read 跨级取到 6*2', r.out === 12, r.out);
}

/* ---------- 3. 可重入：子链嵌套，且不破坏外层索引 ---------- */
console.log('可重入 fs.run');
{
  const sub = [{ functions: () => [(fs) => fs.INPUT * 2] }];
  registerFunction({
    id: 'MapEach', kind: 'plain', io: { in: 'num[]', out: 'num[]' },
    f: (fs) => Array.from(fs.INPUT, (x) => fs.run(fs.FS_ARGS.sub, x)),
  });
  registerFunction({
    id: 'Plus1', kind: 'plain', io: { in: 'num[]', out: 'num[]' },
    f: (fs) => Array.from(fs.INPUT, (x) => x + 1),
  });
  registerFunction({
    id: 'Times10', kind: 'plain', io: { in: 'num[]', out: 'num[]' },
    f: (fs) => Array.from(fs.INPUT, (x) => x * 10),
  });
  const r = runChain(
    [{ mod: getFunction('MapEach'), inst: { args: { sub } } }, { mod: getFunction('Plus1') }, { mod: getFunction('Times10') }],
    Float64Array.from([1, 2, 3]),
  );
  // (x*2 + 1) * 10 —— 若子链把外层 FN_IDX 弄乱，第三级就不会执行
  ok('嵌套后外层链继续跑', eq(Array.from(r.out), [30, 50, 70]), Array.from(r.out));
  ok('嵌套不污染外层 fs.INPUT', r.st.INPUT instanceof Float64Array);
}

/* ---------- 4. 跳转：JNZ 优先级已修正 ---------- */
console.log('跳转');
{
  const log = [];
  const st = mkFS();
  st.INPUT = 0;
  st.DSP_ARR = [{
    functions: () => [
      (fs) => { log.push('a'); fs.FN_JNZ = () => false; fs.FN_JMP = 2; return 1; },
      (fs) => { log.push('b'); return 2; },
      (fs) => { log.push('c'); return 3; },
    ],
  }];
  DSPRun(st);
  ok('条件为假时 JMP 不再被无条件采纳', eq(log, ['a', 'b', 'c']), log);

  const log2 = [];
  const st2 = mkFS();
  st2.INPUT = 0;
  st2.DSP_ARR = [{
    functions: () => [
      (fs) => { log2.push('a'); fs.JUMP_IF(() => true, 2); return 1; },
      (fs) => { log2.push('b'); return 2; },
      (fs) => { log2.push('c'); return 3; },
    ],
  }];
  DSPRun(st2);
  ok('条件为真时跳过中间级', eq(log2, ['a', 'c']), log2);

  let threw = false;
  const st3 = mkFS();
  st3.INPUT = 0;
  st3.DSP_ARR = [{ functions: () => [(fs) => { fs.JUMP(99); return 1; }] }];
  try { DSPRun(st3); } catch (e) { threw = /越界/.test(e.message); }
  ok('越界跳转直接报错（不再静默吞掉）', threw);
}

/* ---------- 5. 错误隔离 / 形状校验 ---------- */
console.log('错误隔离');
{
  registerFunction({
    id: 'Boom', kind: 'plain', io: { in: 'any', out: 'any' },
    f: () => { throw new Error('炸了'); },
  });
  registerFunction({
    id: 'BadShape', kind: 'plain', io: { in: 'any', out: 'vec12' },
    f: () => [1, 2, 3],
  });
  registerFunction({ id: 'Identity', kind: 'plain', io: { in: 'any', out: 'any' }, f: (fs) => fs.INPUT });

  const r = runChain([{ mod: getFunction('Boom') }, { mod: getFunction('Identity') }], Float64Array.from([7, 8]));
  ok('抛错的级被旁路，链继续', eq(Array.from(r.out), [7, 8]), Array.from(r.out));
  ok('错误被记录到 fs.ERROR', !!r.st.ERROR && /炸了/.test(r.st.ERROR.msg), r.st.ERROR && r.st.ERROR.msg);

  const r2 = runChain([{ mod: getFunction('BadShape') }], Float64Array.from([7, 8]));
  ok('输出形状不符 → 旁路', eq(Array.from(r2.out), [7, 8]), Array.from(r2.out));
  ok('形状错误被记录', !!r2.st.ERROR && /形状/.test(r2.st.ERROR.msg), r2.st.ERROR && r2.st.ERROR.msg);
}

/* ---------- 6. 停用 / 抽头 ---------- */
console.log('停用 / 抽头');
{
  const r = runChain([{ mod: getFunction('inv'), inst: { on: false } }], Float64Array.from([0.2, 0.8]));
  ok('停用的级 = 旁路', eq(Array.from(r.out), [0.2, 0.8]));

  const st = mkFS();
  st.DSP_ARR = [compileChart({ stages: [{ id: 'inv', on: true, p: {} }] }, 'tap', { tapCap: 8 })];
  for (let i = 0; i < 3; i++) { st.INPUT = Float64Array.from([i / 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]); DSPRun(st); }
  const b = st.DSP_ARR[0].instances[0];
  const h = tapHistory(b);
  ok('抽头记下了 3 帧 × 12 元素', h && h.count === 3 && h.n === 12, h && { count: h.count, n: h.n });
  ok('抽头首元素正确（反相后）', Math.abs(h[0] - 1) < 1e-9 && Math.abs(h[1 * 12 + 0] - 0.75) < 1e-9, h && Array.from(h.slice(0, 24)));
}

/* ---------- 6b. 输入历史：每级只读的「最近 N 帧输入」（fs.FN_IN） ---------- */
console.log('输入历史 / fs.FN_IN');
{
  let seen = null;
  registerFunction({
    id: 'InHist', kind: 'plain', io: { in: 'num[]', out: 'any' }, needsFrames: true,
    f: (fs) => { seen = fs.FN_IN; return fs.INPUT; },
  });
  const st = mkFS();
  st.DSP_ARR = [compileChart({ stages: [{ id: 'InHist', on: true, p: {} }] }, 'inh', { winCap: 3 })];
  for (let i = 0; i < 3; i++) { st.INPUT = stampShape(Float64Array.from([i, i + 10, i + 20]), ['ch'], [3]); DSPRun(st); }
  ok('needsFrames → 自动开窗（cap = winCap）', seen && seen.cap === 3 && seen.count === 3, seen && { cap: seen.cap, count: seen.count });
  ok('at(0) = 最新帧（含当前帧）', seen && eq(Array.from(seen.at(0)), [2, 12, 22]), seen && Array.from(seen.at(0) || []));
  ok('at(2) = 最老帧', seen && eq(Array.from(seen.at(2)), [0, 10, 20]));
  ok('at() 带帧命名轴', seen && seen.at(0).dims && seen.at(0).dims[0] === 'ch' && seen.at(0).shape[0] === 3, seen && seen.at(0).dims);
  const rd = seen.read();
  ok('read() 老→新（3×3）', seen && eq(Array.from(seen.read()), [0, 10, 20, 1, 11, 21, 2, 12, 22]));
  ok('read() 拼成二维 [t, ch]', rd && rd.dims && eq(rd.dims, ['t', 'ch']) && eq(rd.shape, [3, 3]), rd && { dims: rd.dims, shape: rd.shape });
  ok('read() 产物直接可做 io 校验', shapeOk(rd, '[t=3, ch=3]'));
  ok('越界 age 给 null', seen && seen.at(3) === null && seen.at(-1) === null);

  // 环形覆盖：count 封顶 cap，最老被淘汰
  st.INPUT = Float64Array.from([3, 13, 23]); DSPRun(st);
  ok('环形覆盖：封顶 cap、淘汰最老', seen && seen.count === 3 && eq(Array.from(seen.at(2)), [1, 11, 21]), seen && Array.from(seen.at(2) || []));

  // 未声明 needsFrames 且无全局 inTapCap → cap=0，零开销
  let seen2 = null;
  registerFunction({ id: 'NoHist', kind: 'plain', io: { in: 'num[]', out: 'any' }, f: (fs) => { seen2 = fs.FN_IN; return fs.INPUT; } });
  runChain([{ mod: getFunction('NoHist') }], Float64Array.from([1, 2]));
  ok('未声明 needsFrames → cap=0（零开销）', seen2 && seen2.cap === 0 && seen2.count === 0, seen2 && seen2.cap);

  // 显式全局 opts.inTapCap → 普通算子也拿到历史
  let seen3 = null;
  registerFunction({ id: 'HistAll', kind: 'plain', io: { in: 'num[]', out: 'any' }, f: (fs) => { seen3 = fs.FN_IN; return fs.INPUT; } });
  const st3 = mkFS();
  st3.DSP_ARR = [compileChart({ stages: [{ id: 'HistAll', on: true, p: {} }] }, 'inha', { inTapCap: 2 })];
  for (let i = 0; i < 2; i++) { st3.INPUT = Float64Array.from([i]); DSPRun(st3); }
  ok('全局 inTapCap 覆盖声明', seen3 && seen3.cap === 2 && seen3.count === 2, seen3 && seen3.cap);
}

/* ---------- 7. Rank：并列 / 退化 / 不污染上游 ---------- */
console.log('Rank（vector 样板）');
{
  // 独立参考实现：排序后按并列段取中点（算法与模块的 less/equal 计数不同，用来互相印证）
  function refRank(src) {
    const n = src.length;
    const idx = Array.from({ length: n }, (_, i) => i).sort((x, y) => src[x] - src[y]);
    const out = new Array(n);
    let i = 0;
    while (i < n) {
      let j = i;
      while (j + 1 < n && Math.abs(src[idx[j + 1]] - src[idx[i]]) <= 1e-12) j++;
      const r = ((i + j) / 2) / (n - 1);
      for (let k = i; k <= j; k++) out[idx[k]] = r;
      i = j + 1;
    }
    return out;
  }
  const cases = [
    ['全不等', [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 0.25, 0.75]],
    ['全相等', [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]],
    ['多组并列', [0.9, 0.9, 0.9, 0.1, 0.1, 0.1, 0.5, 0.5, 0.2, 0.8, 0.3, 0.7]],
  ];
  for (const [name, c] of cases) {
    const want = refRank(c);
    const got = Array.from(runChain([{ mod: getFunction('rank') }], Float64Array.from(c)).out);
    ok(`rank ${name} 与参考实现一致`, got.every((v, i) => Math.abs(v - want[i]) < 1e-12), { got, want });
  }

  // 不污染上游：适配器给的是副本
  const src = Float64Array.from(cases[2][1]);
  const before = Array.from(src);
  runChain([{ mod: getFunction('rank') }], src);
  ok('不改上游输入（vector 拿到的 a 是副本）', eq(Array.from(src), before));

  // 临时缓冲跨帧复用：第二帧不能读到第一帧的残值
  const st = mkFS();
  st.DSP_ARR = [compileChart({ stages: [{ id: 'rank', on: true, p: {} }] }, 'rk')];
  st.INPUT = Float64Array.from(cases[2][1]);
  const f1 = Array.from(DSPRun(st));
  st.INPUT = Float64Array.from(cases[0][1]);
  const f2 = Array.from(DSPRun(st));
  const ok1 = f1.every((v, i) => Math.abs(v - refRank(cases[2][1])[i]) < 1e-12);
  const ok2 = f2.every((v, i) => Math.abs(v - refRank(cases[0][1])[i]) < 1e-12);
  ok('跨帧复用的临时缓冲不串味', ok1 && ok2, { f1, f2 });
}

/* ---------- 8. L2 命名轴：值的 shape/dims、io 语法、保形 ---------- */
console.log('L2 命名轴');
{
  const v12 = stampShape(Float64Array.from(Array(12).fill(0)), ['ch'], [12]);

  ok('shapeOk [ch=12] 收 12 长（名字对）', shapeOk(v12, '[ch=12]'));
  ok('shapeOk [ch=12] 拒 5 长', !shapeOk(Float64Array.from(Array(5).fill(0)), '[ch=12]'));
  ok('shapeOk [x=12] 名字不符 → 拒', !shapeOk(v12, '[x=12]'));
  ok('shapeOk [ch=*] 通配尺寸', shapeOk(v12, '[ch=*]'));
  ok('shapeOk [12] 纯位置也收', shapeOk(v12, '[12]'));
  ok('裸数组（无 dims）：名字宽松、只比长度', shapeOk(Float64Array.from(Array(12).fill(0)), '[ch=12]'));

  const m = stampShape(new Float64Array(24), ['ch', 't'], [12, 2]);
  ok('shapeOk [ch=12, t=2] 收', shapeOk(m, '[ch=12, t=2]'));
  ok('shapeOk 尺寸不符 → 拒', !shapeOk(m, '[ch=12, t=250]'));
  ok('shapeOk [ch=12, *] 收', shapeOk(m, '[ch=12, *]'));
  ok('shapeOk 维数不符 → 拒', !shapeOk(m, '[ch=12]'));
  const bad = new Float64Array(10); bad.shape = [12, 2];
  ok('shape 与 length 不符 → 拒', !shapeOk(bad, '[ch=12, t=2]'));

  const c = copyOf(v12);
  ok('copyOf 带 shape/dims', c.shape && c.shape[0] === 12 && c.dims && c.dims[0] === 'ch');
  ok('reshape 元素数不符 → null', reshape(Float64Array.from(Array(12).fill(0)), ['ch', 't'], [5, 5]) === null);
  const r2 = reshape(Float64Array.from(Array(12).fill(0)), ['ch', 't'], [12, 1]);
  ok('reshape 改元数据', r2 && r2.shape[0] === 12 && r2.shape[1] === 1);

  // scalar 适配器：逐元素映射要保持形状
  registerFunction({ id: 'Dbl2', kind: 'scalar', io: { in: '[ch=12]', out: '[ch=12]' }, f: (x) => x * 2 });
  const st = mkFS();
  st.DSP_ARR = [compileChart({ stages: [{ id: 'Dbl2', on: true, p: {} }] }, 'l2')];
  st.INPUT = stampShape(Float64Array.from(Array(12).fill(1)), ['ch'], [12]);
  const o = DSPRun(st);
  ok('scalar 出参保形', o.shape && o.shape[0] === 12 && o[0] === 2);

  // 输出形状不符 → 旁路 + 记错
  registerFunction({ id: 'Bad2D', kind: 'plain', io: { in: 'any', out: '[ch=12]' }, f: () => Float64Array.from(Array(5).fill(1)) });
  const rb = runChain([{ mod: getFunction('Bad2D') }], stampShape(Float64Array.from(Array(12).fill(7)), ['ch'], [12]));
  ok('out [ch=12] 不符 → 旁路并记错', rb.st.ERROR && rb.out.length === 12 && rb.out[0] === 7, rb.st.ERROR && rb.st.ERROR.msg);
}

/* ---------- 9. 值契约 Value：make/specOf/project/toValue + 搬运规则 ---------- */
console.log('值契约 Value');
{
  const v = make(Float64Array.from([1, 2, 3]), { shape: [3], dims: ['ch'] });
  ok('make 装 shape/dims/ndim', v.shape[0] === 3 && v.dims[0] === 'ch' && v.ndim === 1);
  ok('make shape 与长度不符 → 抛', (() => { try { make(new Float64Array(4), { shape: [3] }); return false; } catch (e) { return /不符/.test(e.message); } })());
  ok('project 回数组并盖上 spec', (() => { const a = project(v); return a === v.data && a.shape[0] === 3 && a.dims[0] === 'ch'; })());

  // specOf 三口径统一：值 / 数组 / Buffer
  ok('specOf(值)', specOf(v).dims[0] === 'ch');
  ok('specOf(裸数组 → 按一维、无 dims)', eq(specOf(Float64Array.from([1, 2])).shape, [2]) && specOf(Float64Array.from([1, 2])).dims === null);
  ok('specOf(Buffer 带 dims)', eq(specOf({ channels: 12, n: 250, dims: ['ch', 't'] }).shape, [12, 250]) && eq(specOf({ channels: 12, n: 250, dims: ['ch', 't'] }).dims, ['ch', 't']));
  ok('specOf(Buffer 无 dims → 按 layout 推 shape)', eq(specOf({ channels: 3, n: 4 }).shape, [3, 4]));

  // 搬运规则（三条，一个入口）
  const hint = make(Float64Array.from([1, 2, 3]), { shape: [3], dims: ['ch'] });
  ok('同长度无 shape → 自动继承', eq(toValue(Float64Array.from([4, 5, 6]), hint).dims, ['ch']));
  const diff = toValue(Float64Array.from([4, 5, 6, 7, 8]), hint);
  ok('长度不同 → 不乱盖', diff.dims === null && eq(diff.shape, [5]));
  const kept = toValue(stampShape(Float64Array.from([4, 5]), ['t', 'ch'], [1, 2]), hint);
  ok('自带 shape → 尊重算子', eq(kept.dims, ['t', 'ch']) && eq(kept.shape, [1, 2]));
  ok('stampShape 维数不符 → 抛（不静默丢轴名）', (() => { try { stampShape(new Float64Array(2), ['t', 'ch']); return false; } catch (e) { return /维数不符/.test(e.message); } })());
  ok('toValue(数字)', toValue(3.5, hint).data === 3.5);

  // 端到端：plain 算子返回等长新数组 → 命名轴自动跟到出口
  registerFunction({ id: 'Carry', kind: 'plain', io: { in: 'any', out: 'any' }, f: (fs) => Array.from(fs.INPUT) });
  const stc = mkFS();
  stc.DSP_ARR = [compileChart({ stages: [{ id: 'Carry', on: true, p: {} }] }, 'carry')];
  stc.INPUT = stampShape(Float64Array.from([1, 2, 3]), ['ch'], [3]);
  const oc = DSPRun(stc);
  ok('端到端：元信息一路到出口', oc.dims && oc.dims[0] === 'ch' && oc.shape[0] === 3, { dims: oc.dims, shape: oc.shape });

  // 输出抽头与输入历史同口径：[t, …帧轴]
  const sth = mkFS();
  sth.DSP_ARR = [compileChart({ stages: [{ id: 'inv', on: true, p: {} }] }, 'th', { tapCap: 3 })];
  for (let i = 0; i < 2; i++) { sth.INPUT = stampShape(Float64Array.from(Array(12).fill(0)), ['ch'], [12]); sth.INPUT[0] = i; DSPRun(sth); }
  const h2 = tapHistory(sth.DSP_ARR[0].instances[0]);
  ok('输出抽头 dims = [t, ch]', h2 && h2.dims && eq(h2.dims, ['t', 'ch']) && eq(h2.shape, [2, 12]), h2 && { dims: h2.dims, shape: h2.shape });
}

/* ---------- 10. io.in 入口校验 + TopK 跨帧轴（axis='t'） ---------- */
console.log('入口校验 / TopK axis=t');
{
  // 入口形状不符 → 旁路 + 记错
  registerFunction({ id: 'Want12', kind: 'plain', io: { in: '[ch=12]', out: 'num[]' }, f: (fs) => Float64Array.from(Array(7).fill(9)) });
  const rIn = runChain([{ mod: getFunction('Want12') }], stampShape(Float64Array.from(Array(5).fill(1)), ['ch'], [5]));
  ok('io.in 不符 → 旁路并记错', !!rIn.st.ERROR && /输入形状不符/.test(rIn.st.ERROR.msg), rIn.st.ERROR && rIn.st.ERROR.msg);
  ok('入口不符时输出 = 输入（链未断）', eq(Array.from(rIn.out), [1, 1, 1, 1, 1]), Array.from(rIn.out));
  const rInOk = runChain([{ mod: getFunction('Want12') }], stampShape(Float64Array.from(Array(12).fill(1)), ['ch'], [12]));
  ok('io.in 相符 → 正常执行', !rInOk.st.ERROR && rInOk.out.length === 7, rInOk.out.length);
  // 停用级不校验入口
  const rOff = runChain([{ mod: getFunction('Want12'), inst: { on: false } }], Float64Array.from(Array(5).fill(3)));
  ok('停用级不校验入口', !rOff.st.ERROR && eq(Array.from(rOff.out), [3, 3, 3, 3, 3]));

  // TopK axis=t：分数来自最近 span 帧的聚合，用只读输入历史
  const proc = compileChart({ stages: [{ id: 'TopK', on: true, p: { K: 2, axis: 't', span: 3, agg: 'max' } }] }, 'tkT', { winCap: 8 });
  const st = mkFS();
  st.DSP_ARR = [proc];
  // 通道 0 在三帧里是 0.1/0.2/0.9 → max 0.9；通道 3 是 0.5/0.5/0.5 → max 0.5
  const frames = [
    [0.1, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 0, 0],
    [0.2, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 0, 0],
    [0.9, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 0, 0],
  ];
  let o = null;
  for (const f of frames) { st.INPUT = stampShape(Float64Array.from(f), ['ch'], [12]); o = DSPRun(st); }
  // 最近 3 帧 max：ch0=0.9, ch3=0.5 → 选中这两条，其余 0；值是分数本身
  ok('axis=t 取窗口 max 选出 ch0/ch3', o[0] === 0.9 && o[3] === 0.5, Array.from(o).slice(0, 5));
  ok('axis=t 未选中通道清零', Array.from(o).filter((v, i) => i !== 0 && i !== 3).every((v) => v === 0), Array.from(o));
  ok('axis=t 出口仍带命名轴', o.dims && o.dims[0] === 'ch', o.dims);

  // agg=mean：ch0 均值 = (0.1+0.2+0.9)/3 ≈ 0.4，与 ch3 的 0.5 相比仍取 ch3
  const proc2 = compileChart({ stages: [{ id: 'TopK', on: true, p: { K: 1, axis: 't', span: 3, agg: 'mean' } }] }, 'tkM', { winCap: 8 });
  const st2 = mkFS();
  st2.DSP_ARR = [proc2];
  for (const f of frames) { st2.INPUT = stampShape(Float64Array.from(f), ['ch'], [12]); o = DSPRun(st2); }
  ok('agg=mean 选出均值最高的 ch3', o[3] > 0 && o[0] === 0, Array.from(o).slice(0, 5));

  // 未开窗时 axis=t 退化为当前帧（不凭空造数、不报错）
  const rNo = runChain([{ mod: getFunction('TopK'), inst: { args: { K: 1, axis: 't' } } }], Float64Array.from([0.4, 0.9]));
  ok('未开窗时 axis=t 退化按当前帧', rNo.out[1] === 0.9 && rNo.out[0] === 0, Array.from(rNo.out));
}

console.log(`\n通过 ${pass}，失败 ${fail}。`);
process.exit(fail === 0 ? 0 : 1);

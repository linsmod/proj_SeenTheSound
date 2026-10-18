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

  // TopK(ring/batch 那一族现在是独立 id)：TopKWin = 滚动窗，K + 窗口参数
  const proc = compileChart({ stages: [{ id: 'TopKWin', on: true, p: { K: 2, span: 3, agg: 'max' } }] }, 'tkT', { winCap: 8 });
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
  ok('TopKWin 取窗口 max 选出 ch0/ch3', o[0] === 0.9 && o[3] === 0.5, Array.from(o).slice(0, 5));
  ok('TopKWin 未选中通道清零', Array.from(o).filter((v, i) => i !== 0 && i !== 3).every((v) => v === 0), Array.from(o));
  ok('TopKWin 出口仍带命名轴', o.dims && o.dims[0] === 'ch', o.dims);

  // agg=mean：ch0 均值 = (0.1+0.2+0.9)/3 ≈ 0.4，与 ch3 的 0.5 相比仍取 ch3
  const proc2 = compileChart({ stages: [{ id: 'TopKWin', on: true, p: { K: 1, span: 3, agg: 'mean' } }] }, 'tkM', { winCap: 8 });
  const st2 = mkFS();
  st2.DSP_ARR = [proc2];
  for (const f of frames) { st2.INPUT = stampShape(Float64Array.from(f), ['ch'], [12]); o = DSPRun(st2); }
  ok('agg=mean 选出均值最高的 ch3', o[3] > 0 && o[0] === 0, Array.from(o).slice(0, 5));

  // 未开窗时窗口族退化为当前帧（不凭空造数、不报错）
  const rNo = runChain([{ mod: getFunction('TopKWin'), inst: { args: { K: 1 } } }], Float64Array.from([0.4, 0.9]));
  ok('未开窗时 TopKWin 退化按当前帧', rNo.out[1] === 0.9 && rNo.out[0] === 0, Array.from(rNo.out));

  // 三个 id 都在注册表里，且参数集互不串味
  ok('三个 TopK id 都已注册', ['TopK', 'TopKWin', 'TopKBatch'].every((id) => !!getFunction(id)));
  // emit 从"没接线的废参数"变成真参数了（紧凑输出），所以这里改成断言它在、且位置固定
  ok('单帧版 = K + emit', getFunction('TopK').paramSchema.map((p) => p.name).join(',') === 'K,emit',
    getFunction('TopK').paramSchema.map((p) => p.name));
  ok('窗口版带窗口参数、无 axis 废参数',
    getFunction('TopKWin').paramSchema.map((p) => p.name).join(',') === 'K,emit,dim,spanMode,span,agg'
    && !getFunction('TopKWin').paramSchema.some((p) => p.name === 'axis'),
    getFunction('TopKWin').paramSchema.map((p) => p.name));
  ok('needsFrames 只标在窗口族上', !getFunction('TopK').needsFrames && !!getFunction('TopKWin').needsFrames && !!getFunction('TopKBatch').needsFrames);

  // emit=compact：只留选中的 k 个，长度变 k，行名带上被选中的通道名（K=1 → 一行）
  const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const VEC = [0.1, 0.2, 0.3, 0.9, 0.5, 0.4, 0.7, 0.6, 0.8, 0.11, 0.22, 0.33, 0.44, 0.55, 0.66, 0.77];
  const runTopKEmit = (p, coords) => runChain([{ mod: getFunction('TopK'), inst: { args: p } }],
    stampShape(Float64Array.from(VEC), ['ch'], [VEC.length], coords === undefined ? NOTES : coords));
  const cm1 = runTopKEmit({ K: 1, emit: 'compact' });
  ok('compact K=1 → 只出一行', cm1.out.length === 1, Array.from(cm1.out));
  ok('compact 的行名 = 选中通道名（0.9 在 D#）', eq(cm1.out.coords, ['D#']), cm1.out.coords);
  const cm3 = runTopKEmit({ K: 3, emit: 'compact' });
  ok('compact K=3 → 出三行、按分数降序', cm3.out.length === 3 && eq(Array.from(cm3.out), [0.9, 0.8, 0.77]),
    Array.from(cm3.out));
  ok('compact 的值 = 被选中通道的原值', eq(Array.from(cm3.out), [VEC[3], VEC[8], VEC[15]]), Array.from(cm3.out));
  ok('compact 出口带命名轴（行数=K）', eq(cm3.out.dims, ['ch']) && eq(cm3.out.shape, [3]),
    { dims: cm3.out.dims, shape: cm3.out.shape });
  ok('compact 无 coords 时行名退回下标', eq(runTopKEmit({ K: 1, emit: 'compact' }, null).out.coords, ['3']),
    runTopKEmit({ K: 1, emit: 'compact' }, null).out.coords);
  ok('缺省仍是位置保持（老存档没有 emit 字段）', runTopKEmit({ K: 1 }).out.length === VEC.length,
    runTopKEmit({ K: 1 }).out.length);
}

/* ---------- 11. TopK 窗口族：spanMode=as-is 与 TopKBatch（不相交分批） ---------- */
console.log('TopK as-is / 攒批');
{
  // 互不并列的序列，且刻意让「批内峰值偏前」—— 这样滚动窗与分批在 f3/f4 上必然分歧
  const seq = [
    [0.90, 0], [0.50, 1], [0.40, 2], [0.30, 3], [0.85, 4],
    [0.35, 5], [0.25, 6], [0.80, 7], [0.15, 8],
  ];
  const frameOf = ([val, ch]) => { const a = new Array(12).fill(0); a[ch] = val; return stampShape(Float64Array.from(a), ['ch'], [12]); };
  const chOf = (a) => { for (let i = 0; i < 12; i++) if (a[i] > 0) return i; return -1; };
  const runTopK = (id, p, win, n) => {
    const st = mkFS();
    st.DSP_ARR = [compileChart({ stages: [{ id: id, on: true, p }] }, 'tk' + n, { winCap: win })];
    return seq.map((s) => { st.INPUT = frameOf(s); return DSPRun(st); });
  };

  // TopKWin：滚动窗（每帧重算"最近 3 帧"）
  const roll = runTopK('TopKWin', { K: 1, span: 3, agg: 'max' }, 16, 'roll');
  ok('TopKWin 滚动窗逐帧重算', eq(roll.map(chOf), [0, 0, 0, 1, 4, 4, 4, 7, 7]), roll.map(chOf));

  // TopKBatch：不相交分批 —— 第 k 批 = 第 k·span…k·span+span 帧；攒满才算，期内冻结
  const batch = runTopK('TopKBatch', { K: 1, span: 3, agg: 'max' }, 16, 'batch');
  ok('TopKBatch 不相交分批（与滚动窗语义不同）', eq(batch.map(chOf), [0, 1, 0, 0, 0, 4, 4, 4, 7]), batch.map(chOf));
  ok('TopKBatch 批内冻结沿用上一批分数', batch[3][0] === 0.90 && batch[4][0] === 0.90, [batch[3][0], batch[4][0]]);
  ok('TopKBatch 首批未满退化当前帧', chOf(batch[0]) === 0 && chOf(batch[1]) === 1, batch.slice(0, 2).map(chOf));
  ok('TopKBatch 每帧都有输出（不留空列）', batch.every((a) => a && a.length === 12 && a.some((v) => v > 0)), batch.map(chOf));

  // as-is：整窗有多少帧算多少帧 —— 全窗最大值（ch0=0.90）应当一路压过后来者
  const asIs = runTopK('TopKWin', { K: 1, spanMode: 'as-is', agg: 'max' }, 16, 'asIs');
  ok('as-is 整窗 = 全部已到帧（全局最大胜出）', asIs.every((a) => chOf(a) === 0 && a[0] === 0.90), asIs.map(chOf));

  // 预热期不越界：span=5 但只到 2 帧 → 收缩到已有帧，聚合不读越界数据
  const pre = runTopK('TopKWin', { K: 1, span: 5, agg: 'max' }, 16, 'pre');
  ok('预热期 span 收缩到已有帧、不越界', chOf(pre[1]) === 0 && pre[1][0] === 0.90, { ch: chOf(pre[1]), v: pre[1][0] });

  // as-is + 攒批 = 整窗一批：批大小 = 满窗 cap（16），9 帧内攒不满 → 一直退化为当前帧
  const combo = runTopK('TopKBatch', { K: 1, spanMode: 'as-is', agg: 'max' }, 16, 'combo');
  ok('as-is + 攒批 = 整窗一批（未攒满则退化为当前帧）', eq(combo.map(chOf), [0, 1, 2, 3, 4, 5, 6, 7, 8]), combo.map(chOf));
}

/* ---------- 12. dim：沿哪根轴选，选项从值的真实 dims 枚举 ---------- */
console.log('TopK 沿轴 dim');
{
  // 选项函数必须跟着值走：给什么 dims 就枚举什么，没有的轴不出现
  // ctx 两种轴：dims = 每帧那根；winDims = 跨帧窗口表的轴（多一根 t）。dim 要的是后者。
  const optsW = (winDims) => topKDimOptions({ winDims: winDims }).map((o) => o.v);
  ok('dim 选项按 winDims [t,ch] 枚举出两根轴', eq(optsW(['t', 'ch']), ['t', 'ch']), optsW(['t', 'ch']));
  ok('dim 选项按 winDims [t,bin] 自适应', eq(optsW(['t', 'bin']), ['t', 'bin']), optsW(['t', 'bin']));
  ok('dim 选项只有一根轴时只列一根', eq(optsW(['ch']), ['ch']), optsW(['ch']));
  ok('dim 缺 winDims 时按约定补出时间轴',
    eq(topKDimOptions({ dims: ['ch'] }).map((o) => o.v), ['t', 'ch']), topKDimOptions({ dims: ['ch'] }).map((o) => o.v));
  ok('dim 两者都缺时退回报表默认', eq(topKDimOptions({}).map((o) => o.v), ['ch']), topKDimOptions({}).map((o) => o.v));
  // 下拉项只放轴名：语义解释归算子 description，不塞进通用控件的每一项
  ok('dim 选项文案就是轴名本身（不做过度解释）',
    eq(topKDimOptions({ winDims: ['t', 'ch'] }).map((o) => o.t), ['t', 'ch']), topKDimOptions({ winDims: ['t', 'ch'] }));

  // 序列：9 帧，每帧一个峰（互不并列）
  const seq = [
    [0.90, 0], [0.50, 1], [0.40, 2], [0.30, 3], [0.85, 4],
    [0.35, 5], [0.25, 6], [0.80, 7], [0.15, 8],
  ];
  const frameOf = ([val, ch]) => { const a = new Array(12).fill(0); a[ch] = val; return stampShape(Float64Array.from(a), ['ch'], [12]); };
  const runTopK = (id, p, win, n) => {
    const st = mkFS();
    st.DSP_ARR = [compileChart({ stages: [{ id: id, on: true, p }] }, 'td' + n, { winCap: win })];
    return seq.map((s) => { st.INPUT = frameOf(s); return DSPRun(st); });
  };

  // dim=ch：沿帧内轴 → 稀疏选中集。但注意：被选中通道的**分数本身可能是 0**，
  // 所以"非零个数"不能用来数选中数 —— 逐点与手工参考实现比。
  const refCh = (frames, k) => {
    const score = new Array(12).fill(0);
    for (const f of frames) for (let c = 0; c < 12; c++) if (f[c] > score[c]) score[c] = f[c];
    const idx = Array.from({ length: 12 }, (_, i) => i)
      .sort((a, b) => (score[b] - score[a]) || (a - b)).slice(0, k);
    const out = new Array(12).fill(0);
    for (const i of idx) out[i] = score[i];
    return out;
  };
  const byCh = runTopK('TopKWin', { K: 2, dim: 'ch', span: 3, agg: 'max' }, 16, 'ch');
  let chOk = true, chBad = null;
  for (let i = 0; i < byCh.length; i++) {
    const win = seq.slice(Math.max(0, i - 2), i + 1).map(([v, c]) => { const a = new Array(12).fill(0); a[c] = v; return a; });
    const want = refCh(win, 2);
    if (!eq(Array.from(byCh[i]), want)) { chOk = false; chBad = { i, got: Array.from(byCh[i]), want }; break; }
  }
  ok('dim=ch 输出稀疏选中集（与参考实现逐点一致）', chOk, chBad);

  // dim=t：沿时间轴 → 选出窗口内最热的 k 帧，输出这些帧沿帧内轴的聚合（包络）
  const byT = runTopK('TopKWin', { K: 1, dim: 't', span: 3, agg: 'max' }, 16, 't');
  // f2 时窗口=[f0,f1,f2] 最热的是 f0(ch0=0.90) → 包络 = ch0=0.90 其余 0
  ok('dim=t 选出最热帧并给出包络', byT[2][0] === 0.90 && byT[2][1] === 0, Array.from(byT[2]).slice(0, 4));
  ok('dim=t 包络不是稀疏集（可多于 k 个非零）',
    byT[4].filter((v) => v > 0).length > 1 || byT[4][0] === byT[4][1], byT[4] && Array.from(byT[4]).slice(0, 5));
  ok('dim=t 输出仍是 12 维、带命名轴', byT[2].length === 12 && byT[2].dims && byT[2].dims[0] === 'ch', byT[2].dims);

  // dim=t + agg=mean：最热帧按均值选，包络也按均值给
  const byTmean = runTopK('TopKWin', { K: 1, dim: 't', span: 3, agg: 'mean' }, 16, 'tm');
  ok('dim=t + mean 组合可用', byTmean[2].length === 12, byTmean[2] && byTmean[2].length);

  // 存档里的 dim 不在当前 dims 里（例如换成了 bin 源）→ 兜底回落帧内轴，不崩
  const stale = runTopK('TopKWin', { K: 1, dim: 'bin', span: 3, agg: 'max' }, 16, 'stale');
  ok('dim 不在当前 dims → 兜底按帧内轴（不崩）',
    stale.every((a) => a.length === 12), stale.map((a) => a && a.length));

  // 未开窗时沿 t 选也退化按当前帧
  const rNo = runChain([{ mod: getFunction('TopKWin'), inst: { args: { K: 1, dim: 't' } } }], Float64Array.from([0.4, 0.9]));
  ok('未开窗时 dim=t 退化按当前帧', rNo.out.length === 2 && rNo.out[1] === 0.9, Array.from(rNo.out));

  // 单帧版没有 dim 参数（一维输入只有一根轴，给下拉是死 UI）
  ok('单帧版无 dim 参数', !getFunction('TopK').paramSchema.some((p) => p.name === 'dim'));
}

/* ---------- N. MinMaxBand：帧内归约成 [min, max] 或极差一行（默认后者） ---------- */
console.log('MinMaxBand / 帧内归约');
{
  const mm = getFunction('minmaxband');
  const runOut = (out, arr) => runChain([{ mod: mm, inst: out ? { args: { out } } : {} }], arr);
  const run = (arr) => runOut('minMax', arr);          // 两行口径
  const runD = (arr) => runOut(null, arr);              // 缺省 = 默认口径（delta）

  const r = run(Float64Array.from([0.3, 0.9, 0.1, 0.5, 0.7, 0.2, 0.4, 0.6, 0.8, 0.05, 0.25, 0.65]));
  ok('整帧归约成 2 个数 [min, max]', eq(Array.from(r.out), [0.05, 0.9]), Array.from(r.out));
  ok('出口带轴名 band + 行名 min/max',
    r.out.dims && r.out.dims[0] === 'band' && eq(r.out.coords, ['min', 'max']),
    { dims: r.out.dims, coords: r.out.coords });
  ok('不改上游输入（vector 拿到的是副本）', r.st.INPUT[0] === 0.3 && r.st.INPUT.length === 12, Array.from(r.st.INPUT).slice(0, 3));

  // NaN 不参与比较；全 NaN 给 [0,0]，不把 NaN 漏进画布
  const withNaN = run(Float64Array.from([NaN, 0.4, NaN, 0.8]));
  ok('NaN 不参与比较', eq(Array.from(withNaN.out), [0.4, 0.8]), Array.from(withNaN.out));
  const allNaN = run(Float64Array.from([NaN, NaN]));
  ok('整帧全 NaN → [0,0]（不让 NaN 进画布）', eq(Array.from(allNaN.out), [0, 0]), Array.from(allNaN.out));
  ok('空帧 → [0,0]', eq(Array.from(run(new Float64Array(0)).out), [0, 0]));

  // 幂等：对 [min, max] 再归约一次还是它自己（重复插一级不会跑偏）
  const again = runChain(
    [{ mod: mm, inst: { args: { out: 'minMax' } } }, { mod: mm, inst: { args: { out: 'minMax' } } }],
    Float64Array.from([0.2, 0.6, 0.9]),
  );
  ok('对自身再归约一次 = 幂等', eq(Array.from(again.out), [0.2, 0.9]), Array.from(again.out));

  // 无跨帧状态 → 不该被页面判成 needsFs（那会让旧整窗路径失去可比性）
  ok('无跨帧状态（源码不引用 fs → 不标 needsFs）', !/\bfs\b/.test(String(mm.f)));

  // 出口长度只由 out 口径决定，与输入长度无关
  ok('输入长度无关，minMax 恒 2 行',
    run(Float64Array.from([0.1, 0.2])).out.length === 2 && r.out.length === 2);

  // ---- out 参数：delta（默认，一行极差） / minMax（两行）----
  const outSchema = mm.paramSchema.find((p) => (p.name || p.key) === 'out');
  ok('out 是枚举参数且默认 delta',
    !!outSchema && (outSchema.default || outSchema.def) === 'delta' && outSchema.type === 'radio',
    outSchema);
  const d = runOut('delta', Float64Array.from([0.3, 0.9, 0.1, 0.5]));
  ok('out=delta 出 1 行极差 mx−mn', d.out.length === 1 && Math.abs(d.out[0] - 0.8) < 1e-12, Array.from(d.out));
  ok('out=delta 仍带轴名 band + 行名 delta',
    d.out.dims && d.out.dims[0] === 'band' && eq(d.out.coords, ['delta']),
    { dims: d.out.dims, coords: d.out.coords });
  ok('out=delta 全 NaN / 空帧 → [0]', eq(Array.from(runOut('delta', Float64Array.from([NaN, NaN])).out), [0]));
  const dDef = runD(Float64Array.from([0.1, 0.4]));
  ok('不给 out（走默认值）= delta 一行',
    dDef.out.length === 1 && Math.abs(dDef.out[0] - 0.3) < 1e-12, Array.from(dDef.out));
  ok('out=minMax 显式给值出两行', eq(Array.from(runOut('minMax', Float64Array.from([0.1, 0.4])).out), [0.1, 0.4]));
  ok('out 非法值兜底成 minMax（两行）',
    runOut('nope', Float64Array.from([0.1, 0.4])).out.length === 2);
}

console.log(`\n通过 ${pass}，失败 ${fail}。`);
process.exit(fail === 0 ? 0 : 1);

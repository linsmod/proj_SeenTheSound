'use strict';

/* ============================================================
 * 底层能力自测：端口 / 寄存器 / 可重入子链 / 跳转 / 错误隔离 / 形状校验
 * 运行： node content/Functions/_smoke.js
 * ============================================================ */

const fs_ = require('fs');
const vm = require('vm');
const path = require('path');

const HERE = __dirname;
const REPO = path.join(HERE, '..', '..');
// 运行时 + 编译器先上，再自动载入目录下所有模块（文件名不以 _ 开头）
for (const f of ['Processor.js', 'Compile.js']) {
  vm.runInThisContext(fs_.readFileSync(path.join(HERE, f), 'utf8'), { filename: f });
}
for (const f of fs_.readdirSync(HERE).filter((x) => x.endsWith('.js') && !x.startsWith('_')).sort()) {
  if (f === 'Processor.js' || f === 'Compile.js') continue;
  vm.runInThisContext(fs_.readFileSync(path.join(HERE, f), 'utf8'), { filename: f });
}
// 渲染器注册表也上（只注册不绘制）—— 让 view 步距有回归网。
// window 就是 globalThis：缓冲模块是**裸调用** registerBuffer(...)，
// 浏览器里那等于全局，vm 里必须让 window 真的是全局对象才等价。
if (!globalThis.window) globalThis.window = globalThis;
for (const f of fs_.readdirSync(path.join(REPO, 'content', 'Renderers')).filter((x) => x.endsWith('.js')).sort()) {
  vm.runInThisContext(fs_.readFileSync(path.join(REPO, 'content', 'Renderers', f), 'utf8'), { filename: 'Renderers/' + f });
}
// 缓冲注册表 + 各缓冲模块（registerBuffer 会摸 document.currentScript，内部已 try 过）
vm.runInThisContext(fs_.readFileSync(path.join(REPO, 'content', 'Buffers', 'Buffers.js'), 'utf8'), { filename: 'Buffers.js' });
for (const f of fs_.readdirSync(path.join(REPO, 'content', 'Buffers')).filter((x) => x.endsWith('.js') && x !== 'Buffers.js').sort()) {
  vm.runInThisContext(fs_.readFileSync(path.join(REPO, 'content', 'Buffers', f), 'utf8'), { filename: 'Buffers/' + f });
}
// 视图注册表：实例集的记账现在是它的独角戏，得有回归网
vm.runInThisContext(fs_.readFileSync(path.join(REPO, 'content', 'Views', 'Views.js'), 'utf8'), { filename: 'Views.js' });

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra === undefined ? '' : '  → ' + JSON.stringify(extra)}`); }
}
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
// 读轴的三种姿势：名字 / 长度 / 行名（值和裸数组都能读，口径统一）
const nm = (v) => axNames(axOf(v) || (v && v.ax) || []);
const sz = (v) => { const a = axOf(v) || (v && v.ax) || []; return a.length ? a[0].size : -1; };
const lab = (v) => { const a = axOf(v) || (v && v.ax) || []; return a.length ? a[0].labels : null; };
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
    id: 'W', kind: 'plain', io: { in: { rank: 1 }, out: { rank: 1 } },
    f: (fs) => { fs.write('mid', fs.INPUT.reduce((a, b) => a + b, 0)); return fs.INPUT; },
  });
  registerFunction({
    id: 'R', kind: 'plain', io: { in: { rank: 1 }, out: { scalar: true } },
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
    id: 'MapEach', kind: 'plain', io: { in: { rank: 1 }, out: { rank: 1 } },
    f: (fs) => Array.from(fs.INPUT, (x) => fs.run(fs.FS_ARGS.sub, x)),
  });
  registerFunction({
    id: 'Plus1', kind: 'plain', io: { in: { rank: 1 }, out: { rank: 1 } },
    f: (fs) => Array.from(fs.INPUT, (x) => x + 1),
  });
  registerFunction({
    id: 'Times10', kind: 'plain', io: { in: { rank: 1 }, out: { rank: 1 } },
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
    id: 'Boom', kind: 'plain', io: {},
    f: () => { throw new Error('炸了'); },
  });
  registerFunction({
    id: 'BadShape', kind: 'plain', io: { in: {}, out: { rank: 1, size: 12 } },
    f: () => [1, 2, 3],
  });
  registerFunction({ id: 'Identity', kind: 'plain', io: {}, f: (fs) => fs.INPUT });

  const r = runChain([{ mod: getFunction('Boom') }, { mod: getFunction('Identity') }], Float64Array.from([7, 8]));
  ok('抛错的级被旁路，链继续', eq(Array.from(r.out), [7, 8]), Array.from(r.out));
  ok('错误被记录到 fs.ERROR', !!r.st.ERROR && /炸了/.test(r.st.ERROR.msg), r.st.ERROR && r.st.ERROR.msg);

  const r2 = runChain([{ mod: getFunction('BadShape') }], Float64Array.from([7, 8]));
  ok('输出形状不符 → 旁路', eq(Array.from(r2.out), [7, 8]), Array.from(r2.out));
  ok('形状错误被记录', !!r2.st.ERROR && /形状/.test(r2.st.ERROR.msg), r2.st.ERROR && r2.st.ERROR.msg);
}

/* ---------- 6. 停用 ---------- */
console.log('停用');
{
  const r = runChain([{ mod: getFunction('inv'), inst: { on: false } }], Float64Array.from([0.2, 0.8]));
  ok('停用的级 = 旁路', eq(Array.from(r.out), [0.2, 0.8]));
}

/* ---------- 6b. 输入历史：每级只读的「最近 N 帧输入」（fs.FN_IN） ---------- */
console.log('输入历史 / fs.FN_IN');
{
  let seen = null;
  registerFunction({
    id: 'InHist', kind: 'plain', io: { in: { rank: 1 }, out: {} }, needsFrames: true,
    f: (fs) => { seen = fs.FN_IN; return fs.INPUT; },
  });
  const st = mkFS();
  st.DSP_ARR = [compileChart({ stages: [{ id: 'InHist', on: true, p: {} }] }, 'inh', { winCap: 3 })];
  for (let i = 0; i < 3; i++) { st.INPUT = stampAx(Float64Array.from([i, i + 10, i + 20]), axis1('ch', 3)); DSPRun(st); }
  ok('needsFrames → 自动开窗（cap = winCap）', seen && seen.cap === 3 && seen.count === 3, seen && { cap: seen.cap, count: seen.count });
  ok('at(0) = 最新帧（含当前帧）', seen && eq(Array.from(seen.at(0)), [2, 12, 22]), seen && Array.from(seen.at(0) || []));
  ok('at(2) = 最老帧', seen && eq(Array.from(seen.at(2)), [0, 10, 20]));
  ok('at() 带帧命名轴', seen && eq(nm(seen.at(0)), ['ch']) && sz(seen.at(0)) === 3, seen && nm(seen.at(0)));
  const rd = seen.read();
  ok('read() 老→新（3×3）', seen && eq(Array.from(seen.read()), [0, 10, 20, 1, 11, 21, 2, 12, 22]));
  ok('read() 拼成二维 [t, ch]', rd && eq(nm(rd), ['t', 'ch']) && eq((axOf(rd) || []).map((a) => a.size), [3, 3]), rd && nm(rd));
  ok('read() 产物直接可做 io 校验（[t,ch] 是二维）', ioOk(rd, { rank: 2, axis: 'ch' }) && !ioOk(rd, { rank: 1 }));
  ok('越界 age 给 null', seen && seen.at(3) === null && seen.at(-1) === null);

  // 环形覆盖：count 封顶 cap，最老被淘汰
  st.INPUT = Float64Array.from([3, 13, 23]); DSPRun(st);
  ok('环形覆盖：封顶 cap、淘汰最老', seen && seen.count === 3 && eq(Array.from(seen.at(2)), [1, 11, 21]), seen && Array.from(seen.at(2) || []));

  // 未声明 needsFrames 且无全局 inTapCap → cap=0，零开销
  let seen2 = null;
  registerFunction({ id: 'NoHist', kind: 'plain', io: { in: { rank: 1 }, out: {} }, f: (fs) => { seen2 = fs.FN_IN; return fs.INPUT; } });
  runChain([{ mod: getFunction('NoHist') }], Float64Array.from([1, 2]));
  ok('未声明 needsFrames → cap=0（零开销）', seen2 && seen2.cap === 0 && seen2.count === 0, seen2 && seen2.cap);

  // 显式全局 opts.inTapCap → 普通算子也拿到历史
  let seen3 = null;
  registerFunction({ id: 'HistAll', kind: 'plain', io: { in: { rank: 1 }, out: {} }, f: (fs) => { seen3 = fs.FN_IN; return fs.INPUT; } });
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

/* ---------- 8. io 约束匹配 ---------- */
console.log('io 约束');
{
  const v12 = stampAx(Float64Array.from(Array(12).fill(0)), axis1('ch', 12));
  const v5 = stampAx(Float64Array.from(Array(5).fill(0)), axis1('ch', 5));
  const vBin = stampAx(Float64Array.from(Array(64).fill(0)), axis1('bin', 64));

  ok('axis=ch 收音级轴（长度不限）', ioOk(v12, { rank: 1, axis: 'ch' }) && ioOk(v5, { rank: 1, axis: 'ch' }));
  ok('axis=ch 拒 bin 轴', !ioOk(vBin, { rank: 1, axis: 'ch' }));
  ok('size=12 只收 12 长', ioOk(v12, { size: 12 }) && !ioOk(v5, { size: 12 }));
  ok('rank=1 拒二维', !ioOk(stampAx(new Float64Array(6), axes([ax('t', 2), ax('ch', 3)])), { rank: 1 }));
  ok('rank=1 收一维任意轴', ioOk(vBin, { rank: 1 }));
  ok('无名轴不参与比名（比不出来的东西不能拿来拒）',
    ioOk(Float64Array.from(Array(5).fill(0)), { axis: 'ch' })
    && !ioOk(stampAx(Float64Array.from(Array(5).fill(0)), axis1('bin', 5)), { axis: 'ch' }));
  ok('无名轴仍要比 size', !ioOk(Float64Array.from(Array(5).fill(0)), { size: 12 }));
  ok('scalar 拒数组、收数字', !ioOk(v12, { scalar: true }) && ioOk(3.5, { scalar: true }));
  ok('空约束 = 不拦', ioOk(v12, {}) && ioOk(v12, null));
  ok('ioText 人类可读', ioText({ rank: 1, axis: 'ch' }) === 'rank=1, axis=ch' && ioText(null) === '不限', ioText({ rank: 1, axis: 'ch' }));

  const c = copyOf(v12);
  ok('copyOf 带轴', eq(nm(c), ['ch']) && sz(c) === 12, c && nm(c));

  // scalar 适配器：逐元素映射要保持形状
  registerFunction({ id: 'Dbl2', kind: 'scalar', io: { in: { rank: 1, axis: 'ch' }, out: { rank: 1, axis: 'ch' } }, f: (x) => x * 2 });
  const st = mkFS();
  st.DSP_ARR = [compileChart({ stages: [{ id: 'Dbl2', on: true, p: {} }] }, 'l2')];
  st.INPUT = stampAx(Float64Array.from(Array(12).fill(1)), axis1('ch', 12));
  const o = DSPRun(st);
  ok('scalar 出参保形', sz(o) === 12 && o[0] === 2);

  // 输出形状不符 → 旁路 + 记错
  registerFunction({ id: 'Bad2D', kind: 'plain', io: { in: {}, out: { rank: 1, size: 12 } }, f: () => Float64Array.from(Array(5).fill(1)) });
  const rb = runChain([{ mod: getFunction('Bad2D') }], stampAx(Float64Array.from(Array(12).fill(7)), axis1('ch', 12)));
  ok('out size=12 不符 → 旁路并记错', rb.st.ERROR && rb.out.length === 12 && rb.out[0] === 7, rb.st.ERROR && rb.st.ERROR.msg);
}

/* ---------- 9. 值契约 Value：make/specOf/project/toValue + 搬运规则 ---------- */
console.log('值契约 Value');
{
  const v = make(Float64Array.from([1, 2, 3]), axis1('ch', 3));
  ok('make 装轴', eq(nm(v), ['ch']) && v.ax.length === 1);
  ok('make 轴与长度不符 → 抛', (() => { try { make(new Float64Array(4), axis1('ch', 3)); return false; } catch (e) { return /不符/.test(e.message); } })());
  ok('project 回数组并盖上轴', (() => { const a = project(v); return a === v.data && eq(nm(a), ['ch']); })());

  // specOf 两口径统一：值 / 数组
  ok('specOf(值)', specOf(v).ax[0].name === 'ch');
  ok('specOf(裸数组 → 按一维、无名轴)', sz(specOf(Float64Array.from([1, 2]))) === 2 && eq(nm(specOf(Float64Array.from([1, 2]))), ['2']));

  // 搬运规则（三条，一个入口）
  const hint = make(Float64Array.from([1, 2, 3]), axis1('ch', 3));
  ok('同长度无轴 → 自动继承', eq(nm(toValue(Float64Array.from([4, 5, 6]), hint)), ['ch']));
  const diff = toValue(Float64Array.from([4, 5, 6, 7, 8]), hint);
  ok('长度不同 → 不乱盖（无名轴按长度命名）', eq(nm(diff), ['5']) && sz(diff) === 5);
  const kept = toValue(stampAx(Float64Array.from([4, 5]), axes([ax('t', 1), ax('ch', 2)])), hint);
  ok('自带轴 → 尊重算子', eq(nm(kept), ['t', 'ch']) && eq(kept.ax.map((a) => a.size), [1, 2]));
  ok('行名条数 ≠ 轴长 → 抛', (() => { try { axes([ax('ch', 2, ['a', 'b', 'c'])]); return false; } catch (e) { return /行名/.test(e.message); } })());
  ok('toValue(数字)', toValue(3.5, hint).data === 3.5);

  // 端到端：plain 算子返回等长新数组 → 命名轴自动跟到出口
  registerFunction({ id: 'Carry', kind: 'plain', io: {}, f: (fs) => Array.from(fs.INPUT) });
  const stc = mkFS();
  stc.DSP_ARR = [compileChart({ stages: [{ id: 'Carry', on: true, p: {} }] }, 'carry')];
  stc.INPUT = stampAx(Float64Array.from([1, 2, 3]), axis1('ch', 3));
  const oc = DSPRun(stc);
  ok('端到端：元信息一路到出口', eq(nm(oc), ['ch']) && sz(oc) === 3, nm(oc));
}

/* ---------- 10. io.in 入口校验 + TopK 跨帧轴（axis='t'） ---------- */
console.log('入口校验 / TopK axis=t');
{
  // 入口形状不符 → 旁路 + 记错
  registerFunction({ id: 'Want12', kind: 'plain', io: { in: { rank: 1, axis: 'ch', size: 12 }, out: { rank: 1 } }, f: (fs) => Float64Array.from(Array(7).fill(9)) });
  const rIn = runChain([{ mod: getFunction('Want12') }], stampAx(Float64Array.from(Array(5).fill(1)), axis1('ch', 5)));
  ok('io.in 不符 → 旁路并记错', !!rIn.st.ERROR && /输入形状不符/.test(rIn.st.ERROR.msg), rIn.st.ERROR && rIn.st.ERROR.msg);
  // 页面（runColumn）依赖这条：记错的同时**必须**仍返回一个可落盘的数组，
  // 否则"旁路"在画布上会表现成整图冻住。两条一起断过，所以并成一句断言盯着。
  ok('入口不符时输出 = 输入（链未断，且页面照常写这一列）',
    !!rIn.st.ERROR && eq(Array.from(rIn.out), [1, 1, 1, 1, 1]), Array.from(rIn.out));
  const rInOk = runChain([{ mod: getFunction('Want12') }], stampAx(Float64Array.from(Array(12).fill(1)), axis1('ch', 12)));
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
  for (const f of frames) { st.INPUT = stampAx(Float64Array.from(f), axis1('ch', 12)); o = DSPRun(st); }
  // 最近 3 帧 max：ch0=0.9, ch3=0.5 → 选中这两条，其余 0；值是分数本身
  ok('TopKWin 取窗口 max 选出 ch0/ch3', o[0] === 0.9 && o[3] === 0.5, Array.from(o).slice(0, 5));
  ok('TopKWin 未选中通道清零', Array.from(o).filter((v, i) => i !== 0 && i !== 3).every((v) => v === 0), Array.from(o));
  ok('TopKWin 出口仍带命名轴', eq(nm(o), ['ch']), nm(o));

  // agg=mean：ch0 均值 = (0.1+0.2+0.9)/3 ≈ 0.4，与 ch3 的 0.5 相比仍取 ch3
  const proc2 = compileChart({ stages: [{ id: 'TopKWin', on: true, p: { K: 1, span: 3, agg: 'mean' } }] }, 'tkM', { winCap: 8 });
  const st2 = mkFS();
  st2.DSP_ARR = [proc2];
  for (const f of frames) { st2.INPUT = stampAx(Float64Array.from(f), axis1('ch', 12)); o = DSPRun(st2); }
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
  // 故意用 16 长（不是 12）：行名必须按轴长对齐，用 12 会把越界的那几个静默丢掉
  const NOTES16 = NOTES.concat(['C2', 'C#2', 'D2', 'D#2']);
  const VEC = [0.1, 0.2, 0.3, 0.9, 0.5, 0.4, 0.7, 0.6, 0.8, 0.11, 0.22, 0.33, 0.44, 0.55, 0.66, 0.77];
  const runTopKEmit = (p, labels) => runChain([{ mod: getFunction('TopK'), inst: { args: p } }],
    stampAx(Float64Array.from(VEC), axis1('ch', VEC.length, labels === undefined ? NOTES16 : labels)));
  const cm1 = runTopKEmit({ K: 1, emit: 'compact' });
  ok('compact K=1 → 只出一行', cm1.out.length === 1, Array.from(cm1.out));
  ok('compact 的行名 = 选中通道名（0.9 在 D#）', eq(lab(cm1.out), ['D#']), lab(cm1.out));
  const cm3 = runTopKEmit({ K: 3, emit: 'compact' });
  ok('compact K=3 → 出三行、按分数降序', cm3.out.length === 3 && eq(Array.from(cm3.out), [0.9, 0.8, 0.77]),
    Array.from(cm3.out));
  ok('compact 的值 = 被选中通道的原值', eq(Array.from(cm3.out), [VEC[3], VEC[8], VEC[15]]), Array.from(cm3.out));
  ok('compact 出口带命名轴（行数=K）', eq(nm(cm3.out), ['ch']) && sz(cm3.out) === 3,
    { ax: nm(cm3.out), size: sz(cm3.out) });
  ok('compact 无行名时退回下标', eq(lab(runTopKEmit({ K: 1, emit: 'compact' }, null).out), ['3']),
    lab(runTopKEmit({ K: 1, emit: 'compact' }, null).out));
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
  const frameOf = ([val, ch]) => { const a = new Array(12).fill(0); a[ch] = val; return stampAx(Float64Array.from(a), axis1('ch', 12)); };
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

/* ---------- 12. dim：沿哪根轴选，选项从值的真实轴枚举 ---------- */
console.log('TopK 沿轴 dim');
{
  // 选项函数必须跟着值走：给什么轴就枚举什么，没有的轴不出现
  // ctx 两种轴：ax = 每帧那根；winAx = 跨帧窗口表的轴（多一根 t）。dim 要的是后者。
  const optsW = (winAx) => topKDimOptions({ winAx: winAx }).map((o) => o.v);
  ok('dim 选项按 winAx [t,ch] 枚举出两根轴', eq(optsW(axes([ax('t', 3), ax('ch', 12)])), ['t', 'ch']), optsW(axes([ax('t', 3), ax('ch', 12)])));
  ok('dim 选项按 winAx [t,bin] 自适应', eq(optsW(axes([ax('t', 3), ax('bin', 4096)])), ['t', 'bin']), optsW(axes([ax('t', 3), ax('bin', 4096)])));
  ok('dim 选项只有一根轴时只列一根', eq(optsW(axis1('ch', 12)), ['ch']), optsW(axis1('ch', 12)));
  ok('dim 缺 winAx 时按约定补出时间轴',
    eq(topKDimOptions({ ax: axis1('ch', 12) }).map((o) => o.v), ['t', 'ch']), topKDimOptions({ ax: axis1('ch', 12) }).map((o) => o.v));
  ok('dim 两者都缺时退回报表默认', eq(topKDimOptions({}).map((o) => o.v), ['ch']), topKDimOptions({}).map((o) => o.v));
  // 下拉项只放轴名：语义解释归算子 description，不塞进通用控件的每一项
  ok('dim 选项文案就是轴名本身（不做过度解释）',
    eq(topKDimOptions({ winAx: axes([ax('t', 3), ax('ch', 12)]) }).map((o) => o.t), ['t', 'ch']),
    topKDimOptions({ winAx: axes([ax('t', 3), ax('ch', 12)]) }));

  // 序列：9 帧，每帧一个峰（互不并列）
  const seq = [
    [0.90, 0], [0.50, 1], [0.40, 2], [0.30, 3], [0.85, 4],
    [0.35, 5], [0.25, 6], [0.80, 7], [0.15, 8],
  ];
  const frameOf = ([val, ch]) => { const a = new Array(12).fill(0); a[ch] = val; return stampAx(Float64Array.from(a), axis1('ch', 12)); };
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
  ok('dim=t 输出仍是 12 维、带命名轴', byT[2].length === 12 && eq(nm(byT[2]), ['ch']), nm(byT[2]));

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
    eq(nm(r.out), ['band']) && eq(lab(r.out), ['min', 'max']),
    { ax: nm(r.out), labels: lab(r.out) });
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
    eq(nm(d.out), ['band']) && eq(lab(d.out), ['delta']),
    { ax: nm(d.out), labels: lab(d.out) });
  ok('out=delta 全 NaN / 空帧 → [0]', eq(Array.from(runOut('delta', Float64Array.from([NaN, NaN])).out), [0]));
  const dDef = runD(Float64Array.from([0.1, 0.4]));
  ok('不给 out（走默认值）= delta 一行',
    dDef.out.length === 1 && Math.abs(dDef.out[0] - 0.3) < 1e-12, Array.from(dDef.out));
  ok('out=minMax 显式给值出两行', eq(Array.from(runOut('minMax', Float64Array.from([0.1, 0.4])).out), [0.1, 0.4]));
  ok('out 非法值兜底成 minMax（两行）',
    runOut('nope', Float64Array.from([0.1, 0.4])).out.length === 2);
}

/* ---------- 15. view 步距：逻辑 [行,列] 与内存摆法分离 ---------- */
console.log('view 步距');
{
  const R = window.ChartRenderers;
  const ROWS = 3, COLS = 4;
  // 行主序：out[r * cols + c]
  const rowMajor = Float64Array.from({ length: ROWS * COLS }, (_, k) => k);
  // 列主序（转置布局）：out[c * rows + r]
  const colMajor = new Float64Array(ROWS * COLS);
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) colMajor[c * ROWS + r] = r * COLS + c;

  ok('没给 stride → 按行主序兜底',
    eq(R.strides({ cols: COLS }), { sr: COLS, sc: 1 }), R.strides({ cols: COLS }));
  const rm = R.strides({ cols: COLS, strideRow: COLS, strideCol: 1 });
  const cm = R.strides({ cols: COLS, strideRow: 1, strideCol: ROWS });
  ok('给了 stride → 原样用', rm.sr === COLS && rm.sc === 1 && cm.sr === 1 && cm.sc === ROWS);
  // 同一份逻辑数据（r,c 处应是 r*COLS+c），两种摆放都能被同一段索引公式取到
  const at = (v, st, r, c) => v.out[r * st.sr + c * st.sc];
  let same = true;
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      if (at({ out: rowMajor }, rm, r, c) !== r * COLS + c) same = false;
      if (at({ out: colMajor }, cm, r, c) !== r * COLS + c) same = false;
    }
  }
  ok('同一索引公式在行主序 / 列主序下取到同一逻辑格（转置 = 对调 stride）', same);
  const IDS = ['bandwidth', 'bars', 'heatmap', 'line', 'singleframe', 'table', 'wave'];
  ok('7 个渲染器都已注册，且都不再自己假设行主序',
    IDS.every((id) => !!R.map[id])
    && IDS.every((id) => !/\*\s*v\.cols\s*\+/.test(String(R.map[id].draw))), Object.keys(R.map));
  ok('渲染器不再读已删掉的 notes/rowLabels/chartCount',
    IDS.every((id) => !/\.(notes|rowLabels|chartCount)\b/.test(String(R.map[id].draw))));

  // 行名属于轴：12 音级轴补音名，bin 轴不给（不会张冠李戴）
  const NOTES12 = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const pcAx = withPitchLabels(axes([ax('ch', 12), ax('t', 250)]), NOTES12);
  const binAx = withPitchLabels(axes([ax('bin', 4096), ax('t', 250)]), NOTES12);
  ok('12 音级轴挂上行名', eq(axNames(pcAx), ['ch', 't']) && eq(pcAx[0].labels, NOTES12));
  ok('bin 轴不给行名', binAx[0].labels === null);
  ok('已经有行名的轴不被覆盖', pcAx[0].labels === withPitchLabels(pcAx, NOTES12)[0].labels);
  ok('渲染器按轴取行名',
    R.rowLabel({ ax: pcAx }, 0) === 'C' && R.rowLabel({ ax: pcAx }, 11) === 'B'
    && R.rowLabel({ ax: binAx }, 0) === '' && R.rowLabel({}, 0) === '');
}

/* ---------- 16. 缓冲呈现契约：present 声明画法与时间基 ---------- */
console.log('缓冲 present');
{
  const B = window.Buffers;
  const lvl = B.get('spec.level'), raw = B.get('spec.raw'), wav = B.get('wave.trace');
  ok('三块帧域缓冲声明 heatmap/frame',
    B.present(lvl).renderer === 'heatmap' && B.present(lvl).window === 'frame'
    && B.present(raw).renderer === 'heatmap' && B.present(raw).window === 'frame');
  ok('自管环声明 wave/ring（不是"没声明 layout"的后果）',
    B.present(wav).renderer === 'wave' && B.present(wav).window === 'ring');
  ok('present 的 window 与"有没有 ring"无关（声明，不是推断）',
    B.present(lvl).window === 'frame' && !lvl.ring && B.present(wav).window === 'ring');
  ok('没声明 present 的缓冲退回默认帧域热图',
    B.present({ id: 'x', ring: new Float32Array(8) }).renderer === 'heatmap'
    && B.present({ id: 'x' }).window === 'frame');
  ok('声明的 renderer 都真实存在（别写下没人注册的 id）',
    ['spec.level', 'spec.raw', 'sfm.flatness', 'wave.trace']
      .every((id) => !!window.ChartRenderers.map[B.present(B.get(id)).renderer]));
  ok('视图层不再按 b.ring 分流', !/part\.ring|\? *pk\.wave\(/.test(fs_.readFileSync(path.join(REPO, 'content', 'Views', 'capview.js'), 'utf8')));
}

console.log('');

/* ---------- 17. 视图源码的静态约定（capview 这类没 DOM 测试面的地方） ---------- */
console.log('视图约定');
{
  const capSrc = fs_.readFileSync(path.join(REPO, 'content', 'Views', 'capview.js'), 'utf8');
  // "改状态就整卡重建"是这轮要拔掉的东西：rerender 全称消失，且输入控件只在建卡处创建
  ok('capview 不再有整卡 rerender', !/\brerender\b/.test(capSrc));
  const mkInput = (capSrc.match(/document\.createElement\('(input|select)'\)/g) || []).length;
  ok('输入控件集中建在刷新函数里（名称/设备/增益 + 每个派生一个复选框）', mkInput === 4, mkInput);
  // 真正的性质不在个数，而在**事件回调里不建 DOM**：建了就等于把用户正握着的东西销毁了。
  // 正则匹配回调体不可靠（体内还有 {}），这里按大括号配平来取。
  const handlerBodies = (src) => {
    const out = [];
    const re = /addEventListener\(\s*'\w+'\s*,\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>\s*\{/g;
    let m;
    while ((m = re.exec(src))) {
      let depth = 0;
      for (let i = re.lastIndex - 1; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) { out.push(src.slice(re.lastIndex, i)); break; }
      }
    }
    return out;
  };
  const handlers = handlerBodies(capSrc);
  const bad = handlers.filter((b) => /createElement|textContent\s*=\s*''|appendChild/.test(b));
  ok('事件回调里既不建 DOM 也不清空容器', handlers.length >= 4 && bad.length === 0,
    { handlers: handlers.length, offenders: bad.length });
  ok('每个状态变化都指向一个局部刷新，而不是整卡',
    /refreshBadge\(\)/.test(capSrc) && /refreshGraphs\(\)/.test(capSrc));
  ok('mount 返回真实例（p._vi 有用），不再返回空占位 {}', !/return \{\};/.test(capSrc));
  // 实例集归注册表后，视图里不该再有自维护的 LIVE
  ok('三个视图都不再自维护 LIVE',
    ['capview', 'dspeditview', 'textview'].every((f) => !/\bLIVE\b(?!\s*\/)/.test(
      fs_.readFileSync(path.join(REPO, 'content', 'Views', f + '.js'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ''))));
}

console.log('');

/* ---------- 19. 卡片交互不外泄：click 与 dblclick 是两件事 ---------- */
console.log('卡片交互');
{
  const paneSrc = fs_.readFileSync(path.join(REPO, 'content', 'Views', '_chartpane.js'), 'utf8');
  const listSrc = fs_.readFileSync(path.join(REPO, 'content', 'Views', 'dsplistview.js'), 'utf8');
  // 列表卡整体双击 = 打开；脚（参数条 + 播放/复位/模式按钮）双击不该打开。
  // dblclick 与 click 是独立事件，只挡 click 挡不住双击冒泡。
  ok('列表卡有 dblclick = 打开', /addEventListener\('dblclick'/.test(listSrc));
  ok('foot 挡住 dblclick（双击控件不开文件）', /foot\.addEventListener\('dblclick'/.test(paneSrc));
  // 一条规则：click 一律冒泡（点哪张卡的控件就选中哪张卡），只挡 dblclick。
  // 挡 click 有两个坏处：点控件不选中；而且 stopPropagation 挡得住冒泡、挡不住浏览器
  // 累加全局连击计数 —— 点过控件之后那次卡片 click 的 detail 被抬高，选中被守卫吞掉。
  ok('卡片内的控件一律不挡 click（只挡 dblclick）',
    !/addEventListener\('click',\s*\(ev\)\s*=>\s*ev\.stopPropagation/.test(paneSrc.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ''))
    && !/addEventListener\('click',\s*\(ev\)\s*=>\s*ev\.stopPropagation/.test(listSrc.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')));
  ok('脚内不再逐个按钮挡（集中在祖先一处，新控件不会漏）',
    (paneSrc.match(/stopPropagation/g) || []).length === 2,
    (paneSrc.match(/.*stopPropagation.*/g) || []));
}

console.log('');

/* ---------- 20. 列表卡占格：--span + 存档 + 夹宽度 ---------- */
console.log('列表卡占格');
{
  const lab = fs_.readFileSync(path.join(REPO, 'content', 'Views', 'dsplistview.js'), 'utf8');
  const html = fs_.readFileSync(path.join(REPO, 'dsp-lab.html'), 'utf8');
  const css = (html.match(/\.dsplist[^{]*\{[^}]*\}/g) || []).join('\n');
  ok('网格按 --span 跨列', /grid-column-start:\s*span var\(--span,\s*1\)/.test(css));
  // --span 是**内联**属性：建卡时写一次，之后每次改都必须重新写回元素。
  // clampSpans 只夹已有值、不会凭空写 —— 漏了这一步就是"按钮亮了、宽度不动"。
  ok('改占格时把 --span 写回卡片元素',
    /card\.style\.setProperty\('--span'/.test(lab) && /spanControl\(p, t, card\)/.test(lab));
  // 占格控件在卡片里：单击照常冒泡去选中卡片，只挡双击（免得双击它打开这一条）
  const guard = (lab.match(/\[\s*'click'[\s\S]{0,80}?\]\.forEach/g) || []).join('');
  ok('占格控件只挡 dblclick（单击要能选中卡片）',
    /wrap\.addEventListener\('dblclick'/.test(lab) && guard === '', guard);
  // 这条规则写在文件头，是给"下一个往卡片里加控件的人"看的 —— 不能只躺在函数里。
  ok('控件规则写在文件头（下一个加控件的人看得见）',
    /往卡片里加控件的唯一规则/.test(lab) && /不要挡/.test(lab) && /dblclick 挡掉/.test(lab));
  ok('存档认 span 且限 1..SPAN_MAX', /v\.span\[k\] = n/.test(html) && /n <= SPAN_MAX/.test(html));
  // 设置类函数自己负责落盘（与 ChartRenderers.onChange 同款），不然刷新就没了
  ok('setSpan 自己触发落盘', /function setSpan[\s\S]{0,400}viewAutoSave\(\)/.test(html));
  ok('改名时 span 跟着搬（不留孤儿）', /v\.span\[newPath\] = v\.span\[oldPath\]/.test(html));
  ok('夹宽度挂在 refitAll（宽度一变就重夹）', /function refitAll\(\)\s*\{\s*clampSpans\(\)/.test(html));
  ok('夹宽度要认 pane 自己就是 .dsplist（querySelector 只找后代）',
    /classList\.contains\('dsplist'\)/.test(html) && /querySelectorAll\('\.dsplist'\)/.test(html));
  // 面板组只有 center / SLOT.right 两档。写 `S.panes` 会在每次 refitAll（= 每次切标签）
  // 抛 ReferenceError，把后面的 renderGroupTabs / savePanels 一起带崩 —— 而 dsp-lab.html
  // 的内联脚本没有任何运行时覆盖，这种错只能靠人点出来。钉死这个口径。
  // 取函数体：正则按缩进猜结尾不可靠（内层缩进层级多），按大括号配平来取。
  const funcBody = (src, name) => {
    const i = src.indexOf('function ' + name);
    if (i < 0) return '';
    let depth = 0;
    for (let k = src.indexOf('{', i); k < src.length; k++) {
      if (src[k] === '{') depth++;
      else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1);
    }
    return '';
  };
  const clampBody = funcBody(html, 'clampSpans').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  ok('clampSpans 按 [center, SLOT.right] 枚举面板组（别写无绑定的 S.panes）',
    /for \(const S of \[center, SLOT\.right\]\)/.test(clampBody) && !/\bof S\.panes\.values\(\)/.test(clampBody),
    clampBody.slice(0, 80));
  // 卡片单击选中**不能用 ev.detail 挡**：浏览器的连击计数不要求同目标，
  // 而 dblclick 要求同节点 —— card2→card1→card2 快速轮一圈时，选中会被静默吞掉且不打开。
  const stripC = (s) => s.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  ok('列表卡不用 detail 挡单击（快速轮点也要能换选中）',
    !/detail\s*>\s*1/.test(stripC(lab)) && !/ev\.detail/.test(stripC(lab)));
}

/* ---------- 18. 视图实例集：Views 注册表统一记账 ---------- */
console.log('视图实例集');
{
  const V = window.Views;
  const seen = [];
  V.registerView({
    id: '_t1',
    mount: (p) => ({ p, tag: 'a' + p.k }),
    tick(inst) { seen.push(inst.tag); if (inst.boom) throw new Error('boom'); },
    destroy(p, inst) { seen.push('destroy:' + inst.tag); },
  });
  const v1 = V.get('_t1');
  const paneA = { k: 1 }, paneB = { k: 2 };     // 宿主重挂时传的是**同一个** pane 对象
  const i1 = V.mount(v1, paneA);
  V.mount(v1, paneB);
  V.tick();
  ok('mount 登记的实例逐个收到 tick', eq(seen, ['a1', 'a2']), seen);

  seen.length = 0;
  V.destroy(v1, paneA, i1);
  V.tick();
  ok('destroy 摘除后不再收到 tick，且回调拿得到实例', eq(seen, ['destroy:a1', 'a2']), seen);

  // 重挂同一个 p：旧实例必须被顶掉，否则一张卡会被画两遍
  seen.length = 0;
  V.mount(v1, paneB);
  V.tick();
  ok('同一 p 重挂只留一个实例', eq(seen, ['a2']), seen);

  // 某个实例 tick 抛错，不能带倒后面的：让会炸的那个排在**前面**
  const warn = console.warn; console.warn = () => {};      // 这条要的就是它打出来
  const bad = V.mount(v1, { k: 3 });
  bad.boom = true;
  V.mount(v1, { k: 4 });
  seen.length = 0;
  V.tick();
  console.warn = warn;
  ok('一个实例 tick 抛错不影响后面的实例',
    seen.indexOf('a3') >= 0 && seen[seen.length - 1] === 'a4', seen);

  // 不返回实例的视图（纯列表）不该被记账，否则会攒下一串 undefined
  V.registerView({ id: '_t2', mount: () => undefined });
  const v2 = V.get('_t2');
  const before = V.mount(v2, { k: 1 });
  ok('mount 返回 undefined 的视图不记账', before === undefined);
  // dsplistview 的 mount 是 async —— 返回 Promise。把它当"实例"记账会攒出一串
  // 既没有 .p、也没有 destroy 能摘的垃圾（每次挂载多一条）。
  V.registerView({ id: '_t3', mount: async (p) => ({ p }) });
  const v3 = V.get('_t3');
  const pr = V.mount(v3, { k: 1 });
  ok('async mount 返回的 Promise 不被当成实例记账', !!pr && typeof pr.then === 'function');
}

console.log(`\n通过 ${pass}，失败 ${fail}。`);
process.exit(fail === 0 ? 0 : 1);

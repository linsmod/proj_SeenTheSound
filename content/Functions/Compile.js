'use strict';

/* ============================================================
 * 编译层：把「模块 + 实例配置」编译成 DSPRun 认的 processor.functions
 *
 *   模块  mod  = 函数本体 + 元数据（id / kind / io / paramSchema / copyOutSchema）
 *   实例  inst = { on, args, switches, wired, tap, inTap, key }
 *   产物  bound = (fs) => array        ← 运行时唯一认的签名（数组 = 值的投影）
 *
 * 这一层负责五件事：
 *   1) 适配：scalar / vector / plain / sink 四种写法统一成 (fs)=>value
 *   2) 注入：参数默认值、端口描述符与数据槽、实例命名空间 fs.FN_KEY、只读输入历史 fs.FN_IN
 *   3) 校验：输出形状（io）对不上就旁路并记 fs.ERROR，不炸整帧
 *   4) 抽头：bound.last / bound.hist 给"每级出图"用
 *   5) **值契约**：形状/轴名随值流动（见下）
 *
 * ---------- 值契约（L2 命名轴）----------
 * 值 = { data, shape, dims, coords, ndim }（make()），数组只是它的投影。
 * 算子照旧拿数组、照旧 a[i]；改形状就显式盖章（stampShape）。
 * 出口搬运规则只有一条，集中在 toValue()：
 *   自带 shape → 尊重 ｜ 与输入同长度且无 shape → 继承输入 ｜ 长度不同 → 不乱盖
 * 于是"造新数组就丢轴名"这件事在结构上不再可能发生。
 *
 * specOf() 是统一读取口径，认三种来源：值 / 盖了 .shape 的数组（页面→链的运输）/ Buffer。
 * 轴名与 /api/sources 的 dims 同名（ch / pc / bin / t …）。
 *
 * 载入顺序：Processor.js → Compile.js → 各模块（Ops.js / TopK.js …）
 * ============================================================ */

/* ---------- 注册表 ---------- */
var DSPFunctions = (typeof DSPFunctions !== 'undefined' && DSPFunctions) ? DSPFunctions : [];
var FUNCTION_MAP = (typeof FUNCTION_MAP !== 'undefined' && FUNCTION_MAP) ? FUNCTION_MAP : Object.create(null);

// 模块有两种写法，都收：
//   · 函数本体（plain 类，如 TopK）：function TopK(fs){…} 再挂属性
//   · 带 f() 的对象（scalar / vector 类，如 Ops.js）：{ kind:'scalar', f:(x,p)=>… }
function registerFunction(mod) {
  const isFn = typeof mod === 'function';
  if (!isFn && (!mod || typeof mod !== 'object' || typeof mod.f !== 'function'))
    throw new Error('registerFunction: 需要函数本体，或带 f() 的模块对象');
  const id = mod.id || mod.name;
  if (!id) throw new Error('registerFunction: 模块缺少 id');
  mod.id = id;
  // 来源归属：all.js 合并时在每个文件前设 DSP_SRC_FILE（func_bundle 注入）。
  // 元数据视图 / 树的"算子挂在哪个 .js 下"靠它；单独载入某文件时退回模块自带声明或空串。
  mod.srcFile = mod.srcFile || (typeof DSP_SRC_FILE !== 'undefined' ? DSP_SRC_FILE : '') || '';
  const old = FUNCTION_MAP[id];
  if (old && old !== mod) {
    // 覆盖注册是允许的（热替换），但要说一声，否则同名不同实现会很难查
    console.warn(`[DSP] 覆盖注册同名函数: ${id}`);
    const i = DSPFunctions.indexOf(old);
    if (i >= 0) DSPFunctions.splice(i, 1);
  }
  FUNCTION_MAP[id] = mod;
  DSPFunctions.push(mod);
  return mod;
}

function getFunction(id) { return FUNCTION_MAP[id] || null; }

/* ---------- 形状契约 ----------
 * 'any'      不限
 * 'num[]'    任意长度的数字数组
 * 'vecN'     定长 N（如 vec12 = 12 音级）
 * 'pcm'      非空数字数组（音频块，长度随帧长变）
 * 'scalar'   单个数字
 * 只做"够用的"检查：挡得住把 12 音级接进 128 采样这种错线，
 * 又不用维护一套真正的类型系统。
 */
const SHAPE_RE_VEC = /^vec(\d+)$/;

function isNumArrayLike(v) {
  return !!v && typeof v === 'object' && typeof v.length === 'number';
}

/* ---------- L2 命名轴：值可携带 { shape, dims, coords } ----------
 * 值仍是扁平数组（C 序），shape/dims 只是挂在数组上的元数据；不带 = 按一维推断。
 * 命名轴解决"哪个轴"的歧义（topk 沿 ch 还是 t）；coords 只在 源/渲染/元数据 用。
 * 约定：shape/dims 只读，算子不得改上游值上的这两个字段（和不得改数组内容同理）。
 */
function shapeOf(v) {
  if (!isNumArrayLike(v)) return null;
  const s = v.shape;
  return (Array.isArray(s) && s.length) ? s : [v.length];
}
function dimsOf(v) {
  if (!isNumArrayLike(v)) return null;
  const d = v.dims;
  return (Array.isArray(d) && d.length) ? d : null;
}
function numel(shape) { let n = 1; for (let i = 0; i < shape.length; i++) n *= shape[i]; return n; }

// 给值盖上 shape/dims（不传 shape 就按一维）；返回原值，便于链式
function stampShape(v, dims, shape, coords) {
  if (!isNumArrayLike(v)) return v;
  v.shape = (Array.isArray(shape) && shape.length) ? shape.slice() : [v.length];
  if (Array.isArray(dims) && dims.length) {
    if (dims.length !== v.shape.length)                    // 静默丢轴名是最难查的一类错，直接喊
      throw new Error(`stampShape: dims [${dims}] 与 shape [${v.shape}] 维数不符`);
    v.dims = dims.slice();
  }
  if (coords) v.coords = coords;
  return v;
}
// 复制值时必须连 shape/dims/coords 一起带，否则维度信息在复制处丢失
function copyShape(src, dst) {
  if (!isNumArrayLike(src) || !isNumArrayLike(dst)) return dst;
  if (src.shape) dst.shape = src.shape.slice();
  if (src.dims) dst.dims = src.dims.slice();
  if (src.coords) dst.coords = src.coords;
  return dst;
}
// 重整形状（只改元数据、不动数据）；元素数对不上返回 null
function reshape(v, dims, shape) {
  if (!isNumArrayLike(v)) return null;
  const s = Array.isArray(shape) ? shape : [shape];
  if (numel(s) !== v.length) return null;
  return stampShape(v, dims, s);
}

/* ---------- 值：一等契约 { data, shape, dims, coords, ndim } ----------
 * 算子与渲染拿到的是**值**；数组只是它的投影（data）。所有"造新值"的路径都过
 * make()/toValue()，形状不可能再漏搬 —— 这是把维度从"谁记得谁 copy"变成契约的关键。
 *
 * 三种读取口径统一到 specOf()：值对象 / 盖了 .shape 的数组（页面→链的运输）/ Buffer。
 * 算子仍然拿数组（fs.INPUT、a），可以照旧 a[i]；想改形状就显式盖章。
 */
function make(data, spec) {
  spec = spec || {};
  const v = { data, coords: spec.coords || null, shape: null, dims: null, ndim: 0 };
  if (typeof data === 'number') { v.shape = []; v.ndim = 0; }
  else if (isNumArrayLike(data)) {
    const sp = (Array.isArray(spec.shape) && spec.shape.length) ? spec.shape : [data.length];
    if (numel(sp) !== data.length) throw new Error(`make: shape [${sp}] 与长度 ${data.length} 不符`);
    v.shape = sp.slice(); v.ndim = sp.length;
  }
  if (Array.isArray(spec.dims) && spec.dims.length === v.ndim) v.dims = spec.dims.slice();
  return v;
}

// 统一读取：值 / 数组（盖了 shape 的运输口径）/ Buffer（layout 是分配细节，dims 才是契约）
function specOf(x) {
  if (x == null) return null;
  if (typeof x === 'number') return { shape: [], dims: null, coords: null };
  if (x.data !== undefined && !isNumArrayLike(x))
    return { shape: x.shape, dims: x.dims, coords: x.coords || null };
  if (isNumArrayLike(x))
    return {
      shape: (Array.isArray(x.shape) && x.shape.length) ? x.shape : [x.length],
      dims: (Array.isArray(x.dims) && x.dims.length) ? x.dims : null,
      coords: x.coords || null,
    };
  if (typeof x.channels === 'number' && typeof x.n === 'number') {
    return {
      shape: (Array.isArray(x.shape) && x.shape.length) ? x.shape : [x.channels, x.n],
      dims: (Array.isArray(x.dims) && x.dims.length) ? x.dims : null,
      coords: x.coords || null,
    };
  }
  return null;
}

// 投影回数组（顺手把 spec 盖上去，老的 v.shape 读法继续可用）
function project(v) {
  if (v == null) return v;
  if (v.data === undefined) return v;              // 已经是数组
  if (isNumArrayLike(v.data)) {
    if (v.shape) v.data.shape = v.shape.slice();
    if (v.dims) v.data.dims = v.dims.slice();
    // coords（逐元素名，如 12 音级的 C…B）同样要过投影 —— 只搬 shape/dims 的话，
    // 行名到渲染器那一层就断了（数组只剩长度，标签无处可取）
    if (v.coords) v.data.coords = v.coords;
  }
  return v.data;
}

/* 出口搬运规则（唯一一条，不给绕过）：
 *   返回值自带 shape        → 尊重（算子显式声明了形状）
 *   与输入同长度且无 shape   → 自动继承输入的 shape/dims
 *   长度不同（改了形状）     → 不乱盖，交由算子自己盖章
 */
function toValue(out, hint) {
  if (out === undefined || out === null) return null;
  if (typeof out === 'number') return make(out, {});
  if (isNumArrayLike(out)) {
    if (Array.isArray(out.shape) && out.shape.length) return make(out, specOf(out));
    if (hint && hint.data && hint.data.length === out.length)
      return make(out, { shape: hint.shape, dims: hint.dims, coords: hint.coords });
    return make(out, { shape: [out.length] });
  }
  if (out.data !== undefined) return out;          // 已经是值
  return make(out, {});
}

// 轴语法：'ch=12' | 'ch' | '12' | '*' | 'ch=*'
function parseAxis(p) {
  p = String(p).trim();
  if (p === '' || p === '*') return { name: null, size: null };
  let m = /^([A-Za-z_]\w*)\s*=\s*(\*|\d+)$/.exec(p);
  if (m) return { name: m[1], size: m[2] === '*' ? null : Number(m[2]) };
  if (/^\d+$/.test(p)) return { name: null, size: Number(p) };
  if (/^[A-Za-z_]\w*$/.test(p)) return { name: p, size: null };
  return null;
}
// '[ch=12, t=*]' → { axes:[{name,size},…] }；不是括号语法返回 null
function parseShapeSpec(spec) {
  if (typeof spec !== 'string') return null;
  const m = /^\s*\[(.*)\]\s*$/.exec(spec);
  if (!m) return null;
  const body = m[1].trim();
  if (!body) return { axes: [] };                 // '[]' = 标量
  const axes = [];
  for (const p of body.split(',')) {
    const ax = parseAxis(p);
    if (!ax) return null;
    axes.push(ax);
  }
  return { axes };
}

function shapeOk(v, shape) {
  if (!shape || shape === 'any') return true;
  const data = (v && v.data !== undefined && !isNumArrayLike(v)) ? v.data : v;   // 值 → 投影；数组原样
  if (shape === 'scalar') return typeof data === 'number';
  if (shape === 'num[]') return isNumArrayLike(data);
  if (shape === 'pcm') return isNumArrayLike(data) && data.length > 0;
  const mv = SHAPE_RE_VEC.exec(shape);
  if (mv) return isNumArrayLike(data) && data.length === Number(mv[1]);

  const spec = parseShapeSpec(shape);               // L2：[ch=12, t=*]
  if (spec) {
    if (!spec.axes.length) return typeof data === 'number';
    if (!isNumArrayLike(data)) return false;
    const s = specOf(v);
    if (!s || !s.shape || s.shape.length !== spec.axes.length) return false;
    if (numel(s.shape) !== data.length) return false;   // shape 与 length 自洽
    for (let i = 0; i < spec.axes.length; i++) {
      const ax = spec.axes[i];
      if (ax.size !== null && s.shape[i] !== ax.size) return false;
      if (ax.name !== null && s.dims && s.dims[i] !== ax.name) return false;   // 有名字才比名字
    }
    return true;
  }
  return true;                       // 不认识的形状名 → 不拦
}

function describe(v) {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'number') return 'number';
  if (v && typeof v === 'object' && v.data !== undefined && !isNumArrayLike(v)) {
    if (typeof v.data === 'number') return 'number';
    const name = (v.data.constructor && v.data.constructor.name) || 'array';
    const sh = v.shape ? `[${v.shape.join(',')}]` : String(v.data && v.data.length);
    return `${name}${sh}${v.dims ? '(' + v.dims.join(',') + ')' : ''}`;
  }
  if (typeof v === 'object' && typeof v.length === 'number') {
    const s = specOf(v) || { shape: [v.length], dims: null };
    const name = (v.constructor && v.constructor.name) || 'array';
    return `${name}[${s.shape.join(',')}]${s.dims ? '(' + s.dims.join(',') + ')' : ''}`;
  }
  return typeof v;
}

/* ---------- 数值容器：跟着输入的类型走，不偷偷降精度 ---------- */
function allocLike(a, n) {
  if (a instanceof Float64Array) return new Float64Array(n);
  if (a instanceof Float32Array) return new Float32Array(n);
  if (Array.isArray(a)) return new Array(n);
  return new Float64Array(n);        // 认不出来就按双精度来（宁可更准）
}

function copyOf(a) {
  if (!isNumArrayLike(a)) throw new Error(`期望数组输入，实际 ${describe(a)}`);
  let c;
  if (a instanceof Float64Array) c = a.slice();
  else if (a instanceof Float32Array) c = a.slice();
  else if (Array.isArray(a)) c = a.slice();
  else {
    c = allocLike(a, a.length);
    for (let i = 0; i < a.length; i++) c[i] = a[i];
  }
  return copyShape(a, c);          // 副本必须带上 shape/dims，否则维度信息在这层丢
}

/* ---------- 适配器：模块的"写法" → 运行时唯一的调用约定 ----------
 * plain  : f(fs) → value                    自己读 fs、自己返回（TopK 这类）
 * scalar : f(x, p, fs) → number             逐元素映射，循环由这里代劳
 * vector : f(a, p, fs) → void|array         整条一起看，可就地改写 a
 * sink   : f(fs, p) → void                  只产生副作用（写端口），输出=输入
 */
const ADAPTERS = {
  plain: (mod, args) => (typeof mod === 'function')
    ? (fs) => mod(fs)
    : (fs) => mod.f(fs, args, fs),

  scalar: (mod, args) => (fs) => {
    const a = fs.INPUT;
    const n = a.length;
    const o = allocLike(a, n);
    for (let i = 0; i < n; i++) o[i] = mod.f(a[i], args, fs);
    return copyShape(a, o);          // 逐元素映射：形状随输入
  },

  vector: (mod, args) => (fs) => {
    const a = copyOf(fs.INPUT);      // 不污染上游：旧 OPS 的 f 会就地改写
    const r = mod.f(a, args, fs);
    return r === undefined ? a : r;
  },

  sink: (mod, args) => (fs) => { mod.f(fs, args); return fs.INPUT; },
};

/* ---------- 抽头：每级输出的最近 N 帧（给画布 / 走势图） ---------- */
function tapPush(fs, b, v) {
  const cap = b.tapCap;
  if (!cap) return;
  if (typeof v === 'number') {
    if (!b.win) b.win = WIN(fs, b.key + '/tap', { domain: 'frame', cap });
    wPush(b.win, fs, v);
    return;
  }
  if (!isNumArrayLike(v)) return;
  const n = v.length;
  if (!b.hist || b.hist.n !== n) {
    b.hist = { n, cap, buf: new Float64Array(n * cap), head: 0, count: 0 };
  }
  const h = b.hist;
  h.buf.set(v, h.head * h.n);
  h.head = (h.head + 1) % h.cap;
  if (h.count < h.cap) h.count++;
}

// 从最老到最新读出某一级的输出历史（数组模式下第 k 帧的第 i 个元素）
function tapHistory(b, out) {
  if (b.win) return wRead(b.win, out);
  const h = b.hist;
  if (!h) return null;
  const total = h.count * h.n;
  const a = out && out.length >= total ? out : new Float64Array(total);
  for (let k = 0; k < h.count; k++) {
    const src = ((h.head - h.count + k) % h.cap + h.cap) % h.cap;
    for (let i = 0; i < h.n; i++) a[k * h.n + i] = h.buf[src * h.n + i];
  }
  a.count = h.count; a.n = h.n;
  const sp = b.lastSpec;                       // 与输入历史同口径：['t', …帧轴]
  if (sp && sp.shape) {
    a.shape = [h.count].concat(sp.shape);
    a.dims = ['t'].concat(sp.dims || sp.shape.map((_, i) => String(i)));
  }
  return a;
}

/* ---------- 输入历史：每级最近 N 帧的「输入」（对称于输出抽头） ----------
 * 算子层看不到表、也拿不到时间轴（runProgram 每次只喂一帧），跨时间算子只能自己攒。
 * 这里把"自己攒"做成框架能力：每级自动记最近 N 帧输入，算子经只读的 fs.FN_IN 访问。
 * 口径与输出抽头一致（n×cap 环形、老→新读出），冷启动 count<cap 时按已到帧返回。
 * 只读是约定：at()/latest() 返回环上 subarray 视图，算子不得写（写了会污染后续帧）。
 */
function inTapPush(t, a) {
  if (!t.cap || !isNumArrayLike(a)) return;       // 未开启 / 标量输入：不记
  const n = a.length;
  if (!t.buf || t.n !== n) {                      // 长度变了 → 重开（与 Lowpass 同策略）
    t.n = n; t.buf = new Float64Array(n * t.cap); t.head = 0; t.count = 0;
  }
  t.frameDims = dimsOf(a);                        // 记下每帧命名轴，供 at()/read() 还原二维 shape
  t.frameShape = shapeOf(a);
  t.buf.set(a, t.head * t.n);
  t.head = (t.head + 1) % t.cap;
  if (t.count < t.cap) t.count++;
}

function inFrameAt(t, age) {                      // age=0 最新；返回该帧只读视图（带命名轴），越界 null
  if (!t.n || age < 0 || age >= t.count) return null;
  const start = (((t.head - 1 - age) % t.cap) + t.cap) % t.cap;
  const v = t.buf.subarray(start * t.n, start * t.n + t.n);
  v.shape = (t.frameShape || [t.n]).slice();
  if (t.frameDims) v.dims = t.frameDims.slice();
  return v;
}

function inFrameRead(t, out) {                    // 老→新：dims ['t', …帧轴]，shape [count, …帧shape]
  const total = t.count * t.n;
  const a = (out && out.length >= total) ? out : new Float64Array(total);
  for (let k = 0; k < t.count; k++) {
    const src = (((t.head - t.count + k) % t.cap) + t.cap) % t.cap;
    for (let i = 0; i < t.n; i++) a[k * t.n + i] = t.buf[src * t.n + i];
  }
  a.count = t.count; a.n = t.n;
  const fshape = t.frameShape || [t.n];
  a.shape = [t.count].concat(fshape);
  a.dims = ['t'].concat(t.frameDims || fshape.map((_, i) => String(i)));
  return a;
}

/* ---------- 绑定：模块 + 实例 → bound ---------- */
function bindFn(mod, inst) {
  inst = inst || {};
  if (!mod || (typeof mod !== 'function' && typeof mod.f !== 'function'))
    throw new Error('bindFn: 模块必须是函数本体，或带 f() 的模块对象');
  const id = mod.id || mod.name || 'fn';
  const key = inst.key || id;
  const kind = mod.kind || 'plain';

  // 参数：schema 默认值兜底 + 实例覆盖。args 是**同一个对象**，
  // 所以调参只需改 args 的字段，不用重新编译整条链。
  // 未在 schema 里声明的实参也放行 —— 接线载荷（子程序引用、寄存器名）不是 UI 可调参数，
  // 但同样要从实例传到模块里。声明过的再用默认值补齐。
  const args = Object.assign({}, inst.args || {});
  for (const p of (mod.paramSchema || [])) {
    // 兼容两套写法：新 schema 用 name/default，旧 OPS / UI 用 key/def
    const pname = p.name || p.key;
    if (!pname || args[pname] !== undefined) continue;
    args[pname] = (p.default !== undefined ? p.default : p.def);
  }

  // 适配器在编译期定型（它闭包住 args），运行期只做一次调用
  const call = (ADAPTERS[kind] || ADAPTERS.plain)(mod, args);

  // 端口：描述符（wired/pin，编译期定死）与数据（value，运行期写）分两个槽。
  // 运行期不再判 wired —— 线接没接不会在帧内变，判一次就够。
  const ports = Object.create(null);
  const swi = Object.create(null);
  for (const name of Object.keys(mod.copyOutSchema || {})) {
    const cs = mod.copyOutSchema[name];
    ports[name] = {
      wired: !!(inst.wired && inst.wired[name]),
      value: undefined,
      pin: cs.defaultPin,
      conflictPolicy: cs.conflictPolicy,
    };
    swi[name] = {
      enabled: (inst.switches && inst.switches[name] !== undefined)
        ? !!inst.switches[name]
        : !!cs.defaultEnabled,
    };
  }

  const inShape = (mod.io && mod.io.in) || 'any';
  const outShape = (mod.io && mod.io.out) || 'any';
  const tapCap = inst.tap === undefined ? 0 : inst.tap;

  // 输入历史（对称于输出抽头）：跨时间算子经 fs.FN_IN 只读拿到"本级最近 N 帧输入"，
  // 不必各自 WIN/BUF 攒帧 —— 对齐、预热、长度变化统一在这里处理。
  const inCap = inst.inTap === undefined ? 0 : (inst.inTap | 0);
  const inTap = { n: 0, cap: inCap, buf: null, head: 0, count: 0 };
  const IN = {
    get count() { return inTap.count; },                 // 已到帧数（<= cap）
    get n() { return inTap.n; },                         // 每帧长度
    get cap() { return inTap.cap; },
    // 该历史的权威轴名：['t', …帧轴]。帧轴名来自最近一帧的输入值（页面按 Buffer 的 dims 盖的），
    // 所以算子可以据此把"沿哪根轴操作"做成参数，而不用写死 'ch'/'t'。
    get dims() { return ['t'].concat(inTap.frameDims || [String(inTap.n)]); },
    at: (age) => inFrameAt(inTap, age),                  // age=0 最新；只读视图（subarray）
    latest: () => inFrameAt(inTap, 0),
    read: (out) => inFrameRead(inTap, out),              // 老→新 扁平读出（count×n）
  };

  function bound(fs) {
    fs.FN_IN = IN;                               // 本级输入历史（含当前帧；cap=0 时 count 恒 0）
    inTapPush(inTap, fs.INPUT);                  // 旁路也照推，帧号不对齐会串窗

    // 输入值：fs.VALUE 是上一级留下的值；只有"就是同一个数组"才认（跨帧/跨链不会串）。
    const prev = fs.VALUE;
    const inVal = (prev && prev.data === fs.INPUT) ? prev : toValue(fs.INPUT, null);

    if (inst.on === false) {                     // 停用 = 旁路：这一级的"出图"仍等于上一级
      bound.last = fs.INPUT;                     // 抽头也照记，画布上不会出现空洞
      tapPush(fs, bound, fs.INPUT);
      fs.VALUE = inVal;
      return fs.INPUT;
    }

    fs.FS_ARGS = args;
    fs.FN_SWITCHES = swi;
    fs.DSP_PORTS = ports;
    fs.FN_KEY = key;                             // 资源 key 的命名空间：WIN(fs, key+'/env', …)

    // 入口形状校验：io.in 对不上就旁路并记 fs.ERROR。
    // 停用级不校验（它就是直通），报错级同样不重复报。
    if (!shapeOk(inVal, inShape)) {
      bound.errors++;
      fs.ERROR = { key, id, msg: `输入形状不符：期望 ${inShape}，实际 ${describe(inVal)}` };
      fs.VALUE = inVal;
      return fs.INPUT;
    }

    let out;
    try {
      out = call(fs);
    } catch (e) {
      bound.errors++;
      fs.ERROR = { key, id, msg: String((e && e.message) || e) };
      fs.VALUE = inVal;                          // 出错 = 旁路，让后面的链继续跑
      return fs.INPUT;
    }
    if (out === undefined) out = fs.INPUT;       // sink 类没返回值

    // 出口搬运规则在 toValue 里（同长度自动继承、显式 shape 优先、长度变了不乱盖）
    const v = toValue(out, inVal);
    if (!shapeOk(v, outShape)) {
      bound.errors++;
      fs.ERROR = { key, id, msg: `输出形状不符：期望 ${outShape}，实际 ${describe(v)}` };
      fs.VALUE = inVal;
      return fs.INPUT;
    }
    const data = project(v);                     // 投影回数组喂下一级；spec 一并盖上
    fs.VALUE = v;
    bound.lastSpec = { shape: v.shape, dims: v.dims, coords: v.coords };
    bound.last = data;
    tapPush(fs, bound, data);
    return data;
  }

  // 暴露给编辑器 / 调试
  bound.id = id;
  bound.key = key;
  bound.kind = kind;
  bound.args = args;
  bound.ports = ports;
  bound.switches = swi;
  bound.last = undefined;
  bound.errors = 0;
  bound.tapCap = tapCap;
  bound.inTap = inTap;
  bound.mod = mod;
  return bound;
}

/* ---------- 编译：实例列表 → processor ----------
 * 注意 functions 是**工厂**，DSPRun 每帧会调它；
 * 绑定必须在这里一次做完，绝不能放进工厂里 —— 那样端口/开关状态会每帧被重置。
 */
function compileProcessor(insts, path, opts) {
  opts = opts || {};
  const name = path || 'proc';
  const warnings = [];
  const list = [];

  (insts || []).forEach((it, i) => {
    // 输入历史开关：显式 inst.inTap > 全局 opts.inTapCap > 模块 needsFrames 时用窗长 opts.winCap。
    // 默认 0（关）= 不给算子攒帧，零开销；跨时间算子用 needsFrames 自声明。
    let inTap = (it.inst && it.inst.inTap);
    if (inTap === undefined) {
      if (opts.inTapCap !== undefined) inTap = opts.inTapCap;
      else if (it.mod && it.mod.needsFrames) inTap = opts.winCap || 64;
      else inTap = 0;
    }
    const inst = Object.assign({}, it.inst, {
      key: (name) + '.' + i,
      tap: (it.inst && it.inst.tap) !== undefined ? it.inst.tap : (opts.tapCap || 0),
      inTap: inTap,
    });
    if (it.inst && it.inst.key) inst.key = it.inst.key;     // 允许调用方显式指定（移动位置不丢状态）
    try {
      const bound = bindFn(it.mod, inst);
      // 逐级计时：Proxy apply 包一层 EMA（α=0.1），耗时记在 bound.perfMs / bound.perfN 上。
      // 属性读取原样转发到 bound —— 上层的 taps / last / errors 等读法不受影响；
      // 延迟明细表按级报"哪一级、哪个算子、住在哪个 .js"就靠 bound.id / bound.mod.srcFile。
      const timed = new Proxy(bound, {
        apply(target, thisArg, args) {
          const t0 = performance.now();
          try { return Reflect.apply(target, thisArg, args); }
          finally {
            const dt = performance.now() - t0;
            target.perfMs = target.perfMs == null ? dt : target.perfMs + 0.1 * (dt - target.perfMs);
            target.perfN = (target.perfN || 0) + 1;
          }
        },
      });
      list.push(timed);
    } catch (e) {
      warnings.push(`第 ${i} 级绑定失败：${(e && e.message) || e}`);
    }
  });

  return {
    name,
    functions: () => list,        // 稳定的数组：不重建 bound，端口/窗口状态得以跨帧保留
    instances: list,
    warnings,
  };
}

/* ---------- 从「旧 card 结构」编译：{ stages:[{id,on,p}] } ----------
 * 这是改造现有 cards 的唯一入口 —— 一份 Modules/My Modules 的 JSON 进来，
 * 出去的 processor 就能直接塞进 DSP_ARR。
 */
function compileChart(card, path, opts) {
  const stages = (card && card.stages) || [];
  const insts = [];
  const unknown = [];
  for (const st of stages) {
    if (!st || typeof st.id !== 'string') continue;
    const mod = getFunction(st.id);
    if (!mod) { unknown.push(st.id); continue; }         // 未知算子：跳过，记一笔
    insts.push({
      mod,
      inst: { on: st.on !== false, args: st.p || {}, switches: st.switches, wired: st.wired },
    });
  }
  const proc = compileProcessor(insts, path || (card && (card.id || card.title)) || 'chart', opts);
  if (unknown.length) proc.warnings.push(`未知算子：${unknown.join(', ')}`);
  proc.card = card;
  return proc;
}

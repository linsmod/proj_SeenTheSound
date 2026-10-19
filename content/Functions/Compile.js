'use strict';

/* ============================================================
 * 编译层：把「模块 + 实例配置」编译成 DSPRun 认的 processor.functions
 *
 *   模块  mod  = 函数本体 + 元数据（id / kind / io / paramSchema / copyOutSchema）
 *   实例  inst = { on, args, switches, wired, inTap, key }
 *   产物  bound = (fs) => array        ← 运行时唯一认的签名（数组 = 值的投影）
 *
 * 这一层负责五件事：
 *   1) 适配：scalar / vector / plain / sink 四种写法统一成 (fs)=>value
 *   2) 注入：参数默认值、端口描述符与数据槽、实例命名空间 fs.FN_KEY、只读输入历史 fs.FN_IN
 *   3) 校验：输出形状（io）对不上就旁路并记 fs.ERROR，不炸整帧
 *   4) **值契约**：形状/轴名随值流动（见下）
 *
 * ---------- 值契约（L2 命名轴）----------
 * 值 = { data, ax }（make()），数组只是它的投影（ax 经 WeakMap 挂在数组上）。
 * 算子照旧拿数组、照旧 a[i]；改形状就显式盖章（stampAx）。
 * 出口搬运规则只有一条，集中在 toValue()：
 *   自带 shape → 尊重 ｜ 与输入同长度且无 shape → 继承输入 ｜ 长度不同 → 不乱盖
 * 于是"造新数组就丢轴名"这件事在结构上不再可能发生。
 *
 * specOf() 是统一读取口径，认两种来源：值 / 盖过轴的数组（页面→链的运输）。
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

/* ---------- io 契约 ----------
 * 见 ioOk()：约束是 { rank / axis / size / scalar } 数据对象，缺省 = 不约束。
 */

function isNumArrayLike(v) {
  return !!v && typeof v === 'object' && typeof v.length === 'number';
}

/* ---------- 命名轴 Axes：一条轴记录说清"哪根轴、多长、叫什么行" ----------
 * Axes = [ { name, size, labels }, … ]；不传 ax = 按一维无轴名推断。
 * 旧的 shape/dims/coords 三条平行数组合成这一条：轴名与长度天生同位，
 * 不可能再出现"dims 有 2 根、shape 只有 1 个"这种对不上的状态。
 *
 * 载体是 WeakMap 而不是往数组上挂字段：数组保持干净（能直接进 TypedArray
 * 视角），轴随数组一起被 GC，也不会有人绕过 stampAx 手写 .shape。
 */
const AX_OF = new WeakMap();          // data(数组) → Axes

function ax(name, size, labels) {
  return {
    name: (name == null || name === '') ? String(size) : String(name),
    size: size,
    labels: labels || null,
    anon: (name == null || name === ''),        // 没给名字 = 无名轴（比轴名时跳过它）
  };
}
// 构造并校验：行名条数必须等于轴长（行名错位是这类系统最难查的一类错）
function axes(list) {
  for (const a of list) {
    if (!(typeof a.size === 'number' && a.size >= 0))      // 0 合法（空帧 / 还没攒够的表）
      throw new Error(`axes: 轴 ${a.name} 的长度非法：${a.size}`);
    if (a.labels && a.labels.length !== a.size)
      throw new Error(`axes: 轴 ${a.name} 的行名 ${a.labels.length} 条 ≠ 轴长 ${a.size}`);
  }
  return list.slice();
}
function axis1(name, size, labels) { return axes([ax(name, size, labels)]); }
// 12 音级轴的行名就是音名 —— **行名属于这根轴**，不属于 view。
// 音名表由页面提供（缓冲注册时页面还没跑起来），所以从参数进来。
function withPitchLabels(a, notes) {
  if (!a || !a[0] || a[0].labels || !notes) return a;
  return (a[0].name === 'ch' && a[0].size === notes.length)
    ? axes([ax(a[0].name, a[0].size, notes)].concat(a.slice(1)))
    : a;
}
function numel(a) { let n = 1; for (let i = 0; i < a.length; i++) n *= a[i].size; return n; }
function axNames(a) { return a ? a.map((x) => x.name) : []; }
// 轴长为准：轴上标的 size 与数据实际长度对不上就直接喊，不留到渲染时才崩
function axCheck(a, data) {
  if (a && numel(a) !== data.length)
    throw new Error(`轴 [${a.map((x) => x.name + '=' + x.size)}] 与长度 ${data.length} 不符`);
  return a;
}

const DEF_AX = new Map();             // 长度 → 一维无名轴（默认值，按长度缓存）
function defaultAx(n) {
  let a = DEF_AX.get(n);
  if (!a) { a = axis1(null, n); DEF_AX.set(n, a); }
  return a;
}

function axOf(data) {
  return (data && typeof data === 'object') ? (AX_OF.get(data) || null) : null;
}
// 给数组盖轴（不改数据）；返回原数组，便于链式
function stampAx(data, a) {
  if (data && typeof data === 'object') AX_OF.set(data, a);
  return data;
}
// 复制值时轴必须一起带，否则维度信息在复制处丢失
function copyAx(src, dst) {
  const a = axOf(src);
  return (a && dst && typeof dst === 'object') ? stampAx(dst, a) : dst;
}

/* ---------- 值：一等契约 { data, ax } ----------
 * 算子与渲染拿到的是**值**；数组只是它的投影（data）。所有"造新值"的路径都过
 * make()/toValue()，轴不可能再漏搬 —— 这是把维度从"谁记得谁 copy"变成契约的关键。
 *
 * 两种读取口径统一到 specOf()：值对象 / 盖过轴的数组（页面→链的运输）。
 * 算子仍然拿数组（fs.INPUT、a），可以照旧 a[i]；想改形状就显式盖章。
 */
function make(data, a) {
  if (typeof data === 'number') return { data: data, ax: null };
  if (!isNumArrayLike(data)) return { data: data, ax: a || null };
  return { data: data, ax: axCheck(a || defaultAx(data.length), data) };
}

// 统一读取：值 / 数组（盖过轴的运输口径）
function specOf(x) {
  if (x == null) return null;
  if (typeof x === 'number') return { ax: null };
  if (x.data !== undefined && !isNumArrayLike(x)) return { ax: x.ax || null };
  if (isNumArrayLike(x)) return { ax: AX_OF.get(x) || defaultAx(x.length) };
  return null;
}

// 投影回数组（轴一并带过去，页面→链的运输口径靠它）
function project(v) {
  if (v == null) return v;
  if (v.data === undefined) return v;              // 已经是数组
  // 轴上的行名（12 音级的 C…B）也随投影走 —— 只搬长度的话，
  // 行名到渲染器那一层就断了（渲染器只认 ax[0].labels）
  if (isNumArrayLike(v.data) && v.ax) stampAx(v.data, v.ax);
  return v.data;
}

/* 出口搬运规则（唯一一条，不给绕过）：
 *   返回值自带轴            → 尊重（算子显式声明了形状）
 *   与输入同长度且没自带轴   → 自动继承输入的轴
 *   长度不同（改了形状）     → 不乱盖，交由算子自己盖章
 */
function toValue(out, hint) {
  if (out === undefined || out === null) return null;
  if (typeof out === 'number') return make(out, null);
  if (isNumArrayLike(out)) {
    const own = AX_OF.get(out);
    if (own) return make(out, own);                               // 尊重算子显式盖章
    if (hint && hint.data && hint.data.length === out.length)
      return make(out, hint.ax);                                  // 同长度 → 继承输入
    return make(out, null);                                        // 长度变了 → 不乱盖
  }
  if (out.data !== undefined) return out;          // 已经是值
  return make(out, null);
}

/* ---------- io 契约：约束是**数据**，不是字符串 ----------
 * io = { in: 约束, out: 约束 }；约束能写的就四样，都不写 = 不约束：
 *   { rank: N }        必须 N 根轴
 *   { axis: 'ch' }     帧内轴（**最后一根**）必须叫这个名字
 *   { size: N }        帧内轴必须正好 N 长
 *   { scalar: true }   必须是单个数字
 * 取"最后一根"而不是"第一根"：跨帧表恒为 ['t', …帧内轴]（IN.ax 口径），位置即语义。
 *
 * 为什么不写死长度：Lowpass/Rescale/Zscore 这类全是按 a.length 循环的，
 * 它们要的是"是音级轴"而不是"恰好 12 长"。把长度焊进名字（老写法 'vec12'）
 * 只会把同一种语义拆成两个说不清的约束；确实要卡长度时才写 size。
 */
function ioOk(v, io) {
  if (!io || typeof io !== 'object') return true;
  const data = (v && v.data !== undefined && !isNumArrayLike(v)) ? v.data : v;   // 值 → 投影；数组原样
  if (io.scalar) return typeof data === 'number';
  if (!isNumArrayLike(data)) return false;
  const s = specOf(v);
  const a = (s && s.ax) || defaultAx(data.length);
  if (io.rank != null && a.length !== io.rank) return false;
  if (io.axis != null || io.size != null) {
    const last = a[a.length - 1];
    // 没有名字就不比名字（比不出来的东西不能拿来拒）：无名轴（defaultAx 造的）照常放行，
    // 但 size 是轴上标着的，照比。挡错线靠的是**有名轴**对不上（bin 接进 ch 的算子）。
    if (io.axis != null && !last.anon && last.name !== io.axis) return false;
    if (io.size != null && last.size !== io.size) return false;
  }
  return true;
}

// 给人看的写法（报错信息 / 元数据视图共用一处口径）
function ioText(io) {
  if (!io || typeof io !== 'object') return '不限';
  if (io.scalar) return 'scalar';
  const p = [];
  if (io.rank != null) p.push(`rank=${io.rank}`);
  if (io.axis != null) p.push(`axis=${io.axis}`);
  if (io.size != null) p.push(`size=${io.size}`);
  return p.length ? p.join(', ') : '不限';
}

function describe(v) {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'number') return 'number';
  if (v && typeof v === 'object' && v.data !== undefined && !isNumArrayLike(v)) {
    if (typeof v.data === 'number') return 'number';
    const name = (v.data.constructor && v.data.constructor.name) || 'array';
    return `${name}${axStr(v.ax)}`;
  }
  if (typeof v === 'object' && typeof v.length === 'number') {
    const name = (v.constructor && v.constructor.name) || 'array';
    const s = specOf(v);
    return `${name}${axStr(s && s.ax)}`;
  }
  return typeof v;
}

// 人类可读的轴写法：Float64Array[12](ch) / Float64Array[12,250](ch,t)
function axStr(a) {
  if (!a || !a.length) return String(a ? '' : '');
  return `[${a.map((x) => x.size).join(',')}](${axNames(a).join(',')})`;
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
  return copyAx(a, c);               // 副本必须带上轴，否则维度信息在这层丢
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
    return copyAx(a, o);                // 逐元素映射：轴随输入
  },

  vector: (mod, args) => (fs) => {
    const a = copyOf(fs.INPUT);      // 不污染上游：旧 OPS 的 f 会就地改写
    const r = mod.f(a, args, fs);
    return r === undefined ? a : r;
  },

  sink: (mod, args) => (fs) => { mod.f(fs, args); return fs.INPUT; },
};

/* ---------- 输入历史：每级最近 N 帧的「输入」 ----------
 * 算子层看不到表、也拿不到时间轴（runProgram 每次只喂一帧），跨时间算子只能自己攒。
 * 这里把"自己攒"做成框架能力：每级自动记最近 N 帧输入，算子经只读的 fs.FN_IN 访问。
 * 环是 n×cap、老→新读出，冷启动 count<cap 时按已到帧返回。
 * 只读是约定：at()/latest() 返回环上 subarray 视图，算子不得写（写了会污染后续帧）。
 */
function inTapPush(t, a) {
  if (!t.cap || !isNumArrayLike(a)) return;       // 未开启 / 标量输入：不记
  const n = a.length;
  if (!t.buf || t.n !== n) {                      // 长度变了 → 重开（与 Lowpass 同策略）
    t.n = n; t.buf = new Float64Array(n * t.cap); t.head = 0; t.count = 0;
  }
  // 记下这一帧的轴，供 at()/read() 还原多维形状（无名轴按长度命名，规则只有一处）
  t.frameAx = axOf(a) || defaultAx(n);
  t.buf.set(a, t.head * t.n);
  t.head = (t.head + 1) % t.cap;
  if (t.count < t.cap) t.count++;
}

function inFrameAt(t, age) {                      // age=0 最新；返回该帧只读视图（带轴），越界 null
  if (!t.n || age < 0 || age >= t.count) return null;
  const start = (((t.head - 1 - age) % t.cap) + t.cap) % t.cap;
  const v = t.buf.subarray(start * t.n, start * t.n + t.n);
  return stampAx(v, t.frameAx || defaultAx(t.n));
}

// 读出整张表：时间轴 t 在最外层，帧内轴跟在后面（['t', …帧轴]）
function inFrameRead(t, out) {
  const total = t.count * t.n;
  const a = (out && out.length >= total) ? out : new Float64Array(total);
  for (let k = 0; k < t.count; k++) {
    const src = (((t.head - t.count + k) % t.cap) + t.cap) % t.cap;
    for (let i = 0; i < t.n; i++) a[k * t.n + i] = t.buf[src * t.n + i];
  }
  a.count = t.count; a.n = t.n;
  return stampAx(a, axes([ax('t', t.count)].concat(t.frameAx || defaultAx(t.n))));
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

  const inShape = (mod.io && mod.io.in) || null;
  const outShape = (mod.io && mod.io.out) || null;

  // 输入历史：跨时间算子经 fs.FN_IN 只读拿到"本级最近 N 帧输入"，
  // 不必各自 WIN/BUF 攒帧 —— 对齐、预热、长度变化统一在这里处理。
  const inCap = inst.inTap === undefined ? 0 : (inst.inTap | 0);
  const inTap = { n: 0, cap: inCap, buf: null, head: 0, count: 0 };
  const IN = {
    get count() { return inTap.count; },                 // 已到帧数（<= cap）
    get n() { return inTap.n; },                         // 每帧长度
    get cap() { return inTap.cap; },
    // 该历史的权威轴：['t', …帧轴]。帧轴来自最近一帧的输入值（页面按 Buffer 的轴盖的），
    // 所以算子可以据此把"沿哪根轴操作"做成参数，而不用写死 'ch'/'t'。
    get ax() { return axes([ax('t', inTap.count)].concat(inTap.frameAx || defaultAx(inTap.n))); },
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
      fs.VALUE = inVal;
      return fs.INPUT;
    }

    fs.FS_ARGS = args;
    fs.FN_SWITCHES = swi;
    fs.DSP_PORTS = ports;
    fs.FN_KEY = key;                             // 资源 key 的命名空间：WIN(fs, key+'/env', …)

    // 入口形状校验：io.in 对不上就旁路并记 fs.ERROR。
    // 停用级不校验（它就是直通），报错级同样不重复报。
    if (!ioOk(inVal, inShape)) {
      bound.errors++;
      fs.ERROR = { key, id, msg: `输入形状不符：期望 ${ioText(inShape)}，实际 ${describe(inVal)}` };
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
    if (!ioOk(v, outShape)) {
      bound.errors++;
      fs.ERROR = { key, id, msg: `输出形状不符：期望 ${ioText(outShape)}，实际 ${describe(v)}` };
      fs.VALUE = inVal;
      return fs.INPUT;
    }
    const data = project(v);                     // 投影回数组喂下一级；spec 一并盖上
    fs.VALUE = v;
    bound.lastSpec = v;                 // 这一级最后一次成功的输出值（页面据此给参数面板推轴）
    return data;
  }

  // 暴露给编辑器 / 调试
  bound.id = id;
  bound.key = key;
  bound.kind = kind;
  bound.args = args;
  bound.ports = ports;
  bound.switches = swi;
  bound.errors = 0;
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

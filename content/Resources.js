'use strict';

/* ============================================================
 * Resources —— 资源注册表（内容真相的统一身份层）
 *
 * 为什么有这一层：左栏那棵树是**资源管理器**，不是文件管理器。
 * 树里的节点有三种来源，磁盘只是其中一种：
 *   · 实体文件   content/My Modules/x.json、content/Functions/Lowpass.js
 *   · 实体+片段  content/Functions/Lowpass.js#lowpass（模块在磁盘上，'#lowpass' 不是）
 *   · 纯虚拟     OPS 里的算子、ChartRenderers 里的渲染器（磁盘上根本没有对应文件）
 * 所以**路径不是通用身份**，只是 file: 这个 scheme 的一个字段。全站改用一种 uri：
 *
 *   file:content/My Modules/untitled.json      磁盘内容
 *   fn:Lowpass.js#lowpass                   算子（实体文件 + 片段）
 *   fn:Lowpass.js                           算子源码文件本体（只读源码）
 *   ctl:NumberBox   buf:sfm.flatness
 *   view:dsplistview rdr:line               纯虚拟
 *
 * 五个注册表（Functions / UIControls / Buffers / Views / Renderers）原来各写一份
 * "我住在哪个 .js"（srcFile）、页面再把同一份目录名单手抄进 SRC_DIRS 与服务端的
 * SRC_TREE_DIRS，把归属查找手抄进 mergedTree.srcChildren —— 同一套抽象抄了五遍。
 * 这里把"一个资源从哪来、叫什么、住在哪、开什么视图"收成一份声明式注册：
 *
 *   Resources.register({
 *     scheme: 'fn', label: '算子', srcDir: 'content/Functions/',
 *     list: () => Object.values(OPS),      // → [{ id, label, srcFile }…]
 *     get: (id) => OPS[id] || null,       // 注册表本体，给元数据视图用
 *     entityView: 'srcview',               // .js 文件本体：只读源码
 *     memberView: 'fnview',                #片段：算子元数据视图
 *   })
 *
 * 与各注册表的分工：**它们只管注册**（registerFunction / registerControl /
 * registerBuffer / registerView / ChartRenderers.register，还各自记 srcFile）；
 * 本层只管**怎么寻址、怎么归属、怎么落到一个视图**，不碰任何注册表内部结构。
 * 所以想加第六类资源（着色器 / 布局 / 数据集…），写一个 register 就行，
 * 不用再往页面或服务端加名单。
 *
 * 依赖：必须在五个注册表都载入之后 <script> 引入（各 list() 都是惰性闭包，
 * 但 scheme 声明要能立刻对上 srcDir）。dsp-lab.html 在 Views 那批之后引本文件。
 * ============================================================ */

(function () {
    const R = (window.Resources = window.Resources || {});

    const PROVIDERS = new Map();
    // uri 前缀：'<scheme>:' 开头才算显式 scheme，其余一律当 file:（老写法的裸写法还能用）
    const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/;
    const DEFAULT_SCHEME = 'file';
    // 磁盘表示的通用投影：key 里除 [A-Za-z0-9._-] 外的字符全换成 _。
    // **幂等**是硬要求 —— 快照这类"由 key 推导出的衍生资源"，文件名必须是 key 的纯函数：
    // 拿已经投影过的名字再投影一次必须还是同一个名字，否则每过一轮就多挂一层后缀。
    const SLUG_RE = /[^A-Za-z0-9._-]+/g;
    // 投影前先剥掉这一类资源自己挂过的后缀。快照挂 .png（旁挂数据是 .png → .json），
    // 于是 'content/My Modules/x.json' 与 'content_My_dsps_x.json.png' 投影出同一个名字，
    // 反复投影不再增长。键里本来带的 .json 是身份的一部分，这里一并剥掉换取干净且稳定的名字。
    const DERIVED_SUFFIX_RE = /\.(?:png|json)$/i;
    // 快照的落点：路由前缀 + 文件名白名单（与 server.py 的 SHOT_NAME_RE 同口径）
    const SHOT_ROUTE = '/api/shots/';
    const SHOT_URL_RE = /^\/api\/shots\/[A-Za-z0-9._-]+\.png$/;
    const shotName = (key) => key.replace(DERIVED_SUFFIX_RE, '').replace(SLUG_RE, '_') + '.png';

    /* ---------- 注册 ---------- */

    R.register = function (def) {
        if (!def || !def.scheme) throw new Error('Resources.register: 需要 scheme');
        if (PROVIDERS.has(def.scheme)) throw new Error('Resources.register: scheme 重复注册 ' + def.scheme);
        const isDerived = !!def.derived;      // 衍生资源：身份是 key，磁盘表示由 fileNameOf 算出来
        PROVIDERS.set(def.scheme, {
            scheme: def.scheme,
            label: def.label || def.scheme,
            srcDir: def.srcDir || '',          // '' = 纯虚拟，不挂在任何 .js 下
            list: typeof def.list === 'function' ? def.list : (() => []),
            get: typeof def.get === 'function' ? def.get : (() => null),
            exists: typeof def.exists === 'function' ? def.exists : null,   // 只问"实体路径"（无片段）
            entityView: def.entityView || '',  // .js 本体开什么视图
            memberView: def.memberView || '',  // 带 # 片段的虚拟叶子开什么视图
            suffix: def.suffix || '',          // 虚拟叶子的显示后缀（'（控件）'）；算子不用分所以留空
            derived: isDerived,
            noPane: !!def.noPane,            // 能否作为标签打开（快照被画到画布上，不是给人翻的）
            fileNameOf: typeof def.fileNameOf === 'function' ? def.fileNameOf : null,
            read: typeof def.read === 'function' ? def.read : null,
            accepts: typeof def.accepts === 'function' ? def.accepts : null,   // 存档里那条地址还算不算数
        });
        return def.scheme;
    };

    R.schemes = () => Array.from(PROVIDERS.keys());
    R.providers = () => Array.from(PROVIDERS.values());
    R.provider = (scheme) => PROVIDERS.get(scheme) || null;

    // 谁拥有这条磁盘路径：落在某个 provider 的 srcDir 下就是它的（注册表模块都是平铺的一个 .js）
    function ownerOf(path) {
        for (const p of PROVIDERS.values()) {
            if (!p.srcDir || !path.startsWith(p.srcDir)) continue;
            const name = path.slice(p.srcDir.length);
            if (name && name.indexOf('/') < 0) return p;
        }
        return null;
    }

    /* ---------- uri 寻址 ----------
     * parse 走"第一个冒号"，且要求冒号前是已注册 scheme —— 否则整串当路径，再按 srcDir
     * 认它的归属 provider：'content/Functions/Lowpass.js#lowpass' 这种没写前缀的老 key
     * 照样解析成 fn 的成员。也就是说**前缀是可省的**：写了就以它为准（要跨 provider 寻址时用），
     * 不写就按磁盘位置反推 —— 存档里的既有 key 因此原样可用。 */

    R.parse = function (key) {
        if (typeof key !== 'string' || !key) return null;
        const m = SCHEME_RE.exec(key);
        if (m && PROVIDERS.has(m[1])) {
            const rest = key.slice(m[0].length);
            const h = rest.indexOf('#');
            const frag = h > 0 ? rest.slice(h + 1) : '';
            return { scheme: m[1], path: h > 0 ? rest.slice(0, h) : rest, fragment: frag };
        }
        const h = key.indexOf('#');
        const path = h > 0 ? key.slice(0, h) : key;
        const owner = ownerOf(path);
        return {
            scheme: owner ? owner.scheme : DEFAULT_SCHEME,
            path,
            fragment: h > 0 ? key.slice(h + 1) : '',
        };
    };

    R.format = function (res) {
        if (!res || !res.scheme) return '';
        const base = res.scheme + ':' + (res.path || '');
        return res.fragment ? base + '#' + res.fragment : base;
    };

    // 页面里最常见的一种 uri：文件 + 可选片段（'Lowpass.js' / 'Lowpass.js#lowpass'）
    R.uri = (scheme, path, fragment) => R.format({ scheme, path, fragment });

    /* ---------- 磁盘表示 ----------
     * 一类资源的"落盘叫什么"是它自己的策略，不该散在调用点各拼一遍 ——
     * 快照就吃过这个亏：文件名由 key 直接拼、不幂等，每过一轮多挂一层后缀
     * （…untitled-3.json → …json.png → …json.json.json → …json.json.json.json）。
     *
     * fileNameOf 只对 **derived**（衍生资源：身份是某个 key，字节另存）有意义：
     *   快照 shot:content/My Modules/x.json → content_My_dsps_x.png
     * 普通内容（file:）的身份就是磁盘路径，fileNameOf 缺省返回 ''（"没有第二份磁盘表示"）。
     * 投影必须幂等：同一个 key 无论投影几次都得到同一个名字。 */
    R.fileNameOf = function (key) {
        const res = R.parse(key);
        if (!res) return '';
        const prov = R.provider(res.scheme);
        if (!prov || !prov.derived) return '';
        if (prov.fileNameOf) return prov.fileNameOf(res.path);
        return res.path.replace(DERIVED_SUFFIX_RE, '').replace(SLUG_RE, '_');
    };

    /* ---------- 取字节 ----------
     * read 返回一个**地址**（URL），不是内容本身：PNG / 大 JSON 都该由浏览器直接取，
     * 在这里解一遍纯属浪费。provider 没给 read → 返回 ''，调用方走"取不到"的分支。 */
    R.read = function (key) {
        const res = R.parse(key);
        if (!res) return '';
        const prov = R.provider(res.scheme);
        return prov && prov.read ? (prov.read(res.path, res.fragment) || '') : '';
    };

    /* 存档 / 外部传来的地址还算不算数这一类判断，同样归 provider：
     * 只认"我们自己会生成的地址"太严 —— 命名规则改过一次（去掉重复后缀）之后，
     * 老存档里那些旧名的快照会被整批丢掉。所以 accepts 放宽到"这一类资源的合法地址"，
     * 具体宽到哪由 provider 自己定，页面不硬编码路由前缀。 */
    R.accepts = function (key, url) {
        const res = R.parse(key);
        if (!res || typeof url !== 'string' || !url) return false;
        const prov = R.provider(res.scheme);
        return prov && prov.accepts ? !!prov.accepts(url, res.path, res.fragment) : url === R.read(key);
    };

    /* ---------- 解析 ----------
     * resolve 是全站**唯一**的取内容入口，也是"归一化"这条契约的落点：
     * 返回值里的 raw / srcFile / label 一律有值，调用方不需要再写 `&& x.stages` 这种兜底。
     *
     * 实体 vs 片段是同一把钥匙的两个朝向：**path 认实体（磁盘上那个东西），
     * fragment 认它内部的一个成员（注册表里的那一条）**。所以 get() 的入参是 path 或 fragment，
     * 由 provider 自己解释；fn 的 get 收算子 id、file 的 get 收路径，形状一样。
     * 认不出的 uri 返回 null（而不是半成品）—— 让调用方走"打不开"的分支。 */

    R.resolve = function (key) {
        const res = R.parse(key);
        if (!res) return null;
        const prov = R.provider(res.scheme);
        const base = { key, scheme: res.scheme, path: res.path, fragment: res.fragment };
        if (!prov) return Object.assign(base, { kind: 'unknown', id: res.path, label: res.path, srcFile: '', raw: null });
        const name = res.fragment || res.path;
        const raw = prov.get(name) || null;
        if (res.fragment && !raw) return null;                // 虚拟叶子必须真的注册过
        return Object.assign(base, {
            kind: res.fragment ? 'member' : 'entity',
            id: name,
            label: raw ? (raw.label || raw.title || name) : name,
            srcFile: (raw && raw.srcFile) || '',
            raw,
        });
    };

    R.has = function (key) {
        const res = R.parse(key);
        if (!res) return false;
        const prov = R.provider(res.scheme);
        if (!prov) return false;
        if (res.fragment) return !!prov.get(res.fragment);    // 成员：在不在注册表里
        return prov.exists ? !!prov.exists(res.path) : true;  // 实体：provider 自己说了算
    };

    /* ---------- 扩展名注册表（服务端 EXT_TYPES 的镜像） ----------
     * 服务端是唯一真相（/api/exts），这里只是它的一份运行时拷贝：改 view 名、加新扩展名
     * 都只落 server.py 一行，前端不用跟着改代码就能把新扩展名认成该有的视图。
     * 拉下来之前先用一份保守默认值兜底 —— 宁可退化，也不要"认不出 → 打不开"。 */
    const DEFAULT_EXTS = {
        '.json': { kind: 'dsp', view: 'dspview' },
        '.cmpv': { kind: 'cmpv', view: 'dsplistview' },
        '.js': { kind: 'src', view: 'srcview' },
    };
    let EXT_TYPES = DEFAULT_EXTS;

    R.adoptExts = function (payload) {
        const t = payload && payload.exts;
        if (!t || typeof t !== 'object') return false;
        EXT_TYPES = t;
        return true;
    };
    // 'a/b.c.json' → '.json'；没有扩展名 / 目录 / 路径畸形 → ''（点开头与目录分隔符不比）
    R.extOf = function (path) {
        if (typeof path !== 'string') return '';
        const dot = path.lastIndexOf('.');
        return dot > path.lastIndexOf('/') && dot > 0 ? path.slice(dot).toLowerCase() : '';
    };
    R.kindOf = function (key) { const t = EXT_TYPES[R.extOf(key)]; return (t && t.kind) || ''; };
    R.viewForExt = function (key) { const t = EXT_TYPES[R.extOf(key)]; return (t && t.view) || ''; };

    // 这个 uri 该开哪个视图（fnview / srcview / …；file: 由页面自己按目录描述符决定）
    R.viewFor = function (key) {
        const res = R.parse(key);
        if (!res) return '';
        const prov = R.provider(res.scheme);
        if (!prov) return '';
        if (res.fragment) return prov.memberView;
        // entityView 指的是"这个 provider 下的**源码文件本体**"，不是它那个目录：
        // 'content/Functions/'（目录键）要落到页面的目录描述符逻辑里去，不能被这里认领。
        // 注意这条判的是 provider 自己的实体（代码文件），与上面那张扩展名表是两回事 ——
        // 表管的是"内容文件按扩展名开哪个面板"，这里管的是"provider 的源码文件开哪个面板"。
        if (R.extOf(res.path) !== '.js') return '';
        return prov.entityView;
    };

    /* ---------- 归属：把虚拟叶子挂到它的 .js 文件下 ----------
     * 原来这段在 dsp-lab.html 的 mergedTree.srcChildren 里手抄了四遍
     * （OPS / WIDGETS / Buffers / Views），现在遍历 provider 即可，加一种资源不用再抄一遍。
     *
     * 入参是**磁盘路径**（树节点的原样，content/Functions/Lowpass.js），不是 fn: 形式的 uri：
     * 归属关系本来就是"实体文件拥有它的成员"，实体那边是 file:，成员那边才是 fn:/buf:/…
     * 所以这里不按 scheme 找 provider，而是拿每个 provider 声明的 srcDir 去前缀匹配。 */

    R.srcDirs = () => R.providers().filter((p) => p.srcDir).map((p) => p.srcDir);

    R.childrenOf = function (srcPath) {
        if (typeof srcPath !== 'string') return [];
        const prov = ownerOf(srcPath);
        if (!prov) return [];
        const name = srcPath.slice(prov.srcDir.length);
        const out = [];
        for (const m of prov.list()) {
            if (!m || !m.id || m.srcFile !== name) continue;
            out.push({
                kind: 'op', id: m.id, scheme: prov.scheme,
                path: srcPath + '#' + m.id,
                label: (m.label || m.id) + (prov.suffix ? '（' + prov.suffix + '）' : ''),
            });
        }
        return out.sort((a, b) => a.id.localeCompare(b.id));
    };

    /* ---------- 五个注册表：原样塞进来（不碰它们的内部结构） ---------- */
    /* suffix = 树上虚拟叶子的显示后缀。算子不加（树里本来就分得出），控件/缓冲/视图加了才看得出
     * 那一行是"挂在源码文件下的模块"而不是可打开的内容文件 —— 与迁移前 mergedTree.srcChildren 的文案一致。
     *
     * 五张表都在 window 上（UIControls / Buffers / Views / ChartRenderers 由各自的注册表模块挂，
     * OPS 由页面挂 window.OPS）。取不到就退化成空表而不是抛错：**一张表缺席只该让那类资源消失，
     * 不该把整棵左栏树带崩** —— 树是在启动最早期建的，一处 ReferenceError 就是白屏。 */

    const reg = (name) => (window[name] || null);
    const mapOf = (obj) => (obj && typeof obj === 'object' ? obj : {});

    R.register({
        scheme: 'fn', label: '算子', srcDir: 'content/Functions/',
        list: () => Object.keys(mapOf(reg('OPS'))).map((id) => ({ id, label: OPS[id].label, srcFile: OPS[id].srcFile })),
        get: (id) => mapOf(reg('OPS'))[id] || null,
        entityView: 'srcview', memberView: 'fnview', suffix: '',
    });

    /* 用户自己的算子（content/My Functions/）：与出厂算子**共用同一张注册表** OPS ——
     * 服务端把两个目录合并成 all.js 一起载入，registerFunction 不区分来源。
     * 所以这里 list/get 与 fn 完全一样；真正区分归属的是 srcDir：
     * Resources.childrenOf 先按 srcDir 切前缀、再拿它去 list() 里按 srcFile 比对，
     * 于是每个算子只会挂回它**真正住在的那个 .js** 下面，两个目录里同名文件也不串。
     * 必须单独注册：scheme 不能重名，而 ownerOf() 靠 srcDir 前缀反推归属 ——
     * 不注册的话 content/My Functions/ 里的 .js 找不到主人，虚拟叶子挂不上去。 */
    R.register({
        scheme: 'myfn', label: '我的算子', srcDir: 'content/My Functions/',
        list: () => Object.keys(mapOf(reg('OPS'))).map((id) => ({ id, label: OPS[id].label, srcFile: OPS[id].srcFile })),
        get: (id) => mapOf(reg('OPS'))[id] || null,
        entityView: 'srcview', memberView: 'fnview', suffix: '',
    });

    /* ---------- 算子参数 schema（p 的 $ref 目标） ----------
     * p 的合法形状跟着 id 走，而 id 由运行时注册表决定 —— $schema.json 里**刻意不枚举**
     * （"具体有哪些 id 由运行时注册表决定，不在本 schema 内枚举"）。所以它的 $ref 只能指向
     * 一份**运行期生成**的文档；写成磁盘上的第二个 .json 就等于又多了一个"必须跟着
     * content/Functions/*.js 更新"的真相，那正是那份 $schema.json 想避免的事。
     *
     * 地址 = 算子所在源码文件的 res 地址，三种写法指的是**同一个对象**（OPS[id].pSchema）：
     *   pschema:content/Functions/TopK.js                     整份文档，$defs 里逐算子
     *   pschema:content/Functions/TopK.js/$paramSchema.json   同一份（带尾名，给人看的写法）
     *   fn:content/Functions/TopK.js#TopK                     直接是那个算子的 p schema（成员）
     * 前两种是**文档**：$ref 的目标该长这样，还能挂标准的 JSON Pointer 片段
     * （#/$defs/TopK）；第三种是成员 —— 想"就指那一个算子"时更短。 */
    const PSCHEMA_TAIL = '/$paramSchema.json';
    // 虚拟文档地址 → 磁盘上的算子源文件路径；不是这一类 → ''（认不出的地址不猜）
    function pschemaSrcOf(path) {
        const p = String(path || '');
        const f = p.endsWith(PSCHEMA_TAIL) ? p.slice(0, -PSCHEMA_TAIL.length) : p;
        return f.endsWith('.js') ? f : '';
    }
    // 一份源文件 → { $schema, title, $defs: { <算子id>: pSchema } }。文件里的算子按 list() 扫，
    // 与 childrenOf 同一口径（先 srcDir 切前缀、再比 srcFile），两个目录同名文件不会串。
    function pschemaViewStateOf(path) {
        const src = pschemaSrcOf(path);
        const owner = src ? ownerOf(src) : null;
        if (!owner) return null;
        const base = src.slice(owner.srcDir.length);
        const defs = {};
        for (const m of owner.list()) {
            if (!m || !m.id || m.srcFile !== base) continue;
            const op = owner.get(m.id);
            if (op && op.pSchema) defs[m.id] = op.pSchema;
        }
        // 一个算子都没对上 → 认不出这个文件，**返回 null 而不是给一份空文档**：
        // 空文档是没有如实手艺却能校验通过的假象（"p 是任意对象"），比报错更糟。
        // 会走到这里的现实情形：srcFile 空缺（server.py func_bundle 靠注入 DSP_SRC_FILE
        // 回填，脱离 all.js 直接逐个载入源文件时它是空的）—— 那时本就无从归属，不该猜。
        if (!Object.keys(defs).length) return null;
        return {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            title: '算子参数 · ' + base,
            description: 'p 的 JSON Schema，逐算子放 $defs。由运行期算子注册表（OPS）生成，磁盘上没有这份文件。',
            $defs: defs,
        };
    }
    R.register({
        scheme: 'pschema', label: '算子参数 schema', srcDir: '',
        list: () => [],                                  // 纯虚拟：不进左栏树，挂上去只是噪音
        get: (path) => pschemaViewStateOf(path),
        exists: (path) => !!pschemaSrcOf(path),
        // 给别人看的地址（textview 之类要 fetch 一个 URL）。content/ 下没有这个文件，
        // /api/raw 取不到，所以只能给 data: —— 契约没破：read 本来就"返回地址，不返回内容"。
        read: (path) => {
            const d = pschemaViewStateOf(path);
            return d ? 'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(d, null, 2)) : '';
        },
    });

    /* 一个 res 地址对应的 JSON Schema（没有 → null）。p 的校验从这一个口进：
     *   Resources.schemaOf('fn:content/Functions/TopK.js#TopK')   → 单个算子的 p schema
     *   Resources.schemaOf('pschema:content/Functions/TopK.js')   → 整份文档（$defs 逐算子）
     * 两处取的都是 OPS[id].pSchema，即 UIControls 从归一参数表翻出来的那一份 —— 界面与校验同源。 */
    R.schemaOf = function (key) {
        const res = R.parse(key);
        if (!res) return null;
        if (res.scheme === 'pschema') return pschemaViewStateOf(res.path);
        const prov = R.provider(res.scheme);
        if (!prov || !res.fragment) return null;         // 实体（.js 本体）没有"参数"这回事
        const raw = prov.get(res.fragment);
        return (raw && raw.pSchema) || null;
    };

    /* 四类模块的 memberView 都是 fnview —— 那是"注册表条目的铭牌"视图，renderFnView 按 scheme
     * 换版式（算子参数表 / 缓冲铭牌 / 面板视图卡 / 控件卡）。渲染器没有 srcFile，压根挂不上叶子，
     * 但仍然声明成 fnview：万一以后给它记上 srcFile，这条声明就是它该去的地方。 */

    R.register({
        scheme: 'ctl', label: '控件', srcDir: 'content/UIControls/', suffix: '控件',
        list: () => Object.keys(mapOf(reg('UIControls') && UIControls.WIDGETS))
            .map((id) => ({ id, label: id, srcFile: UIControls.WIDGETS[id].srcFile })),
        get: (id) => mapOf(reg('UIControls') && UIControls.WIDGETS)[id] || null,
        entityView: 'srcview', memberView: 'fnview',
    });

    R.register({
        scheme: 'buf', label: '缓冲', srcDir: 'content/Buffers/', suffix: '缓冲',
        list: () => (reg('Buffers') ? Buffers.all() : []).map((b) => ({ id: b.id, label: b.label, srcFile: b.srcFile })),
        get: (id) => (reg('Buffers') ? Buffers.get(id) : null),
        entityView: 'srcview', memberView: 'fnview',
    });

    R.register({
        scheme: 'view', label: '视图', srcDir: 'content/Views/', suffix: '视图',
        list: () => (reg('Views') ? Views.all() : []).map((v) => ({ id: v.id, label: v.label, srcFile: v.srcFile })),
        get: (id) => (reg('Views') ? Views.get(id) : null),
        entityView: 'srcview', memberView: 'fnview',
    });

    R.register({
        scheme: 'rdr', label: '渲染器', srcDir: 'content/Renderers/',
        list: () => Object.keys(mapOf(reg('ChartRenderers') && ChartRenderers.map))
            .map((id) => ({ id, label: ChartRenderers.map[id].label })),
        get: (id) => mapOf(reg('ChartRenderers') && ChartRenderers.map)[id] || null,
        entityView: 'srcview', memberView: 'fnview',
    });

    /* ---------- 快照：另一种资源（shot:） ----------
     * 快照不是内容，是**某块画布在某一刻的画面**。它有自己的落盘表示（content/Snapshots/ 下的
     * PNG + 同名旁挂 JSON）、自己的生命周期（暂停时写、恢复播放时删）、自己的取法（图片直接给浏览器）。
     * 这些都和"内容文件"不是一回事，所以给它一个 scheme，让策略挂在 provider 上而不是散在调用点：
     *
     *   derived: true      身份是 path（画布的 key），磁盘表示由 fileNameOf 算 —— 投影必须幂等
     *   srcDir: ''         不是源码，不在树上开子节点
     *   noPane: true       不作为标签打开：快照是被画到画布上的，不是给人翻的
     *   read: 地址         PNG 不该在页面里解一遍，img.src 直接吃
     *
     * list / get 绑定 view.shots（会话状态，只有页面有），页面启动时补 registerShot() —— 
     * 和 file: 同一个理由。缺了它 shot: 只是没有条目，别的 scheme 照常工作。 */
    R.register({
        scheme: 'shot', label: '快照', derived: true, noPane: true,
        list: () => [],
        get: () => null,
        // 页面 bindShots() 之前没有任何会话状态可问 —— 必须显式答"不存在"，
        // 否则缺省分支（'没有 exists 谓词就当它在'）会把每条 shot: uri 都算成存在。
        exists: () => false,
        fileNameOf: (key) => shotName(key),
        read: (key) => SHOT_ROUTE + encodeURIComponent(shotName(key)),
        // 认存档里的地址：/api/shots/ 下任何合法文件名都收。命名规则改过一次
        // （去掉重复的 .json/.png 后缀），只认"我们会生成的那个"会把老存档的快照整批丢掉。
        // 旧名对应的文件还在 content/Snapshots/（那里已被 .hidden 藏起来，不进树），继续能用；
        // 下次重新暂停时按新名写一遍。
        accepts: (url) => SHOT_URL_RE.test(url),
    });

    // 页面把会话状态接上来（绑定 view.shots）。必须在页面拿到存档之前调；
    // 幂等：重复调用就当作已注册，页面重挂 / 测试重载都不会炸。
    R.bindShots = function (fn) {
        const p = R.provider('shot');
        if (!p) return false;
        p.list = () => Object.keys(fn() || {}).map((id) => ({ id, label: id, srcFile: '' }));
        p.get = (id) => (fn() || {})[id] || null;
        p.exists = (id) => !!(fn() || {})[id];
        return true;
    };
})();

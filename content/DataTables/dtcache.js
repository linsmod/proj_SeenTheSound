#!/usr/bin/env node
'use strict';
/* ============================================================
 * dtcache.js —— 过期只在这一处决定。
 *
 * DT.resolve() 的职责很窄：**找对人去要数据**。命中不命中、要不要重算、
 * 算完留多久，全是这个组件的事 —— 散在 resolve 里就没法统一调了。
 *
 * 三种 cache 写法（表头）：
 *   cache = off      不缓存，每次都重算
 *   cache = memory   进程内不过期（同一进程里一直复用）
 *   cache = ttl      按 ttl 过期，ttl 必填
 *   不写 cache       等同 memory
 * ============================================================ */

const store = new Map();      // key -> { value, expiresAt }
let hits = 0, misses = 0;

/** 把表头声明翻译成策略。缺省是 memory —— 不设过期就放内存，下次直接用。 */
function policy(header) {
    const mode = (header && header.cache) || 'memory';
    const ttl = header && header.ttl !== undefined ? Number(header.ttl) : undefined;
    if (mode === 'off') return { mode, ttl: 0 };
    if (mode === 'ttl') {
        if (!Number.isFinite(ttl)) return { mode, bad: `cache = ttl 但没有 ttl = <秒>` };
        return { mode, ttl };
    }
    if (mode === 'memory') return { mode, ttl: Infinity };
    return { mode, bad: `cache = "${mode}" 不认识（off / memory / ttl）` };
}

const fresh = (e) => e && (e.expiresAt === null || Date.now() < e.expiresAt);

/**
 * 取数据 —— 命中就给，过期/没命中就 build() 再给。
 * @param key      不带扩展名的表身份
 * @param pol      policy(header)
 * @param build    () => value  真正的"dt 预处理"
 */
function fetch(key, pol, build) {
    if (pol.bad) throw new Error(pol.bad);

    if (pol.mode !== 'off') {
        const e = store.get(key);
        if (fresh(e)) { hits++; return e.value; }
        if (e) store.delete(key);
    }

    misses++;
    const value = build();

    if (pol.mode === 'memory') store.set(key, { value, expiresAt: null });
    else if (pol.mode === 'ttl') store.set(key, { value, expiresAt: Date.now() + pol.ttl * 1000 });
    /* off：不落 store，下回再算 */

    return value;
}

/** 只想问在不在、别触发计算 —— check / show 用这个，免得把一堆表都构建一遍。 */
function peek(key) {
    const e = store.get(key);
    return fresh(e) ? e.value : undefined;
}

const drop = (key) => store.delete(key);
const clear = () => store.clear();
const stats = () => ({ hits, misses, size: store.size });

module.exports = { policy, fetch, peek, drop, clear, stats };

#!/usr/bin/env node
'use strict';
/* ============================================================
 * server.js —— 远程表用的本机接口。
 *
 * weatherCities.dt 打的就是这里。之前那张表指向 api.example.com（占位符）
 * 配 fixture，于是"远程取数"这条路**一次都没真跑过** —— 挂着 fixture 就短路了。
 * 现在它打的是真 HTTP，缓存过期后重跑会真的重新发一次请求。
 *
 *   node DataTables/server.js              # 默认 127.0.0.1:8787
 *   node DataTables/server.js 9000         # 换端口
 *   PORT=9000 node DataTables/server.js
 *
 * 数据源就是 weatherCities.fixture.json —— 名字还叫 fixture，但在这个例子里
 * 它是**服务端的数据文件**，不是客户端的离线重放。两者别混了。
 * ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const DATA = path.join(HERE, 'weatherCities.fixture.json');
const PORT = Number(process.argv[2] || process.env.PORT || 8787);
const HOST = '127.0.0.1';

if (!fs.existsSync(DATA)) {
    console.error(`[server] 找不到数据文件 ${DATA}`);
    process.exit(1);
}

/** /v1/cities/weather?region=cn
 *  数据本身就是单区域的（data.region），不是每条各带 region ——
 *  所以按**响应级**的 region 判：要的地区对不上就返回空 items，
 *  而不是把条目逐个过滤（那样永远得到 0 条）。 */
function weather(url, res) {
    const want = url.searchParams.get('region');
    const payload = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const have = payload.data && payload.data.region;
    const ok = !want || want === 'all' || want === have;
    const body = JSON.stringify({
        ...payload,
        data: { ...payload.data, items: ok ? payload.data.items : [] },
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
}

const srv = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const t = Date.now();
    res.on('finish', () => console.log(`[server] ${req.method} ${req.url} → ${res.statusCode} (${Date.now() - t}ms)`));

    if (url.pathname === '/v1/cities/weather') return weather(url, res);
    if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true}'); }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"没有这个接口","path":"' + url.pathname + '"}');
});

srv.listen(PORT, HOST, () => {
    const items = JSON.parse(fs.readFileSync(DATA, 'utf8')).data.items;
    console.log(`[server] http://${HOST}:${PORT}  ${items.length} 条数据`);
    console.log(`[server]   GET /v1/cities/weather?region=cn`);
    console.log(`[server]   GET /v1/cities/weather?region=all`);
    console.log(`[server] Ctrl+C 停`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { console.log('\n[server] 停'); srv.close(() => process.exit(0)); });
}

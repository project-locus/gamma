// Serves Gamma with the headers that SharedArrayBuffer needs: node test/serve.mjs [port]
// src/gamma-webgpu.js and src/gamma-tileshader.js are served complete, as they are in the bundles but not minified
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { bundle } from '../bundle.js'

const ROOT = path.dirname(import.meta.dirname), TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', json: 'application/json', glsl: 'text/plain' }
// isolated: false leaves those headers out. Resolves to the server, listening on localhost
export const serve = (port = 0, isolated = true) => new Promise((resolve, reject) => {
  const server = http.createServer((q, r) => {
    const headers = isolated ? { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' } : {}
    let file = ''
    try { file = path.join(ROOT, decodeURIComponent(new URL(q.url, 'http://x').pathname)) } catch {}
    if (file.endsWith(path.sep)) file += 'index.html'
    if (!file.startsWith(ROOT + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return r.writeHead(404, headers).end()
    r.writeHead(200, { ...headers, 'cache-control': 'no-cache', 'content-type': TYPES[path.extname(file).slice(1)] || 'application/octet-stream' })
    if (['gamma-webgpu.js', 'gamma-tileshader.js'].some(f => file == path.join(ROOT, 'src', f))) return r.end(bundle(fs.readFileSync(file, 'utf8')))
    fs.createReadStream(file).pipe(r)
  })
  server.once('error', reject)
  server.listen(port, '127.0.0.1', () => resolve(server))
})
if (process.argv[1] === import.meta.filename) console.log(`http://localhost:${(await serve(+(process.argv[2] ?? 8080))).address().port}/`)

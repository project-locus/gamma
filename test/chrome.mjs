// Headless Chrome on a page of Gamma's folder, served with the headers that SharedArrayBuffer needs (or without, if isolated is false)
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serve } from './serve.mjs'

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
export const launch = async (page = 'test/page.html', { isolated = true } = {}) => {
  const server = await serve(0, isolated)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamma-chrome-')), base = `http://127.0.0.1:${server.address().port}/`
  const p = spawn(CHROME, ['--headless=new', `--user-data-dir=${dir}`, '--remote-debugging-port=0', '--no-first-run', '--disable-background-networking', '--force-device-scale-factor=1', '--window-size=800,600', base + page], { stdio: ['ignore', 'ignore', 'pipe'] })
  process.once('exit', () => p.kill('SIGKILL'))
  const url = await new Promise(r => { let s = ''; p.stderr.on('data', d => { s += d; const m = /ws:\/\/\S+/.exec(s); if (m) r(m[0]) }) })
  let t
  while (!(t = (await (await fetch(`http://127.0.0.1:${new URL(url).port}/json`)).json()).find(t => t.type == 'page' && t.url.startsWith(base)))) await new Promise(r => setTimeout(r, 50))
  const s = new WebSocket(t.webSocketDebuggerUrl), wait = new Map, logs = []
  await new Promise(r => s.onopen = r)
  let id = 0
  s.onmessage = m => {
    const d = JSON.parse(m.data)
    if (d.id) return wait.get(d.id)?.(d)
    if (d.method == 'Runtime.consoleAPICalled') logs.push(d.params.type + ': ' + d.params.args.map(a => a.value ?? a.description).join(' '))
    if (d.method == 'Runtime.exceptionThrown') logs.push('exception: ' + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.exception?.value || d.params.exceptionDetails.text))
  }
  const send = (method, params = {}) => new Promise(r => { wait.set(++id, r); s.send(JSON.stringify({ id, method, params })) })
  const evaluate = async expression => {
    const d = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (d.error) throw Error(d.error.message)
    if (d.result.exceptionDetails) throw Error(d.result.exceptionDetails.exception?.description || JSON.stringify(d.result.exceptionDetails.exception))
    return d.result.result.value
  }
  await send('Runtime.enable')
  while (await evaluate(`location.href.startsWith('${base}')&&document.readyState`).catch(() => 0) != 'complete') await new Promise(r => setTimeout(r, 50))
  return {
    logs, evaluate, send,
    screenshot: async () => Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'),
    close: async () => { p.kill('SIGKILL'); server.close(); server.closeAllConnections(); await new Promise(r => p.once('exit', r)); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) } catch {} }
  }
}

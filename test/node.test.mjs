// Tests of the Node.js version of gamma-tileshader.js: node --test test/node.test.mjs, after tileshader/build.sh and node build.js
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import { bundleNode } from '../bundle.js'

const ROOT = path.dirname(import.meta.dirname), options = { timeout: 60000, concurrency: 4 }
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamma-node-'))
test.after(() => fs.rmSync(dir, { recursive: true, force: true }))
// The sources, complete but not minified
fs.writeFileSync(path.join(dir, 'src.mjs'), bundleNode(read('src/gamma-tileshader.js')) + '\n' + read('src/font.js'))
fs.copyFileSync(path.join(ROOT, 'min/monolith-tileshader-node.min.js'), path.join(dir, 'min.mjs'))
fs.copyFileSync(path.join(ROOT, 'min/monolith-tileshader-node.min.js'), path.join(dir, 'min.cjs'))

let files = 0
// Runs code in a process of its own, which must exit by itself. Resolves to what it printed
const run = (lib, code, cwd = dir) => new Promise((resolve, reject) => {
  const file = path.join(dir, `test${files++}.mjs`)
  fs.writeFileSync(file, `import './${lib}'\n${code}`)
  const p = spawn(process.execPath, [file], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  const timer = setTimeout(() => p.kill('SIGKILL'), 40000)
  let out = '', err = ''
  p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d)
  p.on('close', (c, signal) => { clearTimeout(timer); c === 0 ? resolve({ out, err }) : reject(Error(`exit ${c ?? signal}\n${out}\n${err}`)) })
})
const json = async (...a) => { const { out, err } = await run(...a); assert.equal(err, ''); return JSON.parse(out) }
const print = 'console.log(JSON.stringify(out))'

for (const lib of ['src.mjs', 'min.mjs']) {
  test(`bugs that were fixed: ${lib}`, options, async () => {
    const out = await json(lib, `${read('test/bugs.js')}
      const out = {}
      for(const bug in bugs) out[bug] = await check(bug, await Gamma(undefined, {}, 15))
      ${print}`)
    assert.ok(Object.keys(out).length > 5)
    for (const bug in out) assert.equal(out[bug], '', bug)
  })

  test(`canvas: ${lib}`, options, async () => {
    const out = await json(lib, `
      const $ = await Gamma(undefined, {}, 15), out = [$.backend, $.gl.shared], px = async () => { const f = await $.canvas.getImageData(); return [f.width, f.height, ...f.data] }
      $.setSize(2, 2)
      const scene = () => { $.ctx.drawRect(0, 0, .5, .5, $.vec4(1, 0, 0, 1)); $.ctx.drawRect(.5, .5, .5, .5, $.vec4(0, 0, .5, .5)) }
      scene(); out.push(await px(), await px())
      $.setSize(1, 1); out.push(await px())
      // Without an alpha channel
      const $2 = await Gamma(undefined, {}, 0)
      $2.setSize(2, 1); $2.ctx.drawRect(0, 0, .5, 1, $2.vec4(.5, 0, 0, .5)); out.push([...(await $2.canvas.getImageData()).data])
      // PNG, and back
      $.setSize(2, 2); scene()
      const t = await $.Texture.from(await $.canvas.convertToBlob()); out.push([...await t.readData()])
      out.push(await new Promise(r => $.canvas.toBlob(b => r(b.type))))
      ${print}`)
    const scene = [0, 0, 0, 0, 0, 0, 255, 128, 255, 0, 0, 255, 0, 0, 0, 0]
    assert.deepEqual(out.slice(0, 2), ['software-tileshader', true])
    assert.deepEqual(out.slice(2, 5), [[2, 2, ...scene], [2, 2, ...scene], [1, 1, 0, 0, 0, 0]])
    assert.deepEqual(out[5], [128, 0, 0, 255, 0, 0, 0, 255])
    assert.deepEqual(out.slice(6), [[255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 128, 128], 'image/png'])
  })

  test(`loop(): ${lib}`, options, async () => {
    // getImageData() in a frame gives that frame, and onframe is called for every one
    const out = await json(lib, `
      const $ = await Gamma(undefined, {}, 15), shown = [], got = []
      $.setSize(64, 64); await $.canvas.getImageData()
      $.canvas.onframe = f => shown.push(f.data[0])
      let n = 0
      await new Promise(r => $.loop(() => {
        n++; $.ctx.drawRect(0, 0, 1, 1, $.vec4(n/255, 0, 0, 1))
        got.push($.canvas.getImageData().then(f => f.data[0]))
        if(n == 20) cancelAnimationFrame($.rafId), r()
      }))
      const out = [await Promise.all(got), shown]
      ${print}`)
    const want = Array.from({ length: 20 }, (_, i) => i + 1)
    assert.deepEqual(out, [want, want])
  })

  test(`images and fonts: ${lib}`, options, async () => {
    const out = await json(lib, `
      const $ = await Gamma(undefined, {}, 15), out = []
      Gamma.font($)
      const a = await $.Texture.from('examples/catpheus.png'), b = await $.Texture.from(${JSON.stringify(new URL('../examples/catpheus.png', import.meta.url).href)})
      const x = await a.readData(), y = await b.readData()
      out.push([a.width, a.height, x.every((v, i) => v == y[i]), new Set(x).size > 50])
      const t = $.Texture(1, 2); await t.paste({width: 1, height: 2, data: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255])}); out.push([...await t.readData()])
      Gamma.decodeImage = b => ({width: 1, height: 1, data: b})
      out.push([...await (await $.Texture.from(new Blob([new Uint8Array([9, 8, 7, 255])]))).readData()])
      const f = $.Font(); f.chlumsky('fonts/ubuntu/'); await f
      $.setSize(100, 50); $.ctx.scale(.2, .4); $.ctx.shader = $.Shader.MSDF; f.draw($.ctx, 'Hello', [$.vec4.one])
      const {data} = await $.canvas.getImageData()
      out.push(data.filter((v, i) => i%4 == 3 && v > 200).length)
      ${print}`, ROOT)
    assert.deepEqual(out.slice(0, 3), [[512, 512, true, true], [4, 5, 6, 255, 1, 2, 3, 255], [9, 8, 7, 255]])
    assert.ok(out[3] > 50 && out[3] < 4000, `${out[3]} pixels of text`)
  })
}

test('loads as CommonJS, and bad images are reported', options, async () => {
  const { out, err } = await run('min.cjs', `
    const $ = await Gamma(undefined, {}), bad = async s => { try{ await $.Texture.from(s); return 'loaded' }catch{ return 'failed' } }
    console.log(await bad('missing.png'), await bad(new Blob(['GIF89a'])))
    await Gamma({}).catch(e => console.log(e))`)
  assert.match(out, /^failed failed\nIn Node\.js/)
  assert.match(err, /could not load missing\.png: ENOENT/)
  assert.match(err, /only PNG is supported/)
})

// Every kind of PNG: made here from known samples, with all filters
test('PNG', options, async () => {
  const W = 11, H = 9, images = []
  const chunk = (name, d) => { const b = Buffer.concat([Buffer.from(name), d]), n = Buffer.alloc(4), c = Buffer.alloc(4); n.writeUInt32BE(d.length); c.writeUInt32BE(zlib.crc32(b)); return Buffer.concat([n, b, c]) }
  const paeth = (a, b, c) => { const p = a + b - c, d = [a, b, c].map(x => Math.abs(p - x)); return d[0] <= d[1] && d[0] <= d[2] ? a : d[1] <= d[2] ? b : c }
  const palette = Array.from({ length: 256 }, (_, i) => [i * 7 & 255, i * 31 & 255, 255 - i, i < 5 ? i * 50 : 255])
  for (const [type, channels, depths] of [[0, 1, [1, 2, 4, 8, 16]], [2, 3, [8, 16]], [3, 1, [1, 2, 4, 8]], [4, 2, [8, 16]], [6, 4, [8, 16]]]) for (const depth of depths) for (const interlaced of [0, 1]) for (const trns of type > 3 ? [0] : [0, 1]) {
    const top = 2 ** depth, sample = (x, y, c) => (x * 40503 + y * 30011 + c * 12345 + x * y * 777) % top
    const raw = [], want = [], key = [0, 1, 2].slice(0, channels).map(c => sample(3, 2, c))
    for (const [x0, y0, dx, dy] of interlaced ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]]) {
      let prev = null
      if (x0 < W) for (let y = y0; y < H; y += dy) {
        let bits = ''
        for (let x = x0; x < W; x += dx) for (let c = 0; c < channels; c++) bits += sample(x, y, c).toString(2).padStart(depth, '0')
        const line = bits.match(/.{1,8}/g).map(b => parseInt(b.padEnd(8, '0'), 2)), filter = raw.length % 5, bpp = Math.max(1, channels * depth >> 3)
        raw.push([filter, ...line.map((v, i) => { const a = line[i - bpp] ?? 0, b = prev?.[i] ?? 0, c = prev?.[i - bpp] ?? 0; return v - [0, a, b, a + b >> 1, paeth(a, b, c)][filter] & 255 })])
        prev = line
      }
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const s = Array.from({ length: channels }, (_, c) => sample(x, y, c)), n = s.map(v => Math.round(v * 255 / (top - 1)))
      const a = trns && type != 3 && s.every((v, c) => v == key[c]) ? 0 : 255
      want.push(...type == 3 ? [...palette[s[0]].slice(0, 3), trns ? palette[s[0]][3] : 255] : type == 0 ? [n[0], n[0], n[0], a] : type == 2 ? [...n, a] : type == 4 ? [n[0], n[0], n[0], n[1]] : n)
    }
    const head = Buffer.alloc(13); head.writeUInt32BE(W); head.writeUInt32BE(H, 4); head.set([depth, type, 0, 0, interlaced], 8)
    const idat = zlib.deflateSync(Buffer.from(raw.flat()))
    images.push({ name: `type ${type}, ${depth} bits${interlaced ? ', interlaced' : ''}${trns ? ', tRNS' : ''}`, want, png: Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head),
      ...type == 3 ? [chunk('PLTE', Buffer.from(palette.slice(0, top).flatMap(c => c.slice(0, 3))))] : [],
      ...trns ? [chunk('tRNS', type == 3 ? Buffer.from(palette.slice(0, Math.min(top, 5)).map(c => c[3])) : Buffer.from(key.flatMap(v => [v >> 8, v & 255])))] : [],
      chunk('IDAT', idat.subarray(0, 20)), chunk('IDAT', idat.subarray(20)), chunk('IEND', Buffer.alloc(0))]) })
  }
  const { PNG } = new Function(bundleNode(`const node = /*#node decodePng,encodePng*/null`) + ';return {PNG: node}')()
  for (const { name, want, png } of images) {
    const r = await PNG.decodePng(new Uint8Array(png))
    assert.deepEqual([r.width, r.height], [W, H])
    assert.deepEqual([...r.data], want, name)
    assert.deepEqual([...(await PNG.decodePng(await PNG.encodePng(r))).data], want, name)
  }
  await assert.rejects(PNG.decodePng(new Uint8Array(images[0].png.subarray(0, 60))))
})

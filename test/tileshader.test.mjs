// Tests of gamma-tileshader.js in headless Chrome: compares it with gamma.js (WebGL2), and checks how the canvas is shown. Also checks bugs that were fixed, in all backends.
// node --test test/tileshader.test.mjs, after tileshader/build.sh and node build.js
import assert from 'node:assert/strict'
import test from 'node:test'
import { launch } from './chrome.mjs'

const open = async (t, page, o) => { const c = await launch(page, o); t.after(c.close); return c }
const options = { timeout: 60000, concurrency: 4 }

test('scenes look the same as with WebGL', options, async t => {
  const c = await open(t)
  // Packed formats can round to another step: 1/31 or 1/15
  const tolerance = { formats: 17, images: 17, blends: 2 }
  for (const name of await c.evaluate('Object.keys(scenes)')) {
    const r = await c.evaluate(`compare('${name}', ${tolerance[name] ?? 1})`)
    assert.ok(r.parts.length, name)
    for (const p of r.parts) {
      assert.ok(!p.lengths && !p.blank, `${name}: ${JSON.stringify(p)}`)
      // Pixels exactly on an edge may differ
      assert.ok(p.bad <= p.n * .003, `${name}: ${JSON.stringify(p)}`)
    }
  }
  assert.deepEqual(c.logs, [])
})

for (const [name, file] of [['gamma', 'src/gamma.js'], ['gamma', 'min/gamma.min.js'], ['webgpu', 'src/webgpu.js'], ['webgpu', 'min/webgpu.min.js'], ['wasm', 'src/gamma-tileshader.js'], ['wasm', 'min/gamma-tileshader.min.js']])
  test(`bugs that were fixed: ${file}`, options, async t => {
    const c = await open(t), unsupported = name == 'webgpu' && !await c.evaluate('navigator.gpu?.requestAdapter().then(a => !!a) ?? false')
    if (unsupported) return t.skip('no WebGPU')
    for (const s of ['test/bugs.js', file]) await c.evaluate(`new Promise((r, j) => { const e = document.createElement('script'); e.src = '/${s}'; e.onload = () => r(); e.onerror = () => j('${s}'); document.head.append(e) })`)
    for (const bug of await c.evaluate(`Object.keys(bugs)`)) assert.equal(await c.evaluate(`Gamma(document.createElement('canvas'), {}, 15).then($ => check(${JSON.stringify(bug)}, $))`), '', bug)
  })

const close = (a, b) => assert.ok(a.flat().every((x, i) => Math.abs(x - b.flat()[i]) <= 2), `${JSON.stringify(a)} instead of ${JSON.stringify(b)}`)
const R = [255, 0, 0], W = [255, 255, 255], K = [0, 0, 0], AT = [[25, 45], [75, 15], [25, 15], [75, 45], [120, 70]]
for (const mode of ['offscreen', 'fallback', 'min']) test(`canvas: ${mode}`, options, async t => {
  const c = await open(t, `test/canvas.html?${mode}`)
  const shot = async (at = AT) => c.evaluate(`pixels('${(await c.screenshot()).toString('base64')}', ${JSON.stringify(at)})`)
  // With an alpha channel: what's behind shines through
  await c.evaluate('start(2).then(() => { scene(); $.flush(); return frames(8) })')
  assert.equal(await c.evaluate('$.gl.offscreen'), mode != 'fallback')
  close(await shot(), [R, [127, 127, 255], W, W, W])
  assert.deepEqual(await c.evaluate(`(async()=>{ const b = await new Promise(r => $.canvas.toBlob(r)), i = await createImageBitmap(b); return [b.type, i.width, i.height] })()`), ['image/png', 100, 60])
  // Not cleared by itself: drawn over the last frame
  await c.evaluate('$.ctx.drawRect(0, .5, .5, .5, $.vec4(0, 0, 0, 1)), $.flush(), frames(8)')
  close(await shot(), [R, [127, 127, 255], K, W, W])
  // Colour without alpha is shown as it is over black, and not lost over white
  await c.evaluate(`document.body.style.background = '#000', $.ctx.clear(0, 0, 0, 0), $.ctx.blend = $.Blend.ADD, $.ctx.drawRect(0, 0, .5, .5, $.vec4(.2, .6, 0, 0)), $.ctx.blend = 0, $.flush(), frames(8)`)
  close(await shot(), [[51, 153, 0], K, K, K, K])
  await c.evaluate(`document.body.style.background = '#fff', $.ctx.clear(0, 0, 0, 0), frames(8)`)
  // The size
  await c.evaluate('$.canvas.width = 150, $.canvas.height = 90, scene(), $.flush(), frames(8)')
  assert.deepEqual(await c.evaluate('[$.canvas.width, $.canvas.height, $.canvas.offsetWidth, $.canvas.offsetHeight]'), [150, 90, 150, 90])
  close(await shot([[37, 67], [112, 22], [37, 22], [145, 5], [160, 20]]), [R, [127, 127, 255], W, [127, 127, 255], W])
  // Without an alpha channel, the canvas is black
  await c.evaluate('start(0).then(() => { scene(); $.flush(); return frames(8) })')
  close(await shot(), [R, [0, 0, 127], K, K, W])
  // loop() with a canvas that's cleared for every frame
  await c.evaluate(`start(2|8).then(() => { globalThis.n = 0; $.loop(() => { n++; $.ctx.drawRect(n&1 ? 0 : .5, 0, .5, .5, $.vec4(1, 0, 0, 1)); if(n > 20) $.ctx.drawRect(0, .5, 1, .5, $.vec4(0, 0, 0, 1)) }); return frames(60) })`)
  const p = await shot()
  close(p.slice(1, 3), [K, K])
  close([p[0], p[3]].sort((a, b) => a[1] - b[1]), [R, W])
  assert.ok(await c.evaluate('n > 20'))
  // $.wait(), and memory that's used again
  const bytes = await c.evaluate(`(async()=>{ await $.wait(); const a = $.gl.memory.buffer.byteLength, v = $.vec4(1); $.loop(() => { n++; const t = $.Texture(256, 256, 1, 0, $.Formats.RGBA, 4); t.pasteData(new Uint8Array(262144)); t.genMipmaps(); for(let k = 0; k < 20000; k++) $.ctx.drawRect(0, 0, .01, .01, t); $.ctx.drawRect(0, 0, 1, 1, v); t.delete() }); await frames(30); await $.wait(); const b = $.gl.memory.buffer.byteLength, m = n; await frames(120); await $.wait(); return [a, b, $.gl.memory.buffer.byteLength, n-m] })()`)
  assert.equal(bytes[1], bytes[2], `the memory keeps growing: ${bytes}`)
  assert.ok(bytes[3] > 10)
  assert.deepEqual(c.logs, [])
})

test('a page without the headers gets an error that says so', options, async t => {
  const c = await open(t, 'test/canvas.html', { isolated: false })
  assert.match(await c.evaluate('start(2).then(() => "", e => e)'), /Cross-Origin-Opener-Policy/)
})

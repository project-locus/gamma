// node --test test/gm_raster.test.mjs (after tileshader/build.sh)
// End to end, as a frontend would do it: workers that share one memory rasterise tiles with gm_raster.wasm and pipelines from
// glerse/tileshader, with sprite records that point at texture descriptors. BENCH=1 also prints timings.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'

const STACK = 65536

// One instance of the rasteriser, and of each pipeline, per thread. `stack` is the start of the stack of this thread.
const thread = ({ raster, pipelines, memory, stack, scratch }) => {
  const { exports } = new WebAssembly.Instance(raster, { env: { memory } }), table = exports.__indirect_function_table
  exports.__stack_pointer.value = stack + STACK
  for (const { module, index, at } of pipelines) {
    const { pipeline } = new WebAssembly.Instance(module, { env: { memory, scratch: new WebAssembly.Global({ value: 'i32' }, scratch + at) } }).exports
    while (table.length <= index) table.grow(1)
    table.set(index, pipeline)
  }
  return ({ list, count }) => exports.gm_run(list, count)
}

if (!isMainThread) {
  const run = thread(workerData)
  parentPort.on('message', list => { run(list); parentPort.postMessage(0) })
  parentPort.postMessage(0)
} else {
  const { parse, builtins } = await import('../glerse/src/glerse.js'), { pipeline } = await import('../glerse/src/glerse-tileshader.js')
  const raster = new WebAssembly.Module(readFileSync(new URL('../tileshader/gm_raster.wasm', import.meta.url)))

  // Gamma's Shader.DEFAULT. A COLOR parameter is a texture, a layer (-1 for a plain colour) and a rectangle or colour.
  const DEFAULT = `#version 300 es
precision highp float; precision highp sampler2DArray;
uniform sampler2DArray GL_t0; uniform float GL_l0; uniform vec4 GL_r0; uniform vec4 param1; in vec2 pos; layout(location=0) out vec4 color;
vec4 param0(vec2 uv){ return GL_l0 < 0. ? GL_r0 : texture(GL_t0, vec3(uv * GL_r0.zw + GL_r0.xy, GL_l0)); }
void main(){ color = param0(pos) * param1; }`
  // Sprite records: the matrix, then these.
  const uniforms = m => ({ GL_t0: { sprite: m }, GL_l0: { sprite: m + 4 }, GL_r0: { sprite: m + 8 }, param1: { sprite: m + 24 } }), PARAMS = 40
  const premultiplied = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } }
  const stride = n => n + 1 & ~1, sawtooth = (x, y, w) => (y & ~1) * stride(w) + (x << 1 | y & 1)

  const setup = async ({ width, height, threads = 0, perspective = false, texture }) => {
    const memory = new WebAssembly.Memory({ initial: 1024, maximum: 4096, shared: true }), view = new DataView(memory.buffer)
    const u32 = (at, ...x) => x.map((x, i) => view.setUint32(at + 4 * i, x, true)), f32 = (at, ...x) => x.map((x, i) => view.setFloat32(at + 4 * i, x, true))
    let top = new WebAssembly.Instance(raster, { env: { memory } }).exports.__heap_base.value
    const alloc = bytes => { const at = top = top + 15 & ~15; top += bytes; return at }

    const floats = perspective ? 9 : 6, link = pipeline(parse(DEFAULT, builtins.es300Fragment)), workers = Math.max(threads, 1)
    const stacks = alloc(workers * STACK), each = link.scratchSize, scratch = alloc(workers * each)
    const { module } = await link({ memory, scratch, perspective, inputs: { pos: 0 }, uniforms: uniforms(floats * 4), textures: { GL_t0: 'rgba8unorm' }, targets: [{ format: 'rgba8unorm', blend: premultiplied }] })

    // gm_texture, with all mipmaps. texel(x, y, level) gives 4 bytes.
    const mips = Math.floor(Math.log2(Math.max(texture.width, texture.height))) + 1, tex = alloc(28 + 4 * mips)
    u32(tex, texture.options, texture.width, texture.height, 1, mips); f32(tex + 20, 0, 65535)
    for (let i = 0; i < mips; i++) {
      const w = Math.max(1, texture.width >> i), h = Math.max(1, texture.height >> i), at = alloc(stride(w) * stride(h) * 4)
      u32(tex + 28 + 4 * i, at)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) texture.texel(x, y, i).map((c, k) => view.setUint8(at + sawtooth(x, y, w) * 4 + k, c))
    }
    const targetOf = (pixels, width, height) => { const at = alloc(4 + 12 * 8 + 16); u32(at, 1, pixels, width, height); return at }
    const pixels = alloc(stride(width) * stride(height) * 4), target = targetOf(pixels, width, height)
    // Geometry2D.SQUARE, as a strip of disjoint triangles.
    const verts = alloc(32), geo = alloc(80)
    f32(verts, 0, 0, 1, 0, 0, 1, 1, 1)
    u32(geo, verts, 2, 0, 4, 2, 5, 0, 0, 0, 0, 1); f32(geo + 44, 0, 0, 0, 1, 1, 0)

    const options = i => ({ raster, memory, stack: stacks + i * STACK, scratch: scratch + i * each, pipelines: [{ module, index: 1, at: 0 }] })
    const pool = await Promise.all(Array.from({ length: threads }, async (_, i) => {
      const w = new Worker(new URL(import.meta.url), { workerData: options(i) })
      // One message when it is ready, and one after each list. An error is uncaught, which fails the test.
      const answer = () => new Promise(r => w.once('message', r))
      await answer()
      return { run: list => { const done = answer(); w.postMessage(list); return done }, terminate: () => w.terminate() }
    }))
    const local = threads ? null : thread(options(0))
    const spriteBytes = floats * 4 + PARAMS
    // Runs commands in order: [kind, address of its parameters].
    const run = async commands => {
      const list = alloc(commands.length * 16)
      commands.forEach(([kind, at], i) => u32(list + 16 * i, kind, 0, 0, at))
      const time = performance.now()
      if (local) local({ list, count: commands.length })
      else await Promise.all(pool.map(w => w.run({ list, count: commands.length })))
      return performance.now() - time
    }
    // sprites: [{ matrix, texture, rect or color, tint }]
    const drawOf = (at, sprites, geometry = geo) => {
      const records = alloc(sprites.length * spriteBytes)
      sprites.forEach(({ matrix, color, texture = tex, rect = [0, 0, 1, 1], tint = [1, 1, 1, 1] }, i) => {
        const at = records + i * spriteBytes
        f32(at, ...matrix); u32(at + floats * 4, color ? 0 : texture); f32(at + floats * 4 + 4, color ? -1 : 0, ...color || rect, ...tint)
      })
      u32(at, records, sprites.length, spriteBytes, 0, floats, geometry, 1, 0, 0)
    }
    // draws: [[sprites, geometry]]. With bins, for a target of one attachment
    const pass = (target, draws, bins = false) => {
      const list = alloc(draws.length * 36), at = alloc(16), tiles = k => Math.ceil(view.getUint32(target + k, true) / 32)
      draws.forEach((d, i) => drawOf(list + 36 * i, ...d))
      const bytes = Math.ceil(draws.reduce((n, [sprites]) => n + sprites.length, 0) / 512) * 64 * (tiles(8) + tiles(12)), bits = bins ? alloc(bytes) : 0
      if (bins) new Uint8Array(memory.buffer, bits, bytes).fill(0xa5)
      u32(at, target, list, draws.length, bits)
      return [0, at]
    }
    const upload = (...fields) => { const at = alloc(60); u32(at, ...fields); return [1, at] }
    const mipmaps = (texture, format, bpp) => { const at = alloc(12); u32(at, texture, format, bpp); return [2, at] }
    const read = (...fields) => [4, upload(...fields)[1]]  // the same layout
    // slots: [[format, bytes per pixel]]
    const clearTarget = (target, mask, color, depth, slots) => {
      const at = alloc(92)
      new Uint8Array(memory.buffer, at, 92).fill(0)
      u32(at, target, mask); f32(at + 8, ...color, depth); slots.forEach((s, i) => u32(at + 28 + 8 * i, ...s))
      return [3, at]
    }
    const clear = () => new Uint8Array(memory.buffer, pixels, stride(width) * stride(height) * 4).fill(0)
    const output = () => {
      const out = new Uint8Array(width * height * 4)
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let k = 0; k < 4; k++) out[(y * width + x) * 4 + k] = view.getUint8(pixels + sawtooth(x, y, width) * 4 + k)
      return out
    }
    return {
      memory, view, u32, f32, alloc, target, targetOf, run, pass, upload, mipmaps, read, clearTarget, clear, output, mark: () => top, release: at => top = at,
      tex, close: () => Promise.all(pool.map(w => w.terminate())),
      // Returns the pixels, bottom row first.
      render: async (sprites, geometry) => {
        const start = top
        clear()
        const ms = await run([pass(target, [[sprites, geometry]])])
        top = start
        return { out: output(), ms }
      }
    }
  }
  const noise = (x, y, i) => { const n = Math.imul(x * 73 + y * 179 + i * 31 + 7, 0x9e3779b1) >>> 0; return [n & 255, n >> 8 & 255, n >> 16 & 255, 255] }
  let seed = 3
  const rnd = () => (seed = Math.imul(seed, 1103515245) + 12345 & 0x7fffffff) / 0x7fffffff
  const randomSprites = (n, size, perspective) => Array.from({ length: n }, (_, i) => {
    const a = rnd() * 6.28, s = size * (.5 + rnd()), x = rnd(), y = rnd(), [c, d] = [Math.cos(a) * s, Math.sin(a) * s], tint = [.5, .5, .5, .5]
    const matrix = [x, c, -d, y, d, c, ...perspective ? [1, rnd() - .5, rnd() - .5] : []]
    return i % 3 ? { matrix, tint } : { matrix, color: [rnd(), rnd(), rnd(), 1], tint }
  })

  test('a texture drawn 1:1, and a plain colour, with an odd width', async () => {
    const width = 67, height = 45, r = await setup({ width, height, texture: { width, height, options: 0, texel: noise } })
    const { out } = await r.render([{ matrix: [0, 1, 0, 0, 0, 1] }, { matrix: [40 / width, 1, 0, 10 / height, 0, 5 / height], color: [1, 0, .2, 1] }])
    const bad = []
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const got = [...out.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)], want = x >= 40 && y >= 10 && y < 15 ? [255, 0, 51, 255] : noise(x, y, 0)
      if (`${got}` != `${want}`) bad.push(`(${x}, ${y}): got ${got} want ${want}`)
    }
    assert.deepEqual(bad.slice(0, 5), [])
  })

  for (const perspective of [false, true]) test(`workers give the same pixels as one thread${perspective ? ', in perspective' : ''}`, async () => {
    // 33 and 97 px: the last tiles are one pixel wide, with quads that would overlap the first tiles' pixels without padding.
    for (const [width, height] of [[33, 160], [97, 131]]) {
      const options = { width, height, perspective, texture: { width: 64, height: 48, options: 7 | 40, texel: noise } }
      const [one, many] = await Promise.all([setup(options), setup({ ...options, threads: 4 })])
      for (let i = 0; i < 40; i++) {
        const sprites = randomSprites(60, .6, perspective), [a, b] = await Promise.all([one.render(sprites), many.render(sprites)])
        assert.ok(a.out.some(x => x)); assert.ok(Buffer.compare(a.out, b.out) == 0, `frame ${i} of ${width}x${height}`)
      }
      await many.close()
    }
  })

  for (const perspective of [false, true]) test(`bins don't change the pixels${perspective ? ', in perspective' : ''}`, async () => {
    const options = { width: 235, height: 131, perspective, texture: { width: 64, height: 48, options: 0, texel: noise } }
    const [all, one, many] = await Promise.all([setup(options), setup(options), setup({ ...options, threads: 4 })])
    for (let i = 0; i < 12; i++) {
      // More than a block in a draw, several draws in a block, empty ones, and sprites of all sizes, outside, behind, and NaN
      const sprites = n => Array.from({ length: n }, () => randomSprites(1, [.01, .05, .05, .2, 3][rnd() * 5 | 0], perspective)[0])
      const draws = [1, 0, 700, 63, 1, 0, 0, 1100, 64, 5].slice(rnd() * 4).map(n => [sprites(n)])
      for (const [list] of draws) for (const { matrix: m } of list) {
        if (rnd() < .2) m[0] = rnd() * 6 - 3
        if (rnd() < .2) m[3] = rnd() * 6 - 3
        if (perspective && rnd() < .1) m[7] = rnd() * 8 - 4
        if (rnd() < .01) m[rnd() * m.length | 0] = NaN
      }
      const images = await Promise.all([all, one, many].map(async r => {
        const start = r.mark(), target = r.targetOf(r.view.getUint32(r.target + 4, true), 235, 131)
        if (i % 3 == 1) r.u32(target + 100, -20, 37, 170, 60)
        r.clear()
        await r.run([r.pass(target, draws, r != all)])
        r.release(start)
        return r.output()
      }))
      assert.ok(images[0].some(x => x)); assert.ok(Buffer.compare(images[0], images[1]) == 0, `${i}`); assert.ok(Buffer.compare(images[0], images[2]) == 0, `${i}, 4 workers`)
    }
    await many.close()
  })

  // ---- Commands ----

  // A gm_texture with its own levels, filled with 0x5a.
  const textureOf = (r, { width, height, layers = 1, mips = 1, options = 0, bpp }) => {
    const at = r.alloc(28 + 4 * mips), levels = []
    r.u32(at, options, width, height, layers, mips); r.f32(at + 20, 0, 65535)
    for (let i = 0; i < mips; i++) {
      const w = Math.max(1, width >> i), h = Math.max(1, height >> i), bytes = stride(w) * stride(h) * layers * bpp, base = r.alloc(bytes + 16)
      new Uint8Array(r.memory.buffer, base, bytes + 16).fill(0x5a)
      r.u32(at + 28 + 4 * i, base)
      levels.push({ w, h, base, pixel: (x, y, l = 0) => base + (l * stride(w) * stride(h) + sawtooth(x, y, w)) * bpp, end: base + bytes })
    }
    return { at, levels }
  }
  const small = { width: 8, height: 8, texture: { width: 8, height: 8, options: 0, texel: noise } }

  test('uploads', async () => {
    const r = await setup(small), bytes = new Uint8Array(r.memory.buffer), start = r.mark()
    for (const [srcBpp, dstBpp, premultiply] of [[1, 1], [2, 2], [4, 4], [8, 8], [16, 16], [3, 4], [6, 8], [12, 16], [4, 1], [4, 2], [4, 4, 1], [4, 2, 1]])
      for (const [x, y, layer, w, h, layers, width, height] of [[0, 0, 0, 37, 21, 3, 37, 21], [3, 5, 1, 1, 1, 1, 37, 21], [5, 3, 0, 20, 10, 2, 37, 21], [2, 1, 1, 35, 4, 2, 37, 21], [0, 7, 0, 600, 90, 1, 600, 99]]) for (const flip of [false, true]) {
        r.release(start)
        // Into level 1, from unaligned data with gaps between rows and layers.
        const t = textureOf(r, { width: width * 2 + 1, height: height * 2, layers: 3, mips: 2, bpp: dstBpp }), level = t.levels[1], row = w * srcBpp + 5, gap = row * h + 7
        const src = r.alloc(gap * layers + 16) + 3
        for (let i = 0; i < gap * layers; i++) bytes[src + i] = rnd() * 256
        await r.run([r.upload(t.at, 1, dstBpp, x, y, layer, w, h, layers, flip ? src + (h - 1) * row : src, flip ? -row : row, gap, srcBpp, premultiply || 0)])
        const bad = []
        for (let l = 0; l < 3; l++) for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
          const inside = i >= x && i < x + w && j >= y && j < y + h && l >= layer && l < layer + layers
          const from = src + (l - layer) * gap + (flip ? h - 1 - (j - y) : j - y) * row + (i - x) * srcBpp, at = level.pixel(i, j, l)
          for (let k = 0; k < dstBpp; k++) {
            let want = !inside ? 0x5a : k < srcBpp ? bytes[from + k] : 0
            if (inside && premultiply && k < 3) want = Math.round(want * bytes[from + 3] / 255)
            if (bytes[at + k] != want) bad.push(`${srcBpp} -> ${dstBpp} (${i}, ${j}, ${l}) byte ${k}: got ${bytes[at + k]} want ${want}`)
          }
        }
        assert.deepEqual(bad.slice(0, 3), []); assert.ok(bytes.subarray(level.end, level.end + 16).every(b => b == 0x5a))
      }
    // Boxes that are not inside the level do nothing.
    r.release(start)
    const t = textureOf(r, { width: 8, height: 8, bpp: 4 }), src = r.alloc(4096)
    for (const [level, x, y, layer, w, h, layers] of [[1, 0, 0, 0, 1, 1, 1], [0, 1, 0, 0, 8, 8, 1], [0, 0, 8, 0, 1, 1, 1], [0, 0, 0, 1, 1, 1, 1], [0, 0xffffffff, 0, 0, 2, 1, 1], [0, 0, 0, 0, 0, 8, 1]])
      await r.run([r.upload(t.at, level, 4, x, y, layer, w, h, layers, src, 32, 256, 4, 0)])
    assert.ok(bytes.subarray(t.levels[0].base, t.levels[0].end).every(b => b == 0x5a))
  })

  test('readback', async () => {
    const r = await setup(small), bytes = new Uint8Array(r.memory.buffer), start = r.mark()
    for (const [srcBpp, dstBpp, unpremultiply] of [[1, 1], [2, 2], [4, 4], [8, 8], [16, 16], [4, 3], [8, 6], [16, 12], [8, 4], [1, 4], [4, 4, 1], [4, 3, 1]])
      for (const [x, y, layer, w, h, layers, width, height] of [[0, 0, 0, 37, 21, 3, 37, 21], [3, 5, 1, 1, 1, 1, 37, 21], [5, 3, 0, 20, 10, 2, 37, 21], [2, 1, 1, 35, 4, 2, 37, 21], [0, 7, 0, 600, 90, 1, 600, 99]]) for (const flip of [false, true]) {
        r.release(start)
        const t = textureOf(r, { width: width * 2 + 1, height: height * 2, layers: 3, mips: 2, bpp: srcBpp }), level = t.levels[1], row = w * dstBpp + 5, gap = row * h + 7
        for (let i = level.base; i < level.end; i++) bytes[i] = rnd() < .1 ? 0 : rnd() * 256
        const before = bytes.slice(level.base, level.end), dst = r.alloc(gap * layers + 32) + 3, want = new Uint8Array(gap * layers + 16).fill(0x5a)
        bytes.fill(0x5a, dst, dst + want.length)
        for (let l = 0; l < layers; l++) for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) for (let k = 0; k < dstBpp; k++) {
          const from = level.pixel(x + i, y + j, layer + l), a = Math.max(...bytes.subarray(from, from + 4))  // colour above alpha raises it
          let c = k < srcBpp ? bytes[from + k] : 0
          if (unpremultiply) c = k == 3 ? a : a ? Math.round(c * 255 / a) : 0
          want[l * gap + (flip ? h - 1 - j : j) * row + i * dstBpp + k] = c
        }
        await r.run([r.read(t.at, 1, srcBpp, x, y, layer, w, h, layers, flip ? dst + (h - 1) * row : dst, flip ? -row : row, gap, dstBpp, unpremultiply || 0)])
        // Nothing else is written, neither gaps nor the texture.
        assert.ok(Buffer.compare(bytes.slice(dst, dst + want.length), want) == 0, `${srcBpp} -> ${dstBpp} ${[x, y, w, h]} ${flip}`)
        assert.ok(Buffer.compare(bytes.slice(level.base, level.end), before) == 0)
      }
    // Boxes that are not inside the level do nothing.
    r.release(start)
    const t = textureOf(r, { width: 8, height: 8, bpp: 4 }), dst = r.alloc(4096)
    bytes.fill(7, dst, dst + 4096)
    for (const box of [[1, 0, 0, 8, 1, 1], [0, 8, 0, 8, 1, 1], [0, 0, 1, 1, 1, 1], [0, 0, 0, 8, 0, 1]]) await r.run([r.read(t.at, 0, 4, ...box, dst, 32, 256, 4, 0)])
    assert.ok(bytes.subarray(dst, dst + 4096).every(b => b == 7))
  })

  const halfToFloat = h => (h >> 15 ? -1 : 1) * (h >> 10 & 31 ? 2 ** ((h >> 10 & 31) - 15) * (1 + (h & 1023) / 1024) : (h & 1023) * 2 ** -24)
  const bits = (w, n, at) => Math.floor(w / 2 ** at) % 2 ** n
  const fields = f => [w => f.map(([n, at]) => bits(w, n, at)), () => .5]
  // gm_mipmaps.format, bytes per pixel, channels of a pixel, and the error allowed for a value.
  const MIP_FORMATS = [
    ...[1, 2, 4].map(n => ['unorm8', 0, n, (v, at) => Array.from({ length: n }, (_, c) => v.getUint8(at + c)), () => .5]),
    ...[1, 2, 4].map(n => ['float16', 1, 2 * n, (v, at) => Array.from({ length: n }, (_, c) => halfToFloat(v.getUint16(at + 2 * c, true))), x => Math.max(Math.abs(x) * 2 ** -11, 2 ** -25)]),
    ...[1, 2, 4].map(n => ['float32', 2, 4 * n, (v, at) => Array.from({ length: n }, (_, c) => v.getFloat32(at + 4 * c, true)), () => 1e-4]),
    ...[['rgb565', 3, [[5, 11], [6, 5], [5, 0]]], ['rgba4', 4, [[4, 12], [4, 8], [4, 4], [4, 0]]], ['rgb5a1', 5, [[5, 11], [5, 6], [5, 1], [1, 0]]], ['rgb10a2', 6, [[10, 0], [10, 10], [10, 20], [2, 30]]]]
      .map(([name, id, f]) => [name, id, id == 6 ? 4 : 2, (v, at) => fields(f)[0](id == 6 ? v.getUint32(at, true) : v.getUint16(at, true)), () => .5]),
    ['r11g11b10', 7, 4, (v, at) => { const w = v.getUint32(at, true); return [halfToFloat(bits(w, 11, 0) << 4), halfToFloat(bits(w, 11, 11) << 4), halfToFloat(bits(w, 10, 22) << 5)] }, x => x / 60],
    ['rgb9e5', 8, 4, (v, at) => { const w = v.getUint32(at, true); return [0, 9, 18].map(s => bits(w, 9, s) * 2 ** (bits(w, 5, 27) - 24)) }, (x, all) => Math.max(...all) / 500]
  ]
  test('mipmaps', async () => {
    const r = await setup(small), start = r.mark(), { view } = r
    for (const [name, id, bpp, read, tolerance] of MIP_FORMATS) for (const [width, height, layers] of [[16, 16, 1], [37, 21, 2], [1, 9, 1], [6, 1, 1], [150, 130, 1], [257, 64, 1]]) {
      r.release(start)
      const mips = Math.floor(Math.log2(Math.max(width, height))) + 1, t = textureOf(r, { width, height, layers, mips, bpp }), [top] = t.levels
      for (let at = top.base; at < top.end; at += 2) view.setUint16(at, id == 1 ? rnd() * 0x7800 | (rnd() > .5) << 15 : rnd() * 65536, true)
      if (id == 2) for (let at = top.base; at < top.end; at += 4) view.setFloat32(at, rnd() * 20 - 10, true)
      // No infinities and NaNs: exponents of at most 29.
      if (id == 7) for (let at = top.base; at < top.end; at += 4) view.setUint32(at, (view.getUint32(at, true) & ~(1 << 7 | 1 << 18 | 1 << 28)) >>> 0, true)
      await r.run([r.mipmaps(t.at, id, bpp)])
      const bad = []
      for (let i = 1; i < mips; i++) {
        const a = t.levels[i - 1], b = t.levels[i]
        // The part of a texel of level i - 1 that is inside of a texel of level i.
        const cover = (n, m, x) => Array.from({ length: n }, (_, s) => [s, Math.max(0, Math.min(s + 1, (x + 1) * n / m) - Math.max(s, x * n / m)) * m / n]).slice(Math.floor(x * n / m), Math.ceil((x + 1) * n / m) + 1).filter(c => c[1] > 1e-9)
        for (let l = 0; l < layers; l++) for (let y = 0; y < b.h; y++) { const rows = cover(a.h, b.h, y); for (let x = 0; x < b.w; x++) {
          const got = read(view, b.pixel(x, y, l)), want = got.map(() => 0)
          for (const [sx, wx] of cover(a.w, b.w, x)) for (const [sy, wy] of rows) read(view, a.pixel(sx, sy, l)).map((v, c) => want[c] += v * wx * wy)
          if (got.some((g, c) => !(Math.abs(g - want[c]) <= tolerance(want[c], want) * 1.001 + 1e-4))) bad.push(`${name} ${bpp} ${width}x${height} level ${i} (${x}, ${y}, ${l}): got ${got} want ${want}`)
        } }
        assert.ok(new Uint8Array(view.buffer, b.end, 16).every(x => x == 0x5a))
      }
      assert.deepEqual(bad.slice(0, 3), [])
    }
  })

  test('clears', async () => {
    const r = await setup(small), start = r.mark(), { view } = r, bytes = new Uint8Array(r.memory.buffer)
    // The largest value of each channel, if they are not floats.
    const tops = { unorm8: [255, 255, 255, 255], rgb565: [31, 63, 31], rgba4: [15, 15, 15, 15], rgb5a1: [31, 31, 31, 1], rgb10a2: [1023, 1023, 1023, 3] }
    // Two attachments of different sizes: only the area that both cover is cleared.
    for (const [name, id, bpp, read, tolerance] of MIP_FORMATS) for (const mask of [15, 5, 8, 0, 256 | 512]) for (const [w, h, other] of [[37, 21, [29, 15]], [64, 600, [64, 600]], [1, 1, [5, 5]]]) {
      r.release(start)
      const color = [.3, 1.7, .62, .55], t = textureOf(r, { width: w, height: h, bpp }), ints = textureOf(r, { width: other[0], height: other[1], bpp: 4 }), target = r.alloc(116)
      const { base, end, pixel } = t.levels[0], o = ints.levels[0], old = read(view, base)
      r.u32(target, 3, base, w, h, 0, 1, 1, o.base, ...other)
      r.u32(target + 100, 5, 5, 2, 2)  // the viewport does not matter
      await r.run([r.clearTarget(target, mask, color, .25, [[id, bpp], [0, 4], [0, 0]])])
      const bad = []
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const inside = x < other[0] && y < other[1], got = read(view, pixel(x, y)), top = tops[name]
        const want = got.map((_, c) => inside && (mask >> c & 1 || id == 8 && mask & 7) ? top ? Math.min(color[c], 1) * top[c] : color[c] : old[c])
        if (got.some((g, c) => !(want[c] == old[c] ? g == old[c] : Math.abs(g - want[c]) <= tolerance(want[c], want) * 1.001 + 1e-4))) bad.push(`${name} ${bpp} mask ${mask} (${x}, ${y}): got ${got} want ${want}`)
      }
      assert.deepEqual(bad.slice(0, 3), [])
      assert.ok(bytes.subarray(o.base, o.end).every(b => b == 0x5a)); assert.ok(bytes.subarray(end, end + 16).every(b => b == 0x5a))
    }
    for (const [id, bpp] of [[9, 4], [10, 8], [11, 1]]) for (const mask of [15, 256, 512, 256 | 512]) {
      r.release(start)
      const t = textureOf(r, { width: 33, height: 17, bpp }), { base, pixel } = t.levels[0], depth = Math.fround(1e-19 / 3)
      await r.run([r.clearTarget(r.targetOf(base, 33, 17), mask, [1, 1, 1, 1], depth, [[id, bpp]])])
      for (let y = 0; y < 17; y++) for (let x = 0; x < 33; x++) {
        const at = pixel(x, y)
        if (id < 11) assert.equal(view.getUint32(at, true) == 0x5a5a5a5a ? 'old' : view.getFloat32(at, true), mask & 256 ? depth : 'old')
        if (id > 9) assert.equal(bytes[at + (id == 10 ? 4 : 0)], mask & 512 ? 0 : 0x5a)
        if (id == 10) assert.ok(bytes.subarray(at + 5, at + 8).every(b => b == 0x5a))
      }
    }
  })

  test('index buffers, with primitive restart', async () => {
    const r = await setup({ width: 70, height: 50, texture: { width: 16, height: 16, options: 0, texel: noise } }), start = r.mark(), n = 24
    for (const size of [1, 2, 4]) for (let type = 0; type < 7; type++) for (const cull of type > 3 ? [0, 16, 32] : [0]) for (const flags of [0, 1]) {
      r.release(start)
      const restart = 2 ** (8 * size) - 1, verts = r.alloc(n * 8), count = 40, first = 3
      for (let i = 0; i < 2 * n; i++) r.f32(verts + 4 * i, rnd())
      const indices = Array.from({ length: first + count }, (_, i) => i > first && rnd() < .12 ? restart : Math.floor(rnd() * n)), buffer = r.alloc(indices.length * size)
      indices.forEach((x, i) => r.view[`setUint${8 * size}`](buffer + i * size, x, true))
      const geometry = (verts, first, count, buffer = 0, size = 0) => { const at = r.alloc(80); r.u32(at, verts, 2, first, count, 2, type | cull, 0, 0, 0, 0, flags); r.f32(at + 44, 0, 0, 0, 1, 1, 0); r.u32(at + 68, buffer, size); return at }
      // The same without indices: a draw for each part between restarts.
      const runs = [[]]
      for (const i of indices.slice(first)) i == restart ? runs.push([]) : runs.at(-1).push(i)
      const expanded = runs.filter(run => run.length).map(run => {
        const at = r.alloc(run.length * 8)
        run.forEach((i, k) => r.f32(at + 8 * k, r.view.getFloat32(verts + 8 * i, true), r.view.getFloat32(verts + 8 * i + 4, true)))
        return geometry(at, 0, run.length)
      })
      const sprites = [{ matrix: [.1, .8, .1, .05, -.1, .9], tint: [.5, .5, .5, .5] }], images = []
      for (const draws of [[[sprites, geometry(verts, first, count, buffer, size)]], expanded.map(g => [sprites, g])]) {
        r.clear()
        await r.run([r.pass(r.target, draws)])
        images.push(r.output())
      }
      assert.ok(cull || images[0].some(x => x)); assert.ok(Buffer.compare(...images) == 0, `type ${type | cull} size ${size}`)
    }
  })

  for (const perspective of [false, true]) test(`triangles with the same planes in one call${perspective ? ', in perspective' : ''}`, async () => {
    // A grid of triangles in the unit square, whose planes are all the same, so the rasteriser draws the ones that share no
    // pixel with one call. Then the same triangle twice, which must be drawn twice, as it blends. Then a strip.
    const r = await setup({ width: 150, height: 110, perspective, texture: { width: 64, height: 48, options: 3, texel: noise } }), start = r.mark(), N = 7
    const geometry = (points, type) => {
      const verts = r.alloc(points.length * 8), at = r.alloc(80)
      points.forEach(([x, y], i) => r.f32(verts + 8 * i, x, y))
      r.u32(at, verts, 2, 0, points.length, 2, type, 0, 0, 0, 0, 0); r.f32(at + 44, 0, 0, 0, 1, 1, 0)
      return at
    }
    const grid = []
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const [x0, x1, y0, y1] = [i / N, (i + 1) / N, j / N, (j + 1) / N]
      grid.push([[x0, y0], [x1, y0], [x1, y1]], [[x0, y0], [x1, y1], [x0, y1]])
    }
    grid.push(grid[17], grid[17])
    const strip = Array.from({ length: 2 * N + 2 }, (_, i) => [Math.floor(i / 2) / N, .3 + .4 * (i & 1)])
    const matrix = [.1, .7, .15, .05, -.1, .8, ...perspective ? [1, .3, -.2] : []]
    for (let k = 0; k < 6; k++) {
      r.release(start)
      const sprites = [{ matrix: matrix.map((m, i) => m + (i % 3 ? .01 * k : 0)), tint: [.5, .5, .5, .5] }], images = []
      const whole = [[sprites, geometry(grid.flat(), 4)], [sprites, geometry(strip, 5)]]
      // Each triangle on its own: one call each.
      const apart = [...grid.map(t => [sprites, geometry(t, 4)]), ...strip.slice(2).map((_, i) => [sprites, geometry(i & 1 ? [strip[i + 1], strip[i], strip[i + 2]] : strip.slice(i, i + 3), 4)])]
      for (const draws of [whole, apart]) {
        r.clear()
        await r.run([r.pass(r.target, draws)])
        images.push(r.output())
      }
      assert.ok(images[0].some(x => x)); assert.ok(Buffer.compare(...images) == 0, `frame ${k}`)
    }
  })

  test('commands of a list are in order', async () => {
    // One texture is uploaded, sampled, changed, drawn to and sampled again, in one list. Each step changes the result.
    const options = { width: 211, height: 157, texture: { width: 64, height: 48, options: 7 | 40, texel: noise } }
    const [one, steps, many] = await Promise.all([setup(options), setup(options), setup({ ...options, threads: 4 })])
    for (let frame = 0; frame < 60; frame++) {
      const sprites = Array.from({ length: 4 }, () => randomSprites(6, .9)), data = Uint8Array.from({ length: 2 * 131 * 93 * 4 }, () => rnd() * 256), images = []
      for (const r of [one, steps, many]) {
        const start = r.mark(), { at, levels } = textureOf(r, { width: 131, height: 93, mips: 8, options: 7, bpp: 4 }), src = r.alloc(data.length), copies = [0, 1, 2].map(() => r.alloc(131 * 93 * 4))
        new Uint8Array(r.memory.buffer).set(data, src)
        const use = s => s.map(s => ({ ...s, texture: at })), row = 131 * 4, commands = [
          r.upload(at, 0, 4, 0, 0, 0, 131, 93, 1, src, row, 0, 4, 1), r.mipmaps(at, 0, 4), r.pass(r.target, [[use(sprites[0])]]),
          r.upload(at, 0, 4, 11, 7, 0, 100, 80, 1, src + 93 * row, row, 0, 4, 1), r.pass(r.target, [[use(sprites[1])]]), r.mipmaps(at, 0, 4), r.pass(r.target, [[use(sprites[2])]]),
          // Read, clear, draw, read, then upload what was read.
          r.read(at, 0, 4, 0, 0, 0, 131, 93, 1, copies[0], row, 0, 4, 1), r.clearTarget(r.targetOf(levels[0].base, 131, 93), 15, [.2, .4, .1, .5], 0, [[0, 4]]),
          r.pass(r.targetOf(levels[0].base, 131, 93), [[sprites[3]]]), r.read(at, 0, 4, 0, 0, 0, 131, 93, 1, copies[1], row, 0, 4, 0), r.mipmaps(at, 0, 4), r.pass(r.target, [[use(sprites[0])]]),
          r.upload(at, 0, 4, 0, 0, 0, 131, 93, 1, copies[0], row, 0, 4, 1), r.clearTarget(r.targetOf(levels[0].base, 131, 93), 1, [1, 0, 0, 0], 0, [[0, 4]]), r.pass(r.target, [[use(sprites[1])]]),
          r.read(at, 0, 4, 0, 0, 0, 131, 93, 1, copies[2], row, 0, 4, 0)
        ]
        r.clear()
        if (r == steps) for (const c of commands) await r.run([c])
        else await r.run(commands)
        images.push(Buffer.concat([r.output(), ...copies.map(c => new Uint8Array(r.memory.buffer).slice(c, c + 131 * 93 * 4))]))
        r.release(start)
      }
      assert.ok(Buffer.compare(images[0], images[1]) == 0); assert.ok(Buffer.compare(images[0], images[2]) == 0, `frame ${frame}`)
    }
    await many.close()
  })

  test('workers generate each level after the one before', async () => {
    const [one, many] = await Promise.all([setup(small), setup({ ...small, threads: 4 })]), starts = [one.mark(), many.mark()]
    for (let i = 0; i < 60; i++) {
      const [format, bpp] = [[0, 4], [1, 4], [3, 2]][i % 3], data = new Uint8Array(1032 * 400 * bpp).map(() => rnd() * 120), images = []
      for (const [k, r] of [one, many].entries()) {
        r.release(starts[k])
        const { at, levels } = textureOf(r, { width: 1031, height: 399, mips: 11, bpp }), bytes = new Uint8Array(r.memory.buffer)
        bytes.set(data, levels[0].base)
        await r.run([r.mipmaps(at, format, bpp)])
        images.push(levels.map(l => Buffer.from(bytes.slice(l.base, l.end))))
      }
      images[0].forEach((level, l) => assert.ok(Buffer.compare(level, images[1][l]) == 0, `run ${i}, level ${l}`))
    }
    await many.close()
  })

  if (process.env.BENCH) test('timings', async t => {
    for (const [name, options] of [['nearest', 0], ['bilinear', 3], ['trilinear', 7], ['trilinear, anisotropic', 135]]) for (const threads of [0, 4]) {
      const r = await setup({ width: 1280, height: 720, threads, texture: { width: 256, height: 256, options, texel: noise } })
      const sprites = Array.from({ length: 10 }, () => ({ matrix: [0, 1, 0, 0, 0, 1], rect: [0, 0, 8, 4], tint: [.5, .5, .5, .5] }))
      let best = Infinity
      for (let i = 0; i < 12; i++) best = Math.min(best, (await r.render(sprites)).ms)
      t.diagnostic(`${name}, ${threads || 1} thread(s): ${(1280 * 720 * 10 / best / 1000).toFixed(0)} Mpix/s`)
      await r.close()
    }
    for (const threads of [0, 4]) {
      const r = await setup({ ...small, threads }), { at } = textureOf(r, { width: 2048, height: 2048, mips: 12, bpp: 4 }), src = r.alloc(2048 * 2048 * 4), result = []
      for (const [name, command] of [['upload RGBA', () => r.upload(at, 0, 4, 0, 0, 0, 2048, 2048, 1, src, 8192, 0, 4, 0)], ['upload RGBA, premultiplied', () => r.upload(at, 0, 4, 0, 0, 0, 2048, 2048, 1, src, 8192, 0, 4, 1)],
        ['upload RGB', () => r.upload(at, 0, 4, 0, 0, 0, 2048, 2048, 1, src, 6144, 0, 3, 0)], ['clear', () => r.clearTarget(r.targetOf(r.view.getUint32(at + 28, true), 2048, 2048), 15, [1, 1, 1, 1], 0, [[0, 4]])], ['read RGBA', () => r.read(at, 0, 4, 0, 0, 0, 2048, 2048, 1, src, 8192, 0, 4, 0)], ['read RGBA, unpremultiplied', () => r.read(at, 0, 4, 0, 0, 0, 2048, 2048, 1, src, 8192, 0, 4, 1)], ['mipmaps RGBA8', () => r.mipmaps(at, 0, 4)], ['mipmaps RG16F', () => r.mipmaps(at, 1, 4)]]) {
        let best = Infinity
        for (let i = 0; i < 8; i++) best = Math.min(best, await r.run([command()]))
        result.push(`${name} ${best.toFixed(1)} ms`)
      }
      t.diagnostic(`2048x2048, ${threads || 1} thread(s): ${result.join(', ')}`)
      await r.close()
    }
  })
}

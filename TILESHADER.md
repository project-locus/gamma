# Gamma on the CPU

A backend for Gamma that draws without WebGL or WebGPU. Sprites are rasterised by C code (`tileshader/gm_raster.c`, `tileshader/gm_work.c`) in WebAssembly, with a pool of workers, and shaders are compiled to WebAssembly SIMD by glerse's tile shader backend.

Load `min/gamma-tileshader.min.js` (90 KB gzipped) instead of `gamma.js` or `webgpu.js`, never together. It defines the same `Gamma`, and the extensions (`input.js`, `font.js`, `gui.js`, `utils.js`) work on top of it as usual. `min/monolith-tileshader.min.js` includes them:

```js
await Gamma(canvas, globalThis, Gamma.ALPHA_CHANNEL)
setSize(width, height)
loop(() => ctx.drawRect(0, 0, .5, .5, vec4(1, 0, 0, 1)))
```

## Requirements

To draw with several workers, they must share memory, which browsers only allow if the page is cross-origin isolated. Serve it over HTTPS (or from localhost) with these headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Without them everything still works, but with a single worker, so drawing is slower, and `Gamma()` logs a warning. `$.gl.shared` tells which it is.

A Content Security Policy must allow `worker-src blob:` and `script-src 'wasm-unsafe-eval' 'unsafe-eval'` (Gamma generates code).

## How it works

- The main thread packs sprites straight into the shared memory and never waits. It makes lists of commands (draw, clear, upload, mipmaps, read), which all workers run together with `gm_run()`. The order of commands is kept.
- Without shared memory, the only worker has a memory of its own. The main thread keeps a mirror with the same addresses, where only what it writes itself is valid. Those parts are copied and transferred along with each list, and the worker transfers back what `readData()` asks for. As the main thread only finds out between tasks that a list is done, drawing a lot in one task takes more memory.
- To show a frame, a worker reads the canvas back into an `ImageBitmap`. It's put on the canvas by an `ImageBitmapRenderingContext`: in the worker if the canvas can be transferred (`transferControlToOffscreen`), otherwise the bitmap is posted to the main thread.
- `loop()` skips a frame if the workers are 2 frames behind. Outside of `loop()`, what was drawn is shown with the next frame after `flush()`.

`Gamma.threads` is the number of workers of instances created from then on, by default one less than the number of CPU threads. It has no effect without shared memory. `$.backend` is `'software-tileshader'`, and `$.gl` has `memory` (the mirror, without shared memory), `shared`, `threads` and `offscreen` (whether the canvas is drawn to by a worker).

## Differences from the WebGL2 backend

- No MSAA: the flag is ignored, and surfaces have 1 sample.
- A drawable can have up to 7 colour textures, plus a depth or stencil buffer (`Drawable.MAX_TARGETS`).
- Shaders can't declare their own `uniform`s. Use the `uniforms` option.
- `DRAW_RGB9_E5` is not available: these textures can only be sampled.
- If a canvas with an alpha channel has colours above their alpha (e.g. after `Blend.ADD`), alpha is raised to the brightest channel when it's shown, as an `ImageBitmap` can't hold such pixels. It looks the same over black, and slightly darker over other backgrounds.
- Rounding differs in places: a few pixels exactly on an edge, and one step of formats such as RGBA4.

Once a canvas was transferred to a worker, other code can't use it as a canvas of its own: `width`, `height` and `toBlob()` are replaced to keep working.

## Building

```sh
git submodule update --init   # once after cloning, or clone with --recurse-submodules
tileshader/build.sh   # tileshader/gm_raster.wasm, only needed after changing the C code. Needs clang with the wasm32 target, and wasm-ld or rust-lld
node build.js         # min/
node test/serve.mjs   # http://localhost:8080/?tileshader&example=3d runs the examples. Leave out tileshader to compare
```

`src/gamma-tileshader.js` is not complete: `bundle.js` adds `gm_raster.wasm` and the shader compiler. Parts of it are marked as shared with `gamma.js` and must be kept in sync. The compiler is [glerse](https://github.com/BlobTheKat/glerse), a git submodule in `glerse/`. It compiles shaders to the `gm_pipeline` of its `src/gm_raster.h`, which the C code includes from there.

## Tests

```sh
node --test test/gm_raster.test.mjs    # the rasteriser. BENCH=1 prints timings
node --test test/tileshader.test.mjs   # the backend in headless Chrome, compared with gamma.js. CHROME is the path of the browser
```

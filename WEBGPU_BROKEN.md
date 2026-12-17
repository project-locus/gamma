# WebGPU backend: what's broken

`src/gamma-webgpu.js` is an **experimental** WebGPU backend that replaces `src/gamma.js`. It's not complete by itself: `bundle.js` adds [glerse](https://github.com/BlobTheKat/glerse), a git submodule, when building `min/` or serving with `test/serve.mjs`. This file lists where it doesn't behave as `docs/gamma-global.d.ts` specifies. Anything that is emulated and behaves the same isn't listed.

Status: tested only against a mocked GPUDevice in Node. The generated WGSL, including GLSL translations, has not been compiled by a real implementation.

## Shaders

- **Errors in WGSL are not thrown by `Shader()`.** WebGPU compiles asynchronously, so errors in given WGSL, or in a translation of GLSL, are logged to the console, and draws with that shader do nothing. GLSL errors that glerse detects are thrown.
- **GLSL can't declare its own `uniform`s.** `Shader()` throws. Only the `uniforms` option works.
- **Integer textures read through TEXTURE uniforms** (`usampler2DArray`) ignore the texture's wrap mode (always clamp-to-edge) and read level 0 unless the call gives a level.

## Formats

- **`ImageBitmap`s are assumed to be made with `Gamma.bitmapOpts`** (premultiplied, flipped). WebGL uploads ImageBitmaps unchanged, but WebGPU converts from the bitmap's alpha state and orientation, which can't be read. For a bitmap made differently, set properties on it before uploading: `premultiply` (whether its alpha is premultiplied), `flipY` (whether to flip it during upload, i.e. whether it is *not* already flipped), and optionally `colorSpace` (`'srgb'` or `'display-p3'`, the color space to convert to). For example, a bitmap made with `{premultiplyAlpha: 'none', imageOrientation: 'flipY'}` needs `bitmap.premultiply = false`. These properties work on other image sources too, overriding the defaults (premultiplied, flipped).
- **`DEPTH32F_STENCIL` without the `depth32float-stencil8` feature** falls back to a 24-bit encoding of depth:
  - Depth precision is about 5 significant digits (relative error ≤ 2^-18).
  - **Read through a TEXTURE uniform in GLSL, these textures give encoded values, not depth.** TEXTURE params, `fGetColor(int, …)` and `readData()` decode them.

## Sampling

- **Integer, depth and unfilterable 32F textures sampled through slots** (COLOR params, `fGetColor`/`uGetColor`/`dGetValue` with a TEXTURE param) always read mip level 0, without anisotropy. Texel reads (`fGetPixel`, …) take any level.
- **Fewer textures per draw.** A shader's slots (`maxSampledTexturesPerShaderStage`, usually 16; GLSL TEXTURE uniforms take some) are split between filterable-float, unfilterable-float and integer textures. When a draw needs more of one kind, the shader switches to a variant with a different split, built the first time it's needed. There are at most 3 variants per shader. A draw that fits none of them leaves the extra textures out, with a warning. Each switch flushes the batch, so alternating between draws that need different splits costs batches.
- **A texture can't be sampled in a pass that draws to it, even a different layer or mip of it.** An empty texture is sampled instead. WebGL allows sampling a layer or mip that isn't being drawn to.

## Draw targets

- **All targets of a Drawable must have the same size and sample count**, including the depth/stencil one. Otherwise draws are skipped with a warning.
- **Color targets are limited by `maxColorAttachmentBytesPerSample`** (32 bytes by default). For example, 3 × `RGBA32F` fails even when `MAX_TARGETS` allows it.
- **`Texture.paste(surface)` doesn't copy stencil** from multisampled or partial pastes of `DEPTH32F_STENCIL` surfaces. Multisampled or partial `STENCIL` surfaces can't be pasted at all.

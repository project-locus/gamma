// One check for each bug that was found in a backend. Each returns [got, wanted], or a list of these. Colors are 0-255
const white = [255, 255, 255, 255], none = [0, 0, 0, 0], red = [255, 0, 0, 255], green = [0, 255, 0, 255], blue = [0, 0, 255, 255]
const target = ($, w = 1, h = 1, f = $.Formats.RGBA) => { const t = $.Texture(w, h, 1, 0, f), d = $.Drawable(); d.setTarget(0, t); d.clear(0, 0, 0, 0); return [d, t] }
const px = async t => [...await t.readData()]
const full = ($, vertex, type, ...v) => { const g = $.Geometry2D(vertex, type); for(const [x, y] of [[0, 0], [2, 0], [0, 2]]) g.addPoint(x, y, ...v); g.upload(); return g }
const vertexSize = async ($, t) => {
	const out = []
	{
		const v = $.Geometry2D.Vertex(t), [d, o] = target($); d.geometry = full($, v, $.TRIANGLES, {x: 1, y: .2}, {x: 0, y: 0, z: 0, w: 0})
		d.shader = $.Shader('void main(){color=vec4(vparam0,0,1);}', {vertex: v}); d.draw(); out.push([await px(o), [255, 51, 0, 255]])
	}
	return out
}
const bugs = {
	'Gamma.fetch can be overwritten': async $ => {
		const url = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', {fetch} = Gamma, urls = []
		const a = await px(await $.Texture.from(url))
		Gamma.fetch = u => { urls.push(u); return fetch(url) }
		try{
			const b = await px(await $.Texture.from('custom:x'))
			return [[a, red], [b, red], [[urls.length, +(urls[0] == 'custom:x')], [1, 1]]]
		}finally{ Gamma.fetch = fetch }
	},
	'integer textures: every param and uniform type': async $ => {
		const out = [], t = $.Texture(1, 1, 1, 0, $.Formats.RGBA8).pasteData(new Uint8Array([10, 20, 30, 40])), want = [10, 20, 30, 40], flat = {x: 10, y: 20, z: 30, w: 40}
		for(const T of ['UTEXTURE', 'ITEXTURE', 'UCOLOR', 'ICOLOR']) for(const kind of ['params', 'uniforms']) for(const v of T.endsWith('COLOR') ? [t, flat] : [t]) for(const mixed of [false, true]){
			const [d, o] = target($), n = kind == 'params' ? 'param0' : 'uni0', f = $.Texture(1, 1)
			d.shader = $.Shader(`void main(){color=vec4(${T.endsWith('COLOR') ? n+'(pos)' : `uGetPixel(${n},ivec3(0),0)`})/255.${mixed ? `+getColor(param${kind == 'params' ? 1 : 0},vec3(pos,0))` : ''};}`, {[kind]: $[T], ...mixed ? {params: kind == 'params' ? [$[T], $.TEXTURE] : $.TEXTURE} : {}})
			if(kind == 'uniforms') d.shader.uniforms(v), mixed ? d.draw(f) : d.draw(); else mixed ? d.draw(v, f) : d.draw(v)
			out.push([await px(o), want])
		}
		return out
	},
	'integer textures: getSize()': async $ => {
		const [d, o] = target($); d.shader = $.Shader('void main(){color=vec4(getSize(param0,0),255)/255.;}', {params: $.UTEXTURE})
		d.draw($.Texture(5, 7, 3, 0, $.Formats.RGBA8)); return [await px(o), [5, 7, 3, 255]]
	},
	'FTEXTURE params': async $ => {
		const [d, o] = target($); d.shader = $.Shader('void main(){color=fGetPixel(param0,ivec3(0),0);}', {params: $.FTEXTURE})
		d.draw($.Texture(1, 1, 1, 0, $.Formats.RGBA32F).pasteData(new Float32Array([1, 0, 1, 1]))); return [await px(o), [255, 0, 255, 255]]
	},
	'all texture units in use, then a new texture': async $ => {
		const [d, o] = target($, 40, 1), T = () => $.Texture(1, 1).pasteData(new Uint8Array(white))
		for(let i = 0; i < 40; i++) d.drawRect(i/40, 0, 1/40, 1, T())
		// A shader without textures, while all units are still taken
		d.shader = $.Shader.SIMPLE; d.drawRect(0, 0, 0, 0, $.vec4(1)); T()
		return [await px(o), Array(40).fill(white).flat()]
	},
	'Blend.REVERSE_SUBTRACT': async $ => {
		const [d, o] = target($); d.clear(.8, .6, .2, .4); d.blend = $.Blend.REVERSE_SUBTRACT; d.draw($.vec4(.2, .2, .4, .8)); return [await px(o), [153, 102, 0, 102]]
	},
	'vertex size of 4 words': $ => vertexSize($, $.VEC2),
	'vertex size of 8 words': $ => vertexSize($, [$.VEC2, $.VEC4]),
	'more than 2 vertex components in 2D': async $ => {
		const v = $.Geometry2D.Vertex([$.VEC3, $.VEC3]), [d, o] = target($); d.geometry = full($, v, $.TRIANGLES, {x: 1, y: 0, z: .2}, {x: 0, y: .4, z: 0})
		d.shader = $.Shader('void main(){color=vec4(vparam0+vparam1,1);}', {vertex: v}); d.draw(); return [await px(o), [255, 102, 51, 255]]
	},
	'vparamN that share a word, in 3D': async $ => {
		const v = $.Geometry3D.Vertex([$.FLOAT, $.FLOAT, $.FLOAT]), [d, o] = target($), g = $.Geometry3D(v, $.TRIANGLES), e = d.sub3d()
		for(const [x, y] of [[0, 0], [2, 0], [0, 2]]) g.addPoint(x, y, 0, .2, .4, .8)
		g.upload(); e.geometry = g; e.shader = $.Shader('void main(){color=vec4(vparam0,vparam1,vparam2,1);}', {vertex: v}); e.draw(); return [await px(o), [51, 102, 204, 255]]
	},
	'vparamN that share a word': async $ => {
		const v = $.Geometry2D.Vertex([$.FLOAT, $.FLOAT, $.INT, $.FLOAT]), [d, o] = target($); d.geometry = full($, v, $.TRIANGLES, .2, .4, -3, .8)
		d.shader = $.Shader('void main(){int i=vparam2;color=vec4(vparam0,vparam1,i==-3?1.:0.,vparam3);}', {vertex: v}); d.draw(); return [await px(o), [51, 102, 255, 204]]
	},
	'readData() of several layers': async $ => {
		const t = $.Texture(3, 2, 4), a = new Uint8Array(96).map((_, i) => i*2); t.pasteData(a)
		return [[await px(t), [...a]], [[...await t.readData(0, 0, 1, 3, 2, 2)], [...a.slice(24, 72)]]]
	},
	'gl_FrontFacing after CW_ONLY and CCW_ONLY': async $ => {
		const out = [], s = $.Shader('void main(){color=gl_FrontFacing?vec4(0,1,0,1):vec4(1,0,0,1);}')
		for(const before of [0, $.CW_ONLY, $.CCW_ONLY]) for(const ccw of [true, false]) for(const only of [0, $.CW_ONLY, $.CCW_ONLY]){
			const [d, o] = target($), [e] = target($); d.shader = s; e.geometry = full($, null, $.TRIANGLES|before); e.draw($.vec4(1))
			const g = $.Geometry2D(null, $.TRIANGLES|only); for(const [x, y] of ccw ? [[0, 0], [2, 0], [0, 2]] : [[0, 0], [0, 2], [2, 0]]) g.addPoint(x, y)
			g.upload(); d.geometry = g; d.draw(); out.push([await px(o), only == (ccw ? $.CW_ONLY : $.CCW_ONLY) ? none : ccw ? green : red])
		}
		return out
	},
	'reset() and resetTo() after mask and blend': async $ => {
		const out = []
		for(const undo of [d => d.reset(), d => d.resetTo($.Drawable())]) for(const set of [d => d.mask = $.R, d => d.blend = $.Blend.SUBTRACT]){
			const [d, o] = target($, 2, 1); set(d); d.drawRect(0, 0, .5, 1, $.vec4(1)); undo(d); d.drawRect(.5, 0, .5, 1, $.vec4(1)); out.push([(await px(o)).slice(4), white])
		}
		return out
	},
	'start of indexed geometry counts indices': async $ => {
		const out = []
		for(const A of [Uint8Array, Uint16Array, Uint32Array]){
			// 3 triangles, each on its own pixel: draw the second only
			const g = $.Geometry2D(null, $.TRIANGLES), [d, o] = target($, 3, 1)
			for(let i = 0; i < 3; i++) g.addPoint(i/3, -1), g.addPoint((i+1)/3, -1), g.addPoint((i+.5)/3, 3)
			g.upload(new A([0, 1, 2, 3, 4, 5, 6, 7, 8])); d.geometry = g.sub(3, 3); d.draw($.vec4(1)); out.push([await px(o), [...none, ...white, ...none]])
			const [e, p] = target($, 3, 1), h = g.sub(3, 3); e.geometry = h; h.start = 6; e.draw($.vec4(1)); out.push([await px(p), [...none, ...none, ...white]])
		}
		return out
	},
	'DEPTH mask without a test writes depth': async $ => {
		const out = []
		for(const f of ['DEPTH32F', 'DEPTH32F_STENCIL']){
			const [d, o] = target($, 1, 1); d.setTarget(-1, $.Texture(1, 1, 1, 0, $.Formats[f]))
			d.mask = $.RGBA|$.DEPTH; d.clear(0, 0, 0, 0)
			const at = (z, mask, c) => { const e = d.sub3dPersp(0, 1); e.translate(0, 0, z); e.scale(z); e.geometry = null; e.mask = mask; e.drawCube(-5, -5, 0, 10, 10, 0, c) }
			const T = $.RGBA|$.IF_CLOSER
			at(2, $.RGBA|$.DEPTH, $.vec4(1, 0, 0, 1)); at(3, T, $.vec4(0, 1, 0, 1)); out.push([await px(o), red])     // behind what was written
			at(4, $.RGBA|$.DEPTH, $.vec4(0, 0, 1, 1)); out.push([await px(o), blue]); at(3, T, $.vec4(0, 1, 0, 1)); out.push([await px(o), green]) // drawn and written though further
			at(9, $.RGBA, red.reduce((v, x, i) => (v['xyzw'[i]] = x/255, v), {})); at(3.5, T, $.vec4(0, 0, 1, 1)); out.push([await px(o), blue])    // no DEPTH: not written
		}
		return out
	},
	'readData() of integer textures': async $ => {
		const out = []
		for(const [b, A] of [[8, Uint8Array], [16, Uint16Array], [32, Uint32Array]]) for(const n of [1, 2, 4]){ const a = new A(n*4).map((_, i) => i*(b > 8 ? 4000 : 5)+1); out.push([await px($.Texture(4, 1, 1, 0, $.Formats['RGBA'.slice(0, n)+b]).pasteData(a)), [...a]]) }
		return out
	},
	// The 4th is unused
	'readData() of RGB formats has 4 channels': async $ => {
		const out = []
		for(const [f, A, k] of [['RGB', Uint8Array, 1], ['RGB8', Uint8Array, 1], ['RGB16', Uint16Array, 4000], ['RGB32', Uint32Array, 70000], ['RGB16F', Uint16Array, 1000], ['RGB16F_32F', Float32Array, 10], ['RGB32F', Float32Array, 10]]){
			const a = new A(3*2*2*2).map((_, i) => (i+1)*k), t = $.Texture(2, 2, 2, 0, $.Formats[f]).pasteData(a), r = await t.readData(), q = await t.readData(1, 0, 1, 1, 2, 1)
			out.push([[r.length, q.length, r instanceof A], [32, 8, true]], [[...r].filter((_, i) => i%4 < 3), [...a]], [[...q].filter((_, i) => i%4 < 3), [...a.slice(15, 18), ...a.slice(21, 24)]])
		}
		return out
	},
	'readData() of depth textures and surfaces': async $ => {
		const out = []
		for(const f of ['DEPTH32F', 'DEPTH32F_STENCIL']){
			// Each pixel of each layer is at its own depth. Those are scaled by 100
			const t = $.Texture(4, 2, 2, 0, $.Formats[f]), s = $.Texture.Surface(4, 2, 0, $.Formats[f]), at = (x, y, l) => 100+x*50+y*300+l*1000, all = (l, x0, y0, w, h) => Array.from({length: w*h}, (_, i) => at(x0+i%w, y0+(i/w|0), l))
			const shader = $.Shader('void main(){setDepth(1.+floor(gl_FragCoord.x)*.5+floor(gl_FragCoord.y)*3.+param0*10.);color=vec4(1);}', {params: $.FLOAT}), get = async (t, ...a) => [...await t.readData(...a)].map(x => Math.round(x*100))
			for(const [o, l] of [[t, 0], [t, 1], [s, 0]]){ const [d] = target($, 4, 2); d.setTarget(-1, o, l); d.mask = $.RGBA|$.DEPTH; d.clear(0, 0, 0, 0, 1); d.shader = shader; d.draw(l) }
			out.push([await get(t), [...all(0, 0, 0, 4, 2), ...all(1, 0, 0, 4, 2)]], [await get(t, 1, 1, 1, 3, 1, 1), all(1, 1, 1, 3, 1)], [await get(s), all(0, 0, 0, 4, 2)], [await get(s, 2, 0, 1, 2), all(0, 2, 0, 1, 2)])
		}
		return out
	},
	'readData() of packed formats and of 16-bit floats as 32-bit': async $ => {
		const out = [], get = async (t, A, ...a) => { const r = await t.readData(...a); return [r instanceof A, ...r] }
		for(const [f, A, n, v] of [
			['RGB565', Uint16Array, 1, [0xF81F, 0x07E0, 0x1234, 0xFFFF]], ['RGB5_A1', Uint16Array, 1, [0xF83F, 0x07C1, 0x1235, 0xFFFE]], ['RGBA4', Uint16Array, 1, [0xF00F, 0x1234, 0xABCD, 0x0F0E]],
			['RGB10_A2', Uint32Array, 1, [0xC00003FF, 0x12345678, 0xFFFFFFFF, 5]], ['R11F_G11F_B10F', Uint32Array, 1, [0x781E03C0, 0x702003C0, 0, 0x3C0]],
			// The last two are the largest, and one with a small exponent
			['RGB9_E5', Uint32Array, 1, [(16<<27|256<<18|128<<9|300)>>>0, (20<<27|511<<9|1)>>>0, 0xFFFFFFFF, 7<<9|3]],
			['R16F_32F', Float32Array, 1, [1, -2.5, 1000, .125]], ['RG16F_32F', Float32Array, 2, [1, -2.5, 1000, .125, 3, 4, 5, 6]]
		]){
			const t = $.Texture(2, 2, 1, 0, $.Formats[f]).pasteData(new A(v)), two = $.Texture(2, 2, 2, 0, $.Formats[f])
			two.pasteData(new A(v), 0, 0, 1, 2, 2, 1)
			out.push([await get(t, A), [true, ...v]], [await get(two, A, 1, 0, 1, 1, 2, 1), [true, ...v.slice(n, 2*n), ...v.slice(3*n)]])
		}
		// Surfaces
		for(const [f, A, want] of [['RGB565', Uint16Array, [0xF800]], ['RGB5_A1', Uint16Array, [0xF801]], ['RGBA4', Uint16Array, [0xF00F]], ['RGB10_A2', Uint32Array, [0xC00003FF]], ['R16F_32F', Float32Array, [1]], ['RG16F_32F', Float32Array, [1, 0]]]){
			const s = $.Texture.Surface(1, 1, 0, $.Formats[f]), d = $.Drawable(); d.setTarget(0, s); d.clear(1, 0, 0, 1)
			out.push([await get(s, A), [true, ...want]])
		}
		return out
	},
	'readData() of a mipmap of depth and RGB textures': async $ => {
		const t = $.Texture(4, 4, 1, 0, $.Formats.DEPTH32F, 2), [d] = target($, 2, 2); d.setTarget(-1, t, 0, 1); d.mask = $.RGBA|$.DEPTH; d.clear(0, 0, 0, 0, 4)
		const a = Float32Array.from({length: 12}, (_, i) => i*10), u = $.Texture(4, 4, 1, 0, $.Formats.RGB32F, 2).pasteData(a, 0, 0, 0, 2, 2, 1, 1)
		return [[(await t.readData(0, 0, 0, 2, 2, 1, 1)).map(Math.round), [4, 4, 4, 4]], [[...await u.readData(0, 0, 0, 2, 2, 1, 1)].filter((_, i) => i%4 < 3), [...a]]]
	},
	// These are copied with a shader, which must not affect what is drawn before or after
	'readData() between draws': async $ => {
		const [d, o] = target($, 4, 1), depth = $.Texture(4, 1, 1, 0, $.Formats.DEPTH32F), rgb = $.Texture(2, 2, 1, 0, $.Formats.RGB32F).pasteData(new Float32Array(12)), surf = $.Texture.Surface(2, 2, 0, $.Formats.DEPTH32F)
		const tex = $.Texture(1, 1).pasteData(new Uint8Array(green)), [e] = target($, 2, 2); e.setTarget(-1, surf); e.mask = $.RGBA|$.DEPTH; e.clear(0, 0, 0, 0, 3)
		const g = $.Geometry2D(undefined, $.TRIANGLE_STRIP|$.CCW_ONLY); for(const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) g.addPoint(x, y); g.upload()
		d.setTarget(-1, depth); d.mask = $.RGBA|$.DEPTH; d.clear(0, 0, 0, 0, 4); d.mask = $.R|$.G|$.A
		const r = [], read = () => r.push(depth.readData(), rgb.readData(), surf.readData())
		d.drawRect(0, 0, .25, 1, tex); read(); d.drawRect(.25, 0, .25, 1, $.vec4(1, 0, 1, 1)); read(); d.geometry = g; read(); d.drawRect(.5, 0, .25, 1, tex); read(); d.shader = $.Shader.SIMPLE; read(); d.drawRect(.75, 0, .25, 1, $.vec4(1, 1, 1, 1)); read()
		const got = (await Promise.all(r)).map(a => Math.round(a[0]))
		return [[await px(o), [...green, 255, 0, 0, 255, ...green, 255, 255, 0, 255]], [got, r.map((_, i) => [4, 0, 3][i%3])]]
	}
}
// Returns what's wrong, or ''
const check = async (name, $) => {
	try{
		const r = await Promise.race([bugs[name]($), new Promise((_, j) => setTimeout(j, 5000, 'timeout'))]), e = $.backend == 'webgl2' && $.gl.getError(), l = typeof r[0][0] == 'object' ? r : [r]
		const bad = l.map(([a, b], i) => a.length == b.length && a.every((x, k) => Math.abs(x-b[k]) <= 1) ? '' : `#${i}: ${a} instead of ${b}`).filter(Boolean)
		return bad.length ? `${bad.length}/${l.length} wrong, ${bad[0]}` : e ? 'GL error ' + e : ''
	}catch(e){ return (e?.stack ?? e+'').split('\n').slice(0, 2).join(' ').slice(0, 220) }
}

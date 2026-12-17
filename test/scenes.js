// Scenes that run on both backends. Each gets an instance of Gamma, and returns (a promise of) typed arrays to compare
const seeded = seed => () => (seed = Math.imul(seed, 1103515245) + 12345 & 0x7fffffff) / 0x7fffffff
const image = async (w, h, alpha) => {
	const c = new OffscreenCanvas(w, h), g = c.getContext('2d'), d = g.createImageData(w, h), r = seeded(5)
	for(let i = 0; i < d.data.length; i++) d.data[i] = i%4 == 3 ? alpha ? 64+r()*191 : 255 : r()*255
	g.putImageData(d, 0, 0)
	return c.convertToBlob()
}
// A drawable with a texture as its target
const canvas = ($, w = 128, h = 96, f = $.Formats.RGBA, ds = null) => {
	const d = $.Drawable(), tex = $.Texture(w, h, 1, 0, f)
	d.setTarget(0, tex)
	// Stencil textures don't exist in WebGL. New depth buffers have other contents there
	if(ds){ d.setTarget(-1, ds == $.Formats.STENCIL ? $.Texture.Surface(w, h, 0, ds) : $.Texture(w, h, 1, 0, ds)); d.mask = $.RGBA|$.DEPTH; d.clear(0); d.mask = $.RGBA }
	return d.tex = tex, d
}
const checker = ($, o = 0, f = $.Formats.RGBA, mips = 1, n = 16) => {
	const t = $.Texture(n, n, 1, o, f, mips), b = new Uint8Array(n*n*4), r = seeded(9)
	for(let i = 0; i < n*n; i++) b.set([r()*255, (i%n)*255/n, ((i/n|0)+i&1)*255, 255], i*4)
	t.pasteData(b)
	if(mips > 1) t.genMipmaps()
	return t
}
const sprites = ($, d, tex, n = 60, seed = 3) => {
	const r = seeded(seed)
	for(let i = 0; i < n; i++){
		const c = d.sub()
		c.translate(r(), r()); c.rotate(r()*6.28); c.scale(r()*.5)
		const v = $.vec4(r()*.8, r()*.8, r()*.8, .8)
		if(i%3) c.drawRect(-.5, -.5, 1, 1, v); else c.drawRect(-.5, -.5, 1, 1, tex, v)
	}
}
const scenes = {
	sprites($){ const d = canvas($); d.clear(.1, .2, .3, 1); sprites($, d, checker($)); return d.tex.readData() },
	filters: async $ => {
		const out = []
		for(const o of [0, 7, 7|$.REPEAT, 7|$.REPEAT_MIRRORED, $.UPSCALE_SMOOTH|$.REPEAT_X|$.REPEAT_MIRRORED_Y]){
			const d = canvas($)
			d.drawRect(0, 0, 1, 1, checker($, o, $.Formats.RGBA, 5, 32).sub(-.7, -.6, 2.3, 2.6))
			d.drawRect(.5, 0, .1, .1, checker($, o, $.Formats.RGBA, 5, 32))
			out.push(await d.tex.readData())
		}
		return out
	},
	blends: async $ => {
		const out = []
		for(const b of ['REPLACE', 'DEFAULT', 'ADD', 'MULTIPLY', 'MULTIPLY_MIX', 'SUBTRACT', 'REVERSE_SUBTRACT', 'MIN', 'MAX', 'BEHIND', 'INVERT']) for(const f of ['RGBA', 'RGB']){
			const d = canvas($, 64, 48, $.Formats[f]), tex = checker($)
			d.clear(.5, .3, .6, .7); d.blend = $.Blend[b]
			sprites($, d, tex, 12)
			d.blend = $.Blend($.RGB_ONE_MINUS_DST|$.A_ONE, $.RGB_SUB_REV|$.A_MAX, $.RGB_SRC_ALPHA|$.A_DST); d.mask = $.R|$.B|$.A
			sprites($, d, tex, 6, 8)
			// The 4th channel of RGB is unused
			out.push((await d.tex.readData()).filter((_, i) => f == 'RGBA' || i%4 < 3))
		}
		return out
	},
	stencil: async $ => {
		const out = []
		for(const ds of ['STENCIL', 'DEPTH32F_STENCIL']){
			const d = canvas($, 96, 64, $.Formats.RGBA, $.Formats[ds]), white = $.vec4.one
			d.clear(0, 0, 0, 1)
			for(let i = 0; i < 10; i++){
				d.mask = $.SET; d.drawRect(.1+i*.02, .1, .3, .6, white)
				d.mask = $.RGBA|$.IF_SET; d.drawRect(0, 0, .3, .3, $.vec4(.1*i, 1, 0, 1))
				d.mask = $.RGBA|$.IF_UNSET|$.FLIP; d.drawRect(.2, .2, .6, .2, $.vec4(0, 0, .1*i, 1))
				d.mask = $.RGBA|$.IF_SET|$.UNSET; d.drawRect(.5, .1, .1, .7, $.vec4(1, 0, .1*i, 1))
				if(i&1) d.clearStencil()
			}
			out.push(await d.tex.readData())
		}
		return out
	},
	'3d': async $ => {
		const out = []
		for(const ds of ['DEPTH32F', 'DEPTH32F_STENCIL']){
			const d = canvas($, 160, 120, $.Formats.RGBA, $.Formats[ds]), tex = checker($)
			d.clear(0, 0, 0, 1)
			const c = d.sub3dPersp(0, 1)
			c.translate(.5, .5, 2); c.mask = $.RGBA|$.DEPTH|$.IF_CLOSER
			const r = seeded(4)
			for(let i = 0; i < 20; i++){
				const e = c.sub()
				e.translate(r()*2-1, r()*2-1, r()*2); e.rotateXZ(r()*6); e.rotateZY(r()*6)
				if(i&1) e.shader = $.Shader.SHADED_3D
				e.drawCube(-.3, -.3, -.3, .6, .6, .6, i%3 ? $.vec4(r(), r(), r(), 1) : tex)
			}
			const f = d.sub3d()
			f.rotateXZ(.5); f.rotateZY(.4); f.drawCube(.1, .1, 0, .2, .2, .2, $.vec4(1, .5, 0, 1))
			out.push(await d.tex.readData())
		}
		return out
	},
	geometries: async $ => {
		const out = []
		for(const type of [$.POINTS, $.LINES, $.LINE_LOOP, $.LINE_STRIP, $.TRIANGLES, $.TRIANGLE_STRIP, $.TRIANGLE_FAN, $.TRIANGLES|$.CW_ONLY, $.TRIANGLES|$.CCW_ONLY, $.LINES|$.CW_ONLY|$.CCW_ONLY]) for(const indexed of [0, 1, 2]){
			const d = canvas($, 100, 80), r = seeded(6), v = $.Geometry2D.Vertex($.FLOAT)
			const g = $.Geometry2D(v, type)
			for(let i = 0; i < 12; i++) g.addPoint(r(), r(), r())
			g.upload(indexed ? indexed == 1 ? [3, 1, 2, 5, 4, 0, -1, 7, 9, 11, 10, 8, 6] : new Uint16Array([0, 3, 6, 9, 1, 4, 7, 10, 2, 5, 8, 11]) : null)
			d.shader = $.Shader(`void main(){color=vec4(vparam0,1.-vparam0,0,1)+param0;if(!${indexed ? 'gl_FrontFacing' : 'face_ccw'})color.b=.5;}`, {vertex: v, params: $.VEC4})
			d.geometry = g
			d.draw($.vec4(0)); d.drawRect(.2, .1, -.5, .6, $.vec4(.2, 0, 0, 0))
			out.push(await d.tex.readData())
			if(!indexed){ d.geometry = g.sub(3, 6); d.clear(0, 0, 0, 0); d.draw(); out.push(await d.tex.readData()) }
		}
		return out
	},
	shaders: async $ => {
		const out = [], a = checker($, 7, $.Formats.RGBA, 5), b = checker($, 0)
		const run = (src, o, vals, uni) => { const d = canvas($), s = $.Shader(src, o); if(uni) s.uniforms(...uni); d.shader = s; d.drawv(vals); return d.tex.readData() }
		out.push(await run('void main(){color=getColor(pos.x<.5?param0:param1,vec3(pos*3.,0))*param2+vec4(getSize(param0,1),0)*.01;}', {params: [$.TEXTURE, $.TEXTURE, $.FLOAT]}, [a, b, .7]))
		out.push(await run('void main(){color=getColor(uni0,vec3(pos,0))*uni1+uni2(pos)*.25+uni3(pos.yx)*.2;}', {uniforms: [$.TEXTURE, $.VEC4, $.COLOR, $.COLOR]}, [], [a, $.vec4(.5), $.vec4(.1, .2, .3, 1), b.sub(.2, .2, .5, .5)]))
		out.push(await run('void main(){color=vec4(getPixel(uni0,ivec3(gl_FragCoord.xy,0)/8,0).rg,fwidth(pos.x)*50.,1);if(length(pos-.5)>.45)discard;}', {uniforms: $.TEXTURE}, [], [a]))
		out.push(await run('void main(){color=vec4(param0)/10.+vec4(param1.xyy,param2.x)*.1;}', {params: [$.INT, $.IVEC2, $.UVEC3]}, [3, {x: 1, y: -1}, {x: 4, y: 5, z: 6}]))
		out.push(await run('#define F(x) sin(x*20.)*.5+.5\nfloat f(vec2 p){float s=0.;for(int i=0;i<5;i++)s+=F(p.x*float(i)+p.y);return s/5.;}\nvoid main(){color=vec4(f(pos),f(pos.yx),pow(pos.x,2.2),1);}', {}, []))
		return out
	},
	// Textures of different formats in a batch, and colors in between
	mixed($){
		const d = canvas($), tex = [checker($), checker($, 7, $.Formats.RGBA, 3)]
		for(const f of ['R', 'RG', 'RGB']) tex.push($.Texture(2, 2, 1, 0, $.Formats[f]).pasteData(new Uint8Array(16).map((_, i) => i*16)))
		tex.push($.Texture(2, 2, 1, 0, $.Formats.RGB565).pasteData(new Uint16Array([0xf800, 0x7e0, 0x1f, 0xffff])))
		tex.push($.Texture(2, 2, 1, 0, $.Formats.RGBA16F_32F).pasteData(new Float32Array(16).map((_, i) => i%4 == 3 ? 1 : i/16)))
		tex.push($.Texture(2, 2, 1, 0, $.Formats.RGB9_E5).pasteData(new Uint32Array([0x80ff0110, 0x7fffffff, 0x81234567, 0])))
		for(let k = 0; k < 64; k++) d.drawRect(k%8/8, (k>>3)/8, .12, .12, k%5 ? tex[k*7%tex.length] : $.vec4(k/64, 1-k/64, 0, 1), $.vec4(.9))
		return d.tex.readData()
	},
	formats: async $ => {
		const out = [], src = checker($, 1)
		for(const f of ['R', 'RG', 'RGB565', 'RGB5_A1', 'RGB10_A2', 'RGBA4', 'R16F_32F', 'RG16F_32F', 'RGBA16F_32F', 'R32F', 'RG32F', 'RGBA32F', 'RGBA16F']){
			// The stored bits of packed formats depend on rounding, so draw them to RGBA
			const d = canvas($, 64, 48, $.Formats[f]), e = canvas($, 64, 48, /16F|32F/.test(f) ? $.Formats.RGBA32F : $.Formats.RGBA)
			d.clear(.25, .5, .75, 1)
			d.shader = $.Shader('void main(){color=param0(pos)*param1;}', {params: [$.COLOR, $.VEC4], outputs: $.FLOAT})
			d.drawRect(.1, .1, .5, .6, src, $.vec4(.5)); d.drawRect(.4, .3, .5, .6, $.vec4(.3, .1, .2, .5), $.vec4(1))
			e.blend = $.Blend.REPLACE; e.draw(d.tex)
			out.push(await e.tex.readData())
		}
		return out
	},
	integers: async $ => {
		const out = []
		for(const f of ['R8', 'RGBA8', 'RG16', 'RGBA32']){
			const A = /32/.test(f) ? Uint32Array : /16/.test(f) ? Uint16Array : Uint8Array
			const d = canvas($, 32, 32, $.Formats[f])
			d.shader = $.Shader('void main(){color=param0(pos)+param1+uvec4(uGetPixel(param2,ivec3(1,1,0),0).r)+uvec4(param3(pos).x);}', {params: [$.UCOLOR, $.UVEC4, $.UTEXTURE, $.COLOR], outputs: $.UINT})
			const n = {R8: 1, RGBA8: 4, RG16: 2, RGBA32: 4}[f], t = $.Texture(4, 4, 1, 0, $.Formats[f]).pasteData(new A(16*n).map((_, i) => i*3))
			d.drawRect(0, 0, .5, 1, t, {x: 1, y: 2, z: 3, w: 4}, t); d.drawRect(.5, 0, .5, 1, {x: 7, y: 8, z: 9, w: 10}, {x: 1, y: 1, z: 1, w: 1}, t)
			out.push(await d.tex.readData())
		}
		return out
	},
	// Every way to use an integer texture, shown as RGBA
	integerShaders: async $ => {
		const out = [], vec = (x, y, z, w) => ({x, y, z, w}), tex = (s, f = 'RGBA8', A = Uint8Array) => {
			const t = $.Texture(4, 4, 2, 0, $.Formats[f]), n = f == 'R8' ? 1 : f == 'RG16' ? 2 : 4
			return t.pasteData(new A(32*n).map((_, i) => (i*s+s)%200)), t
		}
		const a = tex(3), b = tex(5, 'RG16', Uint16Array), c = tex(7, 'R8'), e = tex(11, 'RGBA32', Uint32Array), f = checker($), hp = $.Texture(4, 4, 1, 0, $.Formats.RGBA32F)
		hp.pasteData(new Float32Array(64).map((_, i) => i/64))
		const crop = a.sub(.25, .25, .5, .5), layer = a.sub(0, 0, 1, 1)
		layer.l = 1
		const run = async (code, o, draws, uni) => {
			const d = canvas($, 96, 32), s = $.Shader(`void main(){color=${code};color.a=1.;}`, o)
			if(uni) s.uniforms(...uni)
			d.shader = s
			draws.forEach((v, i) => d.drawRect(i/draws.length, 0, 1/draws.length, 1, ...v))
			out.push(await d.tex.readData())
		}
		for(const T of ['UTEXTURE', 'ITEXTURE']) await run('vec4(uGetPixel(param0,ivec3(pos*4.,0),0))/255.+vec4(iGetColor(param0,vec3(pos.yx,0)))/255.*.5+float(getSize(param0,0).x)*.01', {params: $[T]}, [[a], [b], [c], [e]])
		await run('fGetPixel(param0,ivec3(pos*4.,0),0)', {params: $.FTEXTURE}, [[hp]])
		// Textures and flat colors in a batch
		for(const T of ['UCOLOR', 'ICOLOR']) await run('vec4(param0(pos))/255.', {params: $[T]}, [[a], [vec(200, 100, 50, 1)], [crop], [layer], [b], [vec(1, 2, 250, 3)]])
		// With float textures, and more of them than the units for each
		await run('vec4(uGetPixel(param0,ivec3(pos*4.,0),0))/255.*.5+getColor(param1,vec3(pos,0))*.5+vec4(param2(pos))/500.+param3(pos)*.2', {params: [$.UTEXTURE, $.TEXTURE, $.UCOLOR, $.COLOR]}, [[a, f, b, f], [c, f, vec(9, 99, 199, 1), vec(1, 0, 0, 1)], [e, f, crop, f]])
		await run('vec4(param0(pos))/255.', {params: $.UCOLOR, intFrac: .9}, Array.from({length: 24}, (_, i) => [tex(i+1)]))
		for(const T of ['UTEXTURE', 'ITEXTURE']) await run('vec4(uGetPixel(uni0,ivec3(pos*4.,1),0))/255.', {uniforms: $[T]}, [[]], [a])
		for(const T of ['UCOLOR', 'ICOLOR']) for(const v of [crop, vec(10, 200, 30, 1)]) await run('vec4(uni0(pos))/255.', {uniforms: $[T]}, [[]], [v])
		for(const v of [a, vec(90, 80, 70, 1)]) await run('vec4(uni0(pos))/255.+param0(pos)*.5', {uniforms: $.UCOLOR, params: $.COLOR}, [[f], [vec(.5, 0, 0, 1)]], [v])
		return out
	},
	// Nothing is drawn by a geometry with both
	cullBoth: async $ => {
		const d = canvas($, 8, 8); d.clear(.2, .4, .6, 1)
		for(const t of [$.TRIANGLES, $.TRIANGLE_STRIP, $.TRIANGLE_FAN]) d.geometry = $.Geometry2D.SQUARE.sub(0, 4, t|$.CW_ONLY|$.CCW_ONLY), d.draw($.vec4(1))
		return d.tex.readData()
	},
	// Vertex formats of every size, and parameters that share or span the words of an attribute
	vertexFormats: async $ => {
		const out = [], value = (t, r) => {
			const f = t&48 ? () => r()*100|0 : r, n = (t&3)+1
			return n == 1 ? f() : {x: f(), y: f(), z: n > 2 ? f() : 0, w: n > 3 ? f() : 0}
		}
		const formats = ['FLOAT', 'VEC2', 'VEC3', 'VEC4', 'INT', 'UVEC4', 'FLOAT FLOAT', 'FLOAT INT', 'INT FLOAT', 'VEC2 VEC2', 'VEC3 VEC3 VEC3', 'FLOAT VEC4 FLOAT VEC2', 'IVEC2 VEC3 UVEC3 FLOAT INT', 'VEC4 VEC4 UVEC4 VEC2', 'FLAT|VEC3 VEC2 FLAT|FLOAT']
		for(const three of [false, true]) for(const f of formats) for(const indexed of three ? [false] : [false, true]){
			const types = f.split(' ').map(t => t.split('|').reduce((a, n) => a|$[n], 0)), G = three ? $.Geometry3D : $.Geometry2D, r = seeded(17)
			const v = G.Vertex(types.length > 1 ? types : types[0]), g = G(v, $.TRIANGLES), d = canvas($, 40, 40)
			for(let i = 0; i < 12; i++) g.addPoint(r(), r(), ...three ? [0] : [], ...types.map(t => value(t, r)))
			g.upload(indexed ? [3, 4, 5, 0, 1, 2, 9, 8, 7, 11, 10, 6] : null)
			// The sum of all components, with another weight for each
			let k = 0
			const sum = types.map((t, i) => Array.from({length: (t&3)+1}, (_, j) => `float(vparam${i}${t&3 ? '.'+'xyzw'[j] : ''})*${t&48 ? '.01' : '1.'}*w(${k++})`).join('+')).join('+')
			// Of the documented types too
			const decl = types.map((t, i) => `${(t&48 ? (t&48) == 32 ? ['uint', 'uvec2', 'uvec3', 'uvec4'] : ['int', 'ivec2', 'ivec3', 'ivec4'] : ['float', 'vec2', 'vec3', 'vec4'])[t&3]} t${i}=vparam${i};`).join('')
			const c = three ? d.sub3d() : d
			c.shader = $.Shader(`vec3 w(int i){return vec3(i%3==0,i%3==1,i%3==2)*(1.+float(i))/8.;}void main(){${decl}color=vec4(fract(${sum}),1)*param0;}`, {vertex: v, params: $.FLOAT})
			c.geometry = g; c.draw(1)
			// Another geometry with the same shader, then this one again
			const h = G(v, $.TRIANGLES); for(let i = 0; i < 3; i++) h.addPoint(i&1, i>>1, ...three ? [0] : [], ...types.map(t => value(t, r)))
			h.upload()
			c.blend = $.Blend.ADD; c.geometry = h; c.draw(.2); c.geometry = g; c.draw(.1)
			out.push(await d.tex.readData())
		}
		return out
	},
	// What was set doesn't outlive reset() and resetTo()
	reset: async $ => {
		const d = canvas($, 32, 32), w = $.vec4(1, .6, .3, .5), half = $.Geometry2D($.TRIANGLES), clean = $.Drawable()
		half.addPoint(0, 0); half.addPoint(1, 0); half.addPoint(0, 1); half.upload()
		const draw = (c, i, k) => c.drawCube ? c.drawCube(i/6, k/8, 0, .12, .1, 0, w) : c.drawRect(i/6, k/8, .12, .1, w)
		const make = [() => d, () => d.subPersp(1), () => d.sub3d(), () => d.sub3dPersp(0, 1)]
		for(let k = 0; k < 4; k++) for(const to of [0, 1]){
			const c = make[k](), fresh = make[k]()
			const undo = () => to ? c.resetTo(fresh) : k ? c.reset(fresh) : c.reset()
			c.mask = $.R; draw(c, 0, 2*k+to); undo(); draw(c, 1, 2*k+to)
			c.blend = $.Blend.ADD; draw(c, 2, 2*k+to); undo(); draw(c, 3, 2*k+to)
			if(k < 2) c.geometry = half
			draw(c, 4, 2*k+to); undo(); draw(c, 5, 2*k+to)
			if(!k) d.reset()
		}
		return d.tex.readData()
	},
	// Several layers at once, whole and in part, twice as WebGL reuses its buffer
	layers: async $ => {
		const out = []
		for(const [f, A, n] of [['RGBA', Uint8Array, 4], ['RG', Uint8Array, 2], ['RGBA32F', Float32Array, 4]]){
			const t = $.Texture(13, 7, 5, 0, $.Formats[f], 2)
			t.pasteData(new A(13*7*5*n).map((_, i) => i*7%251))
			for(let k = 0; k < 2; k++) out.push(await t.readData(), await t.readData(2, 1, 1, 9, 5, 3), await t.readData(0, 0, 4, 13, 7, 1))
		}
		return out
	},
	// Several targets, a shader with fewer outputs, clears, layers, levels and viewports
	targets: async $ => {
		const d = $.Drawable(), a = $.Texture(80, 60), b = $.Texture(80, 60, 3, 0, $.Formats.RGBA, 3), c = $.Texture(80, 60)
		d.setTarget(0, a); d.setTarget(1, b, 2); d.setTarget(2, c)
		d.clear(.2, .4, .6, 1)
		d.shader = $.Shader('void main(){color0=vec4(pos,0,1);color1=vec4(0,pos,1);}', {outputs: [4, 4]})
		d.drawRect(.2, .2, .5, .5)
		d.shader = null; d.drawRect(.6, .6, .3, .3, $.vec4(1))
		const e = $.Drawable()
		e.setTarget(0, b.layer(1), 1, 1); e.setViewport(5, 6, 20, 10); e.draw($.vec4(1, 0, 1, 1)); e.drawRect(.5, .5, 3, 3, $.vec4(0, 1, 0, 1))
		e.setTarget(0, c.sub(.25, .5, .5, .25)); e.draw($.vec4(1, 1, 0, 1))
		return Promise.all([a.readData(), b.readData(0, 0, 2, 80, 60, 1), b.readData(0, 0, 1, 40, 30, 1, 1), c.readData(), a.readData(3, 5, 0, 11, 7)])
	},
	images: async $ => {
		const out = [], blob = await image(36, 20, true), url = URL.createObjectURL(await image(64, 64)), blob2 = await image(36, 20)
		const layers = await $.Texture.from([blob, blob2], $.SMOOTH, $.Formats.RGBA, 6)
		out.push(await layers.readData(0, 0, 0, 36, 20, 1), await layers.readData(0, 0, 1, 36, 20, 1), await layers.readData(0, 0, 1, 18, 10, 1, 1))
		const t = await $.Texture.from(url)
		for(const f of ['RGBA16F', 'RGB', 'RGBA4', 'RG']){
			const t = await $.Texture.from(blob, 0, $.Formats[f]), d = canvas($, 36, 20, $.Formats.RGBA)
			d.blend = $.Blend.REPLACE; d.draw(t); out.push(await d.tex.readData())
		}
		const c = document.createElement('canvas'); c.width = 20; c.height = 10
		const g = c.getContext('2d'); g.fillStyle = '#48c'; g.fillRect(3, 1, 9, 4)
		await t.paste(c, 5, 6)
		await t.paste(g.getImageData(0, 0, 8, 8), 40, 40)
		const u = $.Texture(64, 64); u.paste(t, 2, 3, 0, 0, 4, 5, 0, 50, 40, 1)
		out.push(await t.readData(), await u.readData())
		const s = $.Texture.Surface(30, 20), d = $.Drawable()
		d.setTarget(0, s); d.clear(1, .5, 0, 1); d.drawRect(.5, 0, .5, 1, $.vec4(0, 1, 1, 1))
		u.paste(s, 10, 12); out.push(await u.readData())
		const cr = $.Texture.from(url).crop(4, 6, 20, 10), e = canvas($, 40, 20)
		await cr; e.draw(cr); out.push(await e.tex.readData())
		let failed = false
		await new Promise(r => $.Texture.from('nothing-here.png').then(r, () => r(failed = true)))
		out.push(new Uint8Array([failed]))
		return out
	},
	depth: async $ => {
		const d = canvas($, 64, 48)
		const tex = $.Texture(64, 48, 1, 0, $.Formats.DEPTH32F); d.setTarget(-1, tex); d.mask = $.RGBA|$.DEPTH; d.clear(0, 0, 0, 1)
		const c = d.sub3dPersp(0, 1); c.translate(.5, .5, 1); c.rotateXZ(.6); c.mask = $.RGBA|$.DEPTH|$.IF_CLOSER
		c.drawCube(-.5, -.5, 0, 1, 1, 1, $.vec4(1, 0, 0, 1))
		const p = d.subPersp(1); p.shader = $.Shader('void main(){setDepth(1.3+pos.x*.4);color=vec4(depth*.3,0,1,1);}'); p.mask = $.RGBA|$.DEPTH|$.IF_CLOSER; p.drawRect(.1, .1, .8, .8)
		const e = canvas($, 64, 48); e.shader = $.Shader('void main(){color=vec4(dGetPixel(uni0,ivec3(gl_FragCoord.xy,0),0)*.3);}', {uniforms: $.FTEXTURE}); e.shader.uniforms(tex); e.draw()
		return [await d.tex.readData(), await e.tex.readData(), (await tex.readData()).map(x => Math.min(x, 100))]
	}
}
const instances = {}
const instance = async name => instances[name] ??= await (name == 'GL' ? GL : WASM)(document.createElement('canvas'), {}, 31&~16)
const flatten = r => [r].flat().map(a => a instanceof Float32Array || a?.constructor?.name == 'Float16Array' ? Float64Array.from(a) : a)
// The largest difference, and how many values differ by more than tolerance (in 1/255 for floats)
const compare = async (name, tolerance = 1) => {
	const run = async b => flatten(await scenes[name](await instance(b)))
	const t0 = performance.now(), a = await run('GL'), t1 = performance.now(), b = await run('WASM'), t2 = performance.now()
	const err = []; let e
	while((e = (await instance('GL')).gl.getError()) && err.length < 5) err.push(e)
	if(a.length != b.length) throw name + ': different number of results'
	return {err, ms: [t1-t0|0, t2-t1|0], parts: a.map((x, k) => {
		const y = b[k], s = x instanceof Float64Array ? 255 : 1
		if(x.length != y.length) return {k, lengths: [x.length, y.length]}
		let max = 0, bad = 0, first = -1, sum = 0
		for(let i = 0; i < x.length; i++){
			const d = x[i] === y[i] ? 0 : Math.abs(x[i]-y[i])*s
			sum += x[i]
			if(!(d <= max)) max = d
			if(!(d <= tolerance)) bad++, first < 0 && (first = i)
		}
		return {k, n: x.length, max, bad, first: first < 0 ? null : [first, x[first], y[first]], blank: !sum}
	})}
}

function peekTextures(gl, cb, typ = gl.TEXTURE_BINDING_2D_ARRAY){
	const b = gl.getParameter(gl.ACTIVE_TEXTURE)
	for(let i = 0; i < 32; i++){
		gl.activeTexture(gl.TEXTURE0+i)
		const t = gl.getParameter(typ)
		if(t) cb(i, t)
	}
	gl.activeTexture(b)
}

function patchGl({ prototype: proto }, cb, cbErr){
	const gE = proto.getError
	const enums = new Map()
	for(const k of Object.getOwnPropertyNames(proto)){
		const d = Object.getOwnPropertyDescriptor(proto, k)
		const v = d.value
		if(typeof v == 'function'){
			d.value = function(...a){
				const r = v.call(this, ...a)
				cb?.(k, a, r)
				const e = gE.call(this)
				if(e){ cbErr?.(k, enums.get(e)??e); debugger }
				return r
			}
			Object.defineProperty(proto, k, d)
		}else if(typeof v == 'number') enums.set(v, k)
	}
}
// patchGl(WebGL2RenderingContext, console.info.bind(console, '%s(...%o) == %o'), console.warn.bind(console, '%s(): %s'))
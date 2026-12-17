// Fills in what src/gamma-webgpu.js and src/gamma-tileshader.js leave out: glerse (a submodule), and tileshader/gm_raster.wasm (see tileshader/build.sh). For Node.js, also tileshader/node.js
import fs from 'fs'

const read = name => {
	const url = new URL(name, import.meta.url)
	if(name.startsWith('glerse/') && !fs.existsSync(url)) throw Error(name + ' is missing. Run: git submodule update --init')
	return fs.readFileSync(url)
}
// An ES module without imports, as an expression: an object with the given exports
const inline = (name, exports) => {
	let code = (read(name)+'').replace(/^export const /gm, 'const ')
	if(/^(import|export)\b/m.test(code)) throw Error(name + ' has imports or exports that are not handled')
	// Only fragment shaders are compiled. Leaves out the other sets of built-ins
	if(name == 'glerse/src/glerse.js'){
		const all = code
		code = code.replace(/^const BUILTINS = .*$/m, 'const BUILTINS = { es300: false, es300Vertex: false, es300Fragment: true }')
		if(code == all) throw Error(name + ' has no BUILTINS')
	}
	return `(() => { 'use strict'\n${code}\nreturn { ${exports} }\n})()`
}
const PARTS = {
	__proto__: null,
	glerse: names => inline('glerse/src/glerse.js', names),
	wgsl: names => inline('glerse/src/glerse-wgsl.js', names),
	tileshader: names => inline('glerse/src/glerse-tileshader.js', names),
	node: names => inline('tileshader/node.js', names),
	raster: () => `'${read('tileshader/gm_raster.wasm').toString('base64')}'`
}
// Replaces /*#part exports*/null, or '' for a string
const fill = (code, node) => code.replace(/\/\*#(\w+) ?([\w,]*)\*\/(?:null|'')/g, (_, part, names) => part == 'node' && !node ? 'null' : PARTS[part](names))
export const bundle = code => fill(code, false)
export const bundleNode = code => fill(code, true)

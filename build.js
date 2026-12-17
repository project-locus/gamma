import { minify } from 'terser'
import fs, { promises as fsa } from 'fs'
import { bundle, bundleNode } from './bundle.js'

const WATERMARK = `/** Gamma pre-release. See license at https://github.com/project-locus/gamma */\n`

const renames = {
	__proto__: null,
	gl: '_',
	_defaults: '$D',
	_uDefaults: '$U',
	setv: '$S',
	sh: '$s',
	shp: '$p',
	program: '$P',
	vao: '$V',
	grow: '$G',
	geo: '$g',
	shuniBind: '$x',
	boundUsed: '$X',
	unitBit: '$w',
	uniBind: '$b',
	shCount: '$u',
	uniLocs: '$L',
	switchShader: '$H',
	setShp: '$h',
	iarr: '$I',
	arr: '$i',
	Tex: '$m',
	f4arr: '$C',
	i4arr: '$c',
	shVao: '$q',
	shVao3: '$Q',
	setVao: '$d',
	switchVao: '$l',
	sv: '$v',
	buf: '$M',
	setupGenericVao3: '$a',
	lastd: '$z',
}, propRenames = {
	__proto__: null,
	_shp: 'S',
	_setShp: 'M',
	_mask: 'M',
	_setv: 'V',
	arr: '$i',
	iarr: '$I',
	_elB: 'E'
}
/** @type { {[x: string]: import('terser').MinifyOptions} } */
const tersers = {
	__proto__: null,
	'gamma.js': {
		mangle: {
			eval: true,
			reserved: ['$', 'draw', ...'ixyzwhlabcdef', ...Object.values(renames), ...Object.keys(renames)],
			properties: { regex: new RegExp('^(?!' + Object.keys(propRenames).join('|')+')_') }
		}
	},
	'gamma-webgpu.js': {
		compress: { passes: 3 },
		// _setv and _shp are named in code generated for eval() (see Shader())
		mangle: { properties: { regex: /^_(?!_|setv$|shp$)/ } }
	},
	'gamma-tileshader.js': { compress: { passes: 2 } }
}, defaultTerser = {}

const glConstants = {
	TEXTURE_2D_ARRAY: 35866,
	ARRAY_BUFFER: 34962,
	UNPACK_FLIP_Y_WEBGL: 37440,
	UNPACK_PREMULTIPLY_ALPHA_WEBGL: 37441,
	DEPTH_TEST: 2929,
	BLEND: 3042,
	UNPACK_ALIGNMENT: 3317,
	PACK_ALIGNMENT: 3333,
	PIXEL_UNPACK_BUFFER: 35052,
	MAX_VERTEX_ATTRIBS: 34921,
	READ_FRAMEBUFFER: 36008,
	COLOR_ATTACHMENT0: 36064,
	RENDERBUFFER: 36161,
	DRAW_FRAMEBUFFER: 36009,
	NEAREST: 9728,
	STREAM_COPY: 35042,
	RED: 6403,
	RG: 33319,
	RGB: 6407,
	RGBA: 6408,
	UNSIGNED_BYTE: 5121,
	FLOAT: 5126,
	UNSIGNED_INT: 5125,
	UNSIGNED_INT_10F_11F_11F_REV: 35899,
	UNSIGNED_INT_2_10_10_10_REV: 33640,
	UNSIGNED_INT_5_9_9_9_REV: 35902,
	PIXEL_PACK_BUFFER: 35051,
	STREAM_READ: 35041,
	TEXTURE0: 33984,
	TEXTURE_MAG_FILTER: 10240,
	TEXTURE_MIN_FILTER: 10241,
	TEXTURE_WRAP_S: 10242,
	TEXTURE_WRAP_T: 10243,
	TEXTURE_MIN_LOD: 33082,
	TEXTURE_MAX_LOD: 33083,
	MAX_COLOR_ATTACHMENTS: 36063,
	MAX_TEXTURE_SIZE: 3379,
	MAX_ARRAY_TEXTURE_LAYERS: 35071,
	MAX_SAMPLES: 36183,
	RENDERBUFFER_SAMPLES: 36011,
	HALF_FLOAT: 5131,
	STENCIL_ATTACHMENT: 36128,
	STENCIL_INDEX8: 36168,
	STENCIL_TEST: 2960,
	NEVER: 512,
	NOTEQUAL: 517,
	EQUAL: 514,
	ALWAYS: 519,
	INVERT: 5386,
	REPLACE: 7681,
	ZERO: 0,
	KEEP: 7680,
	SAMPLE_ALPHA_TO_COVERAGE: 32926,
	TRIANGLE_STRIP: 5,
	ELEMENT_ARRAY_BUFFER: 34963,
	STATIC_DRAW: 35044,
	CULL_FACE: 2884,
	CW: 2304,
	DEPTH: 6145,
	STENCIL: 6146,
	DEPTH_STENCIL: 34041,
	UNSIGNED_SHORT: 5123,
	DEPTH_ATTACHMENT: 36096,
	DEPTH_STENCIL_ATTACHMENT: 33306,
	GEQUAL: 518,
	DEPTH_COMPONENT: 6402,
	TRIANGLES: 4
}, gammaConstants = {
	__proto__: null,
	UINT: 32, COLOR: 12,
	VEC3: 2, VEC4: 3, UVEC4: 35
}
const unknownConstants = new Set()

const preprocessors = {
	__proto__: null,
	'gamma-webgpu.js': bundle,
	'gamma-tileshader.js': bundle
}

const postprocessors = {
	__proto__: null,
	'gamma.js': code =>
		code.replace(/(?<![\w$])gl\.([A-Z][A-Z0-9]*)(?![\w$])/g, (str, name) => glConstants[name] ?? (unknownConstants.size != unknownConstants.add('gl.'+name).size && console.warn('Unminified GL constant: gl.'+name), str))
		.replace(/(?<![\w$])\$\.([A-Z][A-Z0-9]*)(?![\w$])/g, (str, name) => gammaConstants[name] ?? (unknownConstants.size != unknownConstants.add('$.'+name).size && console.warn('Unminified Gamma constant: $.'+name), str))
		.replace(/(?<![\w$]|[^\.]\.)[\w$]{1,}/g, v => renames[v] ?? v)
		.replace(/(?<![\w$])[\w$]+(?![\w$])/g, v => propRenames[v] ?? v)
}

const pr = []
let allDefs = 'export type * from "./utils.d.ts"\n', allDefsGlobal = 'export type * from "./utils.d.ts"\n'
for(const src of fs.readdirSync('docs').sort()){
	if(src.startsWith('monolith')){
		pr.push(fsa.unlink('docs/'+src).catch(_ => null))
		continue
	}
	if(!src.endsWith('-global.d.ts')) continue
	const name = src.slice(0, -12)
	allDefs += `export type * from "./${name}.d.ts"\n`
	allDefsGlobal += `export type * from "./${name}.d.ts"\nexport type * from "./${name}-global.d.ts"\n`
	pr.push(fsa.readFile('docs/'+src).then(code => {
		code = code.toString()
		if(name == 'gamma'){
			return fsa.readFile('docs/_gamma.d.ts').then(head => {
				head = head.toString()
				code = head.slice(0, head.lastIndexOf('\n')+1) + code.split('\n').slice(4).join('\n') + '\n}'
				return fsa.writeFile('docs/' + name + '.d.ts', WATERMARK + code)
			})
		}
		code = `/// <reference path="./gamma.d.ts" />
export {}
declare global{
	namespace GammaInstance{ type ${name} = typeof GammaInstance.${name}; }
	namespace Gamma{
		function ${name}(): GammaInstance.${name}
		function ${name}(o: object): asserts o is GammaInstance.${name}
	}
	namespace GammaInstance.${name}{
${code.split('\n').slice(4).join('\n')}
}`
		return fsa.writeFile('docs/' + name + '.d.ts', WATERMARK + code)
	}))
}
for(const p of pr) await p
pr.length = 0
fs.writeFileSync('docs/monolith.d.ts', allDefs.trimEnd())
fs.writeFileSync('docs/monolith-global.d.ts', allDefsGlobal.trimEnd())
// These are interchangeable backends (all define Gamma): each bundle has one of them, followed by the extensions
const BACKENDS = {
	__proto__: null,
	'gamma.js': 'monolith',
	'gamma-webgpu.js': 'monolith-webgpu',
	'gamma-tileshader.js': 'monolith-tileshader'
}
const minified = {}
for(const src of fs.readdirSync('min')) pr.push(fsa.unlink('min/'+src).catch(_=>null))
for(const p of pr) await p
pr.length = 0
for(const src of fs.readdirSync('src').sort()){
	if(!src.endsWith('.js')) continue
	pr.push(fsa.readFile('src/'+src)
		.then(code => minify(preprocessors[src]?.(code+'') ?? code+'', tersers[src] ?? defaultTerser))
		.then(res => {
			let {code} = res
			const fn = postprocessors[src] ?? null
			if(fn) code = fn(code)
			minified[src] = code
			return fsa.writeFile('min/'+src.slice(0, -3) + '.min.js', WATERMARK + code)
		}))
}
for(const p of pr) await p
pr.length = 0
const extensions = Object.keys(minified).filter(src => !(src in BACKENDS)).sort().map(src => minified[src]).join('')
for(const src in BACKENDS) fs.writeFileSync(`min/${BACKENDS[src]}.min.js`, WATERMARK + minified[src] + extensions)
// The software backend for Node.js. Of the extensions, only font.js works without a DOM
const nodeCode = (await minify(bundleNode(fs.readFileSync('src/gamma-tileshader.js', 'utf8')), tersers['gamma-tileshader.js'])).code
fs.writeFileSync('min/gamma-tileshader-node.min.js', WATERMARK + nodeCode)
fs.writeFileSync('min/monolith-tileshader-node.min.js', WATERMARK + nodeCode + minified['font.js'])

const DAY = Math.floor((Date.now() - Date.parse('2024-05-12'))/864e5)
fs.writeFileSync('README.md', fs.readFileSync('README.md').toString().replace(/^Version: \d+\.\d+\.\d+$/m, 'Version: 0.' + Math.floor(DAY/7) + '.' + DAY%7))

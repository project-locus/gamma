// What src/gamma-tileshader.js needs from a browser, for Node.js. bundle.js adds this to the Node.js version only
// Doesn't use import or require(), so that the result works both as an ES module and as CommonJS
if(!globalThis.process?.getBuiltinModule) throw Error('This version of Gamma is for Node.js 20.16, 22.3 or later. In a browser, use gamma-tileshader.min.js')
const [threading, zlib, fs, os, nodeUrl] = ['worker_threads', 'zlib', 'fs', 'os', 'url'].map(m => process.getBuiltinModule('node:'+m))
const deflate = (b, o) => new Promise((r, j) => zlib.deflate(b, o, (e, d) => e ? j(e) : r(d)))
const inflate = (b, o) => new Promise((r, j) => zlib.inflate(b, o, (e, d) => e ? j(e) : r(d)))

// ---- Frames ----
if(!globalThis.requestAnimationFrame){
	// 60 times per second. Like in browsers, all callbacks for a frame run together
	const FRAME = 1000/60
	let id = 0, next = 0, timer = null, fns = new Map(), running = new Map()
	const run = () => {
		timer = null
		const now = performance.now()
		running = fns; fns = new Map()
		for(const [i, f] of running) if(running.delete(i)) try{ f(now) }catch(e){ Promise.reject(e) }
	}
	globalThis.requestAnimationFrame = f => {
		fns.set(++id, f)
		if(!timer){
			const now = performance.now()
			next = Math.max(next+FRAME, now)
			// After a pause, or when frames take longer than this, don't try to catch up
			if(next > now+FRAME) next = now+FRAME
			timer = setTimeout(run, next-now)
		}
		return id
	}
	globalThis.cancelAnimationFrame = i => {
		running.delete(i)
		// Otherwise the process would stay alive for nothing
		if(fns.delete(i) && !fns.size) clearTimeout(timer), timer = null
	}
}

// ---- Workers ----
const threads = os.availableParallelism()
// Like a browser's Worker, from a function. The process can exit while they have nothing to do, see hold()
class NodeWorker{
	onmessage = null; onerror = null; onmessageerror = null
	constructor(main){
		const w = this.worker = new threading.Worker(`const { parentPort } = require('node:worker_threads'); let onmessage; const postMessage = (m, t) => parentPort.postMessage(m, t); (${main})(); parentPort.on('message', data => onmessage({ data }))`, {eval: true, execArgv: []})
		w.on('message', data => this.onmessage?.({data}))
		w.on('error', e => this.onerror?.(e instanceof Error ? e : Error(e)))
		w.on('messageerror', e => this.onmessageerror?.(e))
	}
	postMessage(m, transfer){ this.worker.postMessage(m, transfer) }
	terminate(){ this.worker.terminate() }
}
// Whether to keep the process alive for the workers
const hold = (workers, on) => { for(const {worker: w} of workers) on ? w.ref() : w.unref() }

// ---- Images ----
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
const isPng = b => SIGNATURE.every((x, i) => b[i] == x)
// All kinds of PNG, to RGBA8. Color profiles are ignored
const decodePng = async b => {
	const view = new DataView(b.buffer, b.byteOffset, b.byteLength), idat = []
	let w = 0, h = 0, depth = 0, type = 0, interlaced = 0, palette = null, trns = null
	for(let p = 8; p+12 <= b.length; ){
		const n = view.getUint32(p), name = String.fromCharCode(...b.subarray(p+4, p+8)), d = b.subarray(p+8, p+8+n)
		if(name == 'IHDR') w = view.getUint32(p+8), h = view.getUint32(p+12), depth = d[8], type = d[9], interlaced = d[12]
		else if(name == 'PLTE') palette = d
		else if(name == 'tRNS') trns = d
		else if(name == 'IDAT') idat.push(d)
		else if(name == 'IEND') break
		p += n+12
	}
	const channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[type]
	if(!w || !h || w > 16384 || h > 16384 || !channels || ![1, 2, 4, 8, 16].includes(depth) || type && type != 3 && depth < 8 || type == 3 && (!palette || depth > 8)) throw Error('Invalid or too large PNG')
	const bits = channels*depth, bpp = Math.max(1, bits>>3), passes = []
	let size = 0
	for(const [x, y, dx, dy] of interlaced ? ADAM7 : [[0, 0, 1, 1]]){
		const pw = Math.ceil((w-x)/dx), ph = Math.ceil((h-y)/dy)
		if(pw <= 0 || ph <= 0) continue
		const row = Math.ceil(pw*bits/8)
		passes.push({x, y, dx, dy, pw, ph, row}); size += (row+1)*ph
	}
	const raw = await inflate(Buffer.concat(idat), {maxOutputLength: size+65536})
	if(raw.length < size) throw Error('Truncated PNG')
	const data = new Uint8ClampedArray(w*h*4), step = depth == 16 ? 2 : 1, scale = type == 3 || depth > 7 ? 1 : 255/((1<<depth)-1)
	// The color that is transparent, if any
	const key = trns && (type == 0 || type == 2) ? Array.from({length: channels}, (_, c) => trns[2*c]<<8|trns[2*c+1]) : null
	let o = 0
	for(const {x, y, dx, dy, pw, ph, row} of passes){
		let prev = new Uint8Array(row)
		for(let j = 0; j < ph; j++){
			const filter = raw[o], line = raw.subarray(o+1, o += row+1)
			if(filter == 1) for(let i = bpp; i < row; i++) line[i] += line[i-bpp]
			else if(filter == 2) for(let i = 0; i < row; i++) line[i] += prev[i]
			else if(filter == 3) for(let i = 0; i < row; i++) line[i] += (i < bpp ? 0 : line[i-bpp])+prev[i]>>1
			else if(filter == 4) for(let i = 0; i < row; i++){
				const a = i < bpp ? 0 : line[i-bpp], b = prev[i], c = i < bpp ? 0 : prev[i-bpp], pa = Math.abs(b-c), pb = Math.abs(a-c), pc = Math.abs(a+b-c-c)
				line[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
			}else if(filter) throw Error('Invalid PNG')
			prev = line
			let q = ((y+j*dy)*w+x)*4
			for(let i = 0; i < pw; i++, q += dx*4){
				if(depth < 8){
					const v = line[i*depth>>3]>>8-depth-(i*depth&7)&(1<<depth)-1
					if(type == 3) data[q] = palette[v*3], data[q+1] = palette[v*3+1], data[q+2] = palette[v*3+2], data[q+3] = trns?.[v] ?? 255
					else data[q] = data[q+1] = data[q+2] = v*scale, data[q+3] = key && v == key[0] ? 0 : 255
					continue
				}
				const p = i*bpp
				if(type == 3){
					const v = line[p]
					data[q] = palette[v*3]; data[q+1] = palette[v*3+1]; data[q+2] = palette[v*3+2]; data[q+3] = trns?.[v] ?? 255
				}else{
					// 16-bit channels are rounded
					const at = c => step == 1 ? line[p+c] : (line[p+2*c]<<8|line[p+2*c+1])/257, gray = channels < 3
					data[q] = at(0); data[q+1] = at(gray ? 0 : 1); data[q+2] = at(gray ? 0 : 2)
					data[q+3] = type > 3 ? at(channels-1) : key && key.every((k, c) => k == (step == 1 ? line[p+c] : line[p+2*c]<<8|line[p+2*c+1])) ? 0 : 255
				}
			}
		}
	}
	return {width: w, height: h, data}
}
const encodePng = async ({width: w, height: h, data}) => {
	const row = w*4, raw = Buffer.allocUnsafe((row+1)*h)
	for(let y = 0, o = 0; y < h; y++){
		// Differences to the row above
		raw[o++] = 2
		for(let i = y*row, e = i+row; i < e; i++) raw[o++] = data[i]-(y ? data[i-row] : 0)
	}
	const chunk = (name, d) => {
		const c = Buffer.alloc(d.length+12)
		c.writeUInt32BE(d.length); c.write(name, 4, 'latin1'); c.set(d, 8)
		c.writeUInt32BE(zlib.crc32(c.subarray(4, d.length+8)), d.length+8)
		return c
	}
	const head = Buffer.alloc(13)
	head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head.set([8, 6], 8)
	return Buffer.concat([Buffer.from(SIGNATURE), chunk('IHDR', head), chunk('IDAT', await deflate(raw, {level: 6})), chunk('IEND', Buffer.alloc(0))])
}
// fetch() that also takes paths, relative to the current directory, and file: URLs
const toUrl = src => /^[a-z][a-z0-9+.-]+:/i.test(src) ? new URL(src) : nodeUrl.pathToFileURL(src+'')
const fetchAny = async (src, ...o) => {
	const url = toUrl(src)
	if(url.protocol != 'file:') return fetch(url, ...o)
	return Object.defineProperty(new Response(await fs.promises.readFile(url)), 'url', {value: url.href})
}
// A path, URL or Blob. Anything but PNG needs a Gamma.decodeImage
const loadImage = async src => {
	try{
		const isUrl = typeof src == 'string', r = isUrl ? await globalThis.Gamma.fetch(src) : src
		if(isUrl && !r.ok) throw Error('HTTP status ' + r.status)
		const b = new Uint8Array(await r.arrayBuffer())
		if(isPng(b)) return await decodePng(b)
		const {decodeImage} = globalThis.Gamma
		if(!decodeImage) throw Error('only PNG is supported. Set Gamma.decodeImage for other formats')
		return await decodeImage(b)
	}catch(e){
		console.error(`Gamma: could not load ${typeof src == 'string' ? src.slice(0, 200) : 'an image'}:`, e?.message ?? e)
		throw e
	}
}
// The RGBA pixels of what can be given as an image: {width, height, data}, or a canvas of another library
const pixelsOf = (img, w, h) => {
	const data = img.data ?? img.getContext?.('2d')?.getImageData(0, 0, w, h).data
	if(!(data?.length >= w*h*4)) throw TypeError('Images must be a path, a URL, a Blob, or {width, height, data} with RGBA pixels')
	return data.length == w*h*4 ? data : data.subarray(0, w*h*4)
}

// ---- Canvas ----
class Canvas{
	// Called with each frame, {width, height, data}: RGBA, top row first, alpha not premultiplied
	onframe = null
	#frame = null
	// sync(f) calls f once everything that was drawn so far was given to _show()
	_sync = null
	width = 300; height = 150
	_show(data, width, height){
		const f = this.#frame = {width, height, data}
		// Not right now, as Gamma may be in the middle of something
		if(this.onframe) queueMicrotask(() => this.onframe?.(f))
	}
	// What the canvas shows, in the same format
	getImageData(){
		return new Promise(r => this._sync(() => {
			const f = this.#frame, {width, height} = this
			// Nothing was ever drawn, or there is nothing to draw to
			r(f && width && height ? {...f, data: f.data.slice()} : {width, height, data: new Uint8ClampedArray(width*height*4)})
		}))
	}
	// As PNG
	async convertToBlob(){
		const f = await this.getImageData()
		if(!f.width || !f.height) throw Error('The canvas is empty')
		return new Blob([await encodePng(f)], {type: 'image/png'})
	}
	toBlob(f){ this.convertToBlob().catch(() => null).then(f) }
}

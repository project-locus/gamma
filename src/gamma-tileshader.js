// © 2025 Matthew Reiner. https://github.com/project-locus/gamma
// EXPERIMENTAL software backend. A replacement for gamma.js: load one or the other, not both. Draws on the CPU, with WebAssembly in workers
// This file is not complete: build.js adds glerse and gm_raster.wasm, see bundle.js. Differences from the WebGL2 backend are documented in TILESHADER.md
;(function(){ 'use strict'
// ---- Shared with gamma.js (keep in sync): globals, polyfills, Transform classes ----
const $ = globalThis
// Replacements for what only browsers have. Only in the Node.js version, see tileshader/node.js
const node = /*#node Canvas,NodeWorker,hold,threads,loadImage,pixelsOf,fetchAny*/null
Math.PI2 ??= Math.PI*2
Math.HALF_SQRT3 ??= .8660254037844386
Math.clamp ??= (v, m, M) => v<m?m:v>M?M:v
const { clz32, cos, sin, min, max, round, floor, abs, sqrt, cbrt, exp, expm1, log, log1p, atan2 } = Math
if(!('setImmediate' in $)){
	let base = 0, cur = 0, queue = [], m = new MessageChannel();
	m.port1.onmessage = () => {
		const fn = queue[cur]
		queue[cur++] = null
		if(cur > 3 && cur > (queue.length>>1)){
			queue.splice(0,cur)
			base += cur
			cur = 0
		}
		fn?.()
	}
	m = m.port2
	$.setImmediate = (fn, ...args) => {
		m.postMessage(0)
		queue.push(args.length ? fn.bind(undefined,...args) : fn)
		return queue.length-1+base
	}
	$.clearImmediate = i => {
		i -= base
		if(i!==i>>>0) return
		if(i >= queue.length) return
		queue[i]=null
	}
}
if(!('sin' in $)){
	const props = Object.getOwnPropertyDescriptors(Math)
	delete props[Symbol.toStringTag]
	Object.defineProperties($, props)
}
// Bound, as the browser's throws if called as a method of something else
const defaultFetch = node ? node.fetchAny : $.fetch.bind($)
const imageBitmapOpts = {imageOrientation: 'flipY', premultiplyAlpha: 'premultiply'}
const _resolveData = (val, cb, err) => node && (typeof val == 'string' || val instanceof Blob) ? node.loadImage(val).then(cb, err) : typeof val == 'string' ?
	Gamma.fetch(val).then(a => a.blob()).then(val => createImageBitmap(val, imageBitmapOpts)).then(cb, err)
	: val instanceof Blob ?
		createImageBitmap(val, imageBitmapOpts).then(cb, err)
		: cb(val)
const resolveData = (val, cb, err, to0 = true) => {
	if(!Array.isArray(val)) return _resolveData(val, cb, err)
	if(!val.length) return to0 ? err('Zero-length image source') : cb([], 0, 0)
	let r = [], w = 0, h = 0, loaded = 0, tot = val.length
	for(let i = 0; i < tot; i++) r.push(null), _resolveData(val[i], v => {
		if(!loaded) w = v.width, h = v.height
		else if(w != v.width || h != v.height) return err('Failed to load image: all layers must be the same size')
		r[i] = v
		if(++loaded == tot) cb(r, w, h)
	}, err)
}
// Linear algebra time!
// Some info:
// All matrices are "column-major"
// All multiplication is right-multiplication
// We only use the minimum matrix and operations for a given use case, hence why there are so many classes and methods
// t2D & t2t3D implement the Transformable2D interface. t3t2D & t3D implement the Transformable3D interface
// The interface represents the "input" vector type. The last component is always 1 and is used to make the transformations support translation
// The output vector type is irrelevant to the interface and only matters for how the content is eventually rendered (specifically, 2 outputs means 2D and 3 outputs means 2D + perspective)

// Highly optimized algorithm to find the minimum boundary of a loop line in 2D space within the bounds of the [0,0,1,1] rect
const larr = [], _loopBoundary2 = () => {
	if(!larr.length) return null
	let x0 = 1, x1 = 0, y0 = 1, y1 = 0
	let prevx = larr[0], prevy = larr[1], prevInB = abs(prevy-.5)<=.5
	for(let i = larr.length; i;){
		i -= 2
		const x = larr[i], y = larr[i+1]
		if(!prevInB){
			let f = ((prevy>=y)-y)/(prevy-y)
			if(abs(f-.5)<=.5){ f = x+f*(prevx-x); if(f<x0)x0=f; if(f>x1)x1=f }
		}
		prevInB = abs(y-.5)<=.5
		if(prevInB){ if(x<x0)x0=x; if(x>x1)x1=x }
		else{
			let f = ((y>=prevy)-prevy)/(y-prevy)
			if(abs(f-.5)<=.5){ f = prevx+f*(x-prevx); if(f<x0)x0=f; if(f>x1)x1=f }
		}
		prevx = x; prevy = y
	}
	prevInB = abs(prevx-.5)<=.5
	for(let i = larr.length; i;){
		i -= 2
		const x = larr[i], y = larr[i+1]
		if(!prevInB){
			let f = ((prevx>=x)-x)/(prevx-x)
			if(abs(f-.5)<=.5){ f = y+f*(prevy-y); if(f<y0)y0=f; if(f>y1)y1=f }
		}
		prevInB = abs(x-.5)<=.5
		if(prevInB){ if(y<y0)y0=y; if(y>y1)y1=y }
		else{
			let f = ((x>=prevx)-prevx)/(x-prevx)
			if(abs(f-.5)<=.5){ f = prevy+f*(y-prevy); if(f<y0)y0=f; if(f>y1)y1=f }
		}
		prevx = x; prevy = y
	}
	larr.length = 0
	return x1>x0&&y1>y0 ? {x0, y0, x1, y1} : null
}, _loopBoundary3 = () => {
	if(!larr.length) return null
	let x0 = 1, x1 = 0, y0 = 1, y1 = 0
	let prevx = larr[0], prevy = larr[1], prevz = larr[2]
	prevx*=prevz; prevy*=prevz
	let prevInB = abs(prevy-.5)<=.5
	let n0 = 1, n1 = 0
	for(let i = larr.length; i;){
		i -= 3
		let x = larr[i], y = larr[i+1], z = larr[i+2]
		x*=z; y*=z
		let inB = abs(y-.5)<=.5
		a: if(z*prevz>=0){
			if(!prevInB){
				// reverse cut
				let f = ((prevy>=y)-y)/(prevy-y)
				if(abs(f-.5)<=.5){
					f = x+f*(prevx-x)
					if(z>=0){ if(f<x0)x0=f; if(f>x1)x1=f }
					else{ if(f<n0)n0=f; if(f>n1)n1=f }
				}
			}
			let f
			if(inB) f = x
			else{
				f = ((y>=prevy)-prevy)/(y-prevy)
				if(abs(f-.5)<=.5) f = prevx+f*(x-prevx)
				else break a
			}
			if(z>=0){ if(f<x0)x0=f; if(f>x1)x1=f }
			else{ if(f<n0)n0=f; if(f>n1)n1=f }
		}else{
			if(!inB){
				// reverse cut
				let f = ((prevy>=y)-prevy)/(prevy-y)
				if(f>=0){
					f = prevx+f*(prevx-x)
					if(prevz>=0){ if(f<x0)x0=f; if(f>x1)x1=f }
					else{ if(f<n0)n0=f; if(f>n1)n1=f }
				}
			}
			if(inB){
				if(z>=0){ if(x<x0)x0=x; if(x>x1)x1=x }
				else{ if(x<n0)n0=x; if(x>n1)n1=x }
			}
			if(!prevInB){
				let f = ((y>=prevy)-y)/(y-prevy)
				if(f>=0){
					f = x+f*(x-prevx)
					if(z>=0){ if(f<x0)x0=f; if(f>x1)x1=f }
					else{ if(f<n0)n0=f; if(f>n1)n1=f }
				}
			}
		}
		prevx = x; prevy = y; prevz = z; prevInB = inB
	}
	a: if(n1>=n0){
		if(n1<x0){ x1=1; break a }
		if(n0>x1){ x0=0; break a }
		x1 = 1; x0 = 0
	}
	n0 = 1, n1 = 0
	prevInB = prevz>0&&abs(prevx-.5)<=.5
	for(let i = larr.length; i;){
		i -= 3
		let x = larr[i], y = larr[i+1], z = larr[i+2]
		x*=z; y*=z
		let inB = abs(x-.5)<=.5
		a: if(z*prevz>=0){
			if(!prevInB){
				// reverse cut
				let f = ((prevx>=x)-x)/(prevx-x)
				if(abs(f-.5)<=.5){
					f = y+f*(prevy-y)
					if(z>=0){ if(f<y0)y0=f; if(f>y1)y1=f }
					else{ if(f<n0)n0=f; if(f>n1)n1=f }
				}
			}
			let f
			if(inB) f = y
			else{
				f = ((x>=prevx)-prevx)/(x-prevx)
				if(abs(f-.5)<=.5) f = prevy+f*(y-prevy)
				else break a
			}
			if(z>=0){ if(f<y0)y0=f; if(f>y1)y1=f }
			else{ if(f<n0)n0=f; if(f>n1)n1=f }
		}else{
			if(!inB){
				// reverse cut
				let f = ((prevx>=x)-prevx)/(prevx-x)
				if(f>=0){
					f = prevy+f*(prevy-y)
					if(prevz>=0){ if(f<y0)y0=f; if(f>y1)y1=f }
					else{ if(f<n0)n0=f; if(f>n1)n1=f }
				}
			}
			if(inB){
				if(z>=0){ if(y<y0)y0=y; if(y>y1)y1=y }
				else{ if(y<n0)n0=y; if(y>n1)n1=y }
			}
			if(!prevInB){
				let f = ((x>=prevx)-x)/(x-prevx)
				if(f>=0){
					f = y+f*(y-prevy)
					if(z>=0){ if(f<y0)y0=f; if(f>y1)y1=f }
					else{ if(f<n0)n0=f; if(f>n1)n1=f }
				}
			}
			
		}
		prevx = x; prevy = y; prevz = z; prevInB = inB
	}
	a: if(n1>=n0){
		if(n1<y0){ y1=1; break a }
		if(n0>y1){ y0=0; break a }
		y1 = 1; y0 = 0
	}
	larr.length = 0
	return x1>x0&&y1>y0 ? {x0: x0<0?0:x0, y0: y0<0?0:y0, x1: x1>1?1:x1, y1: y1>1?1:y1} : null
}

// 3x2 matrix, maps R² -> R²
// x y 1
// v v v
// a c e > x
// b d f > y
class t2D{
	constructor(a=1,b=0,c=0,d=1,e=0,f=0){ this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f }
	sub(){ return new t2D(this.a,this.b,this.c,this.d,this.e,this.f) }
	subPersp(zsc=1){ return new t2t3D(this.a,this.b,0,this.c,this.d,0,this.e,this.f,zsc) }
	sub3d(){ return new t3t2D(this.a,this.b,this.c,this.d,0,0,this.e,this.f) }
	sub3dPersp(z0=0,zsc=1){ return new t3D(this.a,this.b,0,this.c,this.d,0,this.e*zsc,this.f*zsc,zsc,this.e*z0,this.f*z0,z0) }
	reset(a=1,b=0,c=0,d=1,e=0,f=0){ if(typeof a=='object')({a,b,c,d,e,f}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f }
	project(x=0, y=0){ if(typeof x=='object')({x,y}=x); return {x:this.a*x+this.c*y+this.e,y:this.b*x+this.d*y+this.f} }
	unproject(x=0, y=0){
		if(typeof x=='object')({x,y}=x)
		const {a,b,c,d} = this, i_det = 1/(a*d-b*c)
		x -= this.e; y -= this.f
		return {
			x: (x*d - y*c)*i_det,
			y: (y*a - x*b)*i_det
		}
	}
	translation(){ return {x: this.e, y: this.f} }
	setTranslation(x=0,y=0){ if(typeof x=='object')({x=0,y=0}=x); this.e=x; this.f=y }
	translate(x=0,y=0){ this.e+=x*this.a+y*this.c;this.f+=x*this.b+y*this.d }
	scale(x=1,y=x){ this.a*=x; this.b*=x; this.c*=y; this.d*=y }
	rotate(r=0){
		const cs = cos(r), sn = sin(r), {a,b,c,d} = this
		this.a=a*cs-c*sn; this.b=b*cs-d*sn
		this.c=a*sn+c*cs; this.d=b*sn+d*cs
	}
	transform(a,b,c,d,e=0,f=0){
		if(typeof a=='object')({a,b,c,d,e,f}=a)
		const A=this.a,B=this.b,C=this.c,D=this.d
		this.a = A*a+C*b; this.b = B*a+D*b
		this.c = A*c+C*d; this.d = B*c+D*d
		this.e += A*e+C*f; this.f += B*e+D*f
	}
	invert(){
		const {a,b,c,d,e,f} = this
		const i_det = 1/(a*d-b*c)
		this.a = d*i_det; this.b = -b*i_det
		this.c = -c*i_det; this.d = a*i_det
		this.e = (c * f - d * e) * i_det
		this.f = (b * e - a * f) * i_det
	}
	transformInverse(a,b,c,d,e=0,f=0){
		if(typeof a=='object')({a,b,c,d,e=0,f=0}=a)
		const i_det = 1/(a*d-b*c)
		const A=this.a,B=this.b,C=this.c,D=this.d
		this.a = (A*d-C*b)*i_det; this.b = (B*d-D*b)*i_det
		this.c = (C*a-A*c)*i_det; this.d = (D*a-B*c)*i_det
		const e2 = (c * f - d * e) * i_det, f2 = (b * e - a * f) * i_det
		this.e += A*e2+C*f2; this.f += B*e2+D*f2
	}
	pow(p, eps=1e-15){
		const {a,b,c,d,e,f} = this
		if(Number.isInteger(p)){
			pm2.reset(a,b,c,d,e,f)
			this.a=this.d=1; this.b=this.c=this.e=this.f=0
			return ipow(this, pm2, p)
		}
		// Rotation + uniform scale: complex power z^p, translation (z^p-1)/(z-1)*t
		const tl = (1.5e-14+eps*.01)*(abs(a)+abs(b)+abs(c)+abs(d))
		if(abs(a-d)<=tl && abs(b+c)<=tl){
			const zr = (a+d)*.5, zi = (b-c)*.5+0, L = log1p((zr-1)*(zr+1)+zi*zi)*.5, th = atan2(zi, zr)
			const m = exp(p*L), x = m*cos(p*th), y = m*sin(p*th)
			gzp(L, th, p)
			this.a = this.d = x; this.b = y; this.c = -y
			this.e = gre*e-gim*f; this.f = gre*f+gim*e
			return
		}
		// No real solution: negative/zero determinant (negative real eigenvalue or singular)
		if(!(a*d-b*c > 0)){ this.a=this.b=this.c=this.d=this.e=this.f=NaN; return }
		// General: M^p = (M^(r/2^k))^(2^k) * M^n, with p = n+r and |r| <= 1/2
		const n = round(p); p -= n
		pm2.reset(a,b,c,d,e,f)
		let A=a,B=b,C=c,D=d,E=e,F=f,r=0,x0,x1,e1,e2,be
		for(;;){
			x0 = A-1; x1 = D-1; e1 = x0+x1; e2 = x0*x1-B*C
			be = 2*max(abs(e1), sqrt(abs(e2)*.5)) // bounds the spectral radius of A-I
			if(be <= .3) break
			const s = sqrt(A*D-B*C), t = A+D+2*s
			if(!(t > 0) || ++r > 64){ this.a=this.b=this.c=this.d=this.e=this.f=NaN; return }
			const q = 1/sqrt(t)
			A = (A+s)*q; B *= q; C *= q; D = (D+s)*q
			const u = A+1, v = D+1, id = 1/(u*v-B*C), E1 = (v*E-C*F)*id
			F = (u*F-B*E)*id; E = E1
		}
		// (1+x)^p and ((1+x)^p-1)/x as series, reduced mod the characteristic polynomial of X = A-I
		const nX = max(abs(x0)+abs(C), abs(B)+abs(x1)), tol = eps*(1-be)*.25*(1+nX)
		let f0=0,f1=0,g0=0,g1=0,u=1,v=0,bf=1,bg=p,sm=0
		for(let j=0; j<200; j++){
			f0 += bf*u; f1 += bf*v; g0 += bg*u; g1 += bg*v
			if((abs(bf)+abs(bg))*(abs(u)+abs(v)*nX) <= tol){ if(++sm>1) break }else sm = 0
			const w = -v*e2; v = u+v*e1; u = w
			if(!u && !v) break
			bf *= (p-j)/(j+1); bg *= (p-j-1)/(j+2)
		}
		this.a = f0+f1*x0; this.b = f1*B; this.c = f1*C; this.d = f0+f1*x1
		this.e = g0*E+g1*(x0*E+C*F); this.f = g0*F+g1*(B*E+x1*F)
		while(r--) this.transform(this)
		if(n) ipow(this, pm2, n)
	}
	skew(x=0, y=0){
		const {a,b,c,d} = this
		this.a=a+c*y; this.b=b+d*y
		this.c=c+a*x; this.d=d+b*x
	}
	multiply(x=1, y=0){
		const {a,b,c,d} = this
		this.a=a*x-c*y;this.b=b*x-d*y
		this.c=c*x+a*y;this.d=d*x+b*y
	}
	box(x=0,y=0,w=1,h=w){ this.e+=x*this.a+y*this.c; this.f+=x*this.b+y*this.d; this.a*=w; this.b*=w; this.c*=h; this.d*=h }
	point(x=0, y=0){ if(typeof x=='object')({x,y}=x); return {x:this.a*x+this.c*y+this.e,y:this.b*x+this.d*y+this.f}}
	metric(x=0, y=0){ if(typeof x=='object')({x,y}=x); return {x:this.a*x+this.c*y,y:this.b*x+this.d*y}}
	pointFrom(x=0, y=0){
		if(typeof x=='object')({x,y}=x)
		const {a,b,c,d} = this, i_det = 1/(a*d-b*c)
		x -= this.e; y -= this.f
		return { x: (x*d - y*c)*i_det, y: (y*a - x*b)*i_det }
	}
	metricFrom(x=0, y=0){
		if(typeof x=='object')({x,y}=x)
		const {a,b,c,d} = this, i_det = 1/(a*d-b*c)
		return { x: (x*d - y*c)*i_det, y: (y*a - x*b)*i_det }
	}
	loopBoundary(loop = null){
		const {a,b,c,d,e,f} = this
		if(!loop){
			const ea = e+a, fb = f+b
			larr.push(e, f, ea, fb, ea+c, fb+d, e+c, f+d)
		}else for(const {x,y} of loop) larr.push(a*x+c*y+e, b*x+d*y+f)
		return _loopBoundary2()
	}
}

// 3x3 matrix, maps R² -> R³
// x y 1
// v v v
// a d g > x
// b e h > y
// c f i > z
class t2t3D{
	constructor(a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=0){ this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h;this.i=i }
	sub(){ return new t2t3D(this.a,this.b,this.c,this.d,this.e,this.f,this.g,this.h,this.i) }
	subPersp(zsc=1){ return new t2t3D(this.a,this.b,this.c,this.d,this.e,this.f,this.g*zsc,this.h*zsc,this.i*zsc) }
	sub3d(){ return new t3D(this.a,this.b,this.c,this.d,this.e,this.f,0,0,0,this.g,this.h,this.i) }
	sub3dPersp(z0=0,zsc=1){ return new t3D(this.a,this.b,this.c,this.d,this.e,this.f,this.g*zsc,this.h*zsc,this.i*zsc,this.g*z0,this.h*z0,this.i*z0) }
	reset(a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=1){ if(typeof a=='object')({a,b,c,d,e,f,g,h,i}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h;this.i=i }
	project(x=0, y=0){
		if(typeof x=='object')({x,y}=x)
		let p = this.c*x+this.f*y+this.i
		if(p<=0) return {x:NaN,y:NaN}
		p = 1/p
		return {x:(this.a*x+this.d*y+this.g)*p,y:(this.b*x+this.e*y+this.h)*p}
	}
	unproject(x=0, y=0){
		if(typeof x=='object')({x,y}=x)
		const {a,b,c,d,e,f,g,h,i} = this
	// Definitely not plagiarized from ChatGPT
		const m = e*i-f*h, n = c*h-b*i, o = b*f-c*e
		const det = 1/(a*m + d*n + g*o)
		const x0 = (m*x + (f*g-d*i)*y + (d*h-e*g)) * det
		const y0 = (n*x + (a*i-c*g)*y + (b*g-a*h)) * det
		let z0 = (o*x + (c*d-a*f)*y + (a*e-b*d)) * det
		if(z0 <= 0) return {x:NaN,y:NaN}
		z0 = 1/z0
		return {x:x0*z0, y: y0*z0}
	}
	translation(){ return {x: this.g, y: this.h, z: this.i} }
	setTranslation(x=0,y=0,z=0){ if(typeof x=='object')({x=0,y=0,z=0}=x); this.g=x; this.h=y; this.i=z }
	translate(x=0,y=0){ this.g+=x*this.a+y*this.d;this.h+=x*this.b+y*this.e;this.i+=x*this.c+y*this.f }
	scale(x=1,y=x){ this.a*=x; this.b*=x; this.c*=x; this.d*=y; this.e*=y; this.f*=y }
	rotate(r=0){
		const cs = cos(r), sn = sin(r), {a,b,c,d,e,f} = this
		this.a=a*cs-d*sn; this.b=b*cs-e*sn; this.c=c*cs-f*sn
		this.d=a*sn+d*cs; this.e=b*sn+e*cs; this.f=c*sn+f*cs
	}
	transform(a,b,c,d,e=0,f=0){
		if(typeof a=='object')({a,b,c,d,e,f}=a)
		const A=this.a,B=this.b,C=this.c,D=this.d,E=this.e,F=this.f
		this.a = A*a+D*b; this.b = B*a+E*b; this.c = C*a+F*b
		this.d = A*c+D*d; this.e = B*c+E*d; this.f = C*c+F*d
		this.g += A*e+D*f; this.h += B*e+E*f; this.i += C*e+F*f
	}
	transformInverse(a,b,c,d,e=0,f=0){
		if(typeof a=='object')({a,b,c,d,e=0,f=0}=a)
		const i_det = 1/(a*d-b*c)
		const A=this.a,B=this.b,C=this.c,D=this.d,E=this.e,F=this.f
		this.a = (A*d-D*b)*i_det; this.b = (B*d-E*b)*i_det; this.c = (C*d-F*b)*i_det
		this.d = (D*a-A*c)*i_det; this.e = (E*a-B*c)*i_det; this.f = (F*a-C*c)*i_det
		const e2 = (c * f - d * e) * i_det, f2 = (b * e - a * f) * i_det
		this.g += A*e2+D*f2; this.h += B*e2+E*f2; this.i += C*e2+F*f2
	}
	skew(x=0, y=0){
		const {a,b,c,d,e,f} = this
		this.a=a+d*y; this.b=b+e*y; this.c=c+f*y
		this.d=d+a*x; this.e=e+b*x; this.f=f+c*x
	}
	multiply(x=1, y=0){
		const {a,b,c,d,e,f} = this
		this.a=a*x-d*y;this.b=b*x-e*y;this.c=c*x-f*y
		this.d=a*y+d*x;this.e=b*y+e*x;this.f=c*y+f*x
	}
	box(x=0,y=0,w=1,h=w){
		this.g+=x*this.a+y*this.d
		this.h+=x*this.b+y*this.e
		this.i+=x*this.c+y*this.f
		this.a*=w; this.b*=w; this.c*=w
		this.d*=h; this.e*=h; this.f*=h
	}
	point(x=0, y=0){
		if(typeof x=='object')({x,y}=x)
		return {x: this.a*x+this.d*y+this.g, y: this.b*x+this.e*y+this.h, z: this.c*x+this.f*y+this.i}
	}
	metric(x=0, y=0){
		if(typeof x=='object')({x,y}=x)
		return {x: this.a*x+this.d*y, y: this.b*x+this.e*y, z: this.c*x+this.f*y}
	}
	loopBoundary(loop = null){
		const {a,b,c,d,e,f,g,h,i} = this
		if(!loop){
			const ga = g+a, hb = h+b, ic = i+c
			larr.push(g, h, 1/i, ga, hb, 1/ic, ga+d, hb+e, 1/(ic+f), g+d, h+e, 1/(i+f))
		}else for(const {x,y} of loop) larr.push(a*x+d*y+g, b*x+e*y+h, 1/(c*x+f*y+i))
		return _loopBoundary3()
	}
}

// 4x2 matrix, maps R³ -> R²
// x y z 1
// v v v v
// a c e g > x
// b d f h > y
class t3t2D{
	constructor(a=1,b=0,c=0,d=1,e=0,f=0,g=0,h=0){ this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h }
	sub(){ return new t3t2D(this.a,this.b,this.c,this.d,this.e,this.f,this.g,this.h) }
	subPersp(z0=0,zsc=1){ return new t3D(this.a,this.b,0,this.c,this.d,0,this.g*zsc+this.e,this.h*zsc+this.f,zsc,this.g*z0,this.h*z0,z0) }
	sub2dXY(){ return new t2D(this.a,this.b,this.c,this.d,this.g,this.h) }
	sub2dZY(){ return new t2D(this.e,this.f,this.c,this.d,this.g,this.h) }
	sub2dXZ(){ return new t2D(this.a,this.b,this.e,this.f,this.g,this.h) }
	reset(a=1,b=0,c=0,d=1,e=0,f=0,g=0,h=0){ if(typeof a=='object')({a,b,c,d,e,f,g,h}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h }
	// No perspective: projecting is just transforming
	project(x=0, y=0, z=0){
		if(typeof x=='object')({x,y,z=0}=x)
		return { x: this.a*x+this.c*y+this.e*z+this.g, y: this.b*x+this.d*y+this.f*z+this.h }
	}
	// A whole line of points maps to (x, y). Return the one closest to the local origin (minimum-norm solution)
	// Rows of the 2x3 linear part: r1 = (a,c,e), r2 = (b,d,f). p = s*r1 + t*r2, where (s,t) solves (A*Aᵀ)(s,t) = (x-g, y-h)
	unproject(x=0, y=0){
		if(typeof x=='object')({x,y}=x)
		const {a,b,c,d,e,f} = this
		x -= this.g; y -= this.h
		const P = a*a+c*c+e*e, Q = a*b+c*d+e*f, R = b*b+d*d+f*f, i_det = 1/(P*R-Q*Q)
		const s = (R*x-Q*y)*i_det, t = (P*y-Q*x)*i_det
		return { x: s*a+t*b, y: s*c+t*d, z: s*e+t*f }
	}
	// Orthographic: the origin is infinitely far away
	perspectiveOrigin(){ return { x: NaN, y: NaN, z: NaN } }
	// All rays are parallel, along the direction that doesn't move on screen (r1 × r2). The origin, if requested, is set to .unproject(x, y)
	perspectiveRay(x=0, y=0, origin=null){
		if(typeof x=='object')(origin=y??null,{x,y}=x)
		const {a,b,c,d,e,f} = this
		if(origin){ const p = this.unproject(x, y); origin.x = p.x; origin.y = p.y; origin.z = p.z }
		const dx = c*f-e*d, dy = e*b-a*f, dz = a*d-c*b
		const i_dst = 1/sqrt(dx*dx+dy*dy+dz*dz)
		return { x: dx*i_dst, y: dy*i_dst, z: dz*i_dst }
	}
	translation(){ return {x: this.g, y: this.h} }
	setTranslation(x=0,y=0){ if(typeof x=='object')({x=0,y=0}=x); this.g=x; this.h=y }
	translate(x=0,y=0,z=0){
		this.g+=x*this.a+y*this.c+z*this.e
		this.h+=x*this.b+y*this.d+z*this.f
	}
	scale(x=1,y=x,z=x){
		this.a*=x; this.b*=x
		this.c*=y; this.d*=y
		this.e*=z; this.f*=z
	}
	rotateXZ(by){
		let sy = sin(by), cy = cos(by)
		const {a,b,e,f} = this
		this.a = cy*a-sy*e; this.e = cy*e+sy*a
		this.b = cy*b-sy*f; this.f = cy*f+sy*b
	}
	rotateXY(by){
		let sy = sin(by), cy = cos(by)
		const {a,b,c,d} = this
		this.a = cy*a-sy*c; this.c = cy*c+sy*a
		this.b = cy*b-sy*d; this.d = cy*d+sy*b
	}
	rotateZY(by){
		let sy = sin(by), cy = cos(by)
		const {c,d,e,f} = this
		this.e = cy*e-sy*c; this.c = cy*c+sy*e
		this.f = cy*f-sy*d; this.d = cy*d+sy*f
	}
	multiplyXZ(x=1,y=0){
		const {a,b,e,f} = this
		this.a = x*a-y*e; this.e = x*e+y*a
		this.b = x*b-y*f; this.f = x*f+y*b
	}
	multiplyXY(x=1,y=0){
		const {a,b,c,d} = this
		this.a = x*a-y*c; this.c = x*c+y*a
		this.b = x*b-y*d; this.d = x*d+y*b
	}
	multiplyZY(x=1,y=0){
		const {c,d,e,f} = this
		this.e = x*e-y*c; this.c = x*c+y*e
		this.f = x*f-y*d; this.d = x*d+y*f
	}
	skewX(xz=0,xy=0){ this.a += xy*this.c+xz*this.e; this.b += xy*this.d+xz*this.f }
	skewY(yx=0,yz=0){ this.c += yx*this.a+yz*this.e; this.d += yx*this.b+yz*this.f }
	skewZ(zx=0,zy=0){ this.e += zx*this.a+zy*this.c; this.f += zx*this.b+zy*this.d }
	skew(xz=0,xy=0,yx=0,yz=0,zx=0,zy=0){
		const {a,b,c,d,e,f} = this
		this.a = a+xy*c+xz*e; this.b = b+xy*d+xz*f
		this.c = c+yx*a+yz*e; this.d = d+yx*b+yz*f
		this.e = e+zx*a+zy*c; this.f = f+zx*b+zy*d
	}
	transform(a,b,c,d,e,f,g,h,i,j=0,k=0,l=0){
		if(typeof a=='object')({a,b,c,d,e,f,g,h,i,j,k,l}=a)
		const A=this.a,B=this.b,C=this.c,D=this.d,E=this.e,F=this.f
		this.a = A*a+C*b+E*c; this.b = B*a+D*b+F*c
		this.c = A*d+C*e+E*f; this.d = B*d+D*e+F*f
		this.e = A*g+C*h+E*i; this.f = B*g+D*h+F*i
		this.g += A*j+C*k+E*l; this.h += B*j+D*k+F*l
	}
	transformInverse(a,b,c,d,e,f,g,h,i,j=0,k=0,l=0){
		pm3.reset(a,b,c,d,e,f,g,h,i,j,k,l); pm3.invert()
		this.transform(pm3)
	}
	box(x=0,y=0,z=0,w=1,h=w,d=w){
		this.g+=x*this.a+y*this.c+z*this.e
		this.h+=x*this.b+y*this.d+z*this.f
		this.a*=w; this.b*=w
		this.c*=h; this.d*=h
		this.e*=d; this.f*=d
	}
	point(x=0, y=0, z=0){
		if(typeof x=='object')({x,y,z}=x)
		return {
			x: this.a*x+this.c*y+this.e*z+this.g,
			y: this.b*x+this.d*y+this.f*z+this.h,
		}
	}
	metric(x=0, y=0, z=0){
		if(typeof x=='object')({x,y,z}=x)
		return {
			x: this.a*x+this.c*y+this.e*z,
			y: this.b*x+this.d*y+this.f*z,
		}
	}
	loopBoundary(loop = null){
		const {a,b,c,d,e,f,g,h} = this
		for(const {x,y,z} of loop) larr.push(a*x+c*y+e*z+g, b*x+d*y+f*z+h)
		return _loopBoundary2()
	}
}

// 4x3 matrix, maps R³ -> R³
// x y z 1
// v v v v
// a d g j > x
// b e h k > y
// c f i l > z
class t3D{
	constructor(a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=1,j=0,k=0,l=0){ this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h;this.i=i;this.j=j;this.k=k;this.l=l }
	sub(){ return new t3D(this.a,this.b,this.c,this.d,this.e,this.f,this.g,this.h,this.i,this.j,this.k,this.l) }
	subPersp(z0=0,zsc=1){ return new t3D(this.a,this.b,this.c,this.d,this.e,this.f,this.j*zsc+this.g,this.k*zsc+this.h,this.l*zsc+this.i,this.j*z0,this.k*z0,this.l*z0)}
	sub2dXY(){ return new t2t3D(this.a,this.b,this.c,this.d,this.e,this.f,this.j,this.k,this.l) }
	sub2dZY(){ return new t2t3D(this.g,this.h,this.i,this.d,this.e,this.f,this.j,this.k,this.l) }
	sub2dXZ(){ return new t2t3D(this.a,this.b,this.c,this.g,this.h,this.i,this.j,this.k,this.l) }
	reset(a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=1,j=0,k=0,l=0){ if(typeof a=='object')({a,b,c,d,e,f,g,h,i,j,k,l}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h;this.i=i;this.j=j;this.k=k;this.l=l }
	project(x=0, y=0, z=0){
		if(typeof x=='object')({x,y,z=0}=x)
		let p = this.c*x+this.f*y+this.i*z+this.l
		if(p <= 0) return {x:NaN,y:NaN}
		p = 1/p
		return { x: (this.a*x+this.d*y+this.g*z+this.j)*p, y: (this.b*x+this.e*y+this.h*z+this.k)*p }
	}
	unproject(x=0, y=0){
		if(typeof x=='object')({x,y}=x)
		const {a,b,c,d,e,f,g,h,i} = this
		x -= this.j; y -= this.k
		const z = 1-this.l
		const m = e*i-f*h, n = c*h-b*i, o = b*f-c*e, i_det = 1./(a*m + d*n + g*o)
		return {
			x: (m * x + (g*f - i*d) * y + (d*h - e*g) * z) * i_det,
			y: (n * x + (a*i - c*g) * y + (g*b - h*a) * z) * i_det,
			z: (o * x + (d*c - f*a) * y + (a*e - b*d) * z) * i_det,
		}
	}
	perspectiveOrigin(){
		const {a,b,c,d,e,f,g,h,i,j,k,l} = this
		const m = e*i-f*h, n = c*h-b*i, o = b*f-c*e, i_det = -1./(a*m + d*n + g*o);
		return {
			x: (m*j + (g*f - i*d)*k + (d*h - e*g)*l) * i_det,
			y: (n*j + (a*i - c*g)*k + (g*b - h*a)*l) * i_det,
			z: (o*j + (d*c - f*a)*k + (a*e - b*d)*l) * i_det,
		}
	}
	translation(){ return {x: this.j, y: this.k, z: this.l} }
	setTranslation(x=0,y=0,z=0){ if(typeof x=='object')({x=0,y=0,z=0}=x); this.j=x; this.k=y; this.l=z }
	perspectiveRay(x=0, y=0, origin = null){
		if(typeof x=='object')({x,y}=x)
		const {a,b,c,d,e,f,g,h,i,j,k,l} = this
		const m = e*i-f*h, n = c*h-b*i, o = b*f-c*e, i_det = 1./(a*m + d*n + g*o)
		const p = g*f - i*d, q = a*i - c*g, r = d*c - f*a
		const s = d*h - e*g, t = g*b - h*a, u = a*e - b*d
		if(origin){
			origin.x = -(m*j + p*k + s*l) * i_det
			origin.y = -(n*j + q*k + t*l) * i_det
			origin.z = -(o*j + r*k + u*l) * i_det
		}
		const z = 1-this.l
		const dx = (m*x + p*y + s*z) * i_det
		const dy = (m*x + p*y + s*z) * i_det
		const dz = (m*x + p*y + s*z) * i_det
		const i_dst = 1/sqrt(dx*dx+dy*dy+dz*dz)
		return {x: dx*i_dst, y: dy*i_dst, z: dz*i_dst}
	}
	translate(x=0,y=0,z=0){
		this.j+=x*this.a+y*this.d+z*this.g
		this.k+=x*this.b+y*this.e+z*this.h
		this.l+=x*this.c+y*this.f+z*this.i
	}
	scale(x=1,y=x,z=x){
		this.a*=x; this.b*=x; this.c*=x
		this.d*=y; this.e*=y; this.f*=y
		this.g*=z; this.h*=z; this.i*=z
	}
	rotateXZ(by){
		let sy = sin(by), cy = cos(by)
		const {a,b,c,g,h,i} = this
		this.a = cy*a-sy*g; this.g = cy*g+sy*a
		this.b = cy*b-sy*h; this.h = cy*h+sy*b
		this.c = cy*c-sy*i; this.i = cy*i+sy*c
	}
	rotateXY(by){
		let sy = sin(by), cy = cos(by)
		const {a,b,c,d,e,f} = this
		this.a = cy*a-sy*d; this.d = cy*d+sy*a
		this.b = cy*b-sy*e; this.e = cy*e+sy*b
		this.c = cy*c-sy*f; this.f = cy*f+sy*c
	}
	rotateZY(by){
		let sy = sin(by), cy = cos(by)
		const {d,e,f,g,h,i} = this
		this.g = cy*g-sy*d; this.d = cy*d+sy*g
		this.h = cy*h-sy*e; this.e = cy*e+sy*h
		this.i = cy*i-sy*f; this.f = cy*f+sy*i
	}
	multiplyXZ(x=1, y=0){
		const {a,b,c,g,h,i} = this
		this.a = x*a-y*g; this.g = x*g+y*a
		this.b = x*b-y*h; this.h = x*h+y*b
		this.c = x*c-y*i; this.i = x*i+y*c
	}
	multiplyXY(x=1, y=0){
		const {a,b,c,d,e,f} = this
		this.a = x*a-y*d; this.d = x*d+y*a
		this.b = x*b-y*e; this.e = x*e+y*b
		this.c = x*c-y*f; this.f = x*f+y*c
	}
	multiplyZY(x=1, y=0){
		const {d,e,f,g,h,i} = this
		this.g = x*g-y*d; this.d = x*d+y*g
		this.h = x*h-y*e; this.e = x*e+y*h
		this.i = x*i-y*f; this.f = x*f+y*i
	}
	skewX(xz=0,xy=0){ this.a += xy*this.d+xz*this.g; this.b += xy*this.e+xz*this.h; this.c += xy*this.f+xz*this.i }
	skewY(yx=0,yz=0){ this.d += yx*this.a+yz*this.g; this.e += yx*this.b+yz*this.h; this.f += yx*this.c+yz*this.i }
	skewZ(zx=0,zy=0){ this.g += zx*this.a+zy*this.d; this.h += zx*this.b+zy*this.e; this.i += zx*this.c+zy*this.f }
	skew(xz=0,xy=0,yx=0,yz=0,zx=0,zy=0){
		const {a,b,c,d,e,f,g,h,i} = this
		this.a = a+xy*d+xz*g; this.b = b+xy*e+xz*h; this.c = c+xy*f+xz*i
		this.d = d+yx*a+yz*g; this.e = e+yx*b+yz*h; this.f = f+yx*c+yz*i
		this.g = g+zx*a+zy*d; this.h = h+zx*b+zy*e; this.i = i+zx*c+zy*f
	}
	transform(a,b,c,d,e,f,g,h,i,j=0,k=0,l=0){
		if(typeof a=='object')({a,b,c,d,e,f,g,h,i,j,k,l}=a)
		const A=this.a,B=this.b,C=this.c,D=this.d,E=this.e,F=this.f,G=this.g,H=this.h,I=this.i
		this.a = A*a+D*b+G*c; this.b = B*a+E*b+H*c; this.c = C*a+F*b+I*c
		this.d = A*d+D*e+G*f; this.e = B*d+E*e+H*f; this.f = C*d+F*e+I*f
		this.g = A*g+D*h+G*i; this.h = B*g+E*h+H*i; this.i = C*g+F*h+I*i
		this.j += A*j+D*k+G*l; this.k += B*j+E*k+H*l; this.l += C*j+F*k+I*l
	}
	invert(){
		const {a,b,c,d,e,f,g,h,i,j,k,l} = this
		const m = e*i-f*h, n = c*h-b*i, o = b*f-c*e
		const i_det = 1/(a*m + d*n + g*o)
		this.a = (e*i - f*h) * i_det; this.b = (c*h - b*i) * i_det; this.c = (b*f - c*e) * i_det
		this.d = (f*g - d*i) * i_det; this.e = (a*i - c*g) * i_det; this.f = (c*d - a*f) * i_det
		this.g = (d*h - e*g) * i_det; this.h = (b*g - a*h) * i_det; this.i = (a*e - b*d) * i_det
		this.j = -(this.a*j + this.d*k + this.g*l); this.k = -(this.b*j + this.e*k + this.h*l); this.l = -(this.c*j + this.f*k + this.i*l)
	}
	transformInverse(a,b,c,d,e,f,g,h,i,j,k,l){
		pm3.reset(a,b,c,d,e,f,g,h,i,j,k,l); pm3.invert()
		this.transform(pm3)
	}
	pow(p, eps=1e-15){
		const {a,b,c,d,e,f,g,h,i,j,k,l} = this
		if(Number.isInteger(p)){
			pm3.reset(a,b,c,d,e,f,g,h,i,j,k,l)
			this.reset()
			return ipow(this, pm3, p)
		}
		const det = a*(e*i-h*f) + d*(h*c-b*i) + g*(b*f-e*c)
		// No real solution: negative/zero determinant (negative real eigenvalue or singular)
		if(!(det > 0)) return nan3(this)
		const s = cbrt(det), s2 = s*s, tl = (1.5e-14+eps*.01)*s2
		if(abs(a*a+b*b+c*c-s2)<=tl && abs(d*d+e*e+f*f-s2)<=tl && abs(g*g+h*h+i*i-s2)<=tl && abs(a*d+b*e+c*f)<=tl && abs(a*g+b*h+c*i)<=tl && abs(d*g+e*h+f*i)<=tl){
			// Rotation + uniform scale: screw motion. Axis/angle via quaternion (Shepperd)
			const is = 1/s, T = a+e+i
			let w, x, y, z, q
			if(T>=a && T>=e && T>=i){ w = .5*sqrt(1+T*is); q = .25*is/w; x = (f-h)*q; y = (g-c)*q; z = (b-d)*q }
			else if(a>=e && a>=i){ x = .5*sqrt(1+(a-e-i)*is); q = .25*is/x; w = (f-h)*q; y = (d+b)*q; z = (g+c)*q }
			else if(e>=i){ y = .5*sqrt(1+(e-a-i)*is); q = .25*is/y; w = (g-c)*q; x = (d+b)*q; z = (h+f)*q }
			else{ z = .5*sqrt(1+(i-a-e)*is); q = .25*is/z; w = (b-d)*q; x = (g+c)*q; y = (h+f)*q }
			if(w < 0) w = -w, x = -x, y = -y, z = -z
			const vn = sqrt(x*x+y*y+z*z), iv = vn ? 1/vn : 0, nx = vn ? x*iv : 1, ny = y*iv, nz = z*iv
			const Ls = log(det)/3, sp = exp(p*Ls), th = 2*atan2(vn, w), al = p*th
			const ca = cos(al), sa = sin(al), sh = sin(al*.5), oc = 2*sh*sh
			gzp(Ls, th, p)
			// t' = g(s)*t_axial + g(s*e^(i*th)) applied in the rotation plane
			const tn = (nx*j+ny*k+nz*l)*((Ls ? expm1(p*Ls)/expm1(Ls) : p)-gre)
			this.a = sp*(ca+oc*nx*nx); this.b = sp*(sa*nz+oc*nx*ny); this.c = sp*(oc*nx*nz-sa*ny)
			this.d = sp*(oc*nx*ny-sa*nz); this.e = sp*(ca+oc*ny*ny); this.f = sp*(sa*nx+oc*ny*nz)
			this.g = sp*(sa*ny+oc*nx*nz); this.h = sp*(oc*ny*nz-sa*nx); this.i = sp*(ca+oc*nz*nz)
			this.j = gre*j+gim*(ny*l-nz*k)+tn*nx
			this.k = gre*k+gim*(nz*j-nx*l)+tn*ny
			this.l = gre*l+gim*(nx*k-ny*j)+tn*nz
			return
		}
		// General: M^p = (M^(r/2^k))^(2^k) * M^n, with p = n+r and |r| <= 1/2
		const n = round(p); p -= n
		pm3.reset(a,b,c,d,e,f,g,h,i,j,k,l)
		let A=a,B=b,C=c,D=d,E=e,F=f,G=g,H=h,I=i,J=j,K=k,L=l,r=0,x0,x4,x8,e1,e2,e3,be
		for(;;){
			x0 = A-1; x4 = E-1; x8 = I-1
			e1 = x0+x4+x8; e2 = x0*x4-D*B + x0*x8-G*C + x4*x8-H*F
			e3 = x0*(x4*x8-H*F) + D*(H*C-B*x8) + G*(B*F-x4*C)
			be = 2*max(abs(e1), sqrt(abs(e2)), cbrt(abs(e3)*.5)) // bounds the spectral radius of A-I
			if(be <= .3) break
			if(++r > 64) return nan3(this)
			// Principal square root: scaled product-form Denman–Beavers
			let m0=A,m1=B,m2=C,m3=D,m4=E,m5=F,m6=G,m7=H,m8=I,y0=A,y1=B,y2=C,y3=D,y4=E,y5=F,y6=G,y7=H,y8=I,dl=Infinity
			for(let it=0;; it++){
				const c0 = m4*m8-m7*m5, c1 = m7*m2-m1*m8, c2 = m1*m5-m4*m2, dt = m0*c0+m3*c1+m6*c2
				const mu = dl > .1 ? abs(dt)**(-1/6) : 1, mm = .25*mu*mu, id = 1/(dt*mu*mu), hm = .5*mu
				const w0=c0*id, w1=c1*id, w2=c2*id, w3=(m6*m5-m3*m8)*id, w4=(m0*m8-m6*m2)*id, w5=(m3*m2-m0*m5)*id, w6=(m3*m7-m6*m4)*id, w7=(m6*m1-m0*m7)*id, w8=(m0*m4-m3*m1)*id
				const z0=hm*(y0+y0*w0+y3*w1+y6*w2), z1=hm*(y1+y1*w0+y4*w1+y7*w2), z2=hm*(y2+y2*w0+y5*w1+y8*w2)
				const z3=hm*(y3+y0*w3+y3*w4+y6*w5), z4=hm*(y4+y1*w3+y4*w4+y7*w5), z5=hm*(y5+y2*w3+y5*w4+y8*w5)
				y6=hm*(y6+y0*w6+y3*w7+y6*w8); y7=hm*(y7+y1*w6+y4*w7+y7*w8); y8=hm*(y8+y2*w6+y5*w7+y8*w8)
				y0=z0; y1=z1; y2=z2; y3=z3; y4=z4; y5=z5
				m0=.5+mm*m0+.25*w0; m1=mm*m1+.25*w1; m2=mm*m2+.25*w2
				m3=mm*m3+.25*w3; m4=.5+mm*m4+.25*w4; m5=mm*m5+.25*w5
				m6=mm*m6+.25*w6; m7=mm*m7+.25*w7; m8=.5+mm*m8+.25*w8
				const dn = max(abs(m0-1),abs(m4-1),abs(m8-1),abs(m1),abs(m2),abs(m3),abs(m5),abs(m6),abs(m7))
				if(dn <= eps*.01 || dn >= dl && dn < 1e-4) break
				if(it > 50) return nan3(this) // eigenvalues on the negative real axis
				dl = dn
			}
			A=y0; B=y1; C=y2; D=y3; E=y4; F=y5; G=y6; H=y7; I=y8
			// Translation of the root: (S+I)^-1 t
			const u0 = A+1, u4 = E+1, u8 = I+1, k0 = u4*u8-H*F, k1 = H*C-B*u8, k2 = B*F-u4*C, id = 1/(u0*k0+D*k1+G*k2)
			const J1 = (k0*J+(G*F-D*u8)*K+(D*H-G*u4)*L)*id, K1 = (k1*J+(u0*u8-G*C)*K+(G*B-u0*H)*L)*id
			L = (k2*J+(D*C-u0*F)*K+(u0*u4-D*B)*L)*id; J = J1; K = K1
		}
		// (1+x)^p and ((1+x)^p-1)/x as series, reduced mod the characteristic polynomial of X = A-I
		const q0=x0*x0+D*B+G*C, q1=B*x0+x4*B+H*C, q2=C*x0+F*B+x8*C
		const q3=x0*D+D*x4+G*F, q4=B*D+x4*x4+H*F, q5=C*D+F*x4+x8*F
		const q6=x0*G+D*H+G*x8, q7=B*G+x4*H+H*x8, q8=C*G+F*H+x8*x8
		const nX = max(abs(x0)+abs(D)+abs(G), abs(B)+abs(x4)+abs(H), abs(C)+abs(F)+abs(x8)), tol = eps*(1-be)*.25*(1+nX)
		let f0=0,f1=0,f2=0,g0=0,g1=0,g2=0,u=1,v=0,w=0,bf=1,bg=p,sm=0
		for(let t=0; t<200; t++){
			f0 += bf*u; f1 += bf*v; f2 += bf*w; g0 += bg*u; g1 += bg*v; g2 += bg*w
			if((abs(bf)+abs(bg))*(abs(u)+(abs(v)+abs(w)*nX)*nX) <= tol){ if(++sm>1) break }else sm = 0
			const u1 = w*e3, v1 = u-w*e2; w = v+w*e1; u = u1; v = v1
			if(!u && !v && !w) break
			bf *= (p-t)/(t+1); bg *= (p-t-1)/(t+2)
		}
		const t0 = x0*J+D*K+G*L, t1 = B*J+x4*K+H*L, t2 = C*J+F*K+x8*L
		this.a = f0+f1*x0+f2*q0; this.b = f1*B+f2*q1; this.c = f1*C+f2*q2
		this.d = f1*D+f2*q3; this.e = f0+f1*x4+f2*q4; this.f = f1*F+f2*q5
		this.g = f1*G+f2*q6; this.h = f1*H+f2*q7; this.i = f0+f1*x8+f2*q8
		this.j = g0*J+g1*t0+g2*(x0*t0+D*t1+G*t2)
		this.k = g0*K+g1*t1+g2*(B*t0+x4*t1+H*t2)
		this.l = g0*L+g1*t2+g2*(C*t0+F*t1+x8*t2)
		while(r--) this.transform(this)
		if(n) ipow(this, pm3, n)
	}
	box(x=0,y=0,z=0,w=1,h=w,d=w){
		this.j+=x*this.a+y*this.d+z*this.g
		this.k+=x*this.b+y*this.e+z*this.h
		this.l+=x*this.c+y*this.f+z*this.i
		this.a*=w; this.b*=w; this.c*=w
		this.d*=h; this.e*=h; this.f*=h
		this.g*=d; this.h*=d; this.i*=d
	}
	point(x=0, y=0, z=0){
		if(typeof x=='object')({x,y,z}=x)
		return {
			x: this.a*x+this.d*y+this.g*z+this.j,
			y: this.b*x+this.e*y+this.h*z+this.k,
			z: this.c*x+this.f*y+this.i*z+this.l
		}
	}
	metric(x=0, y=0, z=0){
		if(typeof x=='object')({x,y,z}=x)
		return {
			x: this.a*x+this.d*y+this.g*z,
			y: this.b*x+this.e*y+this.h*z,
			z: this.c*x+this.f*y+this.i*z
		}
	}
	pointFrom(x=0, y=0, z=0){
		if(typeof x=='object')({x,y,z}=x)
		const {a,b,c,d,e,f,g,h,i} = this
		x -= this.j; y -= this.k; z -= this.l
		const m = e*i-f*h, n = c*h-b*i, o = b*f-c*e
		const det = 1/(a*m + d*n + g*o)
		return {
			x: (m*x + (f*g-d*i)*y + (d*h-e*g)*z) * det,
			y: (n*x + (a*i-c*g)*y + (b*g-a*h)*z) * det,
			z: (o*x + (c*d-a*f)*y + (a*e-b*d)*z) * det
		}
	}
	metricFrom(x=0, y=0, z=0){
		if(typeof x=='object')({x,y,z}=x)
		const {a,b,c,d,e,f,g,h,i} = this
		const m = e*i-f*h, n = c*h-b*i, o = b*f-c*e
		const det = 1/(a*m + d*n + g*o)
		return {
			x: (m*x + (f*g-d*i)*y + (d*h-e*g)*z) * det,
			y: (n*x + (a*i-c*g)*y + (b*g-a*h)*z) * det,
			z: (o*x + (c*d-a*f)*y + (a*e-b*d)*z) * det
		}
	}
	loopBoundary(loop = null){
		const {a,b,c,d,e,f,g,h,i,j,k,l} = this
		for(const {x,y,z} of loop) larr.push(a*x+d*y+g*z+j, b*x+e*y+h*z+k, 1/(c*x+f*y+i*z+l))
		return _loopBoundary3()
	}
}
const pm2 = new t2D(), pm3 = new t3D()
// t <- t * b^n, n integer
const ipow = (t, b, n) => {
	if(n < 0){ b.invert(); n = -n }
	for(;;){
		if(n&1) t.transform(b)
		if((n = floor(n*.5)) < 1) return
		b.transform(b)
	}
}
// (gre, gim) = (z^p-1)/(z-1) where log(z) = L + i*t
let gre = 0, gim = 0
const gzp = (L, t, p) => {
	if(!L && !t){ gre = p; gim = 0; return }
	let s = sin(t*.5)
	const x = expm1(L)*cos(t)-2*s*s, y = exp(L)*sin(t), id = 1/(x*x+y*y)
	s = sin(p*t*.5)
	const X = expm1(p*L)*cos(p*t)-2*s*s, Y = exp(p*L)*sin(p*t)
	gre = (X*x+Y*y)*id; gim = (Y*x-X*y)*id
}, nan3 = t => { t.a=t.b=t.c=t.d=t.e=t.f=t.g=t.h=t.i=t.j=t.k=t.l=NaN }
$.Transform2D = t2D, $.Transform2D.to3D = t2t3D
$.Transform3D = t3D, $.Transform3D.to2D = t3t2D
// ---- End of shared code ----

// Filled in by bundle.js
const {parse, define, builtins} = /*#glerse parse,define,builtins*/null
const {pipeline: compilePipeline} = /*#tileshader pipeline*/null
const RASTER = /*#raster*/''

// ---- Workers ----
// Every worker runs every command list with gm_run(), which splits the work. Worker 0 also shows the canvas.
// Without shared memory there is one worker, with a memory of its own. Messages then have what the main thread wrote, see "Memory" below
// Must not use anything from outside: its source is the worker's script
const workerMain = function(){
	let c2 = null, ex, memory, shared, me, n, done, can = null, bc = null, img = null, seq = 0, shown = 0
	const pics = new Map()
	const show = (p, w, h) => {
		// ImageData can't be shared memory, so this is a copy
		if(!img || img.width != w || img.height != h) img = new ImageData(w, h)
		img.data.set(new Uint8ClampedArray(memory.buffer, p, w*h*4))
		const id = ++seq
		if(!c2 || c2.canvas.width != w || c2.canvas.height != h) c2 = new OffscreenCanvas(w, h).getContext('2d', {willReadFrequently: true})
		c2.putImageData(img, 0, 0)
		Promise.resolve(c2.canvas.transferToImageBitmap()).then(b => {
			if(id < shown) return b.close()
			shown = id
			if(!bc) return postMessage({b}, [b])
			if(can.width != w) can.width = w
			if(can.height != h) can.height = h
			bc.transferFromImageBitmap(b)
		})
	}
	const list = d => {
		const table = ex.__indirect_function_table
		for(const [i, bytes, scratch, size] of d.pipes){
			const {exports: {pipeline}} = new WebAssembly.Instance(new WebAssembly.Module(bytes), {env: {memory, scratch: new WebAssembly.Global({value: 'i32'}, scratch+me*size|0)}})
			if(table.length <= i) table.grow(i+64-table.length)
			table.set(i, pipeline)
		}
		if(d.n) ex.gm_run(d.list, d.n)
		if(d.show && !me) show(...d.show)
		if(!shared){
			const outs = d.outs.map(([p, n]) => memory.buffer.slice(p, p+n))
			return postMessage({id: d.id, outs}, outs)
		}
		const a = new Int32Array(memory.buffer, done, n)
		Atomics.store(a, me, d.id)
		// The last worker to finish says so
		for(let k = 0; k < n; k++) if(Atomics.load(a, k) < d.id) return
		postMessage(0)
	}
	// Decode images. The main thread then says where to put the pixels
	const load = d => Promise.all(d.src.map(async s => createImageBitmap(typeof s == 'string' ? await (await fetch(s)).blob() : s, d.opts))).then(b => {
		const {width: w, height: h} = b[0]
		if(b.some(b => b.width != w || b.height != h)) throw 'All layers must be the same size'
		const c = new OffscreenCanvas(w, h).getContext('2d', {willReadFrequently: true})
		c.globalCompositeOperation = 'copy'
		pics.set(d.load, b.map(b => { c.drawImage(b, 0, 0); b.close(); return c.getImageData(0, 0, w, h).data }))
		postMessage({load: d.load, w, h})
	}).catch(e => postMessage({load: d.load, error: e+''}))
	// Make the memory as large as on the main thread, and write to it what was written there
	const sync = ({size, at, data, puts}) => {
		if(size > memory.buffer.byteLength) memory.grow((size-memory.buffer.byteLength)/65536)
		const u8 = new Uint8Array(memory.buffer)
		for(let k = 0, o = 0; k < at.length; k += 2) u8.set(data.subarray(o, o += at[k+1]), at[k])
		for(const [p, a] of puts) u8.set(a, p)
	}
	onmessage = ({data: d}) => {
		if(d.sync) sync(d.sync)
		if(d.list !== undefined) return list(d)
		if(d.src) return load(d)
		if(d.store !== undefined){
			let p = d.to
			for(const a of pics.get(d.store)) new Uint8Array(memory.buffer, p, a.length).set(a), p += a.length
			pics.delete(d.store)
			return postMessage({stored: d.store})
		}
		({memory, shared, me, n, done} = d)
		if(!shared) memory = new WebAssembly.Memory(memory)
		ex = new WebAssembly.Instance(d.raster, {env: {memory}}).exports
		ex.__stack_pointer.value = d.stack
		if(can = d.can) bc = can.getContext('bitmaprenderer', {alpha: d.alpha})
		postMessage(0)
	}
}

const U8 = Uint8Array, U16 = Uint16Array, U32 = Uint32Array, F32 = Float32Array
const STACK = 65536, CHUNK = 1048576, STRUCTS = 65536
// Same values as in gm_raster.h
const CMD_PASS = 0, CMD_UPLOAD = 1, CMD_MIPMAPS = 2, CMD_CLEAR = 3, CMD_READ = 4
const UPLOAD_PREMULTIPLY = 1, UPLOAD_FLOAT = 2, UPLOAD_TO = f => f+1<<8, READ_UNPREMULTIPLY = 1, READ_FLOAT = 2

// ImageBitmapRenderingContext in a worker. Must be known before the canvas is given away, as it can't be taken back
const offscreenBitmap = () => { try{ return !!new OffscreenCanvas(1, 1).getContext('bitmaprenderer') }catch{ return false } }
const offscreen2d = () => { try{ return !!new OffscreenCanvas(1, 1).getContext('2d') }catch{ return false } }

const Gamma = $.Gamma = async (can = node ? new node.Canvas() : document.createElement('canvas'), $ = {}, flags = 15) => {
if(node && !(can instanceof node.Canvas)) throw 'In Node.js, Gamma() makes the canvas: pass undefined, and use setSize()'
// Only if the page is cross-origin isolated. Otherwise there is a single worker, see "Memory"
const shared = typeof SharedArrayBuffer != 'undefined'
if(!shared) console.warn('Gamma (WASM): no SharedArrayBuffer, so drawing is limited to a single thread. To use several, serve the page over HTTPS with the headers "Cross-Origin-Opener-Policy: same-origin" and "Cross-Origin-Embedder-Policy: require-corp"')
$.flags = flags
$.canvas = can
let memory = null, maximum = 65536
while(!memory) try{ memory = new WebAssembly.Memory({initial: 256, maximum, shared}) }catch(e){ if((maximum >>= 1) < 1024) throw e }
// The rasteriser imports a shared memory. Atomics work on any memory, so only the flags of the import (shared: 2, has a maximum: 1) have to change
const rasterCode = shared ? atob(RASTER) : atob(RASTER).replace('\x03env\x06memory\x02\x03', '\x03env\x06memory\x02\x01')
const raster = await WebAssembly.compile(Uint8Array.from(rasterCode, c => c.charCodeAt()))
const heap = (await WebAssembly.instantiate(raster, {env: {memory}})).exports.__heap_base.value

// ---- Memory ----
// All of it is managed here. What a command list refers to is only released once every worker is done with that list:
// cur is the list being made, queue those that the workers have
// outs: what readData() waits for, as {p, n: address and size, data: the bytes, if the memory isn't shared}
const newList = () => ({id: 0, frees: [], chunks: [], cbs: [], outs: [], show: false})
let cur = newList(), serial = 0
const queue = [], pool = []
// arr, iarr and u8 are the whole memory
let arr, iarr, u8
const views = () => { const b = memory.buffer; arr = new F32(b); iarr = new Int32Array(b); u8 = new U8(b) }
views()
// Without shared memory, `memory` is only a mirror of the worker's, with the same addresses. The worker's has the pixels, while here only
// what the main thread writes is valid. All of that must be given to wrote() or put(), and is sent with the next list.
// wrote(): n bytes at p were, or will be until then, written through the views. put(): write bytes that aren't read again here
let writes = [], puts = []
const wrote = (p, n) => { if(!shared && n) writes.push(p, n) }
const put = (p, a) => { if(shared) u8.set(a, p); else puts.push([p, a.slice()]) }
// For a message to the worker. The buffers are added to `transfer`
const takeWrites = transfer => {
	if(shared) return null
	let n = 0
	for(let k = 1; k < writes.length; k += 2) n += writes[k]
	const data = new U8(n), s = {size: memory.buffer.byteLength, at: writes, data, puts}
	n = 0
	for(let k = 0; k < writes.length; k += 2) data.set(u8.subarray(writes[k], writes[k]+writes[k+1]), n), n += writes[k+1]
	transfer.push(data.buffer)
	for(const [, a] of puts) transfer.push(a.buffer)
	writes = []; puts = []
	return s
}
// Free blocks, sorted by address
const freeAt = [], freeSize = [], sizes = new Map()
// Memory from here on was never used, so it's 0. wasFresh: before the last malloc()
let fresh = heap, wasFresh = heap
const release = (p, n = sizes.get(p)) => {
	sizes.delete(p)
	let a = 0, b = freeAt.length
	while(a < b){ const m = a+b>>1; if(freeAt[m] < p) a = m+1; else b = m }
	const prev = a > 0 && freeAt[a-1]+freeSize[a-1] == p, next = a < freeAt.length && p+n == freeAt[a]
	if(prev){
		freeSize[a-1] += n
		if(next) freeSize[a-1] += freeSize[a], freeAt.splice(a, 1), freeSize.splice(a, 1)
	}else if(next) freeAt[a] = p, freeSize[a] += n
	else freeAt.splice(a, 0, p), freeSize.splice(a, 0, n)
}
const free = p => { cur.frees.push(p) }
const grow = n => {
	const end = memory.buffer.byteLength, need = ceil(n/65536)
	let got = max(need, 256, end>>>18)
	try{ memory.grow(got) }catch{
		try{ memory.grow(got = need) }catch{ throw 'Out of memory' }
	}
	views()
	release(end, got*65536)
}
const malloc = n => {
	n = ceil(max(n, 1)/16)*16
	for(let tries = 0;; tries++){
		let best = -1, size = Infinity
		for(let k = 0; k < freeAt.length; k++) if(freeSize[k] >= n && freeSize[k] < size){ best = k; if((size = freeSize[k]) == n) break }
		if(best >= 0){
			const p = freeAt[best]
			if(size == n) freeAt.splice(best, 1), freeSize.splice(best, 1)
			else freeAt[best] += n, freeSize[best] -= n
			sizes.set(p, n)
			wasFresh = fresh
			if(p+n > fresh) fresh = p+n
			return p
		}
		if(tries) grow(n); else poll()
	}
}
release(ceil(heap/16)*16, memory.buffer.byteLength-ceil(heap/16)*16)
// Structs that live as long as the current list. Not cleared
let structs = 0, structsEnd = 0, structsSent = 0
const sendStructs = () => { wrote(structsSent, structs-structsSent); structsSent = structs }
const talloc = n => {
	n = n+15&-16
	if(n > STRUCTS){ const p = malloc(n); free(p); wrote(p, n); return p }
	if(structs+n > structsEnd){
		sendStructs()
		if(structsEnd) free(structsEnd-STRUCTS)
		structsEnd = (structsSent = structs = malloc(STRUCTS))+STRUCTS
	}
	const p = structs
	structs += n
	return p
}
const words = (...a) => { const p = talloc(a.length*4); iarr.set(a, p>>>2); return p }

// ---- Command lists ----
// pre: commands that go first. They zero the memory of new textures, which nothing before can refer to
let cmds = [], pre = [], pipes = []
// passTiles: rows + columns of tiles in the target
let lost = false, passT = null, passG = 0, passTiles = 0, draws = []
const endPass = () => {
	if(!passT) return
	const n = draws.length, p = talloc(n*36)
	for(let k = 0, j = p>>>2; k < n; k++) for(const x of draws[k]) iarr[j++] = x
	let count = 0
	for(const d of draws) count += d[1]
	// For many sprites, the workers first sort them into tiles
	const bins = count > 16 ? malloc(ceil(count/512)*64*passTiles) : 0
	if(bins) free(bins)
	cmds.push(CMD_PASS, words(passG, p, n, bins))
	draws = []; passT = null
}
const cmd = (kind, p) => { draw(); endPass(); cmds.push(kind, p) }
const submit = (show = null) => {
	draw(); endPass()
	if(lost) writes = [], puts = []
	if(lost || !cmds.length && !show && !pre.length) return
	cmds = pre.concat(cmds)
	const n = cmds.length>>1, p = talloc(n*16)
	for(let k = 0, j = p>>>2; k < n; k++) iarr[j++] = cmds[2*k], iarr[j++] = 0, iarr[j++] = 0, iarr[j++] = cmds[2*k+1]
	cur.id = ++serial; cur.show = !!show
	if(node && !queue.length) node.hold(workers, true)
	queue.push(cur)
	sendStructs()
	wrote(chunkSent*4, (i-chunkSent)*4); chunkSent = i
	const transfer = [], msg = {list: p, n, id: serial, pipes, show: node ? null : show, outs: cur.outs.map(o => [o.p, o.n]), sync: takeWrites(transfer)}
	for(const w of workers) w.postMessage(msg, transfer)
	cur = newList(); cmds = []; pre = []; pipes = []
}
// The last list that is done, if the memory isn't shared. Then it only changes between tasks, as the worker sends a message
let lastDone = 0
// Release what the workers are done with
const poll = () => {
	let done = shared ? Infinity : lastDone
	if(shared) for(let k = 0; k < threads; k++) done = min(done, Atomics.load(iarr, (doneAt>>>2)+k))
	if(!queue.length || queue[0].id > done) return
	do{
		const l = queue.shift()
		for(const f of l.cbs) f()
		for(const p of l.frees) release(p)
		for(const p of l.chunks) if(pool.length < 64) pool.push(p); else release(p)
	}while(queue.length && queue[0].id <= done)
	if(node && !queue.length) node.hold(workers, false)
}
// f is called once everything so far is done
const after = f => { submit(); if(queue.length) queue[queue.length-1].cbs.push(f); else queueMicrotask(f) }
const threads = !shared ? 1 : Math.clamp(globalThis.Gamma.threads || (node ? node.threads : navigator.hardwareConcurrency||4)-1, 1, 32)|0
const stacks = malloc(threads*STACK), doneAt = malloc(threads*4), workers = []
u8.fill(0, doneAt, doneAt+threads*4)

const offscreen = !node && typeof HTMLCanvasElement != 'undefined' && can instanceof HTMLCanvasElement && !!can.transferControlToOffscreen && offscreenBitmap()
const surface = offscreen ? can.transferControlToOffscreen() : null, bitmapCtx = offscreen || node ? null : can.getContext('bitmaprenderer', {alpha: !!(flags&2)})
if(!offscreen && !bitmapCtx && !node) throw 'Could not create an ImageBitmapRenderingContext'
const loads = new Map(), workerLoads = !node && offscreen2d()
{
	const url = node ? '' : URL.createObjectURL(new Blob([`(${workerMain})()`], {type: 'text/javascript'}))
	const fail = e => {
		if(lost) return
		lost = true
		console.error('Gamma (WASM): a worker failed:', e.message ?? e)
		for(const w of workers) w.terminate()
	}
	try{
		await Promise.all(Array.from({length: threads}, (_, me) => new Promise((r, j) => {
			const w = node ? new node.NodeWorker(workerMain) : new Worker(url)
			workers.push(w)
			w.onerror = e => { fail(e); j('Could not start a worker: ' + e.message) }
			w.onmessageerror = fail
			w.onmessage = () => { w.onmessage = onMessage; r() }
			w.postMessage({raster, memory: shared ? memory : {initial: memory.buffer.byteLength/65536, maximum}, shared, me, n: threads, done: doneAt, stack: stacks+(me+1)*STACK|0, can: me ? null : surface, alpha: !!(flags&2)}, !me && surface ? [surface] : [])
		})))
	}finally{ if(!node) URL.revokeObjectURL(url) }
	if(node) node.hold(workers, false)
}
function onMessage({data: d}){
	if(!d) return poll()
	if(d.outs){
		// Lists finish in order
		queue[0].outs.forEach((o, k) => o.data = new U8(d.outs[k]))
		lastDone = d.id
		return poll()
	}
	if(d.b){
		setReal('width', d.b.width); setReal('height', d.b.height)
		return bitmapCtx.transferFromImageBitmap(d.b)
	}
	const id = d.load ?? d.stored, l = loads.get(id)
	if(d.load === undefined || d.error !== undefined) loads.delete(id)
	if(d.error !== undefined) return l.fail(d.error)
	if(d.load === undefined) return l.done()
	const to = l.alloc(d.w, d.h), transfer = []
	workers[threads-1].postMessage({store: id, to, sync: takeWrites(transfer)}, transfer)
}
// The size of a canvas that was given away can't be set, and is out of date when read
const setReal = (k, v) => { const p = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(can), k); if(p.get.call(can) != v) p.set.call(can, v) }
let canW = can.width, canH = can.height
Object.defineProperties(can, {
	width: {configurable: true, enumerable: true, get: () => canW, set: w => $.setSize(w>>>0, canH)},
	height: {configurable: true, enumerable: true, get: () => canH, set: h => $.setSize(canW, h>>>0)}
})
if(offscreen) can.toBlob = (f, type, q) => {
	const c = document.createElement('canvas')
	c.width = canW; c.height = canH
	c.getContext('2d').drawImage(can, 0, 0)
	c.toBlob(f, type, q)
}
$.backend = 'software-tileshader'
$.gl = {memory, shared, threads, offscreen}

// ---- Drawing state ----
// Sprites from b0 to i (in words of arr/iarr) are packed but not yet a draw. They all use sh (with matrices of shM floats, and shN words in all), shp, curt and pmask
// chunkSent: the workers have the chunk up to here
let i = 0, b0 = 0, lim = 0, chunk = 0, chunkSent = 0
let sh = null, shM = 0, shN = 0, shp = null, curt = null, pmask = 0, lastd = null
let fdc = 0, fs = 0, fd = 0
// Changes when textures are deleted, so that targets are checked again
let epoch = 0, dirty = false
// Space for n words in the batch, which is split if the chunk is full
const pack = n => {
	if(i+n > lim){
		draw()
		// Let the workers start on this while more is packed
		if(chunk) cur.chunks.push(chunk), submit()
		chunk = pool.pop() ?? malloc(CHUNK)
		i = b0 = chunkSent = chunk>>>2; lim = i+(CHUNK>>>2)
	}
	const j = i
	i += n
	return j
}
function draw(){
	if(i == b0) return
	const n = (i-b0)/shN, at = b0*4
	b0 = i
	fdc++; fs += n; fd += n*shN
	const t = curt, g = shp && geometry(shp)
	if(!g || lost) return
	if(t.main && pmask&240 && flags&1) mainStencil()
	if(!target(t) || !t.W || !t.H) return
	const b = sh._bind(), p = pipeline(sh, t, pmask, shM, shp._t)
	if(!p) return
	if(passT != t || passG != t.g) endPass(), passT = t, passG = t.g, passTiles = t.tiles
	if(t.main) touch()
	draws.push([at, n, shN*4, 0, shM, g, p, b, t.ds?.sten ? pmask>>4&15|((t.s?.s|0)<<4) : 0])
}

// ---- Shared with gamma.js (keep in sync): constants, vectors ----
Object.assign($, {
	UPSCALE_SMOOTH: 1, DOWNSCALE_SMOOTH: 2,
	MIPMAP_SMOOTH: 4, SMOOTH: 7,
	REPEAT_X: 8, REPEAT_MIRRORED_X: 16,
	REPEAT_Y: 32, REPEAT_MIRRORED_Y: 64,
	REPEAT: 40, REPEAT_MIRRORED: 80,
	R: 1, G: 2, B: 4, A: 8,
	RGB: 7, RGBA: 15,
	IF_SET: 16, IF_UNSET: 32, NEVER: 48,
	UNSET: 64, SET: 128, FLIP: 192,
	IF_CLOSER: 512, IF_FURTHER: 1024,
	DEPTH_NEVER: 1536, DEPTH: 256,
	ONE: 17, ZERO: 0, RGB_ONE: 1, A_ONE: 16,
	SRC: 34, RGB_SRC: 2,
	ONE_MINUS_SRC: 51,
	RGB_ONE_MINUS_SRC: 3,
	SRC_ALPHA: 68,
	RGB_SRC_ALPHA: 4,
	A_SRC: 64,
	ONE_MINUS_SRC_ALPHA: 85,
	RGB_ONE_MINUS_SRC_ALPHA: 5,
	A_ONE_MINUS_SRC: 80,
	DST: 104, RGB_DST: 8,
	ONE_MINUS_DST: 121,
	RGB_ONE_MINUS_DST: 9,
	DST_ALPHA: 102,
	RGB_DST_ALPHA: 6,
	A_DST: 96,
	ONE_MINUS_DST_ALPHA: 119,
	RGB_ONE_MINUS_DST_ALPHA: 7,
	A_ONE_MINUS_DST: 112,
	ADD: 9, RGB_ADD: 1, A_ADD: 8,
	SUB: 45, RGB_SUB: 5, A_SUB: 40,
	SUB_REV: 54, RGB_SUB_REV: 6, A_SUB_REV: 48,
	MIN: 18, RGB_MIN: 2, A_MIN: 16,
	MAX: 27, RGB_MAX: 3, A_MAX: 24,
	FLOAT: 0, VEC2: 1, VEC3: 2, VEC4: 3,
	INT: 16, IVEC2: 17, IVEC3: 18, IVEC4: 19,
	UINT: 32, UVEC2: 33, UVEC3: 34, UVEC4: 35,
	TEXTURE: 28, FTEXTURE: 29, ITEXTURE: 30, UTEXTURE: 31,
	COLOR: 12, FCOLOR: 13, ICOLOR: 14, UCOLOR: 15,
	FLAT: 64, CW_ONLY: 16, CCW_ONLY: 32, ANISOTROPY: 128,
	TRIANGLE_STRIP: 5, TRIANGLES: 4, TRIANGLE_FAN: 6,
	LINE_LOOP: 2, LINE_STRIP: 3, LINES: 1, POINTS: 0
})
$.vec2 = (x=0,y=x) => ({x,y})
$.vec2.one = $.vec2(1); const v2z = $.vec2.zero = $.vec2(0)
$.vec2.add = (a,b) => typeof b=='number'?{x:a.x+b,y:a.y+b}:{x:a.x+b.x,y:a.y+b.y}
$.vec2.subtract = (a,b) => typeof a=='number'?{x:a-b.x,y:a-b.y}:{x:a.x-b.x,y:a.y-b.y}
$.vec2.multiply = (a,b) => typeof b=='number'?{x:a.x*b,y:a.y*b}:{x:a.x*b.x,y:a.y*b.y}
$.vec2.magnitude = a => sqrt(a.x*a.x+a.y*a.y)
$.vec2.normalize = a => { const d = 1/sqrt(a.x*a.x+a.y*a.y); return {x:a.x*d, y: a.y*d} }
$.vec3 = (x=0,y=x,z=x) => ({x,y,z})
$.vec3.one = $.vec3(1); const v3z = $.vec3.zero = $.vec3(0)
$.vec3.add = (a,b) => typeof b=='number'?{x:a.x+b,y:a.y+b,z:a.z+b}:{x:a.x+b.x,y:a.y+b.y,z:a.z+b.z}
$.vec3.subtract = (a,b) => typeof a=='number'?{x:a-b.x,y:a-b.y,z:a-b.z}:{x:a.x-b.x,y:a.y-b.y,z:a.z-b.z}
$.vec3.multiply = (a,b) => typeof b=='number'?{x:a.x*b,y:a.y*b,z:a.z*b}:{x:a.x*b.x,y:a.y*b.y,z:a.z*b.z}
$.vec3.magnitude = a => sqrt(a.x*a.x+a.y*a.y+a.z*a.z)
$.vec3.normalize = a => { const d = 1/sqrt(a.x*a.x+a.y*a.y+a.z*a.z); return {x:a.x*d, y: a.y*d, z: a.z*d} }
$.vec4 = (x=0,y=x,z=x,w=x) => ({x,y,z,w})
$.vec4.one = $.vec4(1); const v4z = $.vec4.zero = $.vec4(0)
$.vec4.add = (a,b) => typeof b=='number'?{x:a.x+b,y:a.y+b,z:a.z+b,w:a.w+b}:{x:a.x+b.x,y:a.y+b.y,z:a.z+b.z,w:a.w+b.w}
$.vec4.subtract = (a,b) => typeof a=='number'?{x:a-b.x,y:a-b.y,z:a-b.z,w:a-b.w}:{x:a.x-b.x,y:a.y-b.y,z:a.z-b.z,w:a.w-b.w}
$.vec4.multiply = (a,b) => typeof b=='number'?{x:a.x*b,y:a.y*b,z:a.z*b,w:a.w*b}:{x:a.x*b.x,y:a.y*b.y,z:a.z*b.z,w:a.w*b.w}
$.vec4.magnitude = a => sqrt(a.x*a.x+a.y*a.y+a.z*a.z+a.w*a.w)
$.vec4.normalize = a => { const d = 1/sqrt(a.x*a.x+a.y*a.y+a.z*a.z+a.w*a.w); return {x:a.x*d, y: a.y*d, z: a.z*d, w: a.w*d} }

// ---- Formats ----
// n: pixel format in memory, b: its bytes per pixel, c: channels of user data, A: array of user data, g: GM_FMT_* (-1: none)
// int: integer format, half: user data is 32-bit but the texture is 16-bit, dep/sten: has depth/stencil
const fmt = (n, b, c, A, g, x) => ({n, b, c, A, g, int: g < 0, half: false, dep: false, sten: false, ...x})
$.Formats = {
	R: fmt('r8unorm', 1, 1, U8, 0),
	RG: fmt('rg8unorm', 2, 2, U8, 0),
	RGB: fmt('rgb8unorm', 4, 3, U8, 0),
	RGBA: fmt('rgba8unorm', 4, 4, U8, 0),
	RGB565: fmt('rgb565unorm', 2, 1, U16, 3),
	R11F_G11F_B10F: fmt('rg11b10ufloat', 4, 1, U32, 7),
	RGB5_A1: fmt('rgb5a1unorm', 2, 1, U16, 5),
	RGB10_A2: fmt('rgb10a2unorm', 4, 1, U32, 6),
	RGBA4: fmt('rgba4unorm', 2, 1, U16, 4),
	RGB9_E5: fmt('rgb9e5ufloat', 4, 1, U32, 8),
	R8: fmt('r8uint', 1, 1, U8, -1),
	RG8: fmt('rg8uint', 2, 2, U8, -1),
	RGB8: fmt('rgb8uint', 4, 3, U8, -1),
	RGBA8: fmt('rgba8uint', 4, 4, U8, -1),
	R16: fmt('r16uint', 2, 1, U16, -1),
	RG16: fmt('rg16uint', 4, 2, U16, -1),
	RGB16: fmt('rgb16uint', 8, 3, U16, -1),
	RGBA16: fmt('rgba16uint', 8, 4, U16, -1),
	R32: fmt('r32uint', 4, 1, U32, -1),
	RG32: fmt('rg32uint', 8, 2, U32, -1),
	RGB32: fmt('rgb32uint', 16, 3, U32, -1),
	RGBA32: fmt('rgba32uint', 16, 4, U32, -1),
	R16F: fmt('r16float', 2, 1, U16, 1),
	RG16F: fmt('rg16float', 4, 2, U16, 1),
	RGB16F: fmt('rgb16float', 8, 3, U16, 1),
	RGBA16F: fmt('rgba16float', 8, 4, U16, 1),
	R16F_32F: fmt('r16float', 2, 1, F32, 1, {half: true}),
	RG16F_32F: fmt('rg16float', 4, 2, F32, 1, {half: true}),
	RGB16F_32F: fmt('rgb16float', 8, 3, F32, 1, {half: true}),
	RGBA16F_32F: fmt('rgba16float', 8, 4, F32, 1, {half: true}),
	R32F: fmt('r32float', 4, 1, F32, 2),
	RG32F: fmt('rg32float', 8, 2, F32, 2),
	RGB32F: fmt('rgb32float', 16, 3, F32, 2),
	RGBA32F: fmt('rgba32float', 16, 4, F32, 2),
	DEPTH32F: fmt('depth32float', 4, 1, F32, 9, {dep: true}),
	DEPTH32F_STENCIL: fmt('depth32float-stencil8', 8, 1, F32, 10, {dep: true, sten: true}),
	STENCIL: fmt('stencil8', 1, 1, U8, 11, {sten: true}),
}

// ---- Textures ----
// What a texture is (Tex.t, shared by its sub-textures): f: format, src: null once it has contents, w/h/d/m: size, layers and levels, o: options,
// lo/hi: range of levels, p: its gm_texture (0: none), mem: its pixels, at: address of each level, s: which bit of its stencil is in use
const newT = (f, src, w, h, d, m, o) => ({f, src, w, h, d, m, o: o&4095, lo: 0, hi: 65535, p: 0, mem: 0, at: null, s: 0, busy: false, dead: false})
const levelPixels = (w, h) => (w+1-(w+1)%2)*(h+1-(h+1)%2)
// Draws in flight read the descriptor, so changes make a new one
const describe = t => {
	if(t.p) free(t.p)
	const j = (t.p = malloc(28+4*t.m))>>>2
	wrote(t.p, 28+4*t.m)
	iarr[j] = t.o; iarr[j+1] = t.w; iarr[j+2] = t.h; iarr[j+3] = t.d; iarr[j+4] = t.m
	arr[j+5] = t.lo; arr[j+6] = t.hi
	for(let k = 0; k < t.m; k++) iarr[j+7+k] = t.at[k]
}
// Clear struct for an area of w*h pixels of a raw format
const rawClear = (p, w, h, r, g, b, a, fmt = 0, bpp = 4) => {
	const tg = talloc(116), c = talloc(92)
	iarr.fill(0, tg>>>2, (tg>>>2)+29); iarr.fill(0, c>>>2, (c>>>2)+23)
	iarr.set([1, p, w, h], tg>>>2)
	iarr[c>>>2] = tg; iarr[(c>>>2)+1] = 15|256|512
	arr.set([r, g, b, a, 0], (c>>>2)+2)
	iarr[(c>>>2)+7] = fmt; iarr[(c>>>2)+8] = bpp
	return c
}
const storage = t => {
	let size = 0
	const at = t.at = []
	for(let k = 0; k < t.m; k++) at.push(size), size += ceil(levelPixels(max(1, t.w>>>k), max(1, t.h>>>k))*t.d*t.f.b/16)*16
	const p = t.mem = malloc(size)
	for(let k = 0; k < t.m; k++) at[k] += p
	const used = min(size, wasFresh-p)
	if(used > 0){
		// As RGBA pixels, 2048 wide
		const rows = size >= 65536 ? used>>>14 : 0
		if(rows) pre.push(CMD_CLEAR, rawClear(p, 2048, rows*2, 0, 0, 0, 0))
		u8.fill(0, p+rows*16384, p+used)
		wrote(p+rows*16384, used-rows*16384)
	}
	describe(t)
}
const destroy = t => {
	t.dead = true
	if(!t.p) return
	draw()
	free(t.p); free(t.mem)
	t.p = t.mem = t.d = t.w = t.h = 0; t.at = null
	epoch++
}
const levels = (w, h) => 32-clz32(max(w, h))
// src: address, row/layer: bytes between rows and layers, bpp: bytes per pixel of the source
const upload = (t, mip, x, y, l, w, h, d, src, row, layer, bpp, flags) => cmd(CMD_UPLOAD, words(t.p, mip, t.f.b, x, y, l, w, h, d, src, row, layer, bpp, flags))
const mipmaps = t => { if(t.m > 1 && !t.f.int && !t.f.dep && !t.f.sten) cmd(CMD_MIPMAPS, words(t.p, t.f.g, t.f.b)) }

// Images: RGBA8 without premultiplied alpha, like a 2D canvas gives. An ImageBitmap is uploaded as it is, i.e bottom row first and
// premultiplied if made with Gamma.bitmapOpts, unless its properties `premultiply` or `flipY` say otherwise. Others are flipped and premultiplied
let can2d = null
const pixelsOf = (img, w, h) => {
	if(node) return node.pixelsOf(img, w, h)
	if(typeof ImageData != 'undefined' && img instanceof ImageData) return img.data
	can2d ??= (typeof document != 'undefined' ? document.createElement('canvas') : new OffscreenCanvas(1, 1)).getContext('2d', {willReadFrequently: true})
	const c = can2d.canvas
	if(c.width != w) c.width = w
	if(c.height != h) c.height = h
	can2d.globalCompositeOperation = 'copy'
	can2d.drawImage(img, 0, 0)
	const {data} = can2d.getImageData(0, 0, w, h)
	if(w*h > 1048576) c.width = c.height = 1
	return data
}
// n layers of images, of w*h RGBA8 pixels each, from `src`
const uploadImages = (t, mip, x, y, l, w, h, n, src, premultiply, flip) => {
	const {f} = t
	// Like WebGL: no images in depth formats or integers above 8 bits
	if(f.dep || f.sten || f.int && f.A != U8) return
	upload(t, mip, x, y, l, w, h, n, flip ? src+(h-1)*w*4 : src, flip ? w*-4 : w*4, w*h*4, 4, (premultiply ? UPLOAD_PREMULTIPLY : 0)|(f.g > 0 ? UPLOAD_TO(f.g) : 0))
}
const pasteImages = (t, mip, x, y, l, w, h, imgs) => {
	for(const img of imgs){
		const bmp = typeof ImageBitmap != 'undefined' && img instanceof ImageBitmap, data = pixelsOf(img, w, h), p = malloc(data.length)
		put(p, data); free(p)
		fd += data.length*.25
		uploadImages(t, mip, x, y, l++, w, h, 1, p, img.premultiply ?? true, img.flipY ?? !bmp)
	}
}
let convertShader = null, convertDrw = null
// Copy an area between textures. Colors are converted if the formats differ
const copyArea = (t, mip, x, y, l, t2, mip2, x2, y2, l2, w, h, d) => {
	const {f} = t, f2 = t2.f
	if(!t.p || !t2.p || mip >= t.m || mip2 >= t2.m) return
	// Only what is inside of both
	const a = max(0, -x, -x2), b = max(0, -y, -y2)
	x += a; x2 += a; y += b; y2 += b
	w = min(w-a, max(1, t.w>>>mip)-x, max(1, t2.w>>>mip2)-x2); h = min(h-b, max(1, t.h>>>mip)-y, max(1, t2.h>>>mip2)-y2); d = min(d, t.d-l, t2.d-l2)
	if(!(w > 0 && h > 0 && d > 0)) return
	if(f.n == f2.n){
		const p = malloc(w*h*d*f.b)
		cmd(CMD_READ, words(t2.p, mip2, f.b, x2, y2, l2, w, h, d, p, w*f.b, w*h*f.b, f.b, 0))
		upload(t, mip, x, y, l, w, h, d, p, w*f.b, w*h*f.b, f.b, 0)
		free(p)
		return
	}
	if(f.g < 0 || f.g > 7 || f2.g < 0 || f2.g > 8) return
	convertShader ??= $.Shader('void main(){color=texelFetch(uni0,ivec3(ivec2(gl_FragCoord.xy)+uni1.xy,uni1.z),uni1.w);}', {uniforms: [$.TEXTURE, $.IVEC4], outputs: $.FLOAT})
	convertDrw ??= $.Drawable()
	const c = convertDrw, tex = new Tex(t), src = new Tex(t2)
	for(; d--; l++, l2++){
		c.setTarget(0, tex, l, mip)
		c.setViewport(x, y, w, h)
		c.shader = convertShader; c.blend = $.Blend.REPLACE
		convertShader.uniforms(src, {x: x2-x, y: y2-y, z: l2, w: mip2})
		c.draw(); draw()
		c.clearTargets()
	}
	convertShader.uniforms(null)
}
const performRead = (t, x, y, l, w, h, d, mip) => {
	// RGB formats are read as 4 channels
	const {f} = t, c = f.c == 3 ? 4 : f.c, n = w*h*d*c, {A} = f, bpp = c*A.BYTES_PER_ELEMENT, bytes = n*A.BYTES_PER_ELEMENT
	// Stays 0 if the area is not inside of the level
	const out = mip >= t.m || x < 0 || y < 0 || x+w > max(1, t.w>>>mip) || y+h > max(1, t.h>>>mip) || l+d > t.d ? null : {p: malloc(bytes), n: bytes, data: null}, p = out?.p
	if(out) cmd(CMD_READ, words(t.p, mip, f.b, x, y, l, w, h, d, p, w*bpp, w*h*bpp, bpp, f.half ? READ_FLOAT : 0)), cur.outs.push(out), free(p)
	return new Promise(r => after(() => {
		const a = new A(n)
		if(out) new U8(a.buffer).set(out.data ?? u8.subarray(p, p+bytes))
		// Unconvert depth values
		if(f.dep) for(let i = n; i--; ) a[i] = 1e-19/a[i]
		r(a)
	}))
}
let loadId = 0
class Tex{
	get isInteger(){ return this.t.f.int }
	get format(){ return this.t.f }
	get width(){ return this.t.w }
	get height(){ return this.t.h }
	get layers(){ return this.t.d }
	get mipmaps(){ return this.t.m }
	get subWidth(){ return this.t.w*this.w }
	get subHeight(){ return this.t.h*this.h }
	get identity(){ return this.t }
	get aspectRatio(){ return this.t.w*this.w / (this.t.h*this.h) }
	constructor(t,x=0,y=0,w=1,h=1,l=0){
		this.t = t; this.x = x; this.y = y
		this.w = w; this.h = h; this.l = l
	}
	get ready(){ return !this.t.src }
	get usable(){ return this.t.src ? (Tex.load(this.t), false) : true }
	get then(){ return this.t.src ? this.#then : null }
	load(){ if(this.t.src) Tex.load(this.t) }
	sub(x=0, y=0, w=1, h=1, l=this.l){
		return new Tex(this.t, this.x+x*this.w, this.y+y*this.h, this.w*w, this.h*h, l)
	}
	super(x=0, y=0, w=1, h=1, l=this.l){
		const tw = this.w/w, th = this.h/h
		return new Tex(this.t, this.x-x*tw, this.y-y*th, tw, th, l)
	}
	crop(x=0, y=0, w=0, h=0, l=this.l){
		const {t,x:ox,y:oy,h:oh} = this
		if(!t.src) return new Tex(t, ox+x/t.w, oy+oh-(y+h)/t.h, w/t.w, h/t.h, l)
		const i = new Tex(t, 0, 0, 0, 0, l)
		Tex.load(t)
		const set = i => {
			i.x = ox+x/t.w
			i.y = oy+oh-(y+h)/t.h
			i.w = w/t.w; i.h = h/t.h
		}
		if(t.src) t.src.push(set, undefined, i); else set(i)
		return i
	}
	layer(l = this.l){ return new Tex(this.t, this.x, this.y, this.w, this.h, l) }
	#then(r, j){
		if(typeof r != 'function') r = e=>{}
		if(!this.t.src) return void r(this)
		Tex.load(this.t)
		if(this.t.src) this.t.src.push(r, j, this)
		else r(this)
	}
	static load(t){
		if(t.busy || t.dead) return
		t.busy = true
		const {src} = t
		// From now on, callbacks: resolve, reject, texture
		t.src = []
		const start = (w, h) => {
			t.w = w; t.h = h; t.m = min(t.m, levels(w, h))
			storage(t)
		}, done = () => {
			mipmaps(t)
			const cbs = t.src; t.src = null
			for(let i = 0; i < cbs.length; i += 3) cbs[i](cbs[i+2])
		}, fail = () => {
			if(t.dead) return
			t.m = 1; start(1, 1)
			const cbs = t.src; t.src = null
			for(let i = 1; i < cbs.length; i += 3) cbs[i]?.(cbs[i+1])
		}
		// Workers can't call a Gamma.fetch that was overwritten
		if(workerLoads && src.every(s => typeof s == 'string' ? globalThis.Gamma.fetch == defaultFetch : s instanceof Blob)){
			// Decoded by a worker, straight into the memory that the upload reads
			let p = 0, w = 0, h = 0
			const id = ++loadId, opts = {...imageBitmapOpts}
			loads.set(id, {fail, alloc: (a, b) => p = malloc((w = a)*(h = b)*4*src.length), done: () => {
				free(p)
				if(t.dead) return
				start(w, h)
				uploadImages(t, 0, 0, 0, 0, w, h, src.length, p, true, false)
				fd += w*h*src.length
				done()
			}})
			workers[threads-1].postMessage({load: id, opts, src: src.map(s => typeof s == 'string' ? new URL(s, globalThis.document?.baseURI ?? location.href).href : s)})
		}else resolveData(src, (data, w = data.width, h = data.height) => {
			if(t.dead) return
			start(w, h)
			pasteImages(t, 0, 0, 0, 0, w, h, data)
			done()
		}, fail)
	}
	paste(tex, x=0, y=0, l=0, dstMip=0, srcX=0, srcY=0, srcL=0, srcW=0, srcH=0, srcD=0, srcMip=0){
		const {t} = this
		if(t.src) return null
		if(tex._msaa){
			// Surface: the arguments are (surface, x, y, l, dstMip, srcX, srcY, srcW, srcH)
			const w = srcL || tex.width, h = srcW || tex.height
			copyArea(t, dstMip, x, y, l, tex.t, 0, srcX, srcY, 0, w, h, 1)
			return this
		}
		if(!(tex instanceof Tex)) return new Promise((r, c) => resolveData(tex, (img, w = img.width, h = img.height) => {
			if(t.p && w) pasteImages(t, dstMip, x, y, l, w, h, Array.isArray(img) ? img : [img])
			r(this)
		}, c, false))
		const {t: t2} = tex
		if(t2.src || t == t2) return this
		copyArea(t, dstMip, x, y, l, t2, srcMip, srcX, srcY, srcL, srcW, srcH, srcD)
		return this
	}
	pasteData(data, x=0, y=0, l=0, w=0, h=0, d=0, mip=0){
		const {t} = this, {f} = t
		if(t.src !== null || !t.p) return this
		w = w || t.w; h = h || t.h; d = d || t.d
		const bpp = f.c*f.A.BYTES_PER_ELEMENT, n = w*h*d*bpp
		if(data.byteLength < n) return console.error('Texture.pasteData(): not enough data'), this
		const p = malloc(n)
		put(p, ArrayBuffer.isView(data) ? new U8(data.buffer, data.byteOffset, n) : new U8(data, 0, n))
		upload(t, mip, x, y, l, w, h, d, p, w*bpp, w*h*bpp, bpp, f.half ? UPLOAD_TO(1)|UPLOAD_FLOAT : 0)
		free(p)
		fd += n*.25
		return this
	}
	readData(x=0, y=0, l=0, w=0, h=0, d=0, mip=0){
		const {t} = this
		if(t.src !== null || !t.p || t.f.sten && !t.f.dep) return null
		return performRead(t, x, y, l, w || t.w, h || t.h, d || t.d, mip)
	}
	delete(){ destroy(this.t) }
	get options(){ return this.t.o }
	set options(o){
		const {t} = this
		if(t.o == (o &= 4095)) return
		t.o = o
		if(t.p) describe(t)
	}
	setMipmapRange(s=0, e=65535){
		const {t} = this
		if(t.src !== null) return
		if(t.lo == s && t.hi == e) return
		t.lo = s; t.hi = e
		if(t.p) describe(t)
	}
	genMipmaps(){ if(this.t.p) mipmaps(this.t) }
}
Tex.prototype.msaa = Tex.prototype._msaa = 0
$.Drawable = () => new Drw2D(newTarget())
// gm_target has 8 slots, one of which is for depth/stencil
const MAX_TARGETS = $.Drawable.MAX_TARGETS = 7
$.Drawable.DRAW_16F = $.Drawable.DRAW_32F = $.Drawable.BLEND_32F = $.Drawable.DRAW_R11F_G11F_B10F = true
$.Drawable.BLEND_RGB9_E5 = $.Drawable.DRAW_RGB9_E5 = false

$.Texture = (w = 0, h = 0, d = 1, o = 0, f = $.Formats.RGBA, mips = 0) => {
	w = w>>>0||1; h = h>>>0||1; d = (d>>>0)||1
	const t = newT(f, null, w, h, d, min((mips>>>0)||1, levels(w, h)), o)
	storage(t)
	return new Tex(t)
}
$.Texture.MAX_WIDTH = $.Texture.MAX_HEIGHT = 16384
$.Texture.MAX_LAYERS = 2048
$.Texture.FILTER_32F = true
$.Texture.ANISOTROPY = 16
// Not supported: surfaces always have 1 sample
$.Texture.MAX_MSAA = 1
$.Texture.Surface = (w=0, h=0, msaa=0, f=$.Formats.RGBA) => {
	const t = newT(f, null, w, h, 1, 1, 0)
	storage(t)
	return {t, width: w, height: h, msaa: 1, _msaa: 1, format: f, f, delete(){ destroy(t) }, readData(x=0, y=0, w=0, h=0){
		return !t.p || f.sten && !f.dep ? null : performRead(t, x, y, 0, w || t.w, h || t.h, 1, 0)
	}}
}
$.Texture.from = (src, o = 0, fmt = $.Formats.RGBA, mips = 0) => {
	if(!Array.isArray(src)) src = src==null ? [] : [src]
	if(!src.length) throw 'Zero-length image source'
	return new Tex(newT(fmt, src, 0, 0, src.length, mips||1, o))
}
// Stand-ins for textures that can't be sampled, like WebGL's: (0, 0, 0, 1)
const black = $.Texture(1, 1).t, blackInt = $.Texture(1, 1, 1, 0, $.Formats.RGBA8).t
u8[black.mem+3] = 255; u8[blackInt.mem+3] = 1
wrote(black.mem, 4); wrote(blackInt.mem, 4)
const BLACK = {t: null, x: 0, y: 0, z: 0, w: 1}
// The texture to sample for a TEXTURE value
const texOf = (a, int) => {
	const t = a?.t
	if(!t) return int ? blackInt : black
	if(t.src) Tex.load(t)
	return t.src === null && t.p && t.f.int == int && (!t.f.sten || t.f.dep) ? t : int ? blackInt : black
}
// The value to use for a COLOR value: a texture that can be sampled, or a color
const colorOf = (a, int) => {
	const {t} = a
	if(!t) return a
	if(t.src) Tex.load(t)
	return t.src === null && t.p && t.f.int == int ? a : BLACK
}

// ---- Targets ----
// t: [depth/stencil, ...colors]: textures (Tex.t) or surfaces, a: their layer and level, s: what holds the stencil bit, w/h: size of the whole target,
// x/y/W/H: viewport, m: samples. g: its gm_target, valid for list gl and epoch ge, sig: key of its formats, c: formats of the colors and the output for each, ds: format of depth/stencil
function newTarget(){ return {main: false, s: null, w: 0, h: 0, x: 0, y: 0, W: 0, H: 0, m: 0, t: [], a: [], g: 0, gl: null, ge: 0, tiles: 0, sig: '', c: [], ds: null} }
const target = t => {
	if(t.g && t.gl == cur && t.ge == epoch) return true
	const l = []
	t.c = []; t.ds = null; t.sig = ''; t.g = 0
	const add = (tx, {l: layer, mip}, k) => {
		const t2 = tx._msaa ? tx.t : tx
		if(!t2.p || mip >= t2.m || layer >= t2.d) return false
		const w = max(1, t2.w>>>mip), h = max(1, t2.h>>>mip)
		l.push(t2.at[mip]+levelPixels(w, h)*layer*t2.f.b, w, h)
		t.sig += '|' + k + t2.f.n
		if(k < 0) t.ds = t2.f; else t.c.push({f: t2.f, k})
		return true
	}
	if(t.main){
		if(!mainT) return false
		add(mainT, L0, 0)
		if(mainS) add(mainS, L0, -1)
	}else{
		for(let k = 1; k < t.t.length; k++) if(t.t[k] && !add(t.t[k], t.a[k], k-1)) return false
		if(t.t[0] && !add(t.t[0], t.a[0], -1)) return false
	}
	if(!l.length) return false
	// The area that all of them cover
	let w = 65536, h = 65536
	for(let k = 0; k < l.length; k += 3) w = min(w, l[k+1]), h = min(h, l[k+2])
	t.tiles = ceil(w/32)+ceil(h/32)
	const p = talloc(116), j = p>>>2
	iarr.fill(0, j, j+29)
	iarr[j] = l.length/3
	iarr.set(l, j+1)
	iarr[j+25] = t.x; iarr[j+26] = t.y; iarr[j+27] = t.W; iarr[j+28] = t.H
	t.g = p; t.gl = cur; t.ge = epoch
	return true
}
const L0 = {l: 0, mip: 0}
// The canvas: colors, and stencil once it is used
let mainT = null, mainS = null
const mainStencil = () => {
	if(mainS || !mainT) return
	mainS = $.Texture(mainT.w, mainT.h, 1, 0, $.Formats.STENCIL).t
	ctx.t.g = 0
}
const clearMain = () => {
	const {w, h} = mainT, a = flags&2 ? 0 : 1
	cmd(CMD_CLEAR, rawClear(mainT.mem, w, h, 0, 0, 0, a))
	if(mainS) cmd(CMD_CLEAR, rawClear(mainS.mem, w, h, 0, 0, 0, 0, 11, 1))
}

// ---- Pipelines ----
const FACTORS = ['zero', 'one', 'src', 'one-minus-src', 'src-alpha', 'one-minus-src-alpha', 'dst-alpha', 'one-minus-dst-alpha', 'dst', 'one-minus-dst']
const OPERATIONS = ['add', 'add', 'min', 'max', 'add', 'subtract', 'reverse-subtract', 'add'], COMPARES = ['always', 'greater-equal', 'less-equal', 'never']
let pipeCount = 0
// Index of the pipeline for a draw in the workers' tables. 0: nothing to draw, or it failed
const pipeline = (s, t, m, mat, type) => {
	const {ds} = t, dep = !!ds?.dep && (m&1792) != 0, sten = !!ds?.sten && (m&240) != 0
	const front = s._front
	const key = mat + ',' + (m&-2048|m&15|(dep ? m&1792 : 0)) + (dep||sten ? 'd' : 'c') + (front ? 'f' : '') + t.sig + '|' + s._formats()
	let p = s._pipes.get(key)
	if(p !== undefined) return p
	p = 0
	try{
		// Targets without a (matching) output are left unchanged
		const targets = t.c.map(({f, k}) => {
			const on = k < s._outs.length && s._outs[k] == f.int && f.g != 8 && !f.dep && !f.sten
			return {
				format: f.g == 8 || f.dep || f.sten ? 'rgba8unorm' : f.n, output: on ? k : -1, writeMask: m&15,
				blend: (m<<1>>12) == 147473 || f.int ? undefined : {
					color: {srcFactor: FACTORS[m>>>11&15]??'one', dstFactor: FACTORS[m>>>18&15]??'one', operation: OPERATIONS[m>>>25&7]},
					alpha: {srcFactor: FACTORS[m>>>15&7], dstFactor: FACTORS[m>>>22&7], operation: OPERATIONS[m>>>28&7]}
				}
			}
		}), any = m&15 && targets.some(t => t.output >= 0)
		if(dep || sten) targets.push({format: ds.n, depthCompare: COMPARES[dep ? m>>>9&3 : 0], depthWriteEnabled: dep && (m&256) != 0})
		if(any || dep || sten){
			const uniforms = {}
			for(const n in s._words) uniforms[n] = {sprite: (mat+s._words[n])*4}
			for(const n in s._uwords) uniforms[n] = {bindings: s._uwords[n]*4}
			const bytes = s._link.compile({shared, perspective: mat == 9 || mat == 12, inputs: s._inputs, uniforms, textures: s._textures(), targets, frontFacing: front ? 'frag' : true})
			const size = s._link.scratchSize
			pipes.push([p = ++pipeCount, bytes, malloc(size*threads), size])
		}
	}catch(e){ console.error('Gamma (WASM): could not compile a pipeline:', e) }
	s._pipes.set(key, p)
	return p
}

// ---- Shared with gamma.js (keep in sync): Drawable classes ----
class Drw2D extends t2D{
	set shader(sh){ this._sh=typeof sh=='function'&&sh.three===false?sh:$.Shader.DEFAULT; if(lastd == this) lastd = null }
	get shader(){ return this._sh }
	get geometry(){ return this._shp }
	set geometry(a){ this._shp = a||geo2; if(lastd == this) lastd = null }
	constructor(t,m=324306959,sp=geo2,s=$.Shader.DEFAULT,a=1,b=0,c=0,d=1,e=0,f=0){ super(a,b,c,d,e,f); this.t = t; this._mask = m; this._shp = sp; this._sh = s }
	getTransform(){ return new t2D(this.a,this.b,this.c,this.d,this.e,this.f) }
	sub(){ return new Drw2D(this.t,this._mask,this._shp,this._sh,this.a,this.b,this.c,this.d,this.e,this.f) }
	subPersp(zsc=1){ return new Drw2t3D(this.t,this._mask,this._shp,this._sh,this.a,this.b,0,this.c,this.d,0,this.e,this.f,zsc) }
	sub3d(){ return new Drw3t2D(this.t,this._mask,$.Geometry3D.CUBE,$.Shader.COLOR_3D_XZ,this.a,this.b,this.c,this.d,0,0,this.e,this.f) }
	sub3dPersp(z0=0,zsc=1){ return new Drw3D(this.t,this._mask,$.Geometry3D.CUBE,$.Shader.COLOR_3D_XZ,this.a,this.b,0,this.c,this.d,0,this.e*zsc,this.f*zsc,zsc,this.e*z0,this.f*z0,z0) }
	resetTo(m){ this.a=m.a;this.b=m.b;this.c=m.c;this.d=m.d;this.e=m.e;this.f=m.f;this._mask=m._mask;this._sh=m._sh;this._shp=m._shp; if(lastd == this) lastd = null }
	reset(a=1,b=0,c=0,d=1,e=0,f=0){ if(typeof a=='object')({a,b,c,d,e,f}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this._mask=324306959;this._sh=$.Shader.DEFAULT;this._shp=geo2; if(lastd == this) lastd = null }
	pixelRatio(){ return sqrt(abs(this.a*this.d-this.b*this.c)*this.t.W*this.t.H) }
	draw(...values){
		const i = this._sh(6,values)
		arr[i  ] = this.e; arr[i+1] = this.a; arr[i+2] = this.c
		arr[i+3] = this.f; arr[i+4] = this.b; arr[i+5] = this.d
	}
	drawRect(x=0, y=0, w=1, h=1, ...values){
		const i = this._sh(6,values)
		arr[i  ] = this.e+x*this.a+y*this.c; arr[i+1] = this.a*w; arr[i+2] = this.c*h
		arr[i+3] = this.f+x*this.b+y*this.d; arr[i+4] = this.b*w; arr[i+5] = this.d*h
	}
	drawMat(a=1, b=0, c=0, d=1, e=0, f=0, ...values){
		const i = this._sh(6,values)
		const ta=this.a,tb=this.b,tc=this.c,td=this.d,te=this.e,tf=this.f
		arr[i  ] = ta*e+tc*f+te; arr[i+1] = ta*a+tc*b; arr[i+2] = ta*c+tc*d
		arr[i+3] = tb*e+td*f+tf; arr[i+4] = tb*a+td*b; arr[i+5] = tb*c+td*d
	}
	drawv(values){
		const i = this._sh(6,values)
		arr[i  ] = this.e; arr[i+1] = this.a; arr[i+2] = this.c
		arr[i+3] = this.f; arr[i+4] = this.b; arr[i+5] = this.d
	}
	drawRectv(x=0, y=0, w=1, h=1, values){
		const i = this._sh(6,values)
		arr[i  ] = this.e+x*this.a+y*this.c; arr[i+1] = this.a*w; arr[i+2] = this.c*h
		arr[i+3] = this.f+x*this.b+y*this.d; arr[i+4] = this.b*w; arr[i+5] = this.d*h
	}
	drawMatv(a=1, b=0, c=0, d=1, e=0, f=0, values){
		const i = this._sh(6,values)
		const ta=this.a,tb=this.b,tc=this.c,td=this.d,te=this.e,tf=this.f
		arr[i  ] = ta*e+tc*f+te; arr[i+1] = ta*a+tc*b; arr[i+2] = ta*c+tc*d
		arr[i+3] = tb*e+td*f+tf; arr[i+4] = tb*a+td*b; arr[i+5] = tb*c+td*d
	}
}
class Drw2t3D extends t2t3D{
	set shader(sh){ this._sh=typeof sh=='function'&&sh.three===false?sh:$.Shader.DEFAULT; if(lastd == this) lastd = null }
	get shader(){ return this._sh }
	get geometry(){ return this._shp }
	set geometry(a){ this._shp = a||geo2; if(lastd == this) lastd = null }
	constructor(t,m=324306959,sp=geo2,s=$.Shader.DEFAULT,a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=0){ super(a,b,c,d,e,f,g,h,i); this.t = t; this._mask = m; this._shp = sp; this._sh = s }
	getTransform(){ return new t2t3D(this.a,this.b,this.c,this.d,this.e,this.f,this.g,this.h,this.i) }
	sub(){ return new Drw2t3D(this.t,this._mask,this._shp,this._sh,this.a,this.b,this.c,this.d,this.e,this.f,this.g,this.h,this.i) }
	subPersp(){ return this.sub() }
	sub3d(){ return new Drw3D(this.t,this._mask,$.Geometry3D.CUBE,$.Shader.COLOR_3D_XZ,this.a,this.b,this.c,this.d,this.e,this.f,0,0,0,this.g,this.h,this.i) }
	sub3dPersp(z0=0,zsc=1){ return new Drw3D(this.t,this._mask,$.Geometry3D.CUBE,$.Shader.COLOR_3D_XZ,this.a,this.b,this.c,this.d,this.e,this.f,this.g*zsc,this.h*zsc,this.i*zsc,this.g*z0,this.h*z0,this.i*z0) }
	resetTo(m){ this.a=m.a;this.b=m.b;this.c=m.c;this.d=m.d;this.e=m.e;this.f=m.f;this.g=m.g;this.h=m.h;this.i=m.i;this._mask=m._mask;this._sh=m._sh;this._shp=m._shp; if(lastd == this) lastd = null }
	reset(a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=1){ if(typeof a=='object')({a,b,c,d,e,f,g,h,i}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h;this.i=i;this._mask=324306959;this._sh=$.Shader.DEFAULT;this._shp=geo2; if(lastd == this) lastd = null }
	pixelRatio(){
		const {i} = this
		const v = (this.a*i-this.g*this.c) * (this.e*i-this.h*this.f)
		- (this.d*i-this.g*this.f) * (this.b*i-this.h*this.c)
		return sqrt(abs(v)*this.t.W*this.t.H)/(i*i)
	}
	draw(...values){
		const i = this._sh(9,values)
		arr[i  ] = this.g; arr[i+1] = this.a; arr[i+2] = this.d
		arr[i+3] = this.h; arr[i+4] = this.b; arr[i+5] = this.e
		arr[i+6] = this.i; arr[i+7] = this.c; arr[i+8] = this.f
	}
	drawRect(x=0, y=0, w=1, h=1, ...values){
		const i = this._sh(9,values)
		arr[i  ] = this.g+x*this.a+y*this.d; arr[i+1] = this.a*w; arr[i+2] = this.d*h
		arr[i+3] = this.h+x*this.b+y*this.e; arr[i+4] = this.b*w; arr[i+5] = this.e*h
		arr[i+6] = this.i+x*this.c+y*this.f; arr[i+7] = this.c*w; arr[i+8] = this.f*h
	}
	drawMat(a=1, b=0, c=0, d=1, e=0, f=0, ...values){
		const i = this._sh(9,values)
		const ta=this.a,tb=this.b,tc=this.c,td=this.d,te=this.e,tf=this.f,tg=this.g,th=this.h,ti=this.i
		arr[i  ] = ta*e+td*f+tg; arr[i+1] = ta*a+td*b; arr[i+2] = ta*c+td*d
		arr[i+3] = tb*e+te*f+th; arr[i+4] = tb*a+te*b; arr[i+5] = tb*c+te*d
		arr[i+6] = tc*e+tf*f+ti; arr[i+7] = tc*a+tf*b; arr[i+8] = tc*c+tf*d
	}
	drawv(values){
		const i = this._sh(9,values)
		arr[i  ] = this.g; arr[i+1] = this.a; arr[i+2] = this.d
		arr[i+3] = this.h; arr[i+4] = this.b; arr[i+5] = this.e
		arr[i+6] = this.i; arr[i+7] = this.c; arr[i+8] = this.f
	}
	drawRectv(x=0, y=0, w=1, h=1, values){
		const i = this._sh(9,values)
		arr[i  ] = this.g+x*this.a+y*this.d; arr[i+1] = this.a*w; arr[i+2] = this.d*h
		arr[i+3] = this.h+x*this.b+y*this.e; arr[i+4] = this.b*w; arr[i+5] = this.e*h
		arr[i+6] = this.i+x*this.c+y*this.f; arr[i+7] = this.c*w; arr[i+8] = this.f*h
	}
	drawMatv(a=1, b=0, c=0, d=1, e=0, f=0, values){
		const i = this._sh(9,values)
		const ta=this.a,tb=this.b,tc=this.c,td=this.d,te=this.e,tf=this.f,tg=this.g,th=this.h,ti=this.i
		arr[i  ] = ta*e+td*f+tg; arr[i+1] = ta*a+td*b; arr[i+2] = ta*c+td*d
		arr[i+3] = tb*e+te*f+th; arr[i+4] = tb*a+te*b; arr[i+5] = tb*c+te*d
		arr[i+6] = tc*e+tf*f+ti; arr[i+7] = tc*a+tf*b; arr[i+8] = tc*c+tf*d
	}
}
class Drw3t2D extends t3t2D{
	set shader(sh){ this._sh=typeof sh=='function'&&sh.three===true?sh:$.Shader.COLOR_3D_XZ; if(lastd == this) lastd = null }
	get shader(){ return this._sh }
	get geometry(){ return this._shp }
	set geometry(a){ this._shp = a||geo3; if(lastd == this) lastd = null }
	constructor(t,m=324306959,sp=geo3,s=$.Shader.COLOR_3D_XZ,a=1,b=0,c=0,d=1,e=0,f=0,g=0,h=0){ super(a,b,c,d,e,f,g,h); this.t = t; this._mask = m; this._shp = sp; this._sh = s }
	getTransform(){ return new t3t2D(this.a,this.b,this.c,this.d,this.e,this.f,this.g,this.h) }
	sub(){ return new Drw3t2D(this.t,this._mask,this._shp,this._sh,this.a,this.b,this.c,this.d,this.e,this.f,this.g,this.h) }
	subPersp(z0=0,zsc=1){ return new Drw3D(this.t,this._mask,$.Geometry3D.CUBE,$.Shader.COLOR_3D_XZ,this.a,this.b,0,this.c,this.d,0,this.g*zsc+this.e,this.h*zsc+this.f,zsc,this.g*z0,this.h*z0,z0) }
	sub2dXY(){ return new Drw2D(this.t,this._mask,geo2,$.Shader.DEFAULT,this.a,this.b,this.c,this.d,this.g,this.h) }
	sub2dZY(){ return new Drw2D(this.t,this._mask,geo2,$.Shader.DEFAULT,this.e,this.f,this.c,this.d,this.g,this.h) }
	sub2dXZ(){ return new Drw2D(this.t,this._mask,geo2,$.Shader.DEFAULT,this.a,this.b,this.e,this.f,this.g,this.h) }
	resetTo(m){ this.a=m.a;this.b=m.b;this.c=m.c;this.d=m.d;this.e=m.e;this.f=m.f;this.g=m.g;this.h=m.h;this._mask=m._mask;this._sh=m._sh;this._shp=m._shp; if(lastd == this) lastd = null }
	reset(a=1,b=0,c=0,d=1,e=0,f=0,g=0,h=0){ if(typeof a=='object')({a,b,c,d,e,f,g,h}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h;this._mask=324306959;this._sh=$.Shader.COLOR_3D_XZ;this._shp=geo3; if(lastd == this) lastd = null }
	draw(...values){
		const v = this._sh(8,values)
		arr[v  ] = this.g; arr[v+1] = this.a; arr[v+2] = this.c; arr[v+3] = this.e
		arr[v+4] = this.h; arr[v+5] = this.b; arr[v+6] = this.d; arr[v+7] = this.f
	}
	drawCube(x=0, y=0, z=0, xs=1, ys=1, zs=1, ...values){
		const v = this._sh(8,values)
		const {a,b,c,d,e,f} = this
		arr[v  ] = this.g+x*a+y*c+z*e; arr[v+1] = a*xs; arr[v+2] = c*ys; arr[v+3] = e*zs
		arr[v+4] = this.h+x*b+y*d+z*f; arr[v+5] = b*xs; arr[v+6] = d*ys; arr[v+7] = f*zs
	}
	drawMat(a=1, b=0, c=0, d=0, e=1, f=0, g=0, h=0, i=1, j=0, k=0, l=0, ...values){
		const v = this._sh(8,values)
		const A=this.a,B=this.b,C=this.c,D=this.d,E=this.e,F=this.f
		arr[v  ] = this.g+A*j+C*k+E*l; arr[v+1] = A*a+C*b+E*c; arr[v+2] = A*d+C*e+E*f; arr[v+3] = A*g+C*h+E*i
		arr[v+4] = this.h+B*j+D*k+F*l; arr[v+5] = B*a+D*b+F*c; arr[v+6] = B*d+D*e+F*f; arr[v+7] = B*g+D*h+F*i
	}
	drawv(values){
		const v = this._sh(8,values)
		arr[v  ] = this.g; arr[v+1] = this.a; arr[v+2] = this.c; arr[v+3] = this.e
		arr[v+4] = this.h; arr[v+5] = this.b; arr[v+6] = this.d; arr[v+7] = this.f
	}
	drawCubev(x=0, y=0, z=0, xs=1, ys=1, zs=1, values){
		const v = this._sh(8,values)
		const {a,b,c,d,e,f} = this
		arr[v  ] = this.g+x*a+y*c+z*e; arr[v+1] = a*xs; arr[v+2] = c*ys; arr[v+3] = e*zs
		arr[v+4] = this.h+x*b+y*d+z*f; arr[v+5] = b*xs; arr[v+6] = d*ys; arr[v+7] = f*zs
	}
	drawMatv(a=1, b=0, c=0, d=0, e=1, f=0, g=0, h=0, i=1, j=0, k=0, l=0, values){
		const v = this._sh(8,values)
		const A=this.a,B=this.b,C=this.c,D=this.d,E=this.e,F=this.f
		arr[v  ] = this.g+A*j+C*k+E*l; arr[v+1] = A*a+C*b+E*c; arr[v+2] = A*d+C*e+E*f; arr[v+3] = A*g+C*h+E*i
		arr[v+4] = this.h+B*j+D*k+F*l; arr[v+5] = B*a+D*b+F*c; arr[v+6] = B*d+D*e+F*f; arr[v+7] = B*g+D*h+F*i
	}
}
class Drw3D extends t3D{
	set shader(sh){ this._sh=typeof sh=='function'&&sh.three===true?sh:$.Shader.COLOR_3D_XZ; if(lastd == this) lastd = null }
	get shader(){ return this._sh }
	get geometry(){ return this._shp }
	set geometry(a){ this._shp = a||geo3; if(lastd == this) lastd = null }
	constructor(t,m=324306959,sp=geo3,s=$.Shader.COLOR_3D_XZ,a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=1,j=0,k=0,l=0){ super(a,b,c,d,e,f,g,h,i,j,k,l); this.t = t; this._mask = m; this._shp = sp; this._sh = s }
	getTransform(){ return new t3D(this.a,this.b,this.c,this.d,this.e,this.f,this.g,this.h,this.i,this.j,this.k,this.l) }
	sub(){ return new Drw3D(this.t,this._mask,this._shp,this._sh,this.a,this.b,this.c,this.d,this.e,this.f,this.g,this.h,this.i,this.j,this.k,this.l) }
	subPersp(z0=0,zsc=1){ return new Drw3D(this.t,this._mask,$.Geometry3D.CUBE,$.Shader.COLOR_3D_XZ,this.a,this.b,this.c,this.d,this.e,this.f,this.j*zsc+this.g,this.k*zsc+this.h,this.l*zsc+this.i,this.j*z0,this.k*z0,this.l*z0) }
	sub2dXY(){ return new Drw2t3D(this.t,this._mask,geo2,$.Shader.DEFAULT,this.a,this.b,this.c,this.d,this.e,this.f,this.j,this.k,this.l) }
	sub2dZY(){ return new Drw2t3D(this.t,this._mask,geo2,$.Shader.DEFAULT,this.g,this.h,this.i,this.d,this.e,this.f,this.j,this.k,this.l) }
	sub2dXZ(){ return new Drw2t3D(this.t,this._mask,geo2,$.Shader.DEFAULT,this.a,this.b,this.c,this.g,this.h,this.i,this.j,this.k,this.l) }
	resetTo(m){ this.a=m.a;this.b=m.b;this.c=m.c;this.d=m.d;this.e=m.e;this.f=m.f;this.g=m.g;this.h=m.h;this.i=m.i;this.j=m.j;this.k=m.k;this.l=m.l;this._mask=m._mask;this._sh=m._sh;this._shp=m._shp; if(lastd == this) lastd = null }
	reset(a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=1,j=0,k=0,l=0){ if(typeof a=='object')({a,b,c,d,e,f,g,h,i,j,k,l}=a);this.a=a;this.b=b;this.c=c;this.d=d;this.e=e;this.f=f;this.g=g;this.h=h;this.i=i;this.j=j;this.k=k;this.l=l;this._mask=324306959;this._sh=$.Shader.COLOR_3D_XZ;this._shp=geo3; if(lastd == this) lastd = null }
	draw(...values){
		const v = this._sh(12,values)
		arr[v  ] = this.j; arr[v+1] = this.a; arr[v+2] = this.d; arr[v+3] = this.g
		arr[v+4] = this.k; arr[v+5] = this.b; arr[v+6] = this.e; arr[v+7] = this.h
		arr[v+8] = this.l; arr[v+9] = this.c; arr[v+10] = this.f; arr[v+11] = this.i
	}
	drawCube(x=0, y=0, z=0, xs=1, ys=1, zs=1, ...values){
		const v = this._sh(12,values)
		const {a,b,c,d,e,f,g,h,i} = this
		arr[v  ] = this.j+x*a+y*d+z*g; arr[v+1] = a*xs; arr[v+2] = d*ys; arr[v+3] = g*zs
		arr[v+4] = this.k+x*b+y*e+z*h; arr[v+5] = b*xs; arr[v+6] = e*ys; arr[v+7] = h*zs
		arr[v+8] = this.l+x*c+y*f+z*i; arr[v+9] = c*xs; arr[v+10] = f*ys; arr[v+11] = i*zs
	}
	drawMat(a=1, b=0, c=0, d=0, e=1, f=0, g=0, h=0, i=1, j=0, k=0, l=0, ...values){
		const v = this._sh(12,values)
		const A=this.a,B=this.b,C=this.c,D=this.d,E=this.e,F=this.f,G=this.g,H=this.h,I=this.i
		arr[v  ] = this.j+A*j+D*k+G*l; arr[v+1] = A*a+D*b+G*c; arr[v+2] = A*d+D*e+G*f; arr[v+3] = A*g+D*h+G*i
		arr[v+4] = this.k+B*j+E*k+H*l; arr[v+5] = B*a+E*b+H*c; arr[v+6] = B*d+E*e+H*f; arr[v+7] = B*g+E*h+H*i
		arr[v+8] = this.l+C*j+F*k+I*l; arr[v+9] = C*a+F*b+I*c; arr[v+10] = C*d+F*e+I*f; arr[v+11] = C*g+F*h+I*i
	}
	drawv(values){
		const v = this._sh(12,values)
		arr[v  ] = this.j; arr[v+1] = this.a; arr[v+2] = this.d; arr[v+3] = this.g
		arr[v+4] = this.k; arr[v+5] = this.b; arr[v+6] = this.e; arr[v+7] = this.h
		arr[v+8] = this.l; arr[v+9] = this.c; arr[v+10] = this.f; arr[v+11] = this.i
	}
	drawCubev(x=0, y=0, z=0, xs=1, ys=1, zs=1, values){
		const v = this._sh(12,values)
		const {a,b,c,d,e,f,g,h,i} = this
		arr[v  ] = this.j+x*a+y*d+z*g; arr[v+1] = a*xs; arr[v+2] = d*ys; arr[v+3] = g*zs
		arr[v+4] = this.k+x*b+y*e+z*h; arr[v+5] = b*xs; arr[v+6] = e*ys; arr[v+7] = h*zs
		arr[v+8] = this.l+x*c+y*f+z*i; arr[v+9] = c*xs; arr[v+10] = f*ys; arr[v+11] = i*zs
	}
	drawMatv(a=1, b=0, c=0, d=0, e=1, f=0, g=0, h=0, i=1, j=0, k=0, l=0, values){
		const v = this._sh(12,values)
		const A=this.a,B=this.b,C=this.c,D=this.d,E=this.e,F=this.f,G=this.g,H=this.h,I=this.i
		arr[v  ] = this.j+A*j+D*k+G*l; arr[v+1] = A*a+D*b+G*c; arr[v+2] = A*d+D*e+G*f; arr[v+3] = A*g+D*h+G*i
		arr[v+4] = this.k+B*j+E*k+H*l; arr[v+5] = B*a+E*b+H*c; arr[v+6] = B*d+E*e+H*f; arr[v+7] = B*g+E*h+H*i
		arr[v+8] = this.l+C*j+F*k+I*l; arr[v+9] = C*a+F*b+I*c; arr[v+10] = C*d+F*e+I*f; arr[v+11] = C*g+F*h+I*i
	}
}
// ---- End of shared code ----
const x = Object.getOwnPropertyDescriptors({
	get width(){ return this.t.w },
	get height(){ return this.t.h },
	get identity(){ return this.t },
	set mask(m){ this._mask=this._mask&-2048|m&2047; if(lastd == this) lastd = null },
	get mask(){ return this._mask&2047 },
	set blend(b){ this._mask=this._mask&2047|(b||158353)<<11; if(lastd == this) lastd = null },
	get blend(){ return this._mask>>11 },
	_setv(){
		const {t, _mask: m} = this
		if(curt != t || pmask != m) draw(), curt = t, pmask = m
		lastd = this
	},
	setTarget(id=0, tex=null, l=0, mip=0){
		const {t} = this
		if(t.main) return
		draw()
		id = id+1>>>0
		t.g = 0
		if(!tex){
			if(!t.w || !t.t[id]) return
			t.t[id] = null
			if(!id) t.s = null
			while(t.t.length && !t.t[t.t.length-1]) t.t.pop()
			t.a.length = t.t.length
			if(!t.t.length) t.w = t.h = t.x = t.y = t.W = t.H = t.m = 0
			return
		}
		if(id > MAX_TARGETS) throw `Invalid target slot (Drawable.MAX_TARGETS == ${MAX_TARGETS})`
		const src = tex
		if(!tex._msaa) tex = tex.t
		while(t.t.length < id) t.t.push(null), t.a.push(null)
		t.t[id] = tex; t.a[id] = {l, mip}
		if(!id) t.s = tex
		// The first target decides the size
		for(let i = id; i--; ) if(t.t[i]) return
		if(src._msaa) t.x = t.y = 0, t.w = t.W = src.width, t.h = t.H = src.height, t.m = src._msaa
		else{
			const {x, y, w, h} = src, tw = t.w = max(1, tex.w>>mip), th = t.h = max(1, tex.h>>mip)
			t.m = 0
			t.W = round((x+w)*tw) - (t.x = round(x*tw))
			t.H = round((y+h)*th) - (t.y = round(y*th))
		}
	},
	setViewport(x=0, y=0, w=this.t.w, h=this.t.h){
		const {t} = this
		if(curt == t) draw()
		t.x = x; t.y = y
		t.W = w; t.H = h
		t.g = 0
	},
	auto(w, h, msaa=0, ...f){
		const t = this.t, ret = []
		msaa = min(msaa, 1)
		for(let i = 1; i < f.length; i++) ret.push(null)
		ret[-1] = null
		const make = f => f ? msaa > 0 ? $.Texture.Surface(w, h, msaa, f) : $.Texture(w, h, 1, 0, f, 99) : null
		if(w==t.w&&h==t.h&&msaa==t.m){
			const n = t.t.length
			for(let i = max(n, f.length); i--; ){
				const tx = t.t[i]
				if(i < f.length && tx && tx.f == f[i]) ret[i-1] = tx._msaa ? tx : new Tex(tx)
				else{
					if(tx) tx._msaa ? tx.delete() : destroy(tx)
					const n = i < f.length ? make(f[i]) : null
					if(tx || n) this.setTarget(i-1, n)
					if(i < f.length) ret[i-1] = n
				}
			}
			// Deleting the last target resets the size
			if(!t.w) for(let i = 0; i < f.length; i++) if(ret[i-1]) this.setTarget(i-1, ret[i-1])
		}else{
			for(const tx of t.t) if(tx) tx._msaa ? tx.delete() : destroy(tx)
			this.clearTargets()
			let i = -1
			for(const f1 of f) this.setTarget(i, ret[i++] = make(f1))
		}
		return ret
	},
	clearTargets(){
		const {t} = this
		if(t.main || !t.t.length) return
		draw()
		t.w = t.h = t.x = t.y = t.W = t.H = t.m = 0
		t.s = null
		t.t.length = t.a.length = t.g = 0
	},
	clear(r, g, b, a, d = Infinity, sten = true){
		if(typeof r=='object') d=g??Infinity,sten=b??true, a=r.w??0,b=r.z??0,g=r.y,r=r.x
		else r ??= 0, g ??= r, b ??= r, a ??= r
		draw()
		const {t} = this, m = this._mask
		// The stencil is cleared by moving on to the next bit, and for real once all 8 were used
		const s = sten ? t.s : null, q = s ? s.s = (s.s|0)+1&7 : 1
		clearTarget(t, m&271|(q ? 0 : 512), r, g, b, a, 1e-19/d)
	},
	clearStencil(){
		draw()
		const {t} = this, {s} = t, q = s ? s.s = (s.s|0)+1&7 : 1
		if(!q) clearTarget(t, 512, 0, 0, 0, 0, 0)
	},
	delete(){
		draw()
		const {t} = this
		if(t.main) return
		t.t = []; t.a = []; t.g = t.W = t.H = 0; t.s = null
	},
	perspective: false
})
const clearTarget = (t, m, r, g, b, a, d) => {
	if(!m || !target(t)) return
	const p = talloc(92), j = p>>>2
	iarr.fill(0, j, j+23)
	iarr[j] = t.g
	// The canvas stays opaque if it has no alpha channel
	iarr[j+1] = t.main && !(flags&2) ? m&~8 : m
	arr[j+2] = r; arr[j+3] = g; arr[j+4] = b; arr[j+5] = a; arr[j+6] = d
	let k = j+7
	for(const {f} of t.c) if(!f.int) iarr[k] = f.g, iarr[k+1] = f.b, k += 2; else k += 2
	if(t.ds) iarr[k] = t.ds.g, iarr[k+1] = t.ds.b
	cmd(CMD_CLEAR, p)
	if(t.main) touch()
	fdc++
}
Object.defineProperties(Drw2D.prototype, x)
Object.defineProperties(Drw3D.prototype, x)
Object.defineProperties(Drw2t3D.prototype, x)
Object.defineProperties(Drw3t2D.prototype, x)
Drw2D.prototype.setTransform = t2D.prototype.reset
Drw3D.prototype.setTransform = t3D.prototype.reset
Drw2t3D.prototype.setTransform = t2t3D.prototype.reset
Drw3t2D.prototype.setTransform = t3t2D.prototype.reset
Drw3D.prototype.perspective = Drw2t3D.prototype.perspective = true

Object.assign($.Blend = (src = 17, combine = 9, dst = 0, a2c = false) => src|dst<<7|combine<<14|a2c<<20, {
	REPLACE: 147473,
	DEFAULT: 158353,
	ADD: 149633,
	MULTIPLY: 151808,
	MULTIPLY_MIX: 158440,
	SUBTRACT: 739457,
	REVERSE_SUBTRACT: 886913,
	MIN: 297105, MAX: 444561,
	BEHIND: 149751,
	INVERT: 154105
})

// ---- Geometry ----
const names = ['float','vec2','vec3','vec4','int','ivec2','ivec3','ivec4','uint','uvec2','uvec3','uvec4']
const typeName = t => names[t&3|(t>>4&3)<<2]
const vfgen = (three, vparams, _defaults = []) => {
	vparams = typeof vparams=='number' ? [vparams] : vparams || []
	let id = 0, _vcount = 2+three
	const vFnParams = [], vFnBody = [''], _attrs = [], _flat = [0, 0]
	for(const t of vparams){
		if((t&15)>=12) throw 'Vertex parameter cannot be a texture'
		const sz = (t&3)+1, at = _vcount-2-three
		_defaults[id] ??= sz==1?0:sz==2?v2z:sz==3?v3z:v4z
		vFnParams.push(`${id}:a${id}=_defaults[${id}]`)
		const A = (t&63)>13?'iarr[i+':'arr[i+'
		if(sz==1) vFnBody.push(A+_vcount+']=a'+id)
		else for(let j=0;j<sz;j++) vFnBody.push(A+(_vcount+j)+']=a'+id+'.'+'xyzw'[j])
		if(t>15) for(let j=at;j<at+sz;j++) _flat[j>>5] |= 1<<j
		_attrs.push({type: typeName(t), flat: t>15, at: _vcount})
		_vcount += sz
		id++
	}
	if(_vcount-2-three > 64) throw 'Too many vertex parameters'
	vFnBody[0] = `let{i,arr,iarr}=this;if((this.i=i+${_vcount})>arr.length){const oa=iarr;iarr=this.iarr=new Int32Array(i+${_vcount}<<1);iarr.set(oa,0);arr=this.arr=new Float32Array(iarr.buffer)}`
	vFnBody.push('return i')
	const _pack = eval(`(function({${vFnParams}}){${vFnBody.join(';')}})`)
	return {three, _pack, _vcount, _attrs, _flat}
}
class Geo2D extends t2D{
	constructor(t,s=0,L=0,tp=5,a=1,b=0,c=0,d=1,e=0,f=0){ super(a,b,c,d,e,f); this.t = t; this._s = s; this._l = L; this._t = tp }
	sub(start = this.t._size, length = 0, type = this._t){ return new Geo2D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.d, this.e, this.f) }
	sub3d(start = this.t._size, length = 0, type = this._t){ return new Geo3t2D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.d, 0, 0, this.e, this.f) }
	addPoint(x, y, ...v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = x*this.a+y*this.c+this.e; arr[i+1] = x*this.b+y*this.d+this.f
		return t._size++
	}
	add(...v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = this.e; arr[i+1] = this.f
		return t._size++
	}
	addPointv(x, y, v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = x*this.a+y*this.c+this.e; arr[i+1] = x*this.b+y*this.d+this.f
		return t._size++
	}
	addv(v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = this.e; arr[i+1] = this.f
		return t._size++
	}
}
class Geo2t3D extends t2t3D{
	constructor(t,s=0,L=0,tp=5,a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=1){ super(a,b,c,d,e,f,g,h,i); this.t = t; this._s = s; this._l = L; this._t = tp }
	sub(start = this.t._size, length = 0, type = this._t){ return new Geo2t3D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.d, this.e, this.f, this.g, this.h, this.i) }
	sub3d(start = this.t._size, length = 0, type = this._t){ return new Geo3D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.d, this.e, this.f, 0, 0, 0, this.g, this.h, this.i) }
	addPoint(x, y, ...v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = x*this.a+y*this.d+this.g; arr[i+1] = x*this.b+y*this.e+this.h; arr[i+2] = x*this.c+y*this.f+this.i
		return t._size++
	}
	add(...v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = this.g; arr[i+1] = this.h; arr[i+2] = this.i
		return t._size++
	}
	addPointv(x, y, v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = x*this.a+y*this.d+this.g; arr[i+1] = x*this.b+y*this.e+this.h; arr[i+2] = x*this.c+y*this.f+this.i
		return t._size++
	}
	addv(v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = this.g; arr[i+1] = this.h; arr[i+2] = this.i
		return t._size++
	}
}
class Geo3t2D extends t3t2D{
	constructor(t,s=0,L=0,tp=5,a=1,b=0,c=0,d=1,e=0,f=0,g=0,h=0){ super(a,b,c,d,e,f,g,h); this.t = t; this._s = s; this._l = L; this._t = tp }
	sub(start = this.t._size, length = 0, type = this._t){ return new Geo3t2D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.d, this.e, this.f, this.g, this.h) }
	sub2dXY(start = this.t._size, length = 0, type = this._t){ return new Geo2D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.d, this.g, this.h) }
	sub2dXZ(start = this.t._size, length = 0, type = this._t){ return new Geo2D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.e, this.f, this.g, this.h) }
	sub2dZY(start = this.t._size, length = 0, type = this._t){ return new Geo2D(this.t, start>>>0, length>>>0, type&63, this.e, this.f, this.c, this.d, this.g, this.h) }
	addPoint(x, y, z, ...v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = x*this.a+y*this.c+z*this.e+this.g
		arr[i+1] = x*this.b+y*this.d+z*this.f+this.h
		return t._size++
	}
	add(...v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = this.g; arr[i+1] = this.h
		return t._size++
	}
	addPointv(x, y, z, v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = x*this.a+y*this.c+z*this.e+this.g
		arr[i+1] = x*this.b+y*this.d+z*this.f+this.h
		return t._size++
	}
	addv(v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = this.g; arr[i+1] = this.h
		return t._size++
	}
}
class Geo3D extends t3D{
	constructor(t,s=0,L=0,tp=5,a=1,b=0,c=0,d=0,e=1,f=0,g=0,h=0,i=1,j=0,k=0,l=0){ super(a,b,c,d,e,f,g,h,i,j,k,l); this.t = t; this._s = s; this._l = L; this._t = tp }
	sub(start = this.t._size, length = 0, type = this._t){ return new Geo3D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.d, this.e, this.f, this.g, this.h, this.i, this.j, this.k, this.l) }
	sub2dXY(start = this.t._size, length = 0, type = this._t){ return new Geo2t3D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.d, this.e, this.f, this.j, this.k, this.l) }
	sub2dXZ(start = this.t._size, length = 0, type = this._t){ return new Geo2t3D(this.t, start>>>0, length>>>0, type&63, this.a, this.b, this.c, this.g, this.h, this.i, this.j, this.k, this.l) }
	sub2dZY(start = this.t._size, length = 0, type = this._t){ return new Geo2t3D(this.t, start>>>0, length>>>0, type&63, this.g, this.h, this.i, this.d, this.e, this.f, this.j, this.k, this.l) }
	addPoint(x, y, z, ...v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = x*this.a+y*this.d+z*this.g+this.j
		arr[i+1] = x*this.b+y*this.e+z*this.h+this.k
		arr[i+2] = x*this.c+y*this.f+z*this.i+this.l
		return t._size++
	}
	add(...v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = this.j; arr[i+1] = this.k; arr[i+2] = this.l
		return t._size++
	}
	addPointv(x, y, z, v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = x*this.a+y*this.d+z*this.g+this.j
		arr[i+1] = x*this.b+y*this.e+z*this.h+this.k
		arr[i+2] = x*this.c+y*this.f+z*this.i+this.l
		return t._size++
	}
	addv(v){
		const {t} = this, i = t._pack(v), {arr} = t
		arr[i] = this.j; arr[i+1] = this.k; arr[i+2] = this.l
		return t._size++
	}
}
// The gm_geometry of a geometry for the current list. 0 if it can't be drawn (with the current shader)
const geometry = s => {
	const {t} = s, v = sh.vertex, len = s._l
	if(!t.mem || !len || s._s+len > t._usize || !t.ok || v.three != t.three || v._vcount > t._vcount) return 0
	if(s._gl == cur && s._gv == t.mem) return s._g
	const dims = 2+t.three, n = t._vcount-dims, {min: m, max: M} = t
	let disjoint = 0
	if(dims == 2 && !n && len == 4 && (s._t&15) == 5 && !t.idx){
		// Both triangles turn the same way: they don't overlap
		const k = (t.mem>>>2)+s._s*2, x = arr[k+2], y = arr[k+3], dx = arr[k+4]-x, dy = arr[k+5]-y
		disjoint = +(((arr[k]-x)*dy-(arr[k+1]-y)*dx)*((arr[k+6]-x)*dy-(arr[k+7]-y)*dx) < 0)
	}
	const p = talloc(80), j = p>>>2
	iarr.set([t.mem, dims, s._s, len, t._vcount, s._t, n, 0, t.flat[0], t.flat[1], disjoint], j)
	arr.set([m[0], m[1], m[2], M[0], M[1], M[2]], j+11)
	iarr[j+17] = t.idx; iarr[j+18] = t.isz; iarr[j+19] = 0
	s._gl = cur; s._gv = t.mem
	return s._g = p
}
const y = Object.getOwnPropertyDescriptors({
	get size(){ return this.t._size },
	get uploadCount(){ return this.t._usize },
	get vertex(){ return this.t.vtx },
	// Before a change to this (sub)geometry
	_change(){ if(shp == this) draw(); this._gl = null },
	get end(){ return this._s + this._l },
	set end(a){ a >>>= 0; this._change(); if(a >= this._s) this._l = a - this._s; else this._l = this._s - a, this._s = a },
	get start(){ return this._s },
	set start(a){ this._change(); this._s = a>>>0 },
	get length(){ return this._l },
	set length(a){ this._change(); this._l = a>>>0 },
	get type(){ return this._t },
	set type(a){ this._change(); this._t = a&63 },
	get identity(){ return this.t },
	upload(order = null){
		const {t} = this, n = t.i, count = t._size
		if(shp && t == shp.t) draw()
		if(t.mem) free(t.mem)
		if(t.idx) free(t.idx)
		t.mem = n ? malloc(n*4) : 0; t.idx = t.isz = 0; t.ok = true
		const v = t.arr, dims = 2+t.three, m = t.min = [Infinity, Infinity, dims < 3 ? 0 : Infinity], M = t.max = [-Infinity, -Infinity, dims < 3 ? 0 : -Infinity]
		// geometry() reads it again, so no put()
		iarr.set(t.iarr.subarray(0, n), t.mem>>>2); wrote(t.mem, n*4)
		for(let k = 0; k < n; k += t._vcount) for(let d = 0; d < dims; d++){
			const x = v[k+d]
			if(x < m[d]) m[d] = x
			if(x > M[d]) M[d] = x
		}
		if(order){
			if(Array.isArray(order)){
				let max = 0
				for(const n of order) if(n>max) max=n
				order = new (max>254 ? max>65534 ? Uint32Array : Uint16Array : Uint8Array)(order)
			}
			// The largest value restarts the primitive
			const restart = 2**(8*order.BYTES_PER_ELEMENT)-1
			let top = 0
			for(const k of order) if(k > top && k != restart) top = k
			if(top*t._vcount >= n) t.ok = false, console.error('Geometry.upload(): index out of range')
			t.isz = order.BYTES_PER_ELEMENT; t.idx = malloc(order.byteLength)
			put(t.idx, new U8(order.buffer, order.byteOffset, order.byteLength))
		}
		t.arr = new Float32Array(8)
		t.iarr = new Int32Array(t.arr.buffer)
		t.i = 0
		this._gl = null
		t._usize = this._l = order ? order.length : count
		t._size = 0
	},
	export(){
		const {t:{iarr, i: len}} = this, res = new Uint8Array(len*4)
		for(let i = 0; i < len; i++){
			const i2 = i*4, num = iarr[i]
			res[i2] = num>>24; res[i2+1] = num>>16
			res[i2+2] = num>>8; res[i2+3] = num
		}
		return res
	},
	import(f){
		if(f instanceof ArrayBuffer) f = new Uint8Array(f)
		const {t} = this
		let {i, iarr} = t, l = i + (f.length*.25>>>0)
		if(iarr.length < l){
			if(ArrayBuffer.prototype.transfer){
				iarr = t.iarr = new Int32Array(iarr.buffer.transfer(l*4))
			}else{
				const oa = t.iarr
				iarr = t.iarr = new Int32Array(l)
				t.iarr.set(oa, 0)
			}
			t.arr = new Float32Array(t.iarr.buffer)
		}
		let j = 0
		while(i < l)
			iarr[i++] = f[j++]<<24|f[j++]<<16|f[j++]<<8|f[j++]
		t.i = l
	},
	dup(){
		const {t} = this
		if(!t.i) return -1
		let i = t.i, oi = i-t._vcount
		let {iarr} = t, end = t.i = i+t._vcount
		if(iarr.length < end){
			if(ArrayBuffer.prototype.transfer){
				iarr = t.iarr = new Int32Array(iarr.buffer.transfer(end*8))
			}else{
				const oa = t.iarr
				iarr = t.iarr = new Int32Array(end*2)
				t.iarr.set(oa, 0)
			}
			t.arr = new Float32Array(t.iarr.buffer)
		}
		while(i<end) iarr[i++] = iarr[oi++]
		return t._size++
	}
})
Object.defineProperties(Geo2D.prototype, y)
Object.defineProperties(Geo2t3D.prototype, y)
Object.defineProperties(Geo3t2D.prototype, y)
Object.defineProperties(Geo3D.prototype, y)
const newGeo = (vtx, {_pack, _vcount, _flat, three}) => {
	const arr = new Float32Array(16)
	return {arr, iarr: new Int32Array(arr.buffer), i: 0, vtx, three, flat: _flat, _pack, _vcount, _size: 0, _usize: 0, mem: 0, idx: 0, isz: 0, ok: true, min: null, max: null}
}
$.Geometry2D = (v = null, type=5) => {
	if(typeof v == 'number') type = v, v = null
	const f = v ?? $.Geometry2D.Vertex.DEFAULT
	return f.three ? null : new Geo2D(newGeo(v, f),0,0,type)
}
$.Geometry3D = (v = null, type=5) => {
	if(typeof v == 'number') type = v, v = null
	const f = v ?? $.Geometry3D.Vertex.DEFAULT
	return f.three ? new Geo3D(newGeo(v, f),0,0,type) : null
}
$.Geometry2D.Vertex = vfgen.bind(null, false)
$.Geometry3D.Vertex = vfgen.bind(null, true)
const geo2 = $.Geometry2D.SQUARE = $.Geometry2D($.Geometry2D.Vertex.DEFAULT = vfgen(false, []), 5)
const geo3 = $.Geometry3D.CUBE = $.Geometry3D($.Geometry3D.Vertex.DEFAULT = vfgen(true, []), 21)
$.Geometry3D.Vertex.WITH_NORMALS = vfgen(true, [$.VEC3])
for(let i=0;i<4;i++) geo2.addPoint(i&1,i>>1&1), geo3.addPoint(0,i&1,i>>1&1), geo3.addPoint(1,i&1,i>>1&1)
geo2.upload()
geo3.upload(new Uint8Array([4, 6, 0, 2, 3, 6, 7, 4, 5, 0, 1, 3, 5, 7]))
$.Geometry3D.INSIDE_CUBE = geo3.sub(0, 14, 37)
$.Geometry3D.XZ_FACE = geo3.sub(7, 4, 21)

// ---- Shaders ----
const environment = define(`#define color color0
#define getColor fGetColor
#define getPixel fGetPixel
#define getSize textureSize
#define depth (1./gl_FragCoord.w)
#define setDepth(f) (gl_FragDepth=1e-19/(f))
#define face_ccw gl_FrontFacing
`, builtins.es300Fragment)
// What Gamma adds to GLSL, for real samplers. Not in the environment, as that can't be overloaded
const FUNCTIONS = `vec4 fGetColor(sampler2DArray t,vec3 p){return texture(t,p);}\
vec4 fGetPixel(sampler2DArray t,ivec3 p,int l){return texelFetch(t,p,l);}\
float dGetValue(sampler2DArray t,vec3 p){return 1e-19/texture(t,p).x;}\
float dGetPixel(sampler2DArray t,ivec3 p,int l){return 1e-19/texelFetch(t,p,l).x;}\
uvec4 uGetColor(usampler2DArray t,vec3 p){return texture(t,p);}\
uvec4 uGetPixel(usampler2DArray t,ivec3 p,int l){return texelFetch(t,p,l);}\
ivec4 iGetColor(usampler2DArray t,vec3 p){return ivec4(texture(t,p));}\
ivec4 iGetPixel(usampler2DArray t,ivec3 p,int l){return ivec4(texelFetch(t,p,l));}`
// Each sprite is a record: the matrix, then the parameters. A COLOR takes 6 words: layer (-1: plain color), rectangle or color, texture.
// A TEXTURE takes 1: the address of its gm_texture. Uniforms are laid out the same way, in a block that is made for the draws that use it.
// Formats of textures are compiled into pipelines, so a batch ends when the format for a parameter changes
$.Shader = (src, {params, defaults: _defaults, uniforms, uniformDefaults: _uDefaults, outputs=4, vertex = $.Geometry2D.Vertex.DEFAULT}={}) => {
	// {glsl, wgsl}: source for each backend
	if(src && typeof src == 'object'){
		if(typeof src.glsl != 'string') throw 'The WASM backend requires GLSL shader source (Shader({glsl: ...}, ...))'
		src = src.glsl
	}
	params = typeof params=='number' ? [params] : params || []
	uniforms = typeof uniforms=='number' ? [uniforms] : uniforms || []
	_defaults = _defaults !== undefined ? Array.isArray(_defaults) ? [..._defaults] : [_defaults] : []
	_uDefaults = _uDefaults !== undefined ? Array.isArray(_uDefaults) ? [..._uDefaults] : [_uDefaults] : []
	outputs = typeof outputs=='number' ? [outputs] : outputs || []
	if(outputs.length > MAX_TARGETS) throw `Too many shader outputs (Drawable.MAX_TARGETS == ${MAX_TARGETS})`
	const {three} = vertex, _words = {}, _uwords = {}, _inputs = {pos: 0}, own = new Set()
	const head = [`#version 300 es\nprecision highp float;precision highp int;precision highp sampler2DArray;precision highp usampler2DArray;in vec${2+three} pos;`]
	outputs.forEach((o, k) => head.push(`layout(location=${k})out ${o==16||o==32?'u':''}vec4 color${k};`))
	vertex._attrs.forEach(({type, flat, at}, k) => {
		head.push(`${flat?'flat ':''}in ${type} vparam${k};`)
		_inputs['vparam'+k] = {plane: at, flat}
	})
	const uniform = (words, name, type, at) => { own.add(name); words[name] = at; head.push(`uniform ${type} ${name};`) }
	// F: format of each sampler of the parameters in this batch (0: any), UF: of the uniforms
	const F = [], UF = [], Fn = [], UFn = [], slots = [[], []]
	let attrs = 0, id = 0, textures = 0
	const colorFn = (name, t, k, words, at) => {
		const int = t>13
		uniform(words, 'GL_l'+k, 'int', at); uniform(words, 'GL_r'+k, int ? 'uvec4' : 'vec4', at+1); uniform(words, 'GL_t'+k, int ? 'usampler2DArray' : 'sampler2DArray', at+5)
		const signed = t==14&&words==_uwords
		head.push(`${signed?'i':int?'u':''}vec4 ${name}(vec2 uv){if(GL_l${k}<0)return ${signed?`ivec4(GL_r${k})`:'GL_r'+k};return ${signed?'ivec4':''}(texture(GL_t${k},vec3(uv*${int?`uintBitsToFloat(GL_r${k}.zw)+uintBitsToFloat(GL_r${k}.xy)`:`GL_r${k}.zw+GL_r${k}.xy`},GL_l${k})));}`)
	}
	const fnParams = [], check = [], fnBody = []
	for(const t of params){
		const sz = (t&3)+1, color = t>=12&&t<16, tex = t>=28&&t<32, int = t>(color ? 13 : 29), a = 'a'+id, f = F.length
		if(color||tex) textures++
		_defaults[id] ??= sz==1?0:sz==2?v2z:sz==3?v3z:tex?null:v4z
		fnParams.push(`${id}:a${id}=_defaults[${id}]`)
		if(color){
			check.push(`let t${id}=null;if(${a}.t){${a}=colorOf(${a},${int});if((t${id}=${a}.t)&&F[${f}]!==t${id}.f.n){if(F[${f}])draw();F[${f}]=t${id}.f.n}}`)
			const A = int ? 'iarr' : 'arr', c = attrs
			fnBody.push(`if(t${id}){iarr[j+${c}]=${a}.l;arr[j+${c+1}]=${a}.x;arr[j+${c+2}]=${a}.y;arr[j+${c+3}]=${a}.w;arr[j+${c+4}]=${a}.h;iarr[j+${c+5}]=t${id}.p}else{iarr[j+${c}]=-1;${A}[j+${c+1}]=${a}.x;${A}[j+${c+2}]=${a}.y;${A}[j+${c+3}]=${a}.z;${A}[j+${c+4}]=${a}.w;iarr[j+${c+5}]=0}`)
			colorFn('param'+id, t, id, _words, attrs)
			F.push(0); Fn.push('GL_t'+id)
			attrs += 6
		}else if(tex){
			check.push(`const t${id}=texOf(${a},${int});if(F[${f}]!==t${id}.f.n){if(F[${f}])draw();F[${f}]=t${id}.f.n}`)
			fnBody.push(`iarr[j+${attrs}]=t${id}.p`)
			uniform(_words, 'GL_t'+id, int ? 'usampler2DArray' : 'sampler2DArray', attrs)
			// In GLSL it's an int, so that it can be chosen dynamically
			head.push(`\n#define param${id} ${id}\n`)
			slots[+int].push(id)
			F.push(0); Fn.push('GL_t'+id)
			attrs++
		}else{
			uniform(_words, 'param'+id, typeName(t), attrs)
			const A = t>13?'iarr':'arr'
			if(sz==1) fnBody.push(`${A}[j+${attrs}]=${a}`)
			else for(let j=0;j<sz;j++) fnBody.push(`${A}[j+${attrs+j}]=${a}.${'xyzw'[j]}`)
			attrs += sz
		}
		id++
	}
	id = 0
	let un = 0
	const uniFnParams = [], uniFnBody = [], ut = []
	for(const t of uniforms){
		const sz = (t&3)+1, color = t>=12&&t<16, tex = t>=28&&t<32, int = t>(color ? 13 : 29), a = 'a'+id
		if(color||tex) textures++
		_uDefaults[id] ??= sz==1?0:sz==2?v2z:sz==3?v3z:tex?null:v4z
		uniFnParams.push(`${a}=_uDefaults[${id}]`)
		if(color||tex){
			uniFnBody.push(`ut[${ut.length}].a=${color?`${a}.t?${a}.sub():{...${a}}`:a}`)
			ut.push({a: color ? BLACK : null, at: un, color, int})
			if(color) colorFn('uni'+id, t, 'u'+id, _uwords, un), UFn.push('GL_tu'+id), un += 6
			else uniform(_uwords, 'uni'+id, int ? 'usampler2DArray' : 'sampler2DArray', un++), UFn.push('uni'+id)
			UF.push(0)
		}else{
			uniform(_uwords, 'uni'+id, typeName(t), un)
			const A = t>13?'ui':'uf'
			if(sz==1) uniFnBody.push(`${A}[${un}]=${a}`)
			else for(let j=0;j<sz;j++) uniFnBody.push(`${A}[${un+j}]=${a}.${'xyzw'[j]}`)
			un += sz
		}
		id++
	}
	if(attrs > 48) throw 'Too many shader parameters'
	if(textures > 16) throw 'Shaders cannot use more than 16 textures/colors'
	Object.freeze(_defaults)
	Object.freeze(_uDefaults)
	// The functions that take an int, if there are textures to choose from
	const pick = (l, f) => l.map((k, i) => (i < l.length-1 ? `if(u==${k})` : '')+`return ${f('GL_t'+k)};`).join('')
	const [fl, il] = slots
	if(textures) head.push(FUNCTIONS)
	if(fl.length) head.push(`vec4 fGetColor(int u,vec3 p){${pick(fl, t=>`texture(${t},p)`)}}vec4 fGetPixel(int u,ivec3 p,int l){${pick(fl, t=>`texelFetch(${t},p,l)`)}}float dGetValue(int u,vec3 p){return 1e-19/fGetColor(u,p).x;}float dGetPixel(int u,ivec3 p,int l){return 1e-19/fGetPixel(u,p,l).x;}`)
	if(il.length) head.push(`uvec4 uGetColor(int u,vec3 p){${pick(il, t=>`texture(${t},p)`)}}uvec4 uGetPixel(int u,ivec3 p,int l){${pick(il, t=>`texelFetch(${t},p,l)`)}}ivec4 iGetColor(int u,vec3 p){return ivec4(uGetColor(u,p));}ivec4 iGetPixel(int u,ivec3 p,int l){return ivec4(uGetPixel(u,p,l));}`)
	if(fl.length+il.length) head.push(`ivec3 GL_size(int u,int l){${pick([...fl, ...il], t=>`textureSize(${t},l)`)}}ivec3 GL_size(sampler2DArray t,int l){return textureSize(t,l);}ivec3 GL_size(usampler2DArray t,int l){return textureSize(t,l);}\n#define textureSize GL_size\n`)
	head.push('\n')
	const full = head.join('')+src
	let _link
	try{
		const ir = parse(full, environment)
		const g = ir.globals.find(g => g.quals.uniform && !own.has(g.name))
		if(g) throw `uniforms are declared with the uniforms option of Shader(), not in GLSL ('${g.name}')`
		_link = compilePipeline(ir)
	}catch(e){
		const lines = head.join('').split('\n').length-1
		throw 'GLSL Error:\n' + (e?.message ?? e).replace(/ at (\d+):(\d+)$/, (_, l, c) => ` at ${l-lines}:${c}`)
	}
	const uf = new F32(un), ui = new Int32Array(uf.buffer)
	let block = 0, blockList = null
	const s = eval(`(function(mat,{${fnParams}}){if(lastd!==this){this._setv();if(sh!==s||shM!==mat){draw();sh=s;shM=mat;shN=mat+${attrs}}if(shp!==this._shp){draw();shp=this._shp}}${check.join(';')};const k=pack(mat+${attrs}),j=k+mat;${fnBody.join(';')};return k})`)
	s.uniforms = eval(`(function(${uniFnParams}){if(sh===s)draw();blockList=null;${uniFnBody.join(';')}})`)
	Object.assign(s, {
		vertex, three, outputs: outputs.length, src: full,
		_link, _words, _uwords, _inputs, _outs: outputs.map(o => o==16||o==32), _pipes: new Map(), _front: /\b(gl_FrontFacing|face_ccw)\b/.test(src),
		_formats: () => F+'|'+UF,
		_textures(){ const o = {}; Fn.forEach((n, k) => o[n] = F[k]||null); UFn.forEach((n, k) => o[n] = UF[k]||null); return o },
		// The address of the uniforms. Textures are looked up each time, as they can load or change
		_bind(){
			if(!un || blockList == cur && !ut.length) return block
			const p = block = talloc(un*4), j = p>>>2
			blockList = cur
			iarr.set(ui, j)
			ut.forEach(({a, at, color, int}, k) => {
				let c = j+at
				if(!color){ const t = texOf(a, int); iarr[c] = t.p; UF[k] = t.f.n; return }
				a = colorOf(a, int)
				const {t} = a
				iarr[c] = t ? a.l : -1
				const A = int && !t ? iarr : arr
				A[c+1] = a.x; A[c+2] = a.y; A[c+3] = t ? a.w : a.z; A[c+4] = t ? a.h : a.w
				iarr[c+5] = t ? t.p : 0
				if(t) UF[k] = t.f.n
			})
			return p
		}
	})
	return s
}
$.Shader.UINT = $.Shader(`void main(){color=param0;}`, { params: $.UVEC4, outputs: $.UINT })
$.Shader.BLACK = $.Shader(`void main(){color=vec4(0,0,0,1);}`)
$.Shader.SIMPLE = $.Shader(`void main(){color=param0;}`, { params: [$.VEC4] })
$.Shader.DEFAULT = $.Shader(`void main(){color=param0(pos)*param1;}`, { params: [$.COLOR, $.VEC4], defaults: [void 0, $.vec4.one] })
$.Shader.COLOR_3D_XZ = $.Shader(`void main(){color=param0(pos.xz);}`, { params: [$.COLOR], vertex: $.Geometry3D.Vertex.DEFAULT })
$.Shader.SHADED_3D = $.Shader(`void main(){color=param0(pos.xz);color.rgb*=1.+dot(normalize(cross(dFdx(pos),dFdy(pos))),param1);}`, { params: [$.COLOR, $.VEC3], defaults: [void 0, $.vec3(-.15,-.3,0)], vertex: $.Geometry3D.Vertex.DEFAULT })

// ---- Frames ----
const onfl = []
$.onFlush = f => onfl.push(f)
$.flush = () => {
	submit()
	for(const f of onfl) try{f()}catch(e){Promise.reject(e)}
}
$.wait = () => new Promise(after)
const mainTarget = newTarget()
mainTarget.main = true; mainTarget.s = {s: 0}
const ctx = $.ctx = new Drw2D(mainTarget)
// Show the canvas: a worker reads it back, top row first, and makes an ImageBitmap. In Node.js, the canvas gets a copy of the pixels
const present = () => {
	if(!dirty) return
	const {w, h} = mainTarget
	if(!w || !h) return dirty = false, submit()
	const p = malloc(w*h*4)
	cmd(CMD_READ, words(mainT.p, 0, 4, 0, 0, 0, w, h, 1, p+(h-1)*w*4, w*-4, 0, 4, flags&2 ? READ_UNPREMULTIPLY : 0))
	// Not before: this can draw what is left of the batch, and that is shown now
	dirty = false
	free(p)
	if(node) cur.cbs.push(() => can._show(new Uint8ClampedArray(u8.slice(p, p+w*h*4).buffer), w, h))
	submit([p, w, h])
	if(flags&8) clearMain()
}
// The canvas was drawn to. Outside of loop(), it's shown with the next frame, like WebGL does
const touch = () => {
	if(dirty) return
	dirty = true
	if(!inLoop) requestAnimationFrame(present)
}
let inLoop = false
// In loop(), the frame is finished first
if(node) can._sync = f => { const g = () => { draw(); present(); after(f) }; inLoop ? queueMicrotask(g) : g() }
$.setSize = (w = 0, h = 0) => {
	draw()
	const t = mainTarget
	t.w = t.W = canW = w = min(w>>>0, 16384); t.h = t.H = canH = h = min(h>>>0, 16384)
	t.x = t.y = t.g = t.s.s = 0
	if(mainT) destroy(mainT)
	if(mainS) destroy(mainS)
	mainT = mainS = null
	if(!w || !h) return
	mainT = $.Texture(w, h, 1, 0, flags&2 ? $.Formats.RGBA : $.Formats.RGB).t
	if(!(flags&2)) clearMain()
	touch()
}
$.t = performance.now()*.001; $.dt = 0
$.glLost ??= null
$.frameDrawCalls = 0
$.frameSprites = 0
$.frameData = 0
$.frameCpu = 0
$.rafId = 0
$.loop = render => {
	if($.rafId) cancelAnimationFrame($.rafId)
	$.rafId = requestAnimationFrame(function f(){
		$.rafId = requestAnimationFrame(f)
		if(lost){ const f = $.glLost; $.glLost = null; return f?.() }
		poll()
		// The workers are 2 frames behind: let them catch up
		let n = 0
		for(const l of queue) n += l.show
		if(n > 1) return
		present()
		mainTarget.s.s = 0
		$.dt = max(.001, min(-($.t-($.t=performance.now()*.001)), .5))
		ctx.reset()
		lastd = null
		inLoop = true
		try{ render() }finally{
			$.flush()
			$.frameCpu = performance.now()*.001 - $.t
			if(!fdc) $.ctx.clear()
			present()
			inLoop = false
			$.frameDrawCalls = fdc; $.frameSprites = fs; $.frameData = fd*4+fdc*24; fdc = fs = fd = 0
		}
	})
	return $
}
return $}
Object.assign(Gamma, {
	bitmapOpts: imageBitmapOpts,
	fetch: defaultFetch,
	STENCIL: 1, ALPHA_CHANNEL: 2, AUTO_CLEAR_BUFFER: 8, MSAA: 16,
	// Number of workers, if memory can be shared (otherwise 1). 0: one less than the number of CPU threads
	threads: 0
})
// decodeImage: function from the bytes of an image that isn't a PNG to {width, height, data}, or a promise of it
if(node) Gamma.decodeImage = null
})(globalThis)
